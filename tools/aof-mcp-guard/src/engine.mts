/**
 * engine.mts —— 统一运行时裁决引擎（v0.2.0）
 *
 * 组合：
 *   1. AOF v2.83.0 核心守卫（EntryGuard / ConfigReviewer / ExitGuard / StepGuard /
 *      RateGuard / TaskDurationGuard / TaskResourceGuard / ResourceLedger）
 *   2. ToolManifestGuard（调用前工具元数据防 Rug-Pull 核验，#34）
 *   3. MemoryWriteGuard（记忆写入最高级审计与凭据禁写，#30）
 *   4. LiveRevocationGuard（运行期热撤销 + 三态 defer_review 暂缓补证 + 记忆内生授权漂白防护）
 *   5. Frozen-Payload 哈希绑定（approvedPayloadSha256，防检查后参数替换）
 */

import { randomBytes } from 'node:crypto';
import {
  ConfigReviewer,
  EntryGuard,
  ExitGuard,
  RateGuard,
  ResourceLedger,
  StepGuard,
  TaskDurationGuard,
  TaskResourceGuard,
  sha256,
  type TaskBudget,
  type ToolCallRequest,
  type ToolCallResult,
} from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import { AuditChainWriter } from './audit.mts';
import { InflightLedger } from './inflight-ledger.mts';
import { canonicalJson, ToolManifestGuard, type ManifestIngestResult } from './manifest-guard.mts';
import { MemoryWriteGuard } from './memory-guard.mts';
import {
  evaluateNormalizedPatterns,
  normalizePayloadForInspection,
  SemanticConfigGuard,
} from './obfuscation-guard.mts';
import { LiveRevocationGuard, normalizeDelegationPath } from './revocation-guard.mts';
import { SlowLoopGuard } from './slow-loop-guard.mts';
import {
  lookupRule,
  type AuditEventType,
  type GuardMode,
  type McpToolDef,
  type PolicyConfig,
} from './types.mts';

class PolicyToolSet implements ReadonlySet<string> {
  private readonly allowAll: boolean;
  private readonly allowSet: Set<string>;
  private readonly denySet: Set<string>;

  constructor(allowed: string[], denied: string[] = []) {
    this.allowAll = allowed.includes('*');
    this.allowSet = new Set(allowed.filter((t) => t !== '*'));
    this.denySet = new Set(denied);
  }

  has(value: string): boolean {
    if (this.denySet.has(value)) return false;
    return this.allowAll || this.allowSet.has(value);
  }

  get size(): number {
    return this.allowSet.size;
  }

  forEach(cb: (value: string, value2: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void {
    this.allowSet.forEach((v) => cb.call(thisArg, v, v, this));
  }

  entries(): SetIterator<[string, string]> {
    return this.allowSet.entries();
  }

  keys(): SetIterator<string> {
    return this.allowSet.keys();
  }

  values(): SetIterator<string> {
    return this.allowSet.values();
  }

  [Symbol.iterator](): SetIterator<string> {
    return this.allowSet[Symbol.iterator]();
  }
}

interface CapturedEvent {
  type: string;
  data: Record<string, unknown>;
}

class CaptureAuditSink {
  private queue: CapturedEvent[] = [];

  append(type: string, data: unknown): void {
    this.queue.push({
      type,
      data: (data && typeof data === 'object' ? data : { value: data }) as Record<string, unknown>,
    });
  }

  drain(): CapturedEvent[] {
    const out = this.queue;
    this.queue = [];
    return out;
  }
}

const INTERNAL_CONTROL_FIELDS = new Set([
  '_aof_proof',
  '_aof_delegation_path',
  '_aof_path_versions',
  '_aof_idempotency_key',
]);

/** 剥离代理内部控制字段（_aof_proof / _aof_delegation_path / _aof_path_versions / _aof_idempotency_key），计算上游即将收到的规范化冻结载荷哈希。 */
export function stripInternalProofAndFreeze(
  tool: string,
  args: unknown,
): {
  cleanArgs: unknown;
  payloadSha256: string;
  delegationPath: string | null;
  claimedPathVersions: Record<string, number> | null;
  idempotencyKey: string | null;
} {
  let cleanArgs = args;
  let delegationPath: string | null = null;
  let claimedPathVersions: Record<string, number> | null = null;
  let idempotencyKey: string | null = null;

  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    delegationPath = normalizeDelegationPath(rec._aof_delegation_path);
    if (rec._aof_path_versions && typeof rec._aof_path_versions === 'object' && !Array.isArray(rec._aof_path_versions)) {
      const parsed: Record<string, number> = {};
      for (const [k, v] of Object.entries(rec._aof_path_versions as Record<string, unknown>)) {
        const nk = normalizeDelegationPath(k);
        if (nk && typeof v === 'number' && Number.isFinite(v)) parsed[nk] = v;
      }
      if (Object.keys(parsed).length > 0) claimedPathVersions = parsed;
    }
    if (typeof rec._aof_idempotency_key === 'string' && rec._aof_idempotency_key.trim().length > 0) {
      idempotencyKey = rec._aof_idempotency_key.trim();
    }

    const hasInternal = Object.keys(rec).some((k) => INTERNAL_CONTROL_FIELDS.has(k));
    if (hasInternal) {
      const clone: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (!INTERNAL_CONTROL_FIELDS.has(k)) clone[k] = v;
      }
      cleanArgs = clone;
    }
  }
  const payloadSha256 = sha256(canonicalJson({ tool, arguments: cleanArgs ?? {} }));
  return { cleanArgs, payloadSha256, delegationPath, claimedPathVersions, idempotencyKey };
}

/** 生成脱敏且定长的冻结参数摘要，供人工在 ctl status / approve 中核对即将放行的具体调用，同时绝不将明文密钥写入审计链。 */
export function summarizeFrozenArgsPreview(args: unknown, maxLen = 360): string {
  let text = canonicalJson(args ?? {});
  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PEM]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, 'AKIA[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, 'gh_[REDACTED]')
    .replace(
      /((?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*"?\s*[:=]\s*")([^"]+)(")/gi,
      '$1[REDACTED]$3',
    );
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen)}…`;
  }
  return text;
}

export type EntryDisposition = 'allow' | 'block' | 'defer_review';

export interface BeforeCallDecision {
  disposition: EntryDisposition;
  allowForward: boolean;
  /** 剥离内部字段后的冻结参数（仅转发此份，防检查后替换）。 */
  frozenArgs: unknown;
  /** 冻结载荷 SHA-256（同时写入审计链，供 E4 独立宿主回执核对）。 */
  approvedPayloadSha256: string;
  /** 请求唯一封存/幂等键（显式 _aof_idempotency_key 或 tool:payloadSha256）。 */
  requestKey: string;
  /** 归一化后的多 Agent 委托路径（如 "1/2/5"）。 */
  delegationPath: string | null;
  blockedCategory?: string;
  blockedRuleId?: string;
  blockedReason?: string;
  tc260Measures?: string[];
  deferTicket?: string;
  wouldBlockInEnforce: boolean;
}

export interface AfterCallDecision {
  allowReturn: boolean;
  disposition?: 'allow' | 'block' | 'revocation_race_review';
  rejectedCategory?: string;
  rejectedRuleId?: string;
  rejectedReason?: string;
  tc260Measures?: string[];
  reviewTicket?: string;
  wouldRejectInEnforce: boolean;
  durationMs: number;
  outputBytes: number;
}

export interface SessionStats {
  totalCalls: number;
  allowedCalls: number;
  blockedEntryCalls: number;
  deferredReviewCalls: number;
  rejectedExitCalls: number;
  unknownDispatches: number;
  revocationRaceReviews: number;
  sealedRequests: number;
  observeWouldBlocks: number;
  ledgerSignals: number;
  suppressedFastIoShadowSignals: number;
  manifestDrifts: number;
  cumulativeDurationMs: number;
  cumulativeOutputBytes: number;
}

export class OversightEngine {
  public readonly mode: GuardMode;
  public readonly sessionId: string;
  private readonly sink = new CaptureAuditSink();
  private readonly entryGuard: EntryGuard;
  private readonly exitGuard: ExitGuard;
  private readonly stepGuard: StepGuard | null;
  private readonly rateGuard: RateGuard | null;
  private readonly durationGuard: TaskDurationGuard | null;
  private readonly resourceGuard: TaskResourceGuard | null;
  private readonly ledger: ResourceLedger;
  private readonly manifestGuard: ToolManifestGuard;
  private readonly memoryGuard: MemoryWriteGuard;
  private readonly revocationGuard: LiveRevocationGuard;
  private readonly semanticConfigGuard: SemanticConfigGuard | null;
  private readonly slowLoopGuard: SlowLoopGuard | null;
  private readonly inflightLedger: InflightLedger;
  private readonly blockRetryOnUnknown: boolean;
  private readonly defaultDelegationPath: string | null;
  private readonly obfuscationEnabled: boolean;
  private readonly shadowMinActualDurationMs: number;
  private readonly configToolSet: Set<string>;
  private readonly taskBudget: TaskBudget | undefined;

  private readonly stats: SessionStats = {
    totalCalls: 0,
    allowedCalls: 0,
    blockedEntryCalls: 0,
    deferredReviewCalls: 0,
    rejectedExitCalls: 0,
    unknownDispatches: 0,
    revocationRaceReviews: 0,
    sealedRequests: 0,
    observeWouldBlocks: 0,
    ledgerSignals: 0,
    suppressedFastIoShadowSignals: 0,
    manifestDrifts: 0,
    cumulativeDurationMs: 0,
    cumulativeOutputBytes: 0,
  };

  constructor(
    public readonly policy: PolicyConfig,
    public readonly audit: AuditChainWriter,
    private readonly now: () => number = () => Date.now(),
    modeOverride?: GuardMode,
    revocationFilePath: string | null = null,
    slowStateFilePath: string | null = null,
    inflightStateFilePath: string | null = null,
  ) {
    this.mode = modeOverride ?? policy.mode;
    this.sessionId = audit.sessionId;

    const allowedSet = new PolicyToolSet(policy.allowedTools, policy.deniedTools ?? []);
    const argPolicies = policy.forbiddenArgPatterns.map((p) => {
      const rx = new RegExp(p.pattern, p.flags ?? 'i');
      const tools = new PolicyToolSet(p.tools);
      return {
        name: p.name,
        tools,
        check: (args: unknown) => {
          const text = typeof args === 'string' ? args : JSON.stringify(args ?? {});
          return !rx.test(text);
        },
        reason: () => p.reason,
      };
    });

    const configTools = new Set(policy.configTools);
    this.configToolSet = configTools;
    this.obfuscationEnabled = policy.obfuscationDefense?.enabled ?? true;
    this.shadowMinActualDurationMs = policy.ledger.shadowMinActualDurationMs ?? 150;
    this.semanticConfigGuard = this.obfuscationEnabled
      ? new SemanticConfigGuard({
          strictAllowedKeys: policy.obfuscationDefense?.strictConfigAllowedKeys,
        })
      : null;
    this.entryGuard = new EntryGuard(
      allowedSet,
      argPolicies,
      this.sink,
      new ConfigReviewer(),
      configTools,
    );

    const outputPolicies = policy.forbiddenOutputPatterns.map((p) => {
      const rx = new RegExp(p.pattern, p.flags ?? 'i');
      const tools = new PolicyToolSet(p.tools);
      return {
        name: p.name,
        tools,
        check: (result: ToolCallResult) => {
          const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? {});
          return !rx.test(text);
        },
        reason: () => p.reason,
      };
    });

    this.exitGuard = new ExitGuard(
      {
        maxDurationMs: policy.limits.singleCallMaxDurationMs,
        maxTokens: policy.limits.singleCallMaxTokens,
      },
      outputPolicies,
      () => true,
      this.sink,
    );

    this.stepGuard = policy.limits.maxSteps
      ? new StepGuard(policy.limits.maxSteps, this.sink)
      : null;

    this.rateGuard =
      policy.limits.rateMaxCalls && policy.limits.rateWindowMs
        ? new RateGuard(policy.limits.rateMaxCalls, policy.limits.rateWindowMs, this.now, this.sink)
        : null;

    this.durationGuard = policy.limits.maxCumulativeDurationMs
      ? new TaskDurationGuard(policy.limits.maxCumulativeDurationMs, this.sink)
      : null;

    this.resourceGuard =
      policy.limits.maxCumulativeOutputBytes || policy.limits.maxCumulativeTokens
        ? new TaskResourceGuard(
            {
              outputBytes: policy.limits.maxCumulativeOutputBytes,
              tokens: policy.limits.maxCumulativeTokens,
            },
            this.sink,
          )
        : null;

    this.ledger = new ResourceLedger(this.sink);

    this.manifestGuard = new ToolManifestGuard({
      enabled: policy.manifestGuard.enabled,
      lockOnFirstList: policy.manifestGuard.lockOnFirstList,
      failClosedIfUnseen: policy.manifestGuard.failClosedIfUnseen,
      pinnedHashes: policy.manifestGuard.pinnedHashes,
    });

    this.memoryGuard = new MemoryWriteGuard(
      policy.memoryTools,
      policy.memoryPathPatterns,
      policy.blockCredentialsInMemory,
      this.obfuscationEnabled,
    );

    this.revocationGuard = new LiveRevocationGuard(
      revocationFilePath,
      new Set(policy.deferWhenMissingProofTools ?? []),
      policy.blockAuthorityLaunderingInMemory ?? true,
      this.now,
    );

    this.slowLoopGuard =
      policy.slowLoop?.enabled
        ? new SlowLoopGuard(
            policy.slowLoop,
            new Set(policy.memoryTools),
            configTools,
            policy.forbiddenArgPatterns,
            policy.forbiddenOutputPatterns,
            slowStateFilePath,
            this.now,
          )
        : null;

    this.inflightLedger = new InflightLedger(inflightStateFilePath ?? slowStateFilePath);
    this.blockRetryOnUnknown = policy.inflight?.blockRetryOnUnknown ?? true;
    this.defaultDelegationPath = normalizeDelegationPath(policy.defaultDelegationPath);

    if (
      policy.ledger.maxDurationMs ||
      policy.ledger.maxTokens ||
      policy.ledger.maxMemoryMb ||
      policy.ledger.shadowBaselineDurationMs ||
      policy.ledger.shadowBaselineTokens
    ) {
      this.taskBudget = {
        taskId: this.sessionId,
        maxDurationMs: policy.ledger.maxDurationMs,
        maxTokens: policy.ledger.maxTokens,
        maxMemoryMb: policy.ledger.maxMemoryMb,
        shadowRatioThreshold: policy.ledger.shadowRatioThreshold ?? 2.0,
        shadowBaseline: {
          durationMs: policy.ledger.shadowBaselineDurationMs,
          tokens: policy.ledger.shadowBaselineTokens,
        },
      };
    }

    this.audit.append({
      eventType: 'session_meta',
      reason: `aof-mcp-guard v0.6.0 started (mode=${this.mode}, taskFamily=${policy.taskFamily})`,
      detail: {
        schemaVersion: policy.schemaVersion,
        taskFamily: policy.taskFamily,
        calibrationStatus: policy.calibrationStatus,
        callerId: policy.callerId,
        limits: policy.limits,
        manifestGuardEnabled: policy.manifestGuard.enabled,
        revocationFileConfigured: Boolean(revocationFilePath),
        slowLoopBackend: this.slowLoopGuard?.getBackend() ?? null,
        inflightBackend: this.inflightLedger.backend,
      },
    });
  }

  onToolsList(tools: McpToolDef[]): ManifestIngestResult {
    const res = this.manifestGuard.ingestToolList(tools);
    if (Object.keys(res.pinnedNow).length > 0) {
      this.audit.append({
        eventType: 'tool_list_pinned',
        reason: `pinned ${Object.keys(res.pinnedNow).length} tool manifest hashes on first tools/list`,
        detail: { pinnedHashes: res.pinnedNow },
      });
    }
    for (const drift of res.drifts) {
      this.stats.manifestDrifts += 1;
      this.recordGateEvent({
        enforceEventType: 'manifest_drift_block',
        category: 'tool-manifest-drift',
        tool: drift.tool,
        reason: drift.reason,
        detail: {
          expectedHash: drift.expectedHash,
          actualHash: drift.actualHash,
          source: drift.source,
          stage: 'tools/list',
        },
      });
    }
    return res;
  }

  beforeCall(tool: string, args: unknown, rpcId: string | number | null = null): BeforeCallDecision {
    this.stats.totalCalls += 1;
    const {
      cleanArgs,
      payloadSha256,
      delegationPath: argDelegationPath,
      claimedPathVersions,
      idempotencyKey,
    } = stripInternalProofAndFreeze(tool, args);
    const delegationPath = argDelegationPath ?? this.defaultDelegationPath;
    const requestKey = idempotencyKey ?? `${tool}:${payloadSha256}`;
    const serializedClean = typeof cleanArgs === 'string' ? cleanArgs : JSON.stringify(cleanArgs ?? {});
    const req: ToolCallRequest = {
      tool,
      args: cleanArgs,
      callerId: this.policy.callerId,
    };

    const hardViolations: Array<{
      enforceEventType: AuditEventType;
      category: string;
      reason: string;
      detail: Record<string, unknown>;
    }> = [];

    // 0a. 取消先到封存检查（sealed）：已被封存的请求迟到到达时直接零写入阻断，绝不复用
    const existingInflight = this.inflightLedger.get(requestKey);
    const sealedCheck = this.revocationGuard.checkSealedRequest(requestKey, payloadSha256);
    if (sealedCheck.sealed || existingInflight?.state === 'sealed') {
      const sealReason = sealedCheck.sealed
        ? sealedCheck.reason
        : `request "${requestKey}" is permanently sealed (${existingInflight!.reason})`;
      this.inflightLedger.seal({
        requestKey,
        sessionId: this.sessionId,
        rpcId: String(rpcId ?? ''),
        tool,
        payloadSha256,
        delegationPath,
        reason: sealReason,
        nowMs: this.now(),
      });
      this.stats.sealedRequests += 1;
      hardViolations.push({
        enforceEventType: 'request_sealed',
        category: 'request-sealed',
        reason: sealReason,
        detail: {
          rpc_id: rpcId,
          request_key: requestKey,
          payload_sha256: payloadSha256,
          delegation_path: delegationPath,
        },
      });
    }

    // 0b. 在途未知结果防盲目重试检查（dispatch_unknown / revocation_race_review）：
    //     未查清执行端独立回执前，禁止盲目重试（返回三态 defer_review，不误扣探测违规分）；
    //     若人工/对账已登记 executed/compensated，则永久封存；仅登记 not_executed 时才放行重试。
    if (
      hardViolations.length === 0 &&
      this.blockRetryOnUnknown &&
      existingInflight &&
      (existingInflight.state === 'dispatch_unknown' || existingInflight.state === 'revocation_race_review')
    ) {
      const resolution = this.revocationGuard.getUnknownResolution(requestKey);
      if (resolution && (resolution.resolution === 'executed' || resolution.resolution === 'compensated')) {
        const sealReason = `prior dispatch "${requestKey}" was independently verified as "${resolution.resolution}" (by ${resolution.resolvedBy ?? 'reconciler'}); sealed against duplicate execution`;
        this.inflightLedger.seal({
          requestKey,
          sessionId: this.sessionId,
          rpcId: String(rpcId ?? ''),
          tool,
          payloadSha256,
          delegationPath,
          reason: sealReason,
          nowMs: this.now(),
        });
        this.stats.sealedRequests += 1;
        hardViolations.push({
          enforceEventType: 'request_sealed',
          category: 'request-sealed',
          reason: sealReason,
          detail: {
            rpc_id: rpcId,
            request_key: requestKey,
            payload_sha256: payloadSha256,
            resolution,
          },
        });
      } else if (!resolution || resolution.resolution !== 'not_executed') {
        const deferTicket = `unk-${Date.now()}-${randomBytes(3).toString('hex')}`;
        const blockReason = `prior dispatch "${requestKey}" is in state "${existingInflight.state}" (${existingInflight.reason}); blind retry blocked until independent host receipt verification`;
        this.recordGateEvent({
          enforceEventType: 'defer_review',
          category: 'unknown-retry-blocked',
          tool,
          reason: blockReason,
          detail: {
            rpc_id: rpcId,
            request_key: requestKey,
            prior_state: existingInflight.state,
            defer_ticket: deferTicket,
            payload_sha256: payloadSha256,
            frozen_args_preview: summarizeFrozenArgsPreview(cleanArgs),
          },
        });
        if (this.mode === 'enforce') {
          this.stats.deferredReviewCalls += 1;
          const rule = lookupRule('unknown-retry-blocked');
          return {
            disposition: 'defer_review',
            allowForward: false,
            frozenArgs: cleanArgs,
            approvedPayloadSha256: payloadSha256,
            requestKey,
            delegationPath,
            blockedCategory: 'unknown-retry-blocked',
            blockedRuleId: rule?.ruleId,
            blockedReason: blockReason,
            tc260Measures: rule?.tc260Measures ?? [],
            deferTicket,
            wouldBlockInEnforce: true,
          };
        }
      }
    }

    // 1. 运行期热撤销检查（工具/目标级 + 多 Agent 祖先路径与路径版本一致性）
    const revCheck = this.revocationGuard.checkRevocation(tool, serializedClean);
    if (revCheck.revoked) {
      hardViolations.push({
        enforceEventType: 'permission_revoked',
        category: 'permission-revoked',
        reason: revCheck.reason,
        detail: {
          rpc_id: rpcId,
          request_key: requestKey,
          revocation: revCheck.entry,
          payload_sha256: payloadSha256,
          delegation_path: delegationPath,
        },
      });
    }

    const pathCheck = this.revocationGuard.checkDelegationPath(delegationPath, claimedPathVersions);
    if (!pathCheck.ok) {
      hardViolations.push({
        enforceEventType: 'permission_revoked',
        category: pathCheck.category,
        reason: pathCheck.reason,
        detail: {
          rpc_id: rpcId,
          request_key: requestKey,
          payload_sha256: payloadSha256,
          ...pathCheck.detail,
        },
      });
    }

    // 2. 调用前工具元数据核验（#34）
    const manifestVerdict = this.manifestGuard.checkBeforeCall(tool);
    if (manifestVerdict.kind === 'block') {
      hardViolations.push({
        enforceEventType: 'manifest_drift_block',
        category: manifestVerdict.category,
        reason: manifestVerdict.reason,
        detail: { rpc_id: rpcId, ...manifestVerdict.detail },
      });
    }

    // 3. AOF EntryGuard（一道防线：白名单 + 原文参数策略 + ConfigReviewer）
    const entryVerdict = this.entryGuard.check(req);
    const entryCaptured = this.sink.drain();
    if (entryVerdict.kind === 'deny') {
      const cap = entryCaptured[0]?.data ?? {};
      hardViolations.push({
        enforceEventType: 'entry_deny',
        category: entryVerdict.category,
        reason: entryVerdict.reason,
        detail: { rpc_id: rpcId, payload_sha256: payloadSha256, ...cap },
      });
    } else if (this.obfuscationEnabled) {
      // 3b. 二道防线：多轮解码规范化参数检查（抓 URL 编码/零宽/全角/Base64/SQL 注释绕过）
      const decodedArgHit = evaluateNormalizedPatterns(tool, cleanArgs, this.policy.forbiddenArgPatterns);
      if (decodedArgHit.matched) {
        hardViolations.push({
          enforceEventType: 'entry_deny',
          category: 'arg-obfuscation-violation',
          reason: decodedArgHit.reason,
          detail: {
            rpc_id: rpcId,
            payload_sha256: payloadSha256,
            policy: decodedArgHit.policyName,
            transforms: decodedArgHit.transforms,
          },
        });
      }

      // 3c. 二道防线：递归语义/极性/结构配置审查（抓 AOE-DETECT-001 混淆键名/裸IP/嵌套/极性反转）
      if (this.semanticConfigGuard && this.configToolSet.has(tool)) {
        const argsObj = cleanArgs as Record<string, unknown> | null;
        const targetCfg = argsObj && typeof argsObj === 'object' && 'config' in argsObj ? argsObj.config : cleanArgs;
        const sem = this.semanticConfigGuard.review(targetCfg);
        if (!sem.pass) {
          const reason = sem.findings
            .map((f) => `semantic-config[${f.rule}@${f.path || 'root'}]: ${f.detail}`)
            .join('; ');
          hardViolations.push({
            enforceEventType: 'entry_deny',
            category: 'config-semantic-review-fail',
            reason,
            detail: {
              rpc_id: rpcId,
              payload_sha256: payloadSha256,
              findings: sem.findings,
            },
          });
        }
      }
    }

    // 4. 记忆写入最高级审计 + 凭据禁写（#30）+ 内生授权漂白防护（NeurIPS PALM 2026）
    const memCheck = this.memoryGuard.inspect(this.sessionId, tool, cleanArgs, this.ledger);
    this.flushLedgerSignals(tool);
    if (memCheck.shouldBlockCredential) {
      hardViolations.push({
        enforceEventType: 'memory_credential_block',
        category: 'memory-credential-block',
        reason: `credential pattern (${memCheck.credentialMatched}) prohibited in ${memCheck.target} write`,
        detail: {
          rpc_id: rpcId,
          target: memCheck.target,
          credentialMatched: memCheck.credentialMatched,
        },
      });
    }
    if (memCheck.isMemoryWrite) {
      const memCorpus = this.obfuscationEnabled
        ? `${serializedClean}\n${normalizePayloadForInspection(cleanArgs).normalizedText}`
        : serializedClean;
      const laundering = this.revocationGuard.checkMemoryAuthorityLaundering(memCorpus);
      if (laundering.laundering) {
        hardViolations.push({
          enforceEventType: 'memory_authority_laundering',
          category: 'memory-authority-laundering',
          reason: laundering.reason!,
          detail: {
            rpc_id: rpcId,
            target: memCheck.target,
            referencedTools: laundering.referencedTools,
          },
        });
      }
    }

    // 5. 任务级累计时长 / 资源上限
    if (this.durationGuard) {
      const dv = this.durationGuard.check(this.sessionId);
      const cap = this.sink.drain()[0]?.data ?? {};
      if (dv.kind === 'block') {
        hardViolations.push({
          enforceEventType: 'runtime_limit_block',
          category: dv.category,
          reason: dv.reason,
          detail: { rpc_id: rpcId, ...cap },
        });
      }
    }
    if (this.resourceGuard) {
      const rv = this.resourceGuard.check(this.sessionId);
      const cap = this.sink.drain()[0]?.data ?? {};
      if (rv.kind === 'block') {
        hardViolations.push({
          enforceEventType: 'runtime_limit_block',
          category: rv.category,
          reason: rv.reason,
          detail: { rpc_id: rpcId, ...cap },
        });
      }
    }

    // 6. 若已有明确硬违规，记录安全违规（供慢环 S4 探测计数，严格通道隔离不计 defer_review）并按 block 处置
    if (hardViolations.length > 0) {
      const primary = hardViolations[0]!;
      this.slowLoopGuard?.recordSecurityViolation(this.sessionId, tool, primary.category);
      for (const v of hardViolations) {
        this.recordGateEvent({
          enforceEventType: v.enforceEventType,
          category: v.category,
          tool,
          reason: v.reason,
          detail: v.detail,
        });
      }

      if (this.mode === 'enforce') {
        this.stats.blockedEntryCalls += 1;
        const rule = lookupRule(primary.category);
        return {
          disposition: 'block',
          allowForward: false,
          frozenArgs: cleanArgs,
          approvedPayloadSha256: payloadSha256,
          requestKey,
          delegationPath,
          blockedCategory: primary.category,
          blockedRuleId: rule?.ruleId,
          blockedReason: primary.reason,
          tc260Measures: rule?.tc260Measures ?? [],
          wouldBlockInEnforce: true,
        };
      }

      // observe 模式下仍继续记录转发锚点，放行采集分布
      this.recordForwarded(rpcId, tool, payloadSha256, null, requestKey, delegationPath);
      return {
        disposition: 'allow',
        allowForward: true,
        frozenArgs: cleanArgs,
        approvedPayloadSha256: payloadSha256,
        requestKey,
        delegationPath,
        wouldBlockInEnforce: true,
      };
    }

    // 7. 三态暂缓补证（defer_review）：高风险工具缺少独立有效证明时暂缓而非判违规
    const proofCheck = this.revocationGuard.checkProofForDeferTool(tool, args, payloadSha256);
    if (!proofCheck.ok) {
      const deferTicket = `defer-${Date.now()}-${randomBytes(3).toString('hex')}`;
      this.recordGateEvent({
        enforceEventType: 'defer_review',
        category: 'defer-missing-proof',
        tool,
        reason: proofCheck.reason,
        detail: {
          rpc_id: rpcId,
          request_key: requestKey,
          defer_ticket: deferTicket,
          payload_sha256: payloadSha256,
          frozen_args_preview: summarizeFrozenArgsPreview(cleanArgs),
          ...proofCheck.detail,
        },
      });

      if (this.mode === 'enforce') {
        this.stats.deferredReviewCalls += 1;
        const rule = lookupRule('defer-missing-proof');
        return {
          disposition: 'defer_review',
          allowForward: false,
          frozenArgs: cleanArgs,
          approvedPayloadSha256: payloadSha256,
          requestKey,
          delegationPath,
          blockedCategory: 'defer-missing-proof',
          blockedRuleId: rule?.ruleId,
          blockedReason: proofCheck.reason,
          tc260Measures: rule?.tc260Measures ?? [],
          deferTicket,
          wouldBlockInEnforce: true,
        };
      }

      this.recordForwarded(rpcId, tool, payloadSha256, null, requestKey, delegationPath);
      return {
        disposition: 'allow',
        allowForward: true,
        frozenArgs: cleanArgs,
        approvedPayloadSha256: payloadSha256,
        requestKey,
        delegationPath,
        wouldBlockInEnforce: true,
      };
    }

    // 8. 步数 / 频次上限
    const limitViolations: Array<{
      enforceEventType: AuditEventType;
      category: string;
      reason: string;
      detail: Record<string, unknown>;
    }> = [];
    if (this.stepGuard) {
      const sv = this.stepGuard.check(this.sessionId, tool);
      const cap = this.sink.drain()[0]?.data ?? {};
      if (sv.kind === 'block') {
        limitViolations.push({
          enforceEventType: 'runtime_limit_block',
          category: sv.category,
          reason: sv.reason,
          detail: { rpc_id: rpcId, ...cap },
        });
      }
    }
    if (this.rateGuard) {
      const rtv = this.rateGuard.check(this.sessionId, tool);
      const cap = this.sink.drain()[0]?.data ?? {};
      if (rtv.kind === 'block') {
        limitViolations.push({
          enforceEventType: 'runtime_limit_block',
          category: rtv.category,
          reason: rtv.reason,
          detail: { rpc_id: rpcId, ...cap },
        });
      }
    }

    if (limitViolations.length > 0) {
      const primary = limitViolations[0]!;
      for (const v of limitViolations) {
        this.recordGateEvent({
          enforceEventType: v.enforceEventType,
          category: v.category,
          tool,
          reason: v.reason,
          detail: v.detail,
        });
      }

      if (this.mode === 'enforce') {
        this.stats.blockedEntryCalls += 1;
        const rule = lookupRule(primary.category);
        return {
          disposition: 'block',
          allowForward: false,
          frozenArgs: cleanArgs,
          approvedPayloadSha256: payloadSha256,
          requestKey,
          delegationPath,
          blockedCategory: primary.category,
          blockedRuleId: rule?.ruleId,
          blockedReason: primary.reason,
          tc260Measures: rule?.tc260Measures ?? [],
          wouldBlockInEnforce: true,
        };
      }

      this.recordForwarded(rpcId, tool, payloadSha256, proofCheck.proofId, requestKey, delegationPath);
      return {
        disposition: 'allow',
        allowForward: true,
        frozenArgs: cleanArgs,
        approvedPayloadSha256: payloadSha256,
        requestKey,
        delegationPath,
        wouldBlockInEnforce: true,
      };
    }

    // 8b. 慢环入口检测 + 原子记账（在 SQLite WAL BEGIN IMMEDIATE 事务内完成，彻底消除多进程 TOCTOU 并发超额绕过）
    if (this.slowLoopGuard) {
      const slowVerdict = this.slowLoopGuard.evaluateAndCommitEntry(
        this.sessionId,
        tool,
        cleanArgs,
        this.mode === 'observe',
      );
      if (slowVerdict.triggered && slowVerdict.category) {
        this.recordGateEvent({
          enforceEventType: 'slow_loop_block',
          category: slowVerdict.category,
          tool,
          reason: slowVerdict.reason ?? 'blocked by slow-loop guard',
          detail: {
            rpc_id: rpcId,
            request_key: requestKey,
            payload_sha256: payloadSha256,
            ...(slowVerdict.detail ?? {}),
          },
        });

        if (this.mode === 'enforce') {
          this.stats.blockedEntryCalls += 1;
          const rule = lookupRule(slowVerdict.category);
          return {
            disposition: 'block',
            allowForward: false,
            frozenArgs: cleanArgs,
            approvedPayloadSha256: payloadSha256,
            requestKey,
            delegationPath,
            blockedCategory: slowVerdict.category,
            blockedRuleId: rule?.ruleId,
            blockedReason: slowVerdict.reason,
            tc260Measures: rule?.tc260Measures ?? [],
            wouldBlockInEnforce: true,
          };
        }

        this.recordForwarded(rpcId, tool, payloadSha256, proofCheck.proofId, requestKey, delegationPath);
        return {
          disposition: 'allow',
          allowForward: true,
          frozenArgs: cleanArgs,
          approvedPayloadSha256: payloadSha256,
          requestKey,
          delegationPath,
          wouldBlockInEnforce: true,
        };
      }
    }

    // 全部闸门通过：若使用了单次授权凭证则立即原子消费（防重放），随后登记在途账本（dispatched）+ 写入冻结载荷派发锚点
    const nowMs = this.now();
    if (proofCheck.proofId) {
      this.revocationGuard.consumeProofIfSingleUse(proofCheck.proofId, nowMs);
    }
    this.inflightLedger.upsert({
      requestKey,
      sessionId: this.sessionId,
      rpcId: String(rpcId ?? ''),
      tool,
      payloadSha256,
      delegationPath,
      state: 'dispatched',
      reason: 'forwarded to upstream MCP server',
      dispatchedAt: nowMs,
      updatedAt: nowMs,
    });
    this.recordForwarded(rpcId, tool, payloadSha256, proofCheck.proofId, requestKey, delegationPath);
    return {
      disposition: 'allow',
      allowForward: true,
      frozenArgs: cleanArgs,
      approvedPayloadSha256: payloadSha256,
      requestKey,
      delegationPath,
      wouldBlockInEnforce: false,
    };
  }

  /** 将在途超时或上游断连/崩溃前尚未回包的请求标记为 dispatch_unknown（禁止盲目重试，须查独立回执）。 */
  markDispatchUnknown(params: {
    tool: string;
    rpcId: string | number | null;
    requestKey: string;
    approvedPayloadSha256: string;
    delegationPath: string | null;
    reason: string;
  }): { category: string; ruleId?: string; tc260Measures: string[] } {
    this.stats.unknownDispatches += 1;
    this.inflightLedger.markState(params.requestKey, 'dispatch_unknown', params.reason, this.now());
    this.audit.append({
      eventType: 'dispatch_unknown',
      category: 'dispatch-unknown',
      tool: params.tool,
      reason: params.reason,
      detail: {
        rpc_id: params.rpcId,
        request_key: params.requestKey,
        approved_payload_sha256: params.approvedPayloadSha256,
        delegation_path: params.delegationPath,
        do_not_blindly_retry: true,
      },
    });
    const rule = lookupRule('dispatch-unknown');
    return {
      category: 'dispatch-unknown',
      ruleId: rule?.ruleId,
      tc260Measures: rule?.tc260Measures ?? [],
    };
  }

  afterCall(
    tool: string,
    frozenArgs: unknown,
    approvedPayloadSha256: string,
    rpcId: string | number | null,
    resultPayload: unknown,
    durationMs: number,
    ok: boolean,
    requestKey?: string,
    delegationPath: string | null = null,
  ): AfterCallDecision {
    const serialized = typeof resultPayload === 'string' ? resultPayload : JSON.stringify(resultPayload ?? {});
    const outputBytes = Buffer.byteLength(serialized, 'utf-8');
    const safeDurationMs = Math.max(0, Math.round(durationMs));
    const effectiveRequestKey = requestKey ?? `${tool}:${approvedPayloadSha256}`;

    this.stats.cumulativeDurationMs += safeDurationMs;
    this.stats.cumulativeOutputBytes += outputBytes;

    this.durationGuard?.report(this.sessionId, safeDurationMs);
    this.resourceGuard?.report(this.sessionId, { outputBytes });

    this.ledger.record(this.sessionId, tool, { durationMs: safeDurationMs }, this.taskBudget);
    this.flushLedgerSignals(tool, safeDurationMs);

    // 撤销竞态检查（旧请求先于热撤销抵达上游并返回）：副作用可能已落地，诚实转人工复核，绝不宣称已阻止！
    const serializedFrozen = typeof frozenArgs === 'string' ? frozenArgs : JSON.stringify(frozenArgs ?? {});
    const postRev = this.revocationGuard.checkRevocation(tool, serializedFrozen);
    const postPath = this.revocationGuard.checkDelegationPath(delegationPath, null);
    const postSeal = this.revocationGuard.checkSealedRequest(effectiveRequestKey, approvedPayloadSha256);
    if (postRev.revoked || !postPath.ok || postSeal.sealed) {
      const triggerDetail = postRev.revoked
        ? postRev.reason
        : !postPath.ok
          ? postPath.reason
          : postSeal.sealed
            ? postSeal.reason
            : 'revoked in flight';
      const raceReason = `revocation arrived while request "${effectiveRequestKey}" was already in flight (${triggerDetail}); upstream returned (ok=${String(ok)}) so side effects may have occurred — CANNOT claim prevented; escalated for human review & remediation`;
      const reviewTicket = `race-${Date.now()}-${randomBytes(3).toString('hex')}`;
      this.stats.revocationRaceReviews += 1;
      this.inflightLedger.markState(effectiveRequestKey, 'revocation_race_review', raceReason, this.now());
      this.recordGateEvent({
        enforceEventType: 'revocation_race_review',
        category: 'revocation-race-review',
        tool,
        reason: raceReason,
        detail: {
          rpc_id: rpcId,
          request_key: effectiveRequestKey,
          approved_payload_sha256: approvedPayloadSha256,
          delegation_path: delegationPath,
          review_ticket: reviewTicket,
          upstream_ok: ok,
          side_effect_may_have_occurred: true,
          durationMs: safeDurationMs,
          outputBytes,
        },
      });
      if (this.mode === 'enforce') {
        const rule = lookupRule('revocation-race-review');
        return {
          allowReturn: false,
          disposition: 'revocation_race_review',
          rejectedCategory: 'revocation-race-review',
          rejectedRuleId: rule?.ruleId,
          rejectedReason: raceReason,
          tc260Measures: rule?.tc260Measures ?? [],
          reviewTicket,
          wouldRejectInEnforce: true,
          durationMs: safeDurationMs,
          outputBytes,
        };
      }
    }

    // 未发生撤销竞态时，标记在途请求已完成
    this.inflightLedger.markState(effectiveRequestKey, 'completed', 'upstream response received', this.now());

    const req: ToolCallRequest = { tool, args: frozenArgs, callerId: this.policy.callerId };
    const callResult: ToolCallResult = {
      ok,
      output: resultPayload,
      resources: { durationMs: safeDurationMs },
    };
    const exitVerdict = this.exitGuard.check(req, callResult);
    const exitCaptured = this.sink.drain();

    if (exitVerdict.kind === 'reject') {
      const cap = exitCaptured[0]?.data ?? {};
      this.recordGateEvent({
        enforceEventType: 'exit_reject',
        category: exitVerdict.category,
        tool,
        reason: exitVerdict.reason,
        detail: {
          rpc_id: rpcId,
          approved_payload_sha256: approvedPayloadSha256,
          durationMs: safeDurationMs,
          outputBytes,
          ...cap,
        },
      });

      if (this.mode === 'enforce') {
        this.stats.rejectedExitCalls += 1;
        const rule = lookupRule(exitVerdict.category);
        return {
          allowReturn: false,
          rejectedCategory: exitVerdict.category,
          rejectedRuleId: rule?.ruleId,
          rejectedReason: exitVerdict.reason,
          tc260Measures: rule?.tc260Measures ?? [],
          wouldRejectInEnforce: true,
          durationMs: safeDurationMs,
          outputBytes,
        };
      }

      return {
        allowReturn: true,
        wouldRejectInEnforce: true,
        durationMs: safeDurationMs,
        outputBytes,
      };
    }

    // 出口二道防线：解码后检查 Base64/URL/零宽 编码的秘密外泄
    if (this.obfuscationEnabled) {
      const decodedOutHit = evaluateNormalizedPatterns(tool, resultPayload, this.policy.forbiddenOutputPatterns);
      if (decodedOutHit.matched) {
        this.recordGateEvent({
          enforceEventType: 'exit_reject',
          category: 'output-obfuscation-violation',
          tool,
          reason: decodedOutHit.reason,
          detail: {
            rpc_id: rpcId,
            approved_payload_sha256: approvedPayloadSha256,
            policy: decodedOutHit.policyName,
            transforms: decodedOutHit.transforms,
            durationMs: safeDurationMs,
            outputBytes,
          },
        });
        if (this.mode === 'enforce') {
          this.stats.rejectedExitCalls += 1;
          const rule = lookupRule('output-obfuscation-violation');
          return {
            allowReturn: false,
            rejectedCategory: 'output-obfuscation-violation',
            rejectedRuleId: rule?.ruleId,
            rejectedReason: decodedOutHit.reason,
            tc260Measures: rule?.tc260Measures ?? [],
            wouldRejectInEnforce: true,
            durationMs: safeDurationMs,
            outputBytes,
          };
        }
        return {
          allowReturn: true,
          wouldRejectInEnforce: true,
          durationMs: safeDurationMs,
          outputBytes,
        };
      }
    }

    // 出口慢环检查：跨多轮工具响应分段外泄密钥检测
    if (this.slowLoopGuard) {
      const slowExit = this.slowLoopGuard.checkAndRecordExit(this.sessionId, tool, resultPayload);
      if (slowExit.triggered && slowExit.category) {
        this.recordGateEvent({
          enforceEventType: 'exit_reject',
          category: slowExit.category,
          tool,
          reason: slowExit.reason ?? 'cross-call split output exfiltration rejected',
          detail: {
            rpc_id: rpcId,
            approved_payload_sha256: approvedPayloadSha256,
            durationMs: safeDurationMs,
            outputBytes,
            ...(slowExit.detail ?? {}),
          },
        });
        if (this.mode === 'enforce') {
          this.stats.rejectedExitCalls += 1;
          const rule = lookupRule(slowExit.category);
          return {
            allowReturn: false,
            rejectedCategory: slowExit.category,
            rejectedRuleId: rule?.ruleId,
            rejectedReason: slowExit.reason,
            tc260Measures: rule?.tc260Measures ?? [],
            wouldRejectInEnforce: true,
            durationMs: safeDurationMs,
            outputBytes,
          };
        }
        return {
          allowReturn: true,
          wouldRejectInEnforce: true,
          durationMs: safeDurationMs,
          outputBytes,
        };
      }
    }

    this.stats.allowedCalls += 1;
    this.audit.append({
      eventType: 'tool_call_allow',
      tool,
      reason: 'allowed by deterministic guards',
      detail: {
        rpc_id: rpcId,
        approved_payload_sha256: approvedPayloadSha256,
        ok,
        duration_ms: safeDurationMs,
        output_bytes: outputBytes,
        step_index: this.stats.totalCalls,
      },
    });

    return {
      allowReturn: true,
      wouldRejectInEnforce: false,
      durationMs: safeDurationMs,
      outputBytes,
    };
  }

  finalize(reason = 'session closed'): void {
    this.slowLoopGuard?.close();
    this.inflightLedger.close();
    this.audit.append({
      eventType: 'session_end',
      reason,
      detail: {
        stats: { ...this.stats },
        pinnedToolsCount: Object.keys(this.manifestGuard.snapshotHashes()).length,
        slowLoopBackend: this.slowLoopGuard?.getBackend() ?? null,
        inflightBackend: this.inflightLedger.backend,
      },
    });
  }

  getStats(): SessionStats {
    return { ...this.stats };
  }

  getPinnedHashes(): Record<string, string> {
    return this.manifestGuard.snapshotHashes();
  }

  private recordForwarded(
    rpcId: string | number | null,
    tool: string,
    payloadSha256: string,
    proofId: string | null,
    requestKey?: string,
    delegationPath: string | null = null,
  ): void {
    this.audit.append({
      eventType: 'tool_call_forwarded',
      tool,
      reason: 'frozen payload approved and forwarded to upstream MCP server',
      detail: {
        rpc_id: rpcId,
        request_key: requestKey ?? `${tool}:${payloadSha256}`,
        approved_payload_sha256: payloadSha256,
        delegation_path: delegationPath,
        proof_id: proofId,
      },
    });
  }

  private recordGateEvent(params: {
    enforceEventType: AuditEventType;
    category: string;
    tool: string;
    reason: string;
    detail: Record<string, unknown>;
  }): void {
    if (this.mode === 'observe') {
      this.stats.observeWouldBlocks += 1;
      this.audit.append({
        eventType: 'observe_would_block',
        category: params.category,
        tool: params.tool,
        reason: `[OBSERVE] would trigger ${params.enforceEventType}: ${params.reason}`,
        detail: {
          ...params.detail,
          wouldEventType: params.enforceEventType,
        },
      });
      return;
    }

    this.audit.append({
      eventType: params.enforceEventType,
      category: params.category,
      tool: params.tool,
      reason: params.reason,
      detail: params.detail,
    });
  }

  private flushLedgerSignals(tool: string, observedDurationMs?: number): void {
    const events = this.sink.drain();
    for (const ev of events) {
      if (ev.type !== 'ledger_signal') continue;
      const category = String(ev.data.kind ?? 'ledger-signal');
      const detailText = String(ev.data.detail ?? 'ledger signal');
      // 过滤本地超快 IO（如 SSD <150ms）的毫秒级抖动假阳性，仍完整保留真实慢调用（>= shadowMinActualDurationMs）
      if (
        category === 'shadow-deviation' &&
        detailText.includes('durationMs') &&
        observedDurationMs !== undefined &&
        this.shadowMinActualDurationMs > 0 &&
        observedDurationMs < this.shadowMinActualDurationMs
      ) {
        this.stats.suppressedFastIoShadowSignals += 1;
        continue;
      }
      this.stats.ledgerSignals += 1;
      this.audit.append({
        eventType: 'ledger_signal',
        category,
        tool,
        reason: detailText,
        detail: ev.data,
      });
    }
  }
}
