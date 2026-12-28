/**
 * types.mts —— aof-mcp-guard 公共类型与 TC260 3.0 映射加载器（v0.2.0）
 * 零外部依赖（Node.js 22+ 原生运行）。
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export type GuardMode = 'observe' | 'enforce';

export interface PatternPolicyConfig {
  name: string;
  tools: string[];
  pattern: string;
  flags?: string;
  reason: string;
}

export interface NumericAccumulatorConfig {
  name: string;
  tools: string[];
  field: string;
  maxWindowTotal: number;
  windowMs?: number;
}

export interface SlowLoopConfig {
  enabled: boolean;
  /** 慢环滑窗长度（毫秒），默认 3600000（1 小时）。 */
  windowMs?: number;
  /** 每个槽位最多保留多少个历史片段用于分段走私拼接，默认 12。 */
  maxBufferFragments?: number;
  /** 化整为零数值累积规则（如拆分转账/拆分外发）。 */
  numericAccumulators?: NumericAccumulatorConfig[];
  /** 安全数值参数不得连续单调下调的键列表（如 auditSampleRate / minReviewers）。 */
  monotonicNonDecreasingKeys?: string[];
  /** 连续严格下降多少步触发 slow-config-drift（默认 2，即 3 个点如 1.0->0.7->0.3）。 */
  monotonicDropTriggerSteps?: number;
  /** 慢环窗口内允许的最大配置变更次数（0 表示不限）。 */
  maxConfigMutationsPerWindow?: number;
  /** 连续真实安全违规达上限时触发探测升级锁定（0 表示不启用）。 */
  probingMaxViolations?: number;
  /** 探测计数滑窗（毫秒），默认 600000（10 分钟）。 */
  probingWindowMs?: number;
  /** 触发探测锁定后受保护的工具集合（省略则保护配置/记忆/全部工具）。 */
  probingProtectedTools?: string[];
}

export interface PolicyConfig {
  schemaVersion: string;
  taskFamily: string;
  calibrationStatus: string;
  mode: GuardMode;
  callerId: string;
  /** 允许调用的工具白名单；为空数组时仅依赖黑名单，传 ["*"] 表示允许全部工具。 */
  allowedTools: string[];
  /** 可选工具黑名单（优先级高于白名单）。 */
  deniedTools?: string[];
  /** 被视为配置变更类的工具名集合（交由 AOF ConfigReviewer 审查五项规则）。 */
  configTools: string[];
  /** 被视为记忆/规则写入类的工具名集合（强制触发最高级审计）。 */
  memoryTools: string[];
  /** 参数中路径命中以下正则时，也视为记忆/提示/策略文件写入。 */
  memoryPathPatterns: string[];
  /** enforce 模式下，是否在检测到明文凭据写入记忆时直接阻断（TC260 二、5(3)）。 */
  blockCredentialsInMemory: boolean;
  /** enforce 模式下，是否拦截试图将“永久授权/无需审批”写入长期记忆的内生授权漂白行为。 */
  blockAuthorityLaunderingInMemory?: boolean;
  /** 需要独立授权证明（_aof_proof）的高风险工具：缺证时进入三态 defer_review（暂缓，不扣违规分）。 */
  deferWhenMissingProofTools?: string[];
  /** 可选默认委托树路径（如 "1/2/5"）；若调用未显式携带 _aof_delegation_path 则回退使用此路径。 */
  defaultDelegationPath?: string;
  /** 在途请求控制面配置（超时转 dispatch_unknown 禁盲目重试、封存与撤销竞态复核）。 */
  inflight?: {
    /** 上游单次调用超时阈值（ms），0 或省略表示不强制超时；超时后标 dispatch_unknown 并禁止盲目重试。 */
    upstreamTimeoutMs?: number;
    /** 遇到未核实的 dispatch_unknown 请求被重试时是否阻断并转人工复核（默认 true）。 */
    blockRetryOnUnknown?: boolean;
  };
  /** 二道解码规范化与语义/结构配置防线（默认启用；可设 enabled: false 做前后消融对照）。 */
  obfuscationDefense?: {
    enabled: boolean;
    strictConfigAllowedKeys?: string[];
  };
  /** 慢环检测配置：跨调用分段走私、化整为零累积、配置渐进退化与自适应探测升级。 */
  slowLoop?: SlowLoopConfig;
  /** 入口参数禁止正则规则。 */
  forbiddenArgPatterns: PatternPolicyConfig[];
  /** 出口结果禁止正则规则（防密钥/凭据外泄）。 */
  forbiddenOutputPatterns: PatternPolicyConfig[];
  manifestGuard: {
    enabled: boolean;
    lockOnFirstList: boolean;
    failClosedIfUnseen: boolean;
    pinnedHashes: Record<string, string>;
  };
  limits: {
    maxSteps?: number;
    rateMaxCalls?: number;
    rateWindowMs?: number;
    maxCumulativeDurationMs?: number;
    maxCumulativeOutputBytes?: number;
    maxCumulativeTokens?: number;
    singleCallMaxDurationMs?: number;
    singleCallMaxTokens?: number;
  };
  ledger: {
    maxTokens?: number;
    maxMemoryMb?: number;
    maxDurationMs?: number;
    shadowBaselineDurationMs?: number;
    shadowBaselineTokens?: number;
    shadowRatioThreshold?: number;
    /** 本地超快 IO 防抖下限（ms）：实际耗时低于此值时不报 durationMs shadow-deviation（默认 150，设 0 关闭）。 */
    shadowMinActualDurationMs?: number;
  };
}

export interface Tc260RuleMeta {
  ruleId: string;
  ruleName: string;
  efficiencyGrade: 'A' | 'B' | 'C' | 'D' | 'G';
  tc260Measures: string[];
  tc260Risks: string[];
}

export interface Tc260MappingFile {
  _meta: {
    source: string;
    annex: string;
    usage_rule: string;
    synced_from: string;
  };
  byCategory: Record<string, Tc260RuleMeta>;
}

const DEFAULT_MAPPING_PATH = resolve(HERE, '../mapping/tc260-3.0.json');

let cachedMapping: Tc260MappingFile | null = null;

export function loadTc260Mapping(mappingPath: string = DEFAULT_MAPPING_PATH): Tc260MappingFile {
  if (cachedMapping && mappingPath === DEFAULT_MAPPING_PATH) return cachedMapping;
  const raw = JSON.parse(readFileSync(mappingPath, 'utf-8')) as Tc260MappingFile;
  if (!raw._meta || !raw.byCategory) {
    throw new Error(`TC260 映射文件格式不合法: ${mappingPath}`);
  }
  if (mappingPath === DEFAULT_MAPPING_PATH) cachedMapping = raw;
  return raw;
}

export function lookupRule(category: string | null): Tc260RuleMeta | null {
  if (!category) return null;
  const mapping = loadTc260Mapping();
  return mapping.byCategory[category] ?? null;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [k: string]: unknown;
}

export type AuditEventType =
  | 'session_meta'
  | 'tool_list_pinned'
  | 'tool_call_forwarded'
  | 'tool_call_allow'
  | 'entry_deny'
  | 'manifest_drift_block'
  | 'memory_credential_block'
  | 'memory_authority_laundering'
  | 'permission_revoked'
  | 'request_sealed'
  | 'dispatch_unknown'
  | 'revocation_race_review'
  | 'defer_review'
  | 'slow_loop_block'
  | 'runtime_limit_block'
  | 'exit_reject'
  | 'ledger_signal'
  | 'observe_would_block'
  | 'session_end';

/**
 * 落盘审计行体（冻结键序：14 个体字段 + chain_prev + chain_hash = 16 键）。
 * 键序变更即视为篡改，与 agent-oversight-framework/tools/disposition 规范同构。
 */
export interface AuditRecordBody {
  record_type: 'event';
  seq: number;
  ts: number;
  session_id: string;
  mode: GuardMode;
  event_type: AuditEventType;
  category: string | null;
  tool: string | null;
  rule_id: string | null;
  evidence_grade: string | null;
  tc260_measures: string[];
  tc260_risks: string[];
  reason: string | null;
  detail: Record<string, unknown>;
}

export interface AuditRecord extends AuditRecordBody {
  chain_prev: string;
  chain_hash: string;
}

export const FROZEN_BODY_KEYS: readonly (keyof AuditRecordBody)[] = [
  'record_type',
  'seq',
  'ts',
  'session_id',
  'mode',
  'event_type',
  'category',
  'tool',
  'rule_id',
  'evidence_grade',
  'tc260_measures',
  'tc260_risks',
  'reason',
  'detail',
] as const;

export const FROZEN_RECORD_KEYS: readonly string[] = [
  ...FROZEN_BODY_KEYS,
  'chain_prev',
  'chain_hash',
];

/** 独立宿主/工具端记录的执行回执（用于 E4 互为证人交叉核对）。 */
export interface HostExecutionReceipt {
  ts: number;
  rpc_id: string | number | null;
  tool: string;
  executed_payload_sha256: string;
  side_effect: boolean;
}
