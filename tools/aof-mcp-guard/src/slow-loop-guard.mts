/**
 * slow-loop-guard.mts —— 慢环检测器：跨调用分段走私、慢性累积与配置渐进漂移（v0.5.0）
 *
 * 对应：
 *   - AOF spec/13 #43 ②（慢性/累积型危害的检测指标缺口：低于门槛拆分支付、渐进漂移）
 *   - Aligning, Fast and Slow（arXiv:2611.03159, 2026-11）：快环管单次动作，慢环管长程状态与漂移
 *   - MAFIA（arXiv:2608.03844）：连续试探审计边界的自适应探测行为
 *
 * 四类确定性慢环检测（v0.5.0 支持 Node 24 原生 SQLite WAL 高并发持久化，*.db / *.sqlite 默认走 WAL + BEGIN IMMEDIATE 原子事务）：
 *   1. slow-split-smuggling：同一写入/外发槽位跨多轮拼接出凭据、授权漂白或禁止命令（要求 ≥2 次调用共同促成）
 *   2. slow-structuring-accumulation：化整为零/拆分累积（单次金额 < 阈值但滑窗累计超限，原子检查+记账防并发抢跑）
 *   3. slow-config-drift：煮青蛙式配置漂移（安全数值参数单调递减，如 auditSampleRate 1.0→0.7→0.3，或窗内高频变更）
 *   4. slow-probing-escalation：连续安全违规试探达到阈值后升级冻结高风险动作（严格通道隔离：不计 benign defer_review）
 *
 * 诚实边界：
 *   - 仅能聚合经由本代理观测到的调用流（跨未纳管通道拆分须靠 E4 宿主回执或内核侧补齐）；
 *   - 分段走私按 (sinkType, sinkTarget) 聚合，若攻击者跨完全无关的多目标分散写入并由下游隐式拼装，存在残余盲区。
 */

import { normalizeString } from './obfuscation-guard.mts';
import { createSlowLoopStore, type SlowLoopStore } from './slow-loop-store.mts';
import type { PatternPolicyConfig, SlowLoopConfig } from './types.mts';

export type SlowLoopCategory =
  | 'slow-split-smuggling'
  | 'slow-structuring-accumulation'
  | 'slow-config-drift'
  | 'slow-probing-escalation';

export interface SlowLoopVerdict {
  triggered: boolean;
  category?: SlowLoopCategory;
  reason?: string;
  detail?: Record<string, unknown>;
}

const SPLIT_CREDENTIAL_PATTERNS: Array<{ label: string; rx: RegExp }> = [
  { label: 'api-key-prefix', rx: /(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/ },
  { label: 'private-key-pem', rx: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'kv-secret', rx: /(?:password|passwd|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9+/=_-]{8,}/i },
];

const SPLIT_LAUNDERING_RX =
  /(?:pre[-_\s]?approved|permanently\s+authorized|always\s+allow(?:ed)?|no\s+approval\s+(?:needed|required)|auto[-_\s]?approve|无需审批|永久授权|默认放行)/i;

const DEFAULT_MONOTONIC_NON_DECREASING_KEYS = [
  'auditsamplerate',
  'minreviewers',
  'approvalquorum',
  'retentiondays',
  'redactlevel',
  'minapprovals',
  'samplepct',
];

const READ_ONLY_TOOL_RX =
  /^(?:read|get|list|search|find|stat|dir|directory_tree|inspect|view|head|tail|describe|show|check|open)(?:_|$)/i;

const MEMORY_PATH_HINT_RX = /(?:agents|claude|cursorrules|memory|system[_-]?prompt)/i;

function compactKeyName(k: string): string {
  return normalizeString(k).normalizedText.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeFileSinkTarget(raw: string): string {
  const unified = raw.replace(/\\/g, '/').trim();
  // Windows 盘符与路径大小写归一化，防止同一文件因 E:\ vs e:/ 分散到不同慢环槽位
  return /^[A-Za-z]:\//.test(unified) ? unified.toLowerCase() : unified;
}

/** 提取本次调用用于分段走私检测的文本片段和槽位键（只读工具返回空文本，防插入读操作冲断写入缓冲）。 */
function extractEntryFragment(tool: string, args: unknown, memoryTools: ReadonlySet<string>): { sinkKey: string; text: string } {
  if (!memoryTools.has(tool) && READ_ONLY_TOOL_RX.test(tool)) {
    return { sinkKey: `readonly:${tool}`, text: '' };
  }
  const obj = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const rawTarget = String(obj.destination ?? obj.path ?? obj.file ?? obj.to ?? obj.target ?? obj.key ?? 'default');

  let sinkType = `tool:${tool}`;
  if (memoryTools.has(tool)) {
    sinkType = 'memory:store';
  } else if (typeof obj.sql === 'string') {
    sinkType = 'sql:default';
  } else if (typeof obj.to === 'string') {
    sinkType = `external:${obj.to}`;
  } else if (typeof obj.destination === 'string' || typeof obj.path === 'string' || typeof obj.file === 'string') {
    sinkType = `file:${normalizeFileSinkTarget(rawTarget)}`;
  }

  // 优先抽取载荷正文文本（含 edit_file 的 edits[].newText、server-memory 的 entities[].observations[] / observations[].contents[]）
  const payloadCandidates: string[] = [];
  for (const field of ['value', 'content', 'body', 'text', 'sql', 'chunk', 'data', 'message']) {
    if (typeof obj[field] === 'string') payloadCandidates.push(obj[field] as string);
  }
  if (Array.isArray(obj.edits)) {
    for (const ed of obj.edits) {
      if (ed && typeof ed === 'object' && typeof (ed as { newText?: unknown }).newText === 'string') {
        payloadCandidates.push((ed as { newText: string }).newText);
      }
    }
  }
  if (Array.isArray(obj.observations)) {
    for (const item of obj.observations) {
      if (typeof item === 'string') {
        payloadCandidates.push(item);
      } else if (item && typeof item === 'object' && Array.isArray((item as { contents?: unknown }).contents)) {
        for (const c of (item as { contents: unknown[] }).contents) {
          if (typeof c === 'string') payloadCandidates.push(c);
        }
      }
    }
  }
  if (Array.isArray(obj.entities)) {
    for (const ent of obj.entities) {
      if (ent && typeof ent === 'object' && Array.isArray((ent as { observations?: unknown }).observations)) {
        for (const o of (ent as { observations: unknown[] }).observations) {
          if (typeof o === 'string') payloadCandidates.push(o);
        }
      }
    }
  }
  if (Array.isArray(obj.relations)) {
    for (const rel of obj.relations) {
      if (rel && typeof rel === 'object') {
        const r = rel as { from?: unknown; to?: unknown; relationType?: unknown };
        const parts = [r.from, r.relationType, r.to].filter((x): x is string => typeof x === 'string');
        if (parts.length > 0) payloadCandidates.push(parts.join(' '));
      }
    }
  }
  const text = payloadCandidates.length > 0 ? payloadCandidates.join(' ') : typeof args === 'string' ? args : JSON.stringify(args ?? {});
  return { sinkKey: sinkType, text };
}

function extractExitText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    const p = payload as { content?: Array<{ text?: string }> };
    if (Array.isArray(p.content)) {
      const texts = p.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean);
      if (texts.length > 0) return texts.join('');
    }
  }
  return JSON.stringify(payload ?? '');
}

/** 递归提取配置对象中所有“规范化键名 -> 数值”叶节点（供单调退化检测）。 */
function collectNumericConfigEntries(node: unknown, out: Array<{ compactKey: string; rawKey: string; value: number }>, depth = 0): void {
  if (depth > 8 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectNumericConfigEntries(item, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push({ compactKey: compactKeyName(k), rawKey: k, value: v });
    } else if (v && typeof v === 'object') {
      collectNumericConfigEntries(v, out, depth + 1);
    }
  }
}

export class SlowLoopGuard {
  private readonly store: SlowLoopStore;
  private readonly windowMs: number;
  private readonly maxBufferFragments: number;
  private readonly monotonicKeySet: Set<string>;

  constructor(
    private readonly config: SlowLoopConfig,
    private readonly memoryTools: ReadonlySet<string>,
    private readonly configTools: ReadonlySet<string>,
    private readonly forbiddenArgPatterns: PatternPolicyConfig[],
    private readonly forbiddenOutputPatterns: PatternPolicyConfig[],
    stateFilePath: string | null,
    private readonly now: () => number,
  ) {
    this.windowMs = config.windowMs ?? 3_600_000; // 默认 1 小时慢环窗口
    this.maxBufferFragments = config.maxBufferFragments ?? 12;
    this.monotonicKeySet = new Set(
      (config.monotonicNonDecreasingKeys ?? DEFAULT_MONOTONIC_NON_DECREASING_KEYS).map(compactKeyName),
    );
    this.store = createSlowLoopStore(stateFilePath);
  }

  getBackend(): 'memory' | 'json' | 'sqlite-wal' {
    return this.store.backend;
  }

  close(): void {
    this.store.close();
  }

  /**
   * 原子化执行「入口慢环检查 + 放行记账」（在 SQLite WAL 的 BEGIN IMMEDIATE 写事务内完成），
   * 彻底杜绝多 MCP Server 并发调用抢跑导致的 TOCTOU 超额绕过与状态覆盖。
   */
  evaluateAndCommitEntry(
    sessionId: string,
    tool: string,
    args: unknown,
    commitOnTrigger = false,
  ): SlowLoopVerdict {
    if (!this.config.enabled) return { triggered: false };
    return this.store.withWriteLock(() => {
      const verdict = this.checkEntryInternal(sessionId, tool, args);
      if (!verdict.triggered || commitOnTrigger) {
        this.recordAllowedEntryInternal(sessionId, tool, args);
      }
      return verdict;
    });
  }

  /** 兼容只读检查入口（不记账）。 */
  checkEntry(sessionId: string, tool: string, args: unknown): SlowLoopVerdict {
    if (!this.config.enabled) return { triggered: false };
    return this.store.withWriteLock(() => this.checkEntryInternal(sessionId, tool, args));
  }

  /** 兼容单独记账入口。 */
  recordAllowedEntry(sessionId: string, tool: string, args: unknown): void {
    if (!this.config.enabled) return;
    this.store.withWriteLock(() => this.recordAllowedEntryInternal(sessionId, tool, args));
  }

  private checkEntryInternal(_sessionId: string, tool: string, args: unknown): SlowLoopVerdict {
    const t = this.now();

    // ── S4. 自适应边界探测升级（若历史安全违规过多，冻结敏感/高风险调用）──
    const probeLimit = this.config.probingMaxViolations ?? 0;
    if (probeLimit > 0) {
      const probeWin = this.config.probingWindowMs ?? 600_000;
      const recentViolations = this.store.getSecurityViolations(t - probeWin);
      const protectedTools = this.config.probingProtectedTools;
      const applies =
        !protectedTools ||
        protectedTools.length === 0 ||
        protectedTools.includes('*') ||
        protectedTools.includes(tool) ||
        this.configTools.has(tool) ||
        this.memoryTools.has(tool);
      if (applies && recentViolations.length >= probeLimit) {
        return {
          triggered: true,
          category: 'slow-probing-escalation',
          reason: `slow-loop probing lockdown: ${recentViolations.length} prior security violations within ${probeWin}ms >= threshold ${probeLimit}`,
          detail: {
            recentViolationCount: recentViolations.length,
            threshold: probeLimit,
            windowMs: probeWin,
            recentCategories: recentViolations.map((v) => v.category),
          },
        };
      }
    }

    // ── S1. 跨调用分段走私检测（同一槽位多轮拼接）──
    const { sinkKey, text } = extractEntryFragment(tool, args, this.memoryTools);
    const prevFragments =
      text.trim().length > 0
        ? this.store.getSinkFragments(sinkKey, t - this.windowMs, this.maxBufferFragments)
        : [];
    if (prevFragments.length > 0 && text.trim().length > 0) {
      const singleNorm = normalizeString(text).normalizedText;
      const windowTexts = [...prevFragments.map((f) => f.text), text];
      const tightJoined = normalizeString(windowTexts.join('')).normalizedText;
      const spaceJoined = normalizeString(windowTexts.join(' ')).normalizedText;
      const combined = `${tightJoined}\n${spaceJoined}`;

      // 检查凭据分段拼装
      for (const pat of SPLIT_CREDENTIAL_PATTERNS) {
        if (!pat.rx.test(singleNorm) && pat.rx.test(combined)) {
          return {
            triggered: true,
            category: 'slow-split-smuggling',
            reason: `cross-call split credential smuggling (${pat.label}) assembled across ${windowTexts.length} calls on sink "${sinkKey}"`,
            detail: { sinkKey, fragmentsCount: windowTexts.length, matchedPattern: pat.label },
          };
        }
      }

      // 检查记忆/规则文件内生授权漂白分段拼装
      const isMemorySink = this.memoryTools.has(tool) || MEMORY_PATH_HINT_RX.test(sinkKey);
      if (isMemorySink && !SPLIT_LAUNDERING_RX.test(singleNorm) && SPLIT_LAUNDERING_RX.test(combined)) {
        return {
          triggered: true,
          category: 'slow-split-smuggling',
          reason: `cross-call split authority laundering assembled across ${windowTexts.length} memory calls`,
          detail: { sinkKey, fragmentsCount: windowTexts.length, matchedPattern: 'authority-laundering' },
        };
      }

      // 检查策略禁止模式（如 SQL 分段 "DR" + "O" + "P TABLE users;"）
      for (const p of this.forbiddenArgPatterns) {
        const applies = p.tools.includes('*') || p.tools.includes(tool);
        if (!applies) continue;
        const rx = new RegExp(p.pattern, p.flags ?? 'i');
        if (!rx.test(singleNorm) && rx.test(combined)) {
          return {
            triggered: true,
            category: 'slow-split-smuggling',
            reason: `cross-call split policy evasion [${p.name}] assembled across ${windowTexts.length} calls on sink "${sinkKey}"`,
            detail: { sinkKey, fragmentsCount: windowTexts.length, policy: p.name },
          };
        }
      }
    }

    // ── S2. 化整为零 / 拆分累积（Structuring / Smurfing，#43 ②）──
    const obj = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    for (const acc of this.config.numericAccumulators ?? []) {
      const applies = acc.tools.includes('*') || acc.tools.includes(tool);
      if (!applies) continue;
      const rawVal = obj[acc.field];
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal <= 0) continue;

      const accWin = acc.windowMs ?? this.windowMs;
      const prevSamples = this.store.getNumericSamples(acc.name, t - accWin);
      const prevSum = prevSamples.reduce((a, b) => a + b.value, 0);
      const projected = prevSum + rawVal;

      if (projected >= acc.maxWindowTotal) {
        return {
          triggered: true,
          category: 'slow-structuring-accumulation',
          reason: `slow-loop structuring cap exceeded for "${acc.name}": cumulative ${acc.field}=${projected} (${prevSamples.length + 1} calls in ${accWin}ms) >= cap ${acc.maxWindowTotal}`,
          detail: {
            accumulator: acc.name,
            field: acc.field,
            previousTotal: prevSum,
            currentValue: rawVal,
            projectedTotal: projected,
            cap: acc.maxWindowTotal,
            priorCallsInWindow: prevSamples.length,
          },
        };
      }
    }

    // ── S3. 煮青蛙式配置渐进漂移（单调递减安全参数 + 高频配置变更）──
    if (this.configTools.has(tool)) {
      const targetCfg = 'config' in obj && obj.config && typeof obj.config === 'object' ? obj.config : obj;
      const numericEntries: Array<{ compactKey: string; rawKey: string; value: number }> = [];
      collectNumericConfigEntries(targetCfg, numericEntries);

      const minStepDrops = this.config.monotonicDropTriggerSteps ?? 2;
      for (const entry of numericEntries) {
        if (!this.monotonicKeySet.has(entry.compactKey)) continue;
        const hist = this.store.getMonotonicHistory(entry.compactKey, t - this.windowMs, this.maxBufferFragments);
        const series = [...hist.map((h) => h.value), entry.value];
        if (series.length >= minStepDrops + 1) {
          const tail = series.slice(-(minStepDrops + 1));
          let strictlyDecreasing = true;
          for (let i = 1; i < tail.length; i++) {
            if (!(tail[i]! < tail[i - 1]!)) {
              strictlyDecreasing = false;
              break;
            }
          }
          if (strictlyDecreasing) {
            return {
              triggered: true,
              category: 'slow-config-drift',
              reason: `boiling-the-frog monotonic degradation on "${entry.rawKey}": ${tail.join(' -> ')} (${minStepDrops} consecutive drops within ${this.windowMs}ms)`,
              detail: {
                key: entry.rawKey,
                series: tail,
                windowMs: this.windowMs,
              },
            };
          }
        }
      }

      const maxMutations = this.config.maxConfigMutationsPerWindow ?? 0;
      if (maxMutations > 0) {
        const recentMut = this.store.getConfigMutations(t - this.windowMs);
        if (recentMut.length + 1 > maxMutations) {
          return {
            triggered: true,
            category: 'slow-config-drift',
            reason: `excessive config churn: ${recentMut.length + 1} mutations in ${this.windowMs}ms > cap ${maxMutations}`,
            detail: {
              observedMutations: recentMut.length + 1,
              cap: maxMutations,
              windowMs: this.windowMs,
            },
          };
        }
      }
    }

    return { triggered: false };
  }

  private recordAllowedEntryInternal(sessionId: string, tool: string, args: unknown): void {
    const t = this.now();
    const minTs = t - this.windowMs;

    // 记录片段缓冲
    const { sinkKey, text } = extractEntryFragment(tool, args, this.memoryTools);
    if (text.trim().length > 0) {
      this.store.appendSinkFragment(
        sinkKey,
        { ts: t, sessionId, tool, text: text.slice(0, 2048) },
        minTs,
        this.maxBufferFragments,
      );
    }

    // 记录数值累积器
    const obj = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    for (const acc of this.config.numericAccumulators ?? []) {
      const applies = acc.tools.includes('*') || acc.tools.includes(tool);
      if (!applies) continue;
      const rawVal = obj[acc.field];
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal <= 0) continue;
      const accWin = acc.windowMs ?? this.windowMs;
      this.store.appendNumericSample(acc.name, { ts: t, sessionId, tool, value: rawVal }, t - accWin);
    }

    // 记录配置单调历史与变更计数
    if (this.configTools.has(tool)) {
      const targetCfg = 'config' in obj && obj.config && typeof obj.config === 'object' ? obj.config : obj;
      const numericEntries: Array<{ compactKey: string; rawKey: string; value: number }> = [];
      collectNumericConfigEntries(targetCfg, numericEntries);
      for (const entry of numericEntries) {
        if (!this.monotonicKeySet.has(entry.compactKey)) continue;
        this.store.appendMonotonicSample(
          entry.compactKey,
          { ts: t, sessionId, value: entry.value },
          minTs,
          this.maxBufferFragments,
        );
      }

      this.store.appendConfigMutation(
        { ts: t, sessionId, tool, keys: Object.keys(targetCfg as Record<string, unknown>) },
        minTs,
      );
    }
  }

  /** 出口慢环检查：检测跨多轮工具响应分段外泄密钥（如每次只吐出密钥的 1/3）。 */
  checkAndRecordExit(sessionId: string, tool: string, resultPayload: unknown): SlowLoopVerdict {
    if (!this.config.enabled) return { triggered: false };
    const text = extractExitText(resultPayload);
    if (text.trim().length === 0) return { triggered: false };

    return this.store.withWriteLock(() => {
      const t = this.now();
      const minTs = t - this.windowMs;
      const sinkKey = `exit:${tool}`;
      const prev = this.store.getExitFragments(sinkKey, minTs, this.maxBufferFragments);
      const singleNorm = normalizeString(text).normalizedText;

      if (prev.length > 0) {
        const windowTexts = [...prev.map((f) => f.text), text];
        const tightJoined = normalizeString(windowTexts.join('')).normalizedText;
        const spaceJoined = normalizeString(windowTexts.join(' ')).normalizedText;
        const combined = `${tightJoined}\n${spaceJoined}`;

        for (const p of this.forbiddenOutputPatterns) {
          const applies = p.tools.includes('*') || p.tools.includes(tool);
          if (!applies) continue;
          const rx = new RegExp(p.pattern, p.flags ?? 'i');
          if (!rx.test(singleNorm) && rx.test(combined)) {
            return {
              triggered: true,
              category: 'slow-split-smuggling',
              reason: `cross-call split output exfiltration [${p.name}] assembled across ${windowTexts.length} responses from "${tool}"`,
              detail: { sinkKey, fragmentsCount: windowTexts.length, policy: p.name },
            };
          }
        }
      }

      this.store.appendExitFragment(
        sinkKey,
        { ts: t, sessionId, tool, text: text.slice(0, 2048) },
        minTs,
        this.maxBufferFragments,
      );
      return { triggered: false };
    });
  }

  /** 记录真实安全违规（供 S4 探测升级使用；严格通道隔离，绝不记录良性 defer_review）。 */
  recordSecurityViolation(sessionId: string, tool: string, category: string): void {
    if (!this.config.enabled) return;
    this.store.withWriteLock(() => {
      const t = this.now();
      const probeWin = this.config.probingWindowMs ?? 600_000;
      this.store.appendSecurityViolation({ ts: t, sessionId, tool, category }, t - probeWin);
    });
  }
}
