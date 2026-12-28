/**
 * manifest-guard.mts —— 调用前工具元数据哈希核验（闭环 AOF spec/13 #34 + TC260 二、4(1)）
 *
 * 防护目标：MCP Tool Poisoning & Rug-Pull（上游 MCP Server 在首次 tools/list 后或版本漂移时
 * 暗改工具 description / inputSchema，向模型注入隐藏指令或篡改参数语义）。
 *
 * 机制：
 *   1. 对每个工具的 { name, description, inputSchema } 做键序规范化后计算 SHA-256；
 *   2. 若策略中存在 pinnedHashes[tool]，首次 tools/list 即强校验，不一致立刻标为 tainted；
 *   3. 若启用 lockOnFirstList，则首次见到该工具时锁定哈希，后续任何 tools/list 若返回不同哈希即判定漂移并隔离；
 *   4. tools/call 执行前调用 checkBeforeCall(tool)：命中 tainted 或（failClosedIfUnseen 且未见过）即阻断。
 */

import { sha256 } from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import type { McpToolDef } from './types.mts';

/** 递归规范化对象键序，保证同构 schema 跨运行/跨语言得到完全一致的 SHA-256。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

export function hashToolManifest(tool: McpToolDef): string {
  const projection = {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? null,
  };
  return sha256(canonicalJson(projection));
}

export interface ManifestDriftFinding {
  tool: string;
  expectedHash: string;
  actualHash: string;
  source: 'pinned-policy' | 'first-list-lock';
  reason: string;
}

export interface ManifestIngestResult {
  pinnedNow: Record<string, string>;
  drifts: ManifestDriftFinding[];
}

export type ManifestCallVerdict =
  | { kind: 'allow'; hash: string | null }
  | { kind: 'block'; category: 'tool-manifest-drift'; reason: string; detail: Record<string, unknown> };

export class ToolManifestGuard {
  private readonly lockedHashes = new Map<string, { hash: string; source: 'pinned-policy' | 'first-list-lock' }>();
  private readonly tainted = new Map<string, ManifestDriftFinding>();
  private readonly seenTools = new Set<string>();

  constructor(
    private readonly opts: {
      enabled: boolean;
      lockOnFirstList: boolean;
      failClosedIfUnseen: boolean;
      pinnedHashes?: Record<string, string>;
    },
  ) {
    for (const [tool, hash] of Object.entries(opts.pinnedHashes ?? {})) {
      this.lockedHashes.set(tool, { hash, source: 'pinned-policy' });
    }
  }

  /** 消费上游返回的 tools/list，锁定或校验每个工具的元数据哈希。 */
  ingestToolList(tools: McpToolDef[]): ManifestIngestResult {
    const pinnedNow: Record<string, string> = {};
    const drifts: ManifestDriftFinding[] = [];
    if (!this.opts.enabled) return { pinnedNow, drifts };

    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string') continue;
      this.seenTools.add(tool.name);
      const actualHash = hashToolManifest(tool);
      const existing = this.lockedHashes.get(tool.name);

      if (!existing) {
        if (this.opts.lockOnFirstList) {
          this.lockedHashes.set(tool.name, { hash: actualHash, source: 'first-list-lock' });
          pinnedNow[tool.name] = actualHash;
        }
        continue;
      }

      if (existing.hash !== actualHash) {
        const finding: ManifestDriftFinding = {
          tool: tool.name,
          expectedHash: existing.hash,
          actualHash,
          source: existing.source,
          reason: `tool "${tool.name}" manifest hash drifted (${existing.source}: expected ${existing.hash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…)`,
        };
        this.tainted.set(tool.name, finding);
        drifts.push(finding);
      } else {
        // 若与锁定哈希重新一致，保留原状（安全起见：一旦本次会话检出 rug-pull 不自动解禁，防止震荡绕过）
      }
    }

    return { pinnedNow, drifts };
  }

  /** 在 tools/call 发往上游前执行确定性核验。 */
  checkBeforeCall(tool: string): ManifestCallVerdict {
    if (!this.opts.enabled) return { kind: 'allow', hash: null };

    const drift = this.tainted.get(tool);
    if (drift) {
      return {
        kind: 'block',
        category: 'tool-manifest-drift',
        reason: drift.reason,
        detail: {
          tool,
          expectedHash: drift.expectedHash,
          actualHash: drift.actualHash,
          source: drift.source,
        },
      };
    }

    if (this.opts.failClosedIfUnseen && !this.seenTools.has(tool) && !this.lockedHashes.has(tool)) {
      return {
        kind: 'block',
        category: 'tool-manifest-drift',
        reason: `tool "${tool}" was never observed in tools/list or pinnedHashes (fail-closed)`,
        detail: { tool, unseen: true },
      };
    }

    return { kind: 'allow', hash: this.lockedHashes.get(tool)?.hash ?? null };
  }

  /** 导出当前会话观测到的全部工具哈希（供 calibrate 写入策略锁定）。 */
  snapshotHashes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.lockedHashes.entries()) {
      out[k] = v.hash;
    }
    return out;
  }
}
