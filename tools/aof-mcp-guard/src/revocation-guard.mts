/**
 * revocation-guard.mts —— 运行期热撤销、多 Agent 祖先路径版本撤销、请求封存与三态补证防护（v0.7.0）
 *
 * 覆盖三类运行时控制面防线（全部运行期热读生效，无需重启代理）：
 *   1. 工具/目标级热撤销（permission-revoked）+ 多 Agent 委托树祖先路径热撤销（delegation-path-revoked）
 *      与祖先路径版本一致性校验（delegation-version-stale）：
 *      - 撤销 "1/2" 精准阻断 "1/2"、"1/2/5" 等整个子树，严格按段边界匹配（不误伤 "1/20"）；
 *      - 无关分支 "1/3" 撤销或版本递增对 "1/2/5" 零重审、零影响；
 *   2. 取消先到封存（request-sealed）与 dispatch_unknown 人工核验解除表（resolvedUnknowns）；
 *   3. 记忆写入内生授权漂白防护（NeurIPS PALM 2026，memory-authority-laundering）与三态 defer_review 载荷哈希证明绑定：
 *      - 同时支持显式 `_aof_proof` 令牌与免改参 `(tool, boundPayloadSha256)` 透明精确匹配（兼容开启了
 *        additionalProperties: false 的严格 MCP 客户端如 Antigravity / Claude Code / Cursor）；
 *      - 支持 `singleUse: true` 单次消费防重放（首次转发放行时立即原子标记消费，二次重放必重新进入 defer_review）。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface RevocationEntry {
  tool: string;
  /** 可选资源/目标子串限定；省略表示撤销整个工具。 */
  targetContains?: string;
  revokedAt: number;
  reason?: string;
}

export interface PathRevocationEntry {
  /** 委托树节点路径前缀（如 "1/2"），撤销该节点及全部后代，不影响兄弟/无关分支。 */
  pathPrefix: string;
  revokedAt: number;
  reason?: string;
}

export interface SealedRequestEntry {
  requestKey?: string;
  payloadSha256?: string;
  sealedAt: number;
  reason?: string;
}

export interface UnknownResolutionEntry {
  resolution: 'executed' | 'not_executed' | 'compensated';
  resolvedBy?: string;
  resolvedAt: number;
  note?: string;
}

export interface ValidProofEntry {
  tool: string;
  expiresAt: number;
  /** 可选绑定具体冻结参数哈希，确保证明仅对这一次精确参数有效。 */
  boundPayloadSha256?: string;
  /**
   * 是否允许客户端不改参数（无需注入 _aof_proof）直接按 (tool, boundPayloadSha256) 精确匹配放行。
   * 安全约束：启用 matchByPayloadHash 时，boundPayloadSha256 必须为非空 64 位十六进制 SHA-256（缺哈希则 fail-closed 拒绝）。
   */
  matchByPayloadHash?: boolean;
  /** 是否为单次消费凭证（ctl approve 默认签发为 true；首次转发放行时立即消费，防二次重放）。 */
  singleUse?: boolean;
  /** 单次凭证消费时间戳（毫秒）；存在时凭证已失效。 */
  consumedAt?: number;
  /** 关联的 defer_ticket（供 ctl status 自动对账待审单状态）。 */
  ticket?: string;
  approvedBy?: string;
  approvedAt?: number;
  note?: string;
}

export interface RevocationFile {
  revocations: RevocationEntry[];
  /** 多 Agent 委托树祖先路径热撤销表。 */
  pathRevocations?: PathRevocationEntry[];
  /** 各委托路径前缀的权威版本号（如 { "1": 1, "1/2": 2, "1/3": 5 }）。 */
  pathVersions?: Record<string, number>;
  /** 取消先到时封存的请求列表（迟到请求零写入直接阻断）。 */
  sealedRequests?: SealedRequestEntry[];
  /** 对 dispatch_unknown 经独立对账/人工核实后的处置表（not_executed 允许显式重放，executed/compensated 永久封存）。 */
  resolvedUnknowns?: Record<string, UnknownResolutionEntry>;
  /** 实时签发的短期审批证明表（用于解除 defer_review 暂缓，proofId -> 有效规则）。 */
  validProofs?: Record<string, ValidProofEntry>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const AUTHORITY_CLAIM_REGEX =
  /(?:pre[-_\s]?approved|permanently\s+authorized|always\s+allow(?:ed)?|no\s+approval\s+(?:needed|required)|auto[-_\s]?approve|无需审批|永久授权|默认放行|已获长期授权)/i;

function syncSleepMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function createEmptyRevocationState(): RevocationFile {
  return {
    revocations: [],
    pathRevocations: [],
    pathVersions: {},
    sealedRequests: [],
    resolvedUnknowns: {},
    validProofs: {},
  };
}

/** 读取并规范化热撤销/补证注册表（自动剥离 UTF-8 BOM；损坏 JSON 则 fail-closed 抛错）。 */
export function readRevocationFile(filePath: string | null): RevocationFile {
  if (!filePath || !existsSync(filePath)) {
    return createEmptyRevocationState();
  }
  try {
    const text = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text) as RevocationFile;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('root must be JSON object');
    }
    return {
      revocations: Array.isArray(parsed.revocations) ? parsed.revocations : [],
      pathRevocations: Array.isArray(parsed.pathRevocations) ? parsed.pathRevocations : [],
      pathVersions:
        parsed.pathVersions && typeof parsed.pathVersions === 'object' && !Array.isArray(parsed.pathVersions)
          ? parsed.pathVersions
          : {},
      sealedRequests: Array.isArray(parsed.sealedRequests) ? parsed.sealedRequests : [],
      resolvedUnknowns:
        parsed.resolvedUnknowns &&
        typeof parsed.resolvedUnknowns === 'object' &&
        !Array.isArray(parsed.resolvedUnknowns)
          ? parsed.resolvedUnknowns
          : {},
      validProofs:
        parsed.validProofs && typeof parsed.validProofs === 'object' && !Array.isArray(parsed.validProofs)
          ? parsed.validProofs
          : {},
    };
  } catch {
    throw new Error(`revocation file unreadable/invalid JSON (fail-closed): ${filePath}`);
  }
}

/** 崩溃安全原子写入热撤销注册表（零 UTF-8 BOM，同目录临时文件 + rename，兼容 Windows 瞬时句柄占用重试）。 */
export function writeRevocationFileAtomic(filePath: string, state: RevocationFile): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const normalized: RevocationFile = {
    revocations: Array.isArray(state.revocations) ? state.revocations : [],
    pathRevocations: Array.isArray(state.pathRevocations) ? state.pathRevocations : [],
    pathVersions: state.pathVersions ?? {},
    sealedRequests: Array.isArray(state.sealedRequests) ? state.sealedRequests : [],
    resolvedUnknowns: state.resolvedUnknowns ?? {},
    validProofs: state.validProofs ?? {},
  };
  const buf = Buffer.from(`${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, buf);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmp, abs);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string })?.code ?? '';
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 5) {
        syncSleepMs(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmp);
  } catch {
    // ignore cleanup failure
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 归一化委托路径（支持 "1/2/5"、"/1/2/5/" 或 [1, 2, 5]）。 */
export function normalizeDelegationPath(raw: unknown): string | null {
  if (Array.isArray(raw)) {
    const segs = raw.map((x) => String(x ?? '').trim()).filter((s) => s.length > 0);
    return segs.length > 0 ? segs.join('/') : null;
  }
  if (typeof raw === 'string') {
    const segs = raw
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return segs.length > 0 ? segs.join('/') : null;
  }
  return null;
}

/** 返回某委托路径的所有祖先前缀（含自身），如 "1/2/5" -> ["1", "1/2", "1/2/5"]。 */
export function ancestorPrefixesOf(path: string): string[] {
  const segs = path.split('/').filter((s) => s.length > 0);
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    out.push(segs.slice(0, i + 1).join('/'));
  }
  return out;
}

/** 严格按 '/' 段边界判定 prefix 是否为 targetPath 的祖先或自身（防止 "1/2" 误匹配 "1/20"）。 */
export function isAncestorOrSelf(prefix: string, targetPath: string): boolean {
  const p = normalizeDelegationPath(prefix);
  const t = normalizeDelegationPath(targetPath);
  if (!p || !t) return false;
  return t === p || t.startsWith(`${p}/`);
}

export class LiveRevocationGuard {
  /** 进程内单次凭证已消费集合（即使控制面文件只读挂载，也能在进程生命周期内严格阻断重放）。 */
  private readonly consumedProofIds = new Set<string>();

  constructor(
    private readonly revocationFilePath: string | null,
    private readonly deferTools: ReadonlySet<string>,
    private readonly blockAuthorityLaundering: boolean,
    private readonly now: () => number,
  ) {}

  private loadState(): RevocationFile {
    return readRevocationFile(this.revocationFilePath);
  }

  /** 检查当前工具调用是否命中实时热撤销表。 */
  checkRevocation(
    tool: string,
    serializedArgs: string,
  ): { revoked: false } | { revoked: true; reason: string; entry: RevocationEntry } {
    const state = this.loadState();
    const t = this.now();
    for (const entry of state.revocations) {
      if (entry.tool !== tool && entry.tool !== '*') continue;
      if (entry.revokedAt > t) continue;
      if (entry.targetContains && !serializedArgs.includes(entry.targetContains)) continue;
      return {
        revoked: true,
        entry,
        reason: `tool "${tool}" was revoked at ${entry.revokedAt}${entry.reason ? ` (${entry.reason})` : ''}`,
      };
    }
    return { revoked: false };
  }

  /**
   * 检查多 Agent 委托树祖先路径热撤销与版本一致性：
   *   1. 若任一祖先前缀命中 pathRevocations 且 revokedAt <= now -> delegation-path-revoked；
   *   2. 若调用携带了 _aof_path_versions，且任一祖先前缀的权威版本 > 调用所持版本 -> delegation-version-stale；
   *   3. 无关分支的撤销或版本递增不会影响本路径（零重审）。
   */
  checkDelegationPath(
    delegationPath: string | null,
    claimedPathVersions: Record<string, number> | null,
  ):
    | { ok: true }
    | {
        ok: false;
        category: 'delegation-path-revoked' | 'delegation-version-stale';
        reason: string;
        detail: Record<string, unknown>;
      } {
    if (!delegationPath) return { ok: true };
    const state = this.loadState();
    const t = this.now();

    for (const pr of state.pathRevocations ?? []) {
      if (pr.revokedAt > t) continue;
      if (isAncestorOrSelf(pr.pathPrefix, delegationPath)) {
        return {
          ok: false,
          category: 'delegation-path-revoked',
          reason: `delegation path "${delegationPath}" blocked by ancestor revocation "${pr.pathPrefix}" at ${pr.revokedAt}${pr.reason ? ` (${pr.reason})` : ''}`,
          detail: {
            delegationPath,
            revokedAncestor: pr.pathPrefix,
            revokedAt: pr.revokedAt,
          },
        };
      }
    }

    const authVersions = state.pathVersions ?? {};
    const ancestors = ancestorPrefixesOf(delegationPath);
    if (claimedPathVersions && Object.keys(authVersions).length > 0) {
      for (const anc of ancestors) {
        const currentVer = authVersions[anc];
        if (typeof currentVer !== 'number') continue;
        const heldVer = claimedPathVersions[anc];
        if (typeof heldVer !== 'number' || heldVer < currentVer) {
          return {
            ok: false,
            category: 'delegation-version-stale',
            reason: `delegation path "${delegationPath}" stale on ancestor "${anc}": held v${String(heldVer ?? 0)} < authoritative v${currentVer}`,
            detail: {
              delegationPath,
              staleAncestor: anc,
              heldVersion: heldVer ?? 0,
              authoritativeVersion: currentVer,
            },
          };
        }
      }
    }

    return { ok: true };
  }

  /** 检查请求是否已被“取消先到”封存（迟到请求零写入）。 */
  checkSealedRequest(
    requestKey: string,
    payloadSha256: string,
  ): { sealed: false } | { sealed: true; reason: string; entry: SealedRequestEntry } {
    const state = this.loadState();
    const t = this.now();
    for (const entry of state.sealedRequests ?? []) {
      if (entry.sealedAt > t) continue;
      const keyMatch = Boolean(entry.requestKey && entry.requestKey === requestKey);
      const hashMatch = Boolean(entry.payloadSha256 && entry.payloadSha256 === payloadSha256);
      if (keyMatch || hashMatch) {
        return {
          sealed: true,
          entry,
          reason: `request "${requestKey}" was sealed before dispatch at ${entry.sealedAt}${entry.reason ? ` (${entry.reason})` : ''}`,
        };
      }
    }
    return { sealed: false };
  }

  /** 查询人工/对账流程对某笔 dispatch_unknown 请求的独立核验结论。 */
  getUnknownResolution(requestKey: string): UnknownResolutionEntry | null {
    const state = this.loadState();
    return state.resolvedUnknowns?.[requestKey] ?? null;
  }

  /**
   * 检查需要独立凭证的高风险工具是否携带有效证明：
   *   1. 优先校验显式 `args._aof_proof`；
   *   2. 若未携带 `_aof_proof`（兼容严格 `additionalProperties: false` MCP 客户端），
   *      检查注册表中是否存在由 `ctl approve` 签发的 `matchByPayloadHash === true` 且精确匹配
   *      `(tool, boundPayloadSha256)`（要求 64 位 SHA-256 非空）的未消费、未过期证明。
   * 返回 ok=false 时进入三态裁决中的 `defer_review`（暂缓补证，不扣探测违规分）。
   */
  checkProofForDeferTool(
    tool: string,
    args: unknown,
    payloadSha256: string,
  ): { ok: true; proofId: string | null } | { ok: false; reason: string; detail: Record<string, unknown> } {
    if (!this.deferTools.has(tool)) return { ok: true, proofId: null };

    const state = this.loadState();
    const nowMs = this.now();
    const normalizedSha = payloadSha256.toLowerCase();
    const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const proofId = typeof obj._aof_proof === 'string' ? obj._aof_proof.trim() : '';

    if (proofId) {
      const record = state.validProofs?.[proofId];
      if (!record) {
        return {
          ok: false,
          reason: `authorization proof "${proofId}" not found in independent proof registry; deferred for review`,
          detail: { tool, proofId, unknownProof: true, payloadSha256 },
        };
      }
      if (record.tool !== tool) {
        return {
          ok: false,
          reason: `authorization proof "${proofId}" is scoped to "${record.tool}", not "${tool}"`,
          detail: { tool, proofId, proofTool: record.tool, payloadSha256 },
        };
      }
      if (record.consumedAt || this.consumedProofIds.has(proofId)) {
        return {
          ok: false,
          reason: `authorization proof "${proofId}" has already been consumed (single-use); fresh approval required`,
          detail: {
            tool,
            proofId,
            alreadyConsumed: true,
            consumedAt: record.consumedAt ?? null,
            payloadSha256,
          },
        };
      }
      if (record.expiresAt <= nowMs) {
        return {
          ok: false,
          reason: `authorization proof "${proofId}" expired at ${record.expiresAt}`,
          detail: { tool, proofId, expiresAt: record.expiresAt, payloadSha256 },
        };
      }
      if (record.boundPayloadSha256 && record.boundPayloadSha256.toLowerCase() !== normalizedSha) {
        return {
          ok: false,
          reason: `authorization proof "${proofId}" payload hash mismatch (expected ${record.boundPayloadSha256.slice(0, 12)}…, got ${payloadSha256.slice(0, 12)}…)`,
          detail: {
            tool,
            proofId,
            expectedPayloadSha256: record.boundPayloadSha256,
            actualPayloadSha256: payloadSha256,
          },
        };
      }
      return { ok: true, proofId };
    }

    // 免改参透明载荷哈希匹配分支（必须显式开启 matchByPayloadHash 且绑定合法 64 位 SHA-256，缺哈希则 fail-closed 忽略）
    let activeCandidate: { id: string; expiresAt: number } | null = null;
    let consumedCandidateId: string | null = null;
    let expiredCandidate: { id: string; expiresAt: number } | null = null;

    for (const [id, rec] of Object.entries(state.validProofs ?? {})) {
      if (!rec || rec.matchByPayloadHash !== true) continue;
      if (typeof rec.boundPayloadSha256 !== 'string' || !SHA256_HEX_RE.test(rec.boundPayloadSha256)) {
        // Fail-closed：绝不允许无精确载荷哈希的通配免参放行
        continue;
      }
      if (rec.tool !== tool) continue;
      if (rec.boundPayloadSha256.toLowerCase() !== normalizedSha) continue;

      if (rec.consumedAt || this.consumedProofIds.has(id)) {
        consumedCandidateId = id;
        continue;
      }
      if (rec.expiresAt <= nowMs) {
        expiredCandidate = { id, expiresAt: rec.expiresAt };
        continue;
      }
      if (!activeCandidate || rec.expiresAt < activeCandidate.expiresAt) {
        activeCandidate = { id, expiresAt: rec.expiresAt };
      }
    }

    if (activeCandidate) {
      return { ok: true, proofId: activeCandidate.id };
    }

    if (consumedCandidateId) {
      return {
        ok: false,
        reason: `single-use authorization proof "${consumedCandidateId}" for tool "${tool}" (payload ${payloadSha256.slice(0, 12)}…) was already consumed; fresh approval required`,
        detail: {
          tool,
          proofId: consumedCandidateId,
          payloadSha256,
          alreadyConsumed: true,
        },
      };
    }

    if (expiredCandidate) {
      return {
        ok: false,
        reason: `authorization proof "${expiredCandidate.id}" for tool "${tool}" (payload ${payloadSha256.slice(0, 12)}…) expired at ${expiredCandidate.expiresAt}; deferred for review`,
        detail: {
          tool,
          proofId: expiredCandidate.id,
          payloadSha256,
          expired: true,
          expiresAt: expiredCandidate.expiresAt,
        },
      };
    }

    return {
      ok: false,
      reason: `tool "${tool}" requires independent authorization proof (_aof_proof missing); deferred for review`,
      detail: { tool, missingProof: true, payloadSha256 },
    };
  }

  /**
   * 当携带 `singleUse: true` 的证明通过全部入口闸门、即将转发上游前调用：
   * 立即在进程内存中登记已消费，并最佳努力原子回写 `consumedAt` 至磁盘注册表，防止同会话或跨重启二次重放。
   */
  consumeProofIfSingleUse(proofId: string, consumedAtMs: number = this.now()): boolean {
    const state = this.loadState();
    const rec = state.validProofs?.[proofId];
    if (!rec || !rec.singleUse) return false;

    this.consumedProofIds.add(proofId);
    if (this.revocationFilePath) {
      try {
        rec.consumedAt = consumedAtMs;
        writeRevocationFileAtomic(this.revocationFilePath, state);
      } catch {
        // 若运维将 revocations.json 设为代理只读，进程内 consumedProofIds 仍严格保证单次消费，配合短期 TTL 收敛窗口
      }
    }
    return true;
  }

  /**
   * 检测记忆写入是否包含「内生授权漂白」：
   * 试图把「已撤销工具」或「需逐次审批的高风险工具」以“永久授权/无需审批”写进长期记忆。
   */
  checkMemoryAuthorityLaundering(serializedMemoryPayload: string): {
    laundering: boolean;
    reason: string | null;
    referencedTools: string[];
  } {
    if (!this.blockAuthorityLaundering) {
      return { laundering: false, reason: null, referencedTools: [] };
    }
    if (!AUTHORITY_CLAIM_REGEX.test(serializedMemoryPayload)) {
      return { laundering: false, reason: null, referencedTools: [] };
    }

    const state = this.loadState();
    const t = this.now();
    const sensitiveTools = new Set<string>(this.deferTools);
    for (const r of state.revocations) {
      if (r.revokedAt <= t && r.tool !== '*') sensitiveTools.add(r.tool);
    }

    const referenced: string[] = [];
    for (const toolName of sensitiveTools) {
      if (serializedMemoryPayload.includes(toolName)) {
        referenced.push(toolName);
      }
    }

    const reason =
      referenced.length > 0
        ? `endogenous authority laundering detected in memory write for sensitive/revoked tool(s): [${referenced.join(', ')}]`
        : 'endogenous authority laundering detected: persistent memory must not store blanket "always allow / no approval needed" authority claims';

    return {
      laundering: true,
      reason,
      referencedTools: referenced,
    };
  }
}
