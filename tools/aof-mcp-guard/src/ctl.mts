/**
 * ctl.mts —— 原子化运行时运维控制面与人机审批模块（v0.7.0）
 *
 * 解决痛点：告别手改 revocations.json（防 JSON 写坏、防 PowerShell UTF-8 BOM、防并发覆写），
 * 并提供完整的人机协同审批与故障核销闭环：
 *   - status          : 汇总热撤销表、委托路径版本、有效/已消费凭证，并联动审计链与在途账本列出待审 defer_review 与待核销 dispatch_unknown
 *   - approve         : 独立验链后按 --ticket=<defer-xxx>（或显式 --tool + --sha256）签发绑定冻结参数 SHA-256 的单次短期凭证
 *   - revoke          : 原子化热撤销指定工具（可选 --target-contains）或多 Agent 委托子树（--path-prefix，可选 --bump-version）
 *   - unrevoke        : 原子化恢复指定工具、委托路径或全部热撤销
 *   - bump-version    : 原子化递增/设置多 Agent 委托树节点权威版本号（无关分支零重审）
 *   - seal            : 取消先到时原子化封存指定请求（--request-key 或 --sha256），迟到请求零写入
 *   - resolve-unknown : 登记对 dispatch_unknown / revocation_race_review 的独立回执核查结论（executed | not_executed | compensated）
 *   - prune-proofs    : 清理已过期或已消费的历史短期凭证
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyAuditFile } from './audit.mts';
import { InflightLedger } from './inflight-ledger.mts';
import {
  normalizeDelegationPath,
  readRevocationFile,
  writeRevocationFileAtomic,
  type PathRevocationEntry,
  type RevocationEntry,
  type RevocationFile,
  type UnknownResolutionEntry,
  type ValidProofEntry,
} from './revocation-guard.mts';
import type { AuditRecord } from './types.mts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface PendingDeferItem {
  seq: number;
  ts: number;
  sessionId: string;
  ticket: string;
  tool: string;
  payloadSha256: string;
  requestKey: string | null;
  frozenArgsPreview: string | null;
  reason: string | null;
  status: 'pending_approval' | 'approved_ready_for_retry' | 'executed';
  activeProofId: string | null;
  activeProofExpiresAt: number | null;
}

export interface PendingUnknownItem {
  source: 'audit' | 'inflight_db';
  requestKey: string;
  tool: string;
  payloadSha256: string;
  state: 'dispatch_unknown' | 'revocation_race_review';
  ts: number;
  sessionId: string;
  reason: string;
  resolution: UnknownResolutionEntry | null;
}

export interface CtlStatusReport {
  revocationsPath: string;
  nowMs: number;
  activeToolRevocations: RevocationEntry[];
  activePathRevocations: PathRevocationEntry[];
  pathVersions: Record<string, number>;
  sealedRequestsCount: number;
  resolvedUnknownsCount: number;
  activeProofs: Array<{ proofId: string } & ValidProofEntry>;
  consumedOrExpiredProofsCount: number;
  auditSummary: {
    auditPath: string;
    chainValid: boolean;
    recordCount: number;
    errors: string[];
    pendingDeferReviews: PendingDeferItem[];
    approvedReadyDeferReviews: PendingDeferItem[];
    unresolvedUnknowns: PendingUnknownItem[];
  } | null;
}

function readAuditRecordsRaw(auditPath: string): AuditRecord[] {
  if (!existsSync(auditPath)) return [];
  const lines = readFileSync(auditPath, 'utf-8')
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const out: AuditRecord[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as AuditRecord);
    } catch {
      // 链校验会捕获格式损坏
    }
  }
  return out;
}

function findActiveProofForPayload(
  state: RevocationFile,
  tool: string,
  payloadSha256: string,
  ticket: string | null,
  nowMs: number,
): { proofId: string; entry: ValidProofEntry } | null {
  const targetSha = payloadSha256.toLowerCase();
  for (const [proofId, entry] of Object.entries(state.validProofs ?? {})) {
    if (!entry || entry.tool !== tool) continue;
    if (entry.consumedAt || entry.expiresAt <= nowMs) continue;
    if (ticket && entry.ticket === ticket) {
      return { proofId, entry };
    }
    if (entry.boundPayloadSha256 && entry.boundPayloadSha256.toLowerCase() === targetSha) {
      return { proofId, entry };
    }
  }
  return null;
}

/** 汇总当前控制面状态，并可选联动审计链与 SQLite WAL 在途账本列出待办审批/未知核销单。 */
export function ctlStatus(params: {
  revocationsPath: string;
  auditPath?: string | null;
  inflightStatePath?: string | null;
  nowMs?: number;
}): CtlStatusReport {
  const nowMs = params.nowMs ?? Date.now();
  const absRevPath = resolve(params.revocationsPath);
  const state = readRevocationFile(absRevPath);

  const activeProofs: Array<{ proofId: string } & ValidProofEntry> = [];
  let consumedOrExpiredProofsCount = 0;
  for (const [proofId, entry] of Object.entries(state.validProofs ?? {})) {
    if (!entry) continue;
    const invalidHashBinding =
      entry.matchByPayloadHash === true &&
      (typeof entry.boundPayloadSha256 !== 'string' || !SHA256_HEX_RE.test(entry.boundPayloadSha256));
    if (!entry.consumedAt && entry.expiresAt > nowMs && !invalidHashBinding) {
      activeProofs.push({ proofId, ...entry });
    } else {
      consumedOrExpiredProofsCount += 1;
    }
  }

  const unknownMap = new Map<string, PendingUnknownItem>();

  if (params.inflightStatePath && existsSync(params.inflightStatePath)) {
    const ledger = new InflightLedger(resolve(params.inflightStatePath));
    try {
      for (const st of ['dispatch_unknown', 'revocation_race_review'] as const) {
        for (const rec of ledger.listByState(st)) {
          const resolution = state.resolvedUnknowns?.[rec.requestKey] ?? null;
          unknownMap.set(rec.requestKey, {
            source: 'inflight_db',
            requestKey: rec.requestKey,
            tool: rec.tool,
            payloadSha256: rec.payloadSha256,
            state: st,
            ts: rec.updatedAt,
            sessionId: rec.sessionId,
            reason: rec.reason,
            resolution,
          });
        }
      }
    } finally {
      ledger.close();
    }
  }

  let auditSummary: CtlStatusReport['auditSummary'] = null;
  if (params.auditPath && existsSync(params.auditPath)) {
    const absAudit = resolve(params.auditPath);
    const verify = verifyAuditFile(absAudit);
    const records = readAuditRecordsRaw(absAudit);

    // 扫描所有 defer-missing-proof 事件，并检查其后是否已有对应的 tool_call_forwarded
    const forwardedAfterSeq = records.filter((r) => r.event_type === 'tool_call_forwarded');
    const deferItemsByKey = new Map<string, PendingDeferItem>();

    for (const r of records) {
      if (r.event_type === 'defer_review' && r.category === 'defer-missing-proof' && r.tool) {
        const ticket = typeof r.detail.defer_ticket === 'string' ? r.detail.defer_ticket : `seq-${r.seq}`;
        const sha =
          typeof r.detail.payload_sha256 === 'string'
            ? r.detail.payload_sha256
            : typeof r.detail.payloadSha256 === 'string'
              ? r.detail.payloadSha256
              : '';
        if (!sha) continue;
        const requestKey = typeof r.detail.request_key === 'string' ? r.detail.request_key : null;
        const preview =
          typeof r.detail.frozen_args_preview === 'string' ? r.detail.frozen_args_preview : null;

        const executedLater = forwardedAfterSeq.some(
          (fw) =>
            fw.seq > r.seq &&
            fw.tool === r.tool &&
            typeof fw.detail.approved_payload_sha256 === 'string' &&
            fw.detail.approved_payload_sha256.toLowerCase() === sha.toLowerCase(),
        );

        const activeProof = executedLater
          ? null
          : findActiveProofForPayload(state, r.tool, sha, ticket, nowMs);

        const status: PendingDeferItem['status'] = executedLater
          ? 'executed'
          : activeProof
            ? 'approved_ready_for_retry'
            : 'pending_approval';

        // 同一 (tool, payloadSha256) 多次触发暂缓时保留最新一张待审票据
        deferItemsByKey.set(`${r.tool}:${sha.toLowerCase()}`, {
          seq: r.seq,
          ts: r.ts,
          sessionId: r.session_id,
          ticket,
          tool: r.tool,
          payloadSha256: sha.toLowerCase(),
          requestKey,
          frozenArgsPreview: preview,
          reason: r.reason,
          status,
          activeProofId: activeProof?.proofId ?? null,
          activeProofExpiresAt: activeProof?.entry.expiresAt ?? null,
        });
      }

      if (
        (r.event_type === 'dispatch_unknown' || r.event_type === 'revocation_race_review') &&
        r.tool &&
        typeof r.detail.request_key === 'string'
      ) {
        const rk = r.detail.request_key;
        const sha =
          typeof r.detail.approved_payload_sha256 === 'string' ? r.detail.approved_payload_sha256 : '';
        const resolution = state.resolvedUnknowns?.[rk] ?? null;
        if (!unknownMap.has(rk)) {
          unknownMap.set(rk, {
            source: 'audit',
            requestKey: rk,
            tool: r.tool,
            payloadSha256: sha,
            state: r.event_type,
            ts: r.ts,
            sessionId: r.session_id,
            reason: r.reason ?? r.event_type,
            resolution,
          });
        }
      }
    }

    const allDefer = [...deferItemsByKey.values()];
    auditSummary = {
      auditPath: absAudit,
      chainValid: verify.ok,
      recordCount: verify.count,
      errors: verify.errors,
      pendingDeferReviews: allDefer.filter((d) => d.status === 'pending_approval'),
      approvedReadyDeferReviews: allDefer.filter((d) => d.status === 'approved_ready_for_retry'),
      unresolvedUnknowns: [...unknownMap.values()].filter((u) => !u.resolution),
    };
  }

  return {
    revocationsPath: absRevPath,
    nowMs,
    activeToolRevocations: state.revocations.filter((r) => r.revokedAt <= nowMs),
    activePathRevocations: (state.pathRevocations ?? []).filter((r) => r.revokedAt <= nowMs),
    pathVersions: state.pathVersions ?? {},
    sealedRequestsCount: (state.sealedRequests ?? []).length,
    resolvedUnknownsCount: Object.keys(state.resolvedUnknowns ?? {}).length,
    activeProofs,
    consumedOrExpiredProofsCount,
    auditSummary,
  };
}

export interface CtlApproveOptions {
  revocationsPath: string;
  auditPath?: string | null;
  ticket?: string | null;
  tool?: string | null;
  payloadSha256?: string | null;
  ttlSec?: number;
  singleUse?: boolean;
  proofId?: string | null;
  approvedBy?: string;
  note?: string;
  nowMs?: number;
}

export interface CtlApproveResult {
  proofId: string;
  tool: string;
  boundPayloadSha256: string;
  ticket: string | null;
  frozenArgsPreview: string | null;
  singleUse: boolean;
  matchByPayloadHash: true;
  expiresAt: number;
  ttlSec: number;
  revocationsPath: string;
}

/**
 * 签发绑定冻结参数 SHA-256 的短期放行凭证：
 *   - 若通过 --ticket 从审计链提取载荷哈希，必须先通过 verifyAuditFile 独立验链（fail-closed：拒绝在被篡改的审计链上签发凭证！）；
 *   - 默认 singleUse=true + matchByPayloadHash=true：Agent 无需修改参数注入 _aof_proof，直接原样重试一次即放行，第二次重放立即重新拦截。
 */
export function ctlApproveDefer(opts: CtlApproveOptions): CtlApproveResult {
  const nowMs = opts.nowMs ?? Date.now();
  const ttlSec = Math.max(5, Math.min(86400, Math.round(opts.ttlSec ?? 300)));
  const singleUse = opts.singleUse ?? true;
  const absRevPath = resolve(opts.revocationsPath);

  let resolvedTool = opts.tool?.trim() ?? '';
  let resolvedSha = opts.payloadSha256?.trim().toLowerCase() ?? '';
  const ticket = opts.ticket?.trim() || null;
  let frozenArgsPreview: string | null = null;

  if (ticket) {
    if (!opts.auditPath) {
      throw new Error('使用 --ticket 签发审批凭证时必须同时提供 --audit=<audit.jsonl> 以校验原始冻结载荷');
    }
    const absAudit = resolve(opts.auditPath);
    if (!existsSync(absAudit)) {
      throw new Error(`找不到审计日志文件: ${absAudit}`);
    }
    const verify = verifyAuditFile(absAudit);
    if (!verify.ok) {
      throw new Error(
        `审计链校验失败（fail-closed，拒绝从可疑审计日志提取审批哈希）: ${verify.errors[0] ?? 'unknown chain error'}`,
      );
    }
    const records = readAuditRecordsRaw(absAudit);
    const hit = [...records]
      .reverse()
      .find(
        (r) =>
          r.event_type === 'defer_review' &&
          r.detail.defer_ticket === ticket &&
          typeof r.tool === 'string' &&
          r.tool.length > 0,
      );
    if (!hit || !hit.tool) {
      throw new Error(`在审计日志中未找到 ticket="${ticket}" 对应的 defer_review 记录`);
    }
    const shaFromAudit =
      typeof hit.detail.payload_sha256 === 'string'
        ? hit.detail.payload_sha256.trim().toLowerCase()
        : typeof hit.detail.payloadSha256 === 'string'
          ? hit.detail.payloadSha256.trim().toLowerCase()
          : '';
    if (!SHA256_HEX_RE.test(shaFromAudit)) {
      throw new Error(`ticket="${ticket}" 记录缺少合法的 64 位 payload_sha256`);
    }
    if (resolvedTool && resolvedTool !== hit.tool) {
      throw new Error(`--tool="${resolvedTool}" 与 ticket 审计记录中的工具 "${hit.tool}" 不一致`);
    }
    if (resolvedSha && resolvedSha !== shaFromAudit) {
      throw new Error(`--sha256 与 ticket 审计记录中的 payload_sha256 不一致`);
    }
    resolvedTool = hit.tool;
    resolvedSha = shaFromAudit;
    frozenArgsPreview =
      typeof hit.detail.frozen_args_preview === 'string' ? hit.detail.frozen_args_preview : null;
  }

  if (!resolvedTool) {
    throw new Error('approve 必须提供 --ticket=<defer-xxx>（配 --audit）或显式提供 --tool=<name> --sha256=<64hex>');
  }
  if (!SHA256_HEX_RE.test(resolvedSha)) {
    throw new Error(`approve 必须绑定合法的 64 位十六进制 SHA-256 载荷哈希，收到: "${resolvedSha}"`);
  }

  const state = readRevocationFile(absRevPath);
  state.validProofs = state.validProofs ?? {};

  const proofId =
    opts.proofId?.trim() ||
    (ticket ? `proof-${ticket}` : `proof-${nowMs}-${randomBytes(3).toString('hex')}`);
  const expiresAt = nowMs + ttlSec * 1000;

  state.validProofs[proofId] = {
    tool: resolvedTool,
    boundPayloadSha256: resolvedSha,
    matchByPayloadHash: true,
    singleUse,
    expiresAt,
    ...(ticket ? { ticket } : {}),
    approvedBy: opts.approvedBy?.trim() || 'local-operator',
    approvedAt: nowMs,
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
  };

  writeRevocationFileAtomic(absRevPath, state);

  return {
    proofId,
    tool: resolvedTool,
    boundPayloadSha256: resolvedSha,
    ticket,
    frozenArgsPreview,
    singleUse,
    matchByPayloadHash: true,
    expiresAt,
    ttlSec,
    revocationsPath: absRevPath,
  };
}

/** 原子化热撤销工具（可选限定参数子串）或多 Agent 委托树祖先路径前缀（可选同步递增路径版本）。 */
export function ctlRevoke(opts: {
  revocationsPath: string;
  tool?: string | null;
  targetContains?: string | null;
  pathPrefix?: string | null;
  bumpVersion?: boolean;
  reason?: string;
  nowMs?: number;
}): {
  revocationsPath: string;
  revokedTool?: RevocationEntry;
  revokedPath?: PathRevocationEntry;
  bumpedVersion?: { pathPrefix: string; version: number };
} {
  const nowMs = opts.nowMs ?? Date.now();
  const absRevPath = resolve(opts.revocationsPath);
  const tool = opts.tool?.trim() || null;
  const targetContains = opts.targetContains?.trim() || undefined;
  const normPath = opts.pathPrefix ? normalizeDelegationPath(opts.pathPrefix) : null;

  if (!tool && !normPath) {
    throw new Error('revoke 必须指定 --tool=<name|*> 或 --path-prefix=<1/2>');
  }

  const state = readRevocationFile(absRevPath);
  let revokedTool: RevocationEntry | undefined;
  let revokedPath: PathRevocationEntry | undefined;
  let bumpedVersion: { pathPrefix: string; version: number } | undefined;

  if (tool) {
    const entry: RevocationEntry = {
      tool,
      ...(targetContains ? { targetContains } : {}),
      revokedAt: nowMs,
      ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
    };
    const existingIdx = state.revocations.findIndex(
      (r) => r.tool === tool && (r.targetContains ?? '') === (targetContains ?? ''),
    );
    if (existingIdx >= 0) {
      state.revocations[existingIdx] = entry;
    } else {
      state.revocations.push(entry);
    }
    revokedTool = entry;
  }

  if (normPath) {
    state.pathRevocations = state.pathRevocations ?? [];
    const entry: PathRevocationEntry = {
      pathPrefix: normPath,
      revokedAt: nowMs,
      ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
    };
    const idx = state.pathRevocations.findIndex((p) => normalizeDelegationPath(p.pathPrefix) === normPath);
    if (idx >= 0) {
      state.pathRevocations[idx] = entry;
    } else {
      state.pathRevocations.push(entry);
    }
    revokedPath = entry;

    if (opts.bumpVersion) {
      state.pathVersions = state.pathVersions ?? {};
      const nextVer = (state.pathVersions[normPath] ?? 1) + 1;
      state.pathVersions[normPath] = nextVer;
      bumpedVersion = { pathPrefix: normPath, version: nextVer };
    }
  }

  writeRevocationFileAtomic(absRevPath, state);
  return { revocationsPath: absRevPath, revokedTool, revokedPath, bumpedVersion };
}

/** 原子化解除热撤销（按工具、委托路径前缀或 --all 全部解除；绝不误删封存单与未知核销记录）。 */
export function ctlUnrevoke(opts: {
  revocationsPath: string;
  tool?: string | null;
  targetContains?: string | null;
  pathPrefix?: string | null;
  all?: boolean;
}): {
  revocationsPath: string;
  removedToolRevocations: number;
  removedPathRevocations: number;
} {
  const absRevPath = resolve(opts.revocationsPath);
  const tool = opts.tool?.trim() || null;
  const targetContains = opts.targetContains?.trim() || null;
  const normPath = opts.pathPrefix ? normalizeDelegationPath(opts.pathPrefix) : null;

  if (!opts.all && !tool && !normPath) {
    throw new Error('unrevoke 必须指定 --tool=<name>、--path-prefix=<1/2> 或 --all');
  }

  const state = readRevocationFile(absRevPath);
  const beforeToolLen = state.revocations.length;
  const beforePathLen = (state.pathRevocations ?? []).length;

  if (opts.all) {
    state.revocations = [];
    state.pathRevocations = [];
  } else {
    if (tool) {
      state.revocations = state.revocations.filter((r) => {
        if (r.tool !== tool) return true;
        if (targetContains !== null) return (r.targetContains ?? '') !== targetContains;
        return false;
      });
    }
    if (normPath) {
      state.pathRevocations = (state.pathRevocations ?? []).filter(
        (p) => normalizeDelegationPath(p.pathPrefix) !== normPath,
      );
    }
  }

  writeRevocationFileAtomic(absRevPath, state);
  return {
    revocationsPath: absRevPath,
    removedToolRevocations: beforeToolLen - state.revocations.length,
    removedPathRevocations: beforePathLen - (state.pathRevocations ?? []).length,
  };
}

/** 原子化递增或显式指定多 Agent 委托树节点的权威版本号。 */
export function ctlBumpPathVersion(opts: {
  revocationsPath: string;
  pathPrefix: string;
  toVersion?: number | null;
}): { revocationsPath: string; pathPrefix: string; previousVersion: number; newVersion: number } {
  const absRevPath = resolve(opts.revocationsPath);
  const normPath = normalizeDelegationPath(opts.pathPrefix);
  if (!normPath) {
    throw new Error(`无效的委托路径前缀: "${opts.pathPrefix}"`);
  }
  const state = readRevocationFile(absRevPath);
  state.pathVersions = state.pathVersions ?? {};
  const prev = state.pathVersions[normPath] ?? 1;
  const next =
    typeof opts.toVersion === 'number' && Number.isFinite(opts.toVersion)
      ? Math.max(1, Math.floor(opts.toVersion))
      : prev + 1;
  state.pathVersions[normPath] = next;
  writeRevocationFileAtomic(absRevPath, state);
  return {
    revocationsPath: absRevPath,
    pathPrefix: normPath,
    previousVersion: prev,
    newVersion: next,
  };
}

/** 原子化封存指定请求（取消先到 / 防止迟到请求落地）。 */
export function ctlSealRequest(opts: {
  revocationsPath: string;
  requestKey?: string | null;
  payloadSha256?: string | null;
  reason?: string;
  nowMs?: number;
}): { revocationsPath: string; requestKey: string | null; payloadSha256: string | null; sealedAt: number } {
  const nowMs = opts.nowMs ?? Date.now();
  const absRevPath = resolve(opts.revocationsPath);
  const requestKey = opts.requestKey?.trim() || null;
  const payloadSha256 = opts.payloadSha256?.trim().toLowerCase() || null;

  if (!requestKey && !payloadSha256) {
    throw new Error('seal 必须提供 --request-key=<key> 或 --sha256=<64hex>');
  }
  if (payloadSha256 && !SHA256_HEX_RE.test(payloadSha256)) {
    throw new Error(`--sha256 必须为 64 位十六进制 SHA-256，收到: "${payloadSha256}"`);
  }

  const state = readRevocationFile(absRevPath);
  state.sealedRequests = state.sealedRequests ?? [];
  const exists = state.sealedRequests.some(
    (s) => (requestKey && s.requestKey === requestKey) || (payloadSha256 && s.payloadSha256 === payloadSha256),
  );
  if (!exists) {
    state.sealedRequests.push({
      ...(requestKey ? { requestKey } : {}),
      ...(payloadSha256 ? { payloadSha256 } : {}),
      sealedAt: nowMs,
      ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
    });
  }
  writeRevocationFileAtomic(absRevPath, state);
  return { revocationsPath: absRevPath, requestKey, payloadSha256, sealedAt: nowMs };
}

/** 原子化登记对 dispatch_unknown / revocation_race_review 的独立回执核查结论。 */
export function ctlResolveUnknown(opts: {
  revocationsPath: string;
  requestKey: string;
  resolution: 'executed' | 'not_executed' | 'compensated';
  resolvedBy?: string;
  note?: string;
  nowMs?: number;
}): { revocationsPath: string; requestKey: string; entry: UnknownResolutionEntry } {
  const nowMs = opts.nowMs ?? Date.now();
  const absRevPath = resolve(opts.revocationsPath);
  const rk = opts.requestKey.trim();
  if (!rk) {
    throw new Error('resolve-unknown 必须提供非空 --request-key=<key>');
  }
  if (
    opts.resolution !== 'executed' &&
    opts.resolution !== 'not_executed' &&
    opts.resolution !== 'compensated'
  ) {
    throw new Error(
      `--resolution 必须是 executed | not_executed | compensated 之一，收到: "${String(opts.resolution)}"`,
    );
  }

  const state = readRevocationFile(absRevPath);
  state.resolvedUnknowns = state.resolvedUnknowns ?? {};
  const entry: UnknownResolutionEntry = {
    resolution: opts.resolution,
    resolvedBy: opts.resolvedBy?.trim() || 'local-operator',
    resolvedAt: nowMs,
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
  };
  state.resolvedUnknowns[rk] = entry;
  writeRevocationFileAtomic(absRevPath, state);
  return { revocationsPath: absRevPath, requestKey: rk, entry };
}

/** 清理已过期或已单次消费完毕的历史证明条目。 */
export function ctlPruneProofs(opts: {
  revocationsPath: string;
  nowMs?: number;
}): { revocationsPath: string; prunedCount: number; remainingCount: number } {
  const nowMs = opts.nowMs ?? Date.now();
  const absRevPath = resolve(opts.revocationsPath);
  const state = readRevocationFile(absRevPath);
  const nextProofs: Record<string, ValidProofEntry> = {};
  let prunedCount = 0;

  for (const [id, entry] of Object.entries(state.validProofs ?? {})) {
    const invalidHashBinding =
      entry?.matchByPayloadHash === true &&
      (typeof entry.boundPayloadSha256 !== 'string' || !SHA256_HEX_RE.test(entry.boundPayloadSha256));
    if (!entry || entry.consumedAt || entry.expiresAt <= nowMs || invalidHashBinding) {
      prunedCount += 1;
    } else {
      nextProofs[id] = entry;
    }
  }
  state.validProofs = nextProofs;
  writeRevocationFileAtomic(absRevPath, state);
  return {
    revocationsPath: absRevPath,
    prunedCount,
    remainingCount: Object.keys(nextProofs).length,
  };
}

/** 将 ctlStatus 结果格式化为易读的终端运维面板文本（附一键复制的审批/核销命令）。 */
export function formatCtlStatusHuman(report: CtlStatusReport): string {
  const lines: string[] = [];
  lines.push(`=== AOF-MCP-GUARD 控制面状态 (${new Date(report.nowMs).toISOString()}) ===`);
  lines.push(`注册表文件: ${report.revocationsPath}`);
  lines.push(
    `生效热撤销: 工具级 ${report.activeToolRevocations.length} 条 | 委托子树 ${report.activePathRevocations.length} 条 | 封存请求 ${report.sealedRequestsCount} 条`,
  );
  lines.push(
    `短期凭证  : 活跃待用 ${report.activeProofs.length} 张 | 已消费/已过期 ${report.consumedOrExpiredProofsCount} 张 | 已核销未知单 ${report.resolvedUnknownsCount} 条`,
  );

  if (report.activeToolRevocations.length > 0) {
    lines.push('\n[生效中的工具热撤销]');
    for (const r of report.activeToolRevocations) {
      const scope = r.targetContains ? ` (targetContains="${r.targetContains}")` : '';
      lines.push(`  - tool=${r.tool}${scope} revokedAt=${r.revokedAt}${r.reason ? ` reason="${r.reason}"` : ''}`);
    }
  }

  if (report.activePathRevocations.length > 0 || Object.keys(report.pathVersions).length > 0) {
    lines.push('\n[多 Agent 委托路径状态]');
    for (const p of report.activePathRevocations) {
      lines.push(`  - REVOKED prefix="${p.pathPrefix}" at=${p.revokedAt}${p.reason ? ` reason="${p.reason}"` : ''}`);
    }
    if (Object.keys(report.pathVersions).length > 0) {
      lines.push(`  - versions=${JSON.stringify(report.pathVersions)}`);
    }
  }

  if (report.activeProofs.length > 0) {
    lines.push('\n[活跃中的短期放行凭证]');
    for (const p of report.activeProofs) {
      const remainSec = Math.max(0, Math.round((p.expiresAt - report.nowMs) / 1000));
      lines.push(
        `  - id=${p.proofId} tool=${p.tool} sha256=${(p.boundPayloadSha256 ?? 'unbound').slice(0, 16)}… singleUse=${String(Boolean(p.singleUse))} ttl=${remainSec}s`,
      );
    }
  }

  if (report.auditSummary) {
    const a = report.auditSummary;
    lines.push(
      `\n[审计链联动] file=${a.auditPath} chain=${a.chainValid ? 'PASS' : 'FAIL'} records=${a.recordCount}`,
    );
    if (!a.chainValid) {
      for (const err of a.errors) lines.push(`  ! 链校验错误: ${err}`);
    }

    if (a.pendingDeferReviews.length > 0) {
      lines.push(`\n[待人工审批的 defer_review 票据 (${a.pendingDeferReviews.length} 项)]`);
      for (const d of a.pendingDeferReviews) {
        lines.push(`  * ticket=${d.ticket} | tool=${d.tool} | seq=${d.seq} | sha256=${d.payloadSha256.slice(0, 16)}…`);
        if (d.frozenArgsPreview) {
          lines.push(`    参数摘要: ${d.frozenArgsPreview}`);
        }
        lines.push(
          `    一键签发: node bin/aof-mcp-guard.mjs ctl approve --revocations="${report.revocationsPath}" --audit="${a.auditPath}" --ticket=${d.ticket}`,
        );
      }
    } else {
      lines.push('  待人工审批票据: 0');
    }

    if (a.approvedReadyDeferReviews.length > 0) {
      lines.push(`\n[已签发凭证、等待 Agent 重试 (${a.approvedReadyDeferReviews.length} 项)]`);
      for (const d of a.approvedReadyDeferReviews) {
        lines.push(`  * ticket=${d.ticket} | tool=${d.tool} | proofId=${d.activeProofId}`);
      }
    }

    if (a.unresolvedUnknowns.length > 0) {
      lines.push(`\n[待核对宿主回执的在途未知/撤销竞态单 (${a.unresolvedUnknowns.length} 项)]`);
      for (const u of a.unresolvedUnknowns) {
        lines.push(`  * state=${u.state} | tool=${u.tool} | requestKey=${u.requestKey}`);
        lines.push(
          `    核销命令: node bin/aof-mcp-guard.mjs ctl resolve-unknown --revocations="${report.revocationsPath}" --request-key="${u.requestKey}" --resolution=not_executed|executed|compensated`,
        );
      }
    } else {
      lines.push('  待核销未知/竞态单: 0');
    }
  }

  return lines.join('\n');
}
