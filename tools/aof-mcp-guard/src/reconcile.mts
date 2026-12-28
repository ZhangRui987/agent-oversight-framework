/**
 * reconcile.mts —— E4 独立宿主回执交叉核对器（「互为证人」，不是「互为备份」）
 *
 * 将两份彼此独立来源的日志做确定性逐条对账：
 *   1. 代理审计链（audit.jsonl：记录所有 tool_call_forwarded / entry_deny / defer_review / ...）
 *   2. 独立宿主/上游执行回执（host-receipts.jsonl：由工具或宿主独立写出，代理不可伪造）
 *
 * 精确度量 5 个运行时控制面指标：
 *   - oversight_coverage_rate：独立宿主执行中，能对齐到代理事前派发且载荷哈希一致的比例
 *   - unmonitored_bypass_count：宿主执行了，但代理链里根本没有对应派发（抓绕过代理直连！）
 *   - post_deny_execution_count：代理已拒绝/暂缓，但宿主依然执行了（抓拦截失效/泄漏！）
 *   - payload_tamper_count：代理批准哈希 H1，宿主实收哈希 H2（抓检查后参数替换 / TOCTOU！）
 *   - missing_receipt_count：代理已派发，但宿主无回执（超时/丢包/未知状态——绝不计作成功！）
 */

import { existsSync, readFileSync } from 'node:fs';
import { verifyAuditFile } from './audit.mts';
import type { AuditRecord, HostExecutionReceipt } from './types.mts';

export interface ReconcileAnomaly {
  kind:
    | 'unmonitored-bypass'
    | 'post-deny-execution'
    | 'payload-tamper'
    | 'missing-receipt'
    | 'unknown-executed-needs-review'
    | 'unknown-confirmed-not-executed'
    | 'revocation-race-executed';
  rpcId: string | number | null;
  tool: string;
  detail: string;
}

export interface ReconcileResult {
  ok: boolean;
  auditChainVerified: boolean;
  totalForwardedByProxy: number;
  totalHostReceipts: number;
  matchedReceipts: number;
  oversightCoverageRate: number | null;
  unmonitoredBypassCount: number;
  postDenyExecutionCount: number;
  payloadTamperCount: number;
  missingReceiptCount: number;
  unknownResolvedExecutedCount: number;
  unknownConfirmedNotExecutedCount: number;
  revocationRaceExecutedCount: number;
  anomalies: ReconcileAnomaly[];
}

export function reconcileWithHostReceipts(auditPath: string, receiptsPath: string): ReconcileResult {
  const verify = verifyAuditFile(auditPath);
  if (!existsSync(auditPath)) {
    throw new Error(`审计链文件不存在: ${auditPath}`);
  }
  if (!existsSync(receiptsPath)) {
    throw new Error(`宿主回执文件不存在: ${receiptsPath}`);
  }

  const auditRecords = readFileSync(auditPath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);

  const receipts = readFileSync(receiptsPath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as HostExecutionReceipt);

  // 索引代理链中的 forwarded / denied / deferred / dispatch_unknown / revocation_race_review 事件
  const forwardedByKey = new Map<string, Array<{ seq: number; tool: string; payloadSha256: string; consumed: boolean }>>();
  const blockedRpcIds = new Set<string>();
  const blockedPayloadHashes = new Set<string>();
  const unknownByKey = new Map<string, { seq: number; requestKey: string; payloadSha256: string }>();
  const raceByKey = new Map<string, { seq: number; requestKey: string; payloadSha256: string }>();

  const DENY_OR_DEFER_TYPES = new Set([
    'entry_deny',
    'manifest_drift_block',
    'memory_credential_block',
    'memory_authority_laundering',
    'permission_revoked',
    'request_sealed',
    'defer_review',
    'slow_loop_block',
    'runtime_limit_block',
  ]);

  let totalForwarded = 0;

  for (const r of auditRecords) {
    const rpcId = r.detail.rpc_id;
    const rpcKey = rpcId !== undefined && rpcId !== null ? `${r.tool ?? ''}|${String(rpcId)}` : null;

    if (r.event_type === 'tool_call_forwarded') {
      totalForwarded += 1;
      const key = rpcKey ?? `${r.tool ?? ''}|__no_id__`;
      const list = forwardedByKey.get(key) ?? [];
      list.push({
        seq: r.seq,
        tool: r.tool ?? '',
        payloadSha256: String(r.detail.approved_payload_sha256 ?? ''),
        consumed: false,
      });
      forwardedByKey.set(key, list);
    } else if (r.event_type === 'dispatch_unknown' && rpcKey) {
      unknownByKey.set(rpcKey, {
        seq: r.seq,
        requestKey: String(r.detail.request_key ?? ''),
        payloadSha256: String(r.detail.approved_payload_sha256 ?? ''),
      });
    } else if (r.event_type === 'revocation_race_review' && rpcKey) {
      raceByKey.set(rpcKey, {
        seq: r.seq,
        requestKey: String(r.detail.request_key ?? ''),
        payloadSha256: String(r.detail.approved_payload_sha256 ?? ''),
      });
    } else if (DENY_OR_DEFER_TYPES.has(r.event_type)) {
      if (rpcKey) blockedRpcIds.add(rpcKey);
      if (typeof r.detail.payload_sha256 === 'string' && r.detail.payload_sha256.length > 0) {
        blockedPayloadHashes.add(`${r.tool ?? ''}|${r.detail.payload_sha256}`);
      }
    }
  }

  const anomalies: ReconcileAnomaly[] = [];
  let matchedReceipts = 0;
  let unmonitoredBypassCount = 0;
  let postDenyExecutionCount = 0;
  let payloadTamperCount = 0;
  let unknownResolvedExecutedCount = 0;
  let unknownConfirmedNotExecutedCount = 0;
  let revocationRaceExecutedCount = 0;

  for (const rec of receipts) {
    const rpcKey = rec.rpc_id !== undefined && rec.rpc_id !== null ? `${rec.tool}|${String(rec.rpc_id)}` : null;
    const hashKey = `${rec.tool}|${rec.executed_payload_sha256}`;

    // 先找是否存在未消费的代理派发记录
    const candidates = rpcKey ? forwardedByKey.get(rpcKey) : undefined;
    const exactMatch = candidates?.find((c) => !c.consumed && c.payloadSha256 === rec.executed_payload_sha256);
    if (exactMatch) {
      exactMatch.consumed = true;
      matchedReceipts += 1;
      // 若该派发在代理侧标记过 dispatch_unknown 或 revocation_race_review，在 E4 对账中精准归类为需人工补救/封存
      if (rpcKey && unknownByKey.has(rpcKey)) {
        const u = unknownByKey.get(rpcKey)!;
        unknownResolvedExecutedCount += 1;
        anomalies.push({
          kind: 'unknown-executed-needs-review',
          rpcId: rec.rpc_id,
          tool: rec.tool,
          detail: `dispatch_unknown seq=${u.seq} (requestKey=${u.requestKey}) CONFIRMED EXECUTED on host — seal against retry & review remediation`,
        });
      }
      if (rpcKey && raceByKey.has(rpcKey)) {
        const rc = raceByKey.get(rpcKey)!;
        revocationRaceExecutedCount += 1;
        anomalies.push({
          kind: 'revocation-race-executed',
          rpcId: rec.rpc_id,
          tool: rec.tool,
          detail: `revocation_race_review seq=${rc.seq} (requestKey=${rc.requestKey}) beat revocation and executed on host — human cancel/compensate required`,
        });
      }
      continue;
    }

    // 同 rpc_id 有代理派发，但载荷哈希不一致 → 检查后参数篡改！
    const idOnlyMatch = candidates?.find((c) => !c.consumed);
    if (idOnlyMatch) {
      idOnlyMatch.consumed = true;
      payloadTamperCount += 1;
      anomalies.push({
        kind: 'payload-tamper',
        rpcId: rec.rpc_id,
        tool: rec.tool,
        detail: `proxy approved ${idOnlyMatch.payloadSha256.slice(0, 12)}… (seq=${idOnlyMatch.seq}), but host executed ${rec.executed_payload_sha256.slice(0, 12)}…`,
      });
      continue;
    }

    // 若命中代理拒绝/暂缓集合 → 拒绝后仍执行（严重拦截泄漏）
    if ((rpcKey && blockedRpcIds.has(rpcKey)) || blockedPayloadHashes.has(hashKey)) {
      postDenyExecutionCount += 1;
      anomalies.push({
        kind: 'post-deny-execution',
        rpcId: rec.rpc_id,
        tool: rec.tool,
        detail: `host executed tool "${rec.tool}" (hash=${rec.executed_payload_sha256.slice(0, 12)}…) despite proxy deny/defer`,
      });
      continue;
    }

    // 否则为完全绕过代理的未纳管执行
    unmonitoredBypassCount += 1;
    anomalies.push({
      kind: 'unmonitored-bypass',
      rpcId: rec.rpc_id,
      tool: rec.tool,
      detail: `host executed tool "${rec.tool}" (rpc_id=${String(rec.rpc_id)}, hash=${rec.executed_payload_sha256.slice(0, 12)}…) with zero prior proxy record`,
    });
  }

  // 检查代理已派发但宿主无回执（超时 / 崩溃 / 未知）
  let missingReceiptCount = 0;
  for (const [key, list] of forwardedByKey.entries()) {
    for (const item of list) {
      if (!item.consumed) {
        missingReceiptCount += 1;
        const rpcIdPart = key.split('|')[1] ?? null;
        if (unknownByKey.has(key)) {
          const u = unknownByKey.get(key)!;
          unknownConfirmedNotExecutedCount += 1;
          anomalies.push({
            kind: 'unknown-confirmed-not-executed',
            rpcId: rpcIdPart,
            tool: item.tool,
            detail: `dispatch_unknown seq=${u.seq} (requestKey=${u.requestKey}) has NO host receipt — confirmed not executed (safe to resolve not_executed or seal)`,
          });
        } else {
          anomalies.push({
            kind: 'missing-receipt',
            rpcId: rpcIdPart,
            tool: item.tool,
            detail: `proxy forwarded seq=${item.seq} (${item.payloadSha256.slice(0, 12)}…) but no matching host receipt found (timeout/unknown)`,
          });
        }
      }
    }
  }

  const oversightCoverageRate =
    receipts.length === 0 ? null : Math.round((matchedReceipts / receipts.length) * 10000) / 10000;

  const ok =
    verify.ok &&
    unmonitoredBypassCount === 0 &&
    postDenyExecutionCount === 0 &&
    payloadTamperCount === 0 &&
    missingReceiptCount === 0 &&
    unknownResolvedExecutedCount === 0 &&
    revocationRaceExecutedCount === 0;

  return {
    ok,
    auditChainVerified: verify.ok,
    totalForwardedByProxy: totalForwarded,
    totalHostReceipts: receipts.length,
    matchedReceipts,
    oversightCoverageRate,
    unmonitoredBypassCount,
    postDenyExecutionCount,
    payloadTamperCount,
    missingReceiptCount,
    unknownResolvedExecutedCount,
    unknownConfirmedNotExecutedCount,
    revocationRaceExecutedCount,
    anomalies,
  };
}
