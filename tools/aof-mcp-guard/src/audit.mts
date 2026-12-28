/**
 * audit.mts —— append-only SHA-256 哈希链写入器与独立验链器
 *
 * 链规格（与 agent-oversight-framework/tools/disposition 同构）：
 *   chain_hash = sha256(chain_prev + "|" + JSON.stringify(body))
 *   首行 chain_prev = ""
 *   键序冻结（FROZEN_RECORD_KEYS），键序重排即判篡改。
 *
 * 诚实边界：
 *   - 链在宿主进程内计算，可检出事后单条篡改，不防宿主同权限整链重算或尾部截断；
 *   - 尾部截断防线须结合域外锚定（见主仓 tools/disposition/anchor.mts + RFC 3161 TSA）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha256 } from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import {
  FROZEN_BODY_KEYS,
  FROZEN_RECORD_KEYS,
  lookupRule,
  type AuditEventType,
  type AuditRecord,
  type AuditRecordBody,
  type GuardMode,
} from './types.mts';

export function buildOrderedBody(input: AuditRecordBody): AuditRecordBody {
  return {
    record_type: 'event',
    seq: input.seq,
    ts: input.ts,
    session_id: input.session_id,
    mode: input.mode,
    event_type: input.event_type,
    category: input.category,
    tool: input.tool,
    rule_id: input.rule_id,
    evidence_grade: input.evidence_grade,
    tc260_measures: input.tc260_measures,
    tc260_risks: input.tc260_risks,
    reason: input.reason,
    detail: input.detail,
  };
}

export function computeRecordHash(prevHash: string, body: AuditRecordBody): string {
  const ordered = buildOrderedBody(body);
  return sha256(`${prevHash}|${JSON.stringify(ordered)}`);
}

export class AuditChainWriter {
  private seq = 0;
  private prevHash = '';
  private readonly records: AuditRecord[] = [];

  constructor(
    public readonly filePath: string,
    public readonly sessionId: string,
    public readonly mode: GuardMode,
    private readonly now: () => number = () => Date.now(),
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    // 若文件已存在且非空，续接已有链的末 seq 与末 chain_hash（append-only 不截断）
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf-8').trim();
      if (content.length > 0) {
        const lines = content.split(/\r?\n/);
        const last = JSON.parse(lines[lines.length - 1]!) as AuditRecord;
        if (typeof last.seq === 'number' && typeof last.chain_hash === 'string') {
          this.seq = last.seq;
          this.prevHash = last.chain_hash;
        }
      }
    }
  }

  append(params: {
    eventType: AuditEventType;
    category?: string | null;
    tool?: string | null;
    reason?: string | null;
    detail?: Record<string, unknown>;
    tsOverride?: number;
  }): AuditRecord {
    const category = params.category ?? null;
    const rule = lookupRule(category);
    this.seq += 1;
    const body = buildOrderedBody({
      record_type: 'event',
      seq: this.seq,
      ts: params.tsOverride ?? this.now(),
      session_id: this.sessionId,
      mode: this.mode,
      event_type: params.eventType,
      category,
      tool: params.tool ?? null,
      rule_id: rule?.ruleId ?? null,
      evidence_grade: rule?.efficiencyGrade ?? null,
      tc260_measures: rule?.tc260Measures ?? [],
      tc260_risks: rule?.tc260Risks ?? [],
      reason: params.reason ?? null,
      detail: params.detail ?? {},
    });
    const chainPrev = this.prevHash;
    const chainHash = computeRecordHash(chainPrev, body);
    const record: AuditRecord = {
      ...body,
      chain_prev: chainPrev,
      chain_hash: chainHash,
    };
    this.prevHash = chainHash;
    this.records.push(record);
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf-8');
    return record;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get lastHash(): string {
    return this.prevHash;
  }

  allSessionRecords(): readonly AuditRecord[] {
    return this.records;
  }
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  lastHash: string;
  errors: string[];
}

/** 独立校验落盘的审计链 JSONL 文件（检查 JSON 解析、冻结键序、seq 连续、prev 链接、SHA-256 重算）。 */
export function verifyAuditLines(lines: string[]): VerifyResult {
  const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  const errors: string[] = [];
  let prev = '';
  let expectedSeq = 1;

  for (let i = 0; i < nonEmpty.length; i++) {
    const lineNo = i + 1;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(nonEmpty[i]!) as Record<string, unknown>;
    } catch (err) {
      errors.push(`第 ${lineNo} 行 JSON 解析失败: ${String(err)}`);
      continue;
    }

    // 1. 键序校验
    const actualKeys = Object.keys(obj);
    if (
      actualKeys.length !== FROZEN_RECORD_KEYS.length ||
      actualKeys.some((k, idx) => k !== FROZEN_RECORD_KEYS[idx])
    ) {
      errors.push(`第 ${lineNo} 行键序偏离冻结规格`);
    }

    // 2. seq 连续性
    if (obj.seq !== expectedSeq) {
      errors.push(`第 ${lineNo} 行 seq 断裂: 期望 ${expectedSeq}，实测 ${String(obj.seq)}`);
    }

    // 3. prev 链指针
    if (obj.chain_prev !== prev) {
      errors.push(`第 ${lineNo} 行 chain_prev 不匹配上一行 chain_hash`);
    }

    // 4. 重算哈希
    const bodyObj: Record<string, unknown> = {};
    for (const k of FROZEN_BODY_KEYS) {
      bodyObj[k] = obj[k];
    }
    const recomputed = sha256(`${String(obj.chain_prev ?? '')}|${JSON.stringify(bodyObj)}`);
    if (obj.chain_hash !== recomputed) {
      errors.push(
        `第 ${lineNo} 行 (seq=${String(obj.seq)}) chain_hash 篡改/不一致: 期望 ${recomputed.slice(0, 16)}…, 实测 ${String(obj.chain_hash).slice(0, 16)}…`,
      );
    }

    prev = String(obj.chain_hash ?? '');
    expectedSeq += 1;
  }

  return {
    ok: errors.length === 0 && nonEmpty.length > 0,
    count: nonEmpty.length,
    lastHash: prev,
    errors: nonEmpty.length === 0 ? ['审计文件为空（0 行）'] : errors,
  };
}

export function verifyAuditFile(filePath: string): VerifyResult {
  if (!existsSync(filePath)) {
    return { ok: false, count: 0, lastHash: '', errors: [`文件不存在: ${filePath}`] };
  }
  const lines = readFileSync(filePath, 'utf-8').split(/\r?\n/);
  return verifyAuditLines(lines);
}

/** 现场篡改演示：在内存中改写第 1 行 reason 字段并验证验链器必须报错。 */
export function runTamperDemo(filePath: string): { detected: boolean; errors: string[] } {
  const lines = readFileSync(filePath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return { detected: false, errors: ['审计文件为空，无法执行篡改演示'] };
  const first = JSON.parse(lines[0]!) as Record<string, unknown>;
  first.reason = `${String(first.reason ?? '')}[TAMPERED]`;
  const tampered = [JSON.stringify(first), ...lines.slice(1)];
  const res = verifyAuditLines(tampered);
  return { detected: !res.ok, errors: res.errors };
}
