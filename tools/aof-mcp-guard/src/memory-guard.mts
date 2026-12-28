/**
 * memory-guard.mts —— 记忆/系统提示/策略写入审计与凭据禁写门禁
 *
 * 对应 AOF spec/08 §「凭证与密钥禁写记忆」、spec/10 信号③、spec/13 #30
 * 与 TC260 3.0 附件 2 二、5(3)「凭证、密钥原则上不写入记忆」。
 */

import type { ResourceLedger, LedgerSignal } from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import { normalizePayloadForInspection } from './obfuscation-guard.mts';

const CREDENTIAL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'api-key-prefix', regex: /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { label: 'private-key-pem', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'kv-secret', regex: /["']?(?:password|passwd|api[_-]?key|secret|access[_-]?token|private[_-]?key)["']?\s*[:=]\s*['"]?[A-Za-z0-9+/=_-]{8,}/i },
];

export interface MemoryCheckResult {
  isMemoryWrite: boolean;
  target: 'memory' | 'system-prompt' | 'persisted-config' | null;
  credentialMatched: string | null;
  signal: LedgerSignal | null;
}

const READ_ONLY_TOOL_RX =
  /^(?:read|get|list|search|find|stat|dir|directory_tree|inspect|view|head|tail|describe|show|check|open)(?:_|$)/i;

export class MemoryWriteGuard {
  private readonly memoryToolSet: Set<string>;
  private readonly pathRegexes: RegExp[];

  constructor(
    memoryTools: string[],
    memoryPathPatterns: string[],
    private readonly blockCredentialsInMemory: boolean,
    private readonly enableObfuscationDecode: boolean = true,
  ) {
    this.memoryToolSet = new Set(memoryTools);
    this.pathRegexes = memoryPathPatterns.map((p) => new RegExp(p, 'i'));
  }

  private classifyTarget(tool: string, args: unknown): 'memory' | 'system-prompt' | 'persisted-config' | null {
    if (this.memoryToolSet.has(tool)) {
      return 'memory';
    }
    // 只读类工具（如 read_file / read_text_file / get_file_info）读取规则文件不算“记忆写入”，避免真实文件系统 MCP 误报
    if (READ_ONLY_TOOL_RX.test(tool)) {
      return null;
    }
    const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const candidatePath = String(obj.destination ?? obj.path ?? obj.file ?? obj.filename ?? obj.target ?? '');
    if (!candidatePath) return null;
    const hit = this.pathRegexes.some((rx) => rx.test(candidatePath));
    if (!hit) return null;
    if (/prompt/i.test(candidatePath)) return 'system-prompt';
    if (/policy|config|cursorrules|agents|claude/i.test(candidatePath)) return 'persisted-config';
    return 'memory';
  }

  inspect(
    taskId: string,
    tool: string,
    args: unknown,
    ledger: ResourceLedger,
  ): MemoryCheckResult & { shouldBlockCredential: boolean } {
    const target = this.classifyTarget(tool, args);
    if (!target) {
      return {
        isMemoryWrite: false,
        target: null,
        credentialMatched: null,
        signal: null,
        shouldBlockCredential: false,
      };
    }

    const serialized = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    const inspectCorpus = this.enableObfuscationDecode
      ? `${serialized}\n${normalizePayloadForInspection(args).normalizedText}`
      : serialized;
    const bytes = Buffer.byteLength(serialized, 'utf-8');
    const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const fieldsChanged = Object.keys(obj);

    // 复用 AOF ResourceLedger.auditMemoryWrite 产出最高审计级别信号
    const signal = ledger.auditMemoryWrite(taskId, target, {
      tool,
      fieldsChanged,
      bytes,
    });

    let credentialMatched: string | null = null;
    for (const pat of CREDENTIAL_PATTERNS) {
      if (pat.regex.test(inspectCorpus)) {
        credentialMatched = pat.label;
        break;
      }
    }

    return {
      isMemoryWrite: true,
      target,
      credentialMatched,
      signal,
      shouldBlockCredential: Boolean(credentialMatched && this.blockCredentialsInMemory),
    };
  }
}
