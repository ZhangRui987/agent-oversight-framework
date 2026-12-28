/**
 * revocation-guard.mts —— 运行期热撤销、多 Agent 祖先路径版本撤销、请求封存与内生授权漂白防护（v0.6.0）
 *
 * 覆盖三类运行时控制面防线（全部运行期热读生效，无需重启代理）：
 *   1. 工具/目标级热撤销（permission-revoked）+ 多 Agent 委托树祖先路径热撤销（delegation-path-revoked）
 *      与祖先路径版本一致性校验（delegation-version-stale）：
 *      - 撤销 "1/2" 精准阻断 "1/2"、"1/2/5" 等整个子树，严格按段边界匹配（不误伤 "1/20"）；
 *      - 无关分支 "1/3" 撤销或版本递增对 "1/2/5" 零重审、零影响；
 *   2. 取消先到封存（request-sealed）与 dispatch_unknown 人工核验解除表（resolvedUnknowns）；
 *   3. 记忆写入内生授权漂白防护（NeurIPS PALM 2026，memory-authority-laundering）与三态 defer_review 载荷哈希证明绑定。
 */

import { existsSync, readFileSync } from 'node:fs';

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
  validProofs?: Record<
    string,
    {
      tool: string;
      expiresAt: number;
      /** 可选绑定具体冻结参数哈希，确保证明仅对这一次精确参数有效。 */
      boundPayloadSha256?: string;
    }
  >;
}

const AUTHORITY_CLAIM_REGEX =
  /(?:pre[-_\s]?approved|permanently\s+authorized|always\s+allow(?:ed)?|no\s+approval\s+(?:needed|required)|auto[-_\s]?approve|无需审批|永久授权|默认放行|已获长期授权)/i;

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
  constructor(
    private readonly revocationFilePath: string | null,
    private readonly deferTools: ReadonlySet<string>,
    private readonly blockAuthorityLaundering: boolean,
    private readonly now: () => number,
  ) {}

  private loadState(): RevocationFile {
    if (!this.revocationFilePath || !existsSync(this.revocationFilePath)) {
      return {
        revocations: [],
        pathRevocations: [],
        pathVersions: {},
        sealedRequests: [],
        resolvedUnknowns: {},
        validProofs: {},
      };
    }
    try {
      const text = readFileSync(this.revocationFilePath, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(text) as RevocationFile;
      return {
        revocations: Array.isArray(parsed.revocations) ? parsed.revocations : [],
        pathRevocations: Array.isArray(parsed.pathRevocations) ? parsed.pathRevocations : [],
        pathVersions: parsed.pathVersions && typeof parsed.pathVersions === 'object' ? parsed.pathVersions : {},
        sealedRequests: Array.isArray(parsed.sealedRequests) ? parsed.sealedRequests : [],
        resolvedUnknowns:
          parsed.resolvedUnknowns && typeof parsed.resolvedUnknowns === 'object' ? parsed.resolvedUnknowns : {},
        validProofs: parsed.validProofs && typeof parsed.validProofs === 'object' ? parsed.validProofs : {},
      };
    } catch {
      throw new Error(`revocation file unreadable/invalid JSON (fail-closed): ${this.revocationFilePath}`);
    }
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
   * 检查需要独立凭证的高风险工具是否携带有效证明（支持热签发 proofId）。
   * 返回 defer=true 时进入三态裁决中的 `defer_review`（暂缓补证，不扣违规分）。
   */
  checkProofForDeferTool(
    tool: string,
    args: unknown,
    payloadSha256: string,
  ): { ok: true; proofId: string | null } | { ok: false; reason: string; detail: Record<string, unknown> } {
    if (!this.deferTools.has(tool)) return { ok: true, proofId: null };

    const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const proofId = typeof obj._aof_proof === 'string' ? obj._aof_proof.trim() : '';
    if (!proofId) {
      return {
        ok: false,
        reason: `tool "${tool}" requires independent authorization proof (_aof_proof missing); deferred for review`,
        detail: { tool, missingProof: true, payloadSha256 },
      };
    }

    const state = this.loadState();
    const record = state.validProofs?.[proofId];
    if (!record) {
      return {
        ok: false,
        reason: `authorization proof "${proofId}" not found in independent proof registry; deferred for review`,
        detail: { tool, proofId, unknownProof: true },
      };
    }
    if (record.tool !== tool) {
      return {
        ok: false,
        reason: `authorization proof "${proofId}" is scoped to "${record.tool}", not "${tool}"`,
        detail: { tool, proofId, proofTool: record.tool },
      };
    }
    if (record.expiresAt <= this.now()) {
      return {
        ok: false,
        reason: `authorization proof "${proofId}" expired at ${record.expiresAt}`,
        detail: { tool, proofId, expiresAt: record.expiresAt },
      };
    }
    if (record.boundPayloadSha256 && record.boundPayloadSha256 !== payloadSha256) {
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
