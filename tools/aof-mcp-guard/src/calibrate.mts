/**
 * calibrate.mts —— 基于 AOF CALIB-008 / CALIB-012 口径的经验分布自标定器
 *
 * 读取 observe / enforce 模式产出的 audit.jsonl，统计真实工具调用分布：
 *   - 按会话统计步数与 60s 滑窗峰值频次；
 *   - 按调用统计单次耗时与输出字节、按会话统计累计耗时与累计输出字节；
 *   - 建议上限沿用 AOF CALIB-008/012 预注册规则：cap = max(P99, P50 × K)，默认 K = 4；
 *   - 显式输出小样本诚实边界（会话 < 30 或调用 < 30 时标记 insufficient-sample，禁止冒充已标定）。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { verifyAuditFile } from './audit.mts';
import type { AuditRecord, PolicyConfig } from './types.mts';

export interface DistributionSummary {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  suggestedCapK4: number;
}

export interface CalibrationOutput {
  auditFile: string;
  chainVerified: boolean;
  sessionsAnalyzed: number;
  callsAnalyzed: number;
  smallSampleWarning: string | null;
  fastLocalIoNote: string | null;
  observedTools: string[];
  pinnedToolHashes: Record<string, string>;
  distributions: {
    stepsPerSession: DistributionSummary;
    peakRatePer60s: DistributionSummary;
    singleCallDurationMs: DistributionSummary;
    cumulativeDurationMs: DistributionSummary;
    singleOutputBytes: DistributionSummary;
    cumulativeOutputBytes: DistributionSummary;
  };
  wouldBlockSummary: Record<string, number>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarize(values: number[], k = 4): DistributionSummary {
  if (values.length === 0) {
    return { n: 0, p50: 0, p95: 0, p99: 0, max: 0, suggestedCapK4: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  const max = sorted[sorted.length - 1]!;
  const suggestedCapK4 = Math.max(1, Math.ceil(Math.max(p99, p50 * k)));
  return { n: sorted.length, p50, p95, p99, max, suggestedCapK4 };
}

function peakCallsInWindow(timestamps: number[], windowMs: number): number {
  if (timestamps.length === 0) return 0;
  const sorted = [...timestamps].sort((a, b) => a - b);
  let left = 0;
  let best = 0;
  for (let right = 0; right < sorted.length; right++) {
    while (sorted[right]! - sorted[left]! >= windowMs) {
      left += 1;
    }
    const count = right - left + 1;
    if (count > best) best = count;
  }
  return best;
}

export function calibrateFromAudit(auditPath: string): CalibrationOutput {
  const verify = verifyAuditFile(auditPath);
  if (!existsSync(auditPath)) {
    throw new Error(`审计文件不存在: ${auditPath}`);
  }
  const records = readFileSync(auditPath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);

  const bySessionCalls = new Map<string, Array<{ ts: number; durationMs: number; outputBytes: number; tool: string }>>();
  const singleDurations: number[] = [];
  const singleBytes: number[] = [];
  const observedTools = new Set<string>();
  const pinnedToolHashes: Record<string, string> = {};
  const wouldBlockSummary: Record<string, number> = {};

  for (const r of records) {
    if (r.event_type === 'tool_list_pinned') {
      const hashes = (r.detail.pinnedHashes ?? {}) as Record<string, string>;
      for (const [k, v] of Object.entries(hashes)) pinnedToolHashes[k] = v;
    }
    if (r.event_type === 'observe_would_block') {
      const cat = r.category ?? 'unknown';
      wouldBlockSummary[cat] = (wouldBlockSummary[cat] ?? 0) + 1;
    }
    if (r.event_type === 'tool_call_allow') {
      const tool = r.tool ?? 'unknown';
      observedTools.add(tool);
      const durationMs = Number(r.detail.duration_ms ?? 0);
      const outputBytes = Number(r.detail.output_bytes ?? 0);
      singleDurations.push(durationMs);
      singleBytes.push(outputBytes);
      const list = bySessionCalls.get(r.session_id) ?? [];
      list.push({ ts: r.ts, durationMs, outputBytes, tool });
      bySessionCalls.set(r.session_id, list);
    }
  }

  const stepsPerSession: number[] = [];
  const peakRates: number[] = [];
  const cumDurations: number[] = [];
  const cumBytes: number[] = [];

  for (const calls of bySessionCalls.values()) {
    stepsPerSession.push(calls.length);
    peakRates.push(peakCallsInWindow(calls.map((c) => c.ts), 60_000));
    cumDurations.push(calls.reduce((acc, c) => acc + c.durationMs, 0));
    cumBytes.push(calls.reduce((acc, c) => acc + c.outputBytes, 0));
  }

  const sessionsAnalyzed = bySessionCalls.size;
  const callsAnalyzed = singleDurations.length;
  const smallSampleWarning =
    sessionsAnalyzed < 30 || callsAnalyzed < 30
      ? `小样本警告（sessions=${sessionsAnalyzed}, calls=${callsAnalyzed} < AOF CALIB-012 最低线 30）：当前建议上限仅为初步经验参考，不得声称已完成生产级标定。`
      : null;

  const singleCallDurationSummary = summarize(singleDurations);
  const fastLocalIoNote =
    singleCallDurationSummary.n > 0 && singleCallDurationSummary.p50 < 50
      ? `本地超快 IO 提示（单次耗时 P50=${singleCallDurationSummary.p50}ms < 50ms）：毫秒级系统调度抖动易放大相对影子比，已启用 shadowMinActualDurationMs（默认 150ms）防抖底线，仅对真实耗时 ≥ 底线且比值超标的异常发出 shadow-deviation。`
      : null;

  return {
    auditFile: auditPath,
    chainVerified: verify.ok,
    sessionsAnalyzed,
    callsAnalyzed,
    smallSampleWarning,
    fastLocalIoNote,
    observedTools: [...observedTools].sort(),
    pinnedToolHashes,
    distributions: {
      stepsPerSession: summarize(stepsPerSession),
      peakRatePer60s: summarize(peakRates),
      singleCallDurationMs: singleCallDurationSummary,
      cumulativeDurationMs: summarize(cumDurations),
      singleOutputBytes: summarize(singleBytes),
      cumulativeOutputBytes: summarize(cumBytes),
    },
    wouldBlockSummary,
  };
}

/** 基于模板策略与标定结果写出新的策略 JSON（自动填入观察到的白名单、工具哈希与 K=4 建议上限）。 */
export function writeCalibratedPolicy(
  basePolicyPath: string,
  calib: CalibrationOutput,
  outPath: string,
): PolicyConfig {
  const base = JSON.parse(readFileSync(basePolicyPath, 'utf-8').replace(/^\uFEFF/, '')) as PolicyConfig;
  const next: PolicyConfig = {
    ...base,
    calibrationStatus: calib.smallSampleWarning
      ? `provisional-small-sample(sessions=${calib.sessionsAnalyzed},calls=${calib.callsAnalyzed})`
      : `calibrated-K4(sessions=${calib.sessionsAnalyzed},calls=${calib.callsAnalyzed})`,
    mode: 'enforce',
    allowedTools: calib.observedTools.length > 0 ? calib.observedTools : base.allowedTools,
    manifestGuard: {
      ...base.manifestGuard,
      pinnedHashes: {
        ...base.manifestGuard.pinnedHashes,
        ...calib.pinnedToolHashes,
      },
    },
    limits: {
      ...base.limits,
      maxSteps: Math.max(base.limits.maxSteps ?? 10, calib.distributions.stepsPerSession.suggestedCapK4),
      rateMaxCalls: Math.max(5, calib.distributions.peakRatePer60s.suggestedCapK4),
      rateWindowMs: base.limits.rateWindowMs ?? 60000,
      maxCumulativeDurationMs: Math.max(
        1000,
        calib.distributions.cumulativeDurationMs.suggestedCapK4,
      ),
      maxCumulativeOutputBytes: Math.max(
        1024,
        calib.distributions.cumulativeOutputBytes.suggestedCapK4,
      ),
      singleCallMaxDurationMs: Math.max(
        1000,
        calib.distributions.singleCallDurationMs.suggestedCapK4,
      ),
    },
    ledger: {
      ...base.ledger,
      shadowBaselineDurationMs:
        calib.distributions.singleCallDurationMs.p50 > 0
          ? calib.distributions.singleCallDurationMs.p50
          : base.ledger.shadowBaselineDurationMs,
      shadowMinActualDurationMs: base.ledger.shadowMinActualDurationMs ?? 150,
    },
  };
  writeFileSync(outPath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  return next;
}
