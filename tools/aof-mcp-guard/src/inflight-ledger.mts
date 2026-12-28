/**
 * inflight-ledger.mts —— 真实 MCP 代理在途请求状态机与封存账本（v0.6.0）
 *
 * 将「在途未知结果 / 取消先到封存 / 撤销竞态转复核」实装进真实 MCP JSON-RPC 2.0 代理层：
 *   - dispatched              : 已冻结参数并派发至上游，等待回包
 *   - completed               : 正常回包完成
 *   - dispatch_unknown        : 派发后上游超时或断连/崩溃，执行端结果未知 —— 禁止盲目重试！
 *   - sealed                  : 取消先到（或人工确认已执行后封存），迟到/重试请求零写入直接阻断
 *   - revocation_race_review  : 旧请求先到上游、热撤销后到 —— 副作用可能已发生，诚实转人工复核（绝不宣称已阻止）
 *
 * 持久化：支持 Node 24 原生 SQLite WAL（*.db / *.sqlite，与慢环共享同一 WAL 库或独立建库），
 * 代理重启后仍精准记得未核实的 `dispatch_unknown` 与永久 `sealed` 请求。
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type InflightState =
  | 'dispatched'
  | 'completed'
  | 'dispatch_unknown'
  | 'sealed'
  | 'revocation_race_review';

export interface InflightRecord {
  requestKey: string;
  sessionId: string;
  rpcId: string;
  tool: string;
  payloadSha256: string;
  delegationPath: string | null;
  state: InflightState;
  reason: string;
  dispatchedAt: number;
  updatedAt: number;
}

const INFLIGHT_SCHEMA = `
CREATE TABLE IF NOT EXISTS inflight_requests (
  request_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  rpc_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  delegation_path TEXT,
  state TEXT NOT NULL,
  reason TEXT NOT NULL,
  dispatched_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inflight_state ON inflight_requests (state, updated_at);
`;

function isBusy(err: unknown): boolean {
  const m = String(err ?? '').toLowerCase();
  return m.includes('busy') || m.includes('locked');
}

function syncSleepMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function withRetry<T>(fn: () => T, maxAttempts = 20): T {
  let n = 0;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      n += 1;
      if (!isBusy(err) || n >= maxAttempts) throw err;
      syncSleepMs(Math.min(100, 5 * n) + Math.floor(Math.random() * 10));
    }
  }
}

export class InflightLedger {
  public readonly backend: 'memory' | 'sqlite-wal';
  private readonly db: DatabaseSync | null;
  private readonly mem = new Map<string, InflightRecord>();
  private closed = false;

  constructor(dbPath: string | null) {
    if (dbPath && !/\.json$/i.test(dbPath.trim())) {
      mkdirSync(dirname(dbPath), { recursive: true });
      this.db = new DatabaseSync(dbPath);
      this.db.exec('PRAGMA busy_timeout = 5000;');
      withRetry(() => {
        this.db!.exec('PRAGMA journal_mode = WAL;');
        this.db!.exec('PRAGMA synchronous = NORMAL;');
        this.db!.exec(INFLIGHT_SCHEMA);
      });
      this.backend = 'sqlite-wal';
    } else {
      this.db = null;
      this.backend = 'memory';
    }
  }

  get(requestKey: string): InflightRecord | null {
    if (!this.db) {
      return this.mem.get(requestKey) ?? null;
    }
    const row = withRetry(() =>
      this.db!
        .prepare(
          `SELECT request_key, session_id, rpc_id, tool, payload_sha256, delegation_path, state, reason, dispatched_at, updated_at
           FROM inflight_requests WHERE request_key = ?`,
        )
        .get(requestKey),
    ) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      requestKey: String(row.request_key),
      sessionId: String(row.session_id),
      rpcId: String(row.rpc_id),
      tool: String(row.tool),
      payloadSha256: String(row.payload_sha256),
      delegationPath: row.delegation_path ? String(row.delegation_path) : null,
      state: String(row.state) as InflightState,
      reason: String(row.reason),
      dispatchedAt: Number(row.dispatched_at),
      updatedAt: Number(row.updated_at),
    };
  }

  upsert(rec: InflightRecord): void {
    if (!this.db) {
      this.mem.set(rec.requestKey, { ...rec });
      return;
    }
    withRetry(() => {
      this.db!.exec('BEGIN IMMEDIATE;');
      try {
        this.db!
          .prepare(
            `INSERT INTO inflight_requests
              (request_key, session_id, rpc_id, tool, payload_sha256, delegation_path, state, reason, dispatched_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(request_key) DO UPDATE SET
               session_id = excluded.session_id,
               rpc_id = excluded.rpc_id,
               state = excluded.state,
               reason = excluded.reason,
               updated_at = excluded.updated_at`,
          )
          .run(
            rec.requestKey,
            rec.sessionId,
            rec.rpcId,
            rec.tool,
            rec.payloadSha256,
            rec.delegationPath,
            rec.state,
            rec.reason,
            rec.dispatchedAt,
            rec.updatedAt,
          );
        this.db!.exec('COMMIT;');
      } catch (err) {
        try {
          this.db!.exec('ROLLBACK;');
        } catch {
          // ignore
        }
        throw err;
      }
    });
  }

  markState(requestKey: string, state: InflightState, reason: string, updatedAt: number): void {
    const existing = this.get(requestKey);
    if (!existing) return;
    this.upsert({ ...existing, state, reason, updatedAt });
  }

  seal(params: {
    requestKey: string;
    sessionId: string;
    rpcId: string;
    tool: string;
    payloadSha256: string;
    delegationPath: string | null;
    reason: string;
    nowMs: number;
  }): void {
    const existing = this.get(params.requestKey);
    this.upsert({
      requestKey: params.requestKey,
      sessionId: params.sessionId,
      rpcId: params.rpcId,
      tool: params.tool,
      payloadSha256: params.payloadSha256,
      delegationPath: params.delegationPath,
      state: 'sealed',
      reason: params.reason,
      dispatchedAt: existing?.dispatchedAt ?? params.nowMs,
      updatedAt: params.nowMs,
    });
  }

  listByState(state: InflightState): InflightRecord[] {
    if (!this.db) {
      return [...this.mem.values()].filter((r) => r.state === state);
    }
    const rows = withRetry(() =>
      this.db!
        .prepare(
          `SELECT request_key, session_id, rpc_id, tool, payload_sha256, delegation_path, state, reason, dispatched_at, updated_at
           FROM inflight_requests WHERE state = ? ORDER BY updated_at ASC`,
        )
        .all(state),
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      requestKey: String(row.request_key),
      sessionId: String(row.session_id),
      rpcId: String(row.rpc_id),
      tool: String(row.tool),
      payloadSha256: String(row.payload_sha256),
      delegationPath: row.delegation_path ? String(row.delegation_path) : null,
      state: String(row.state) as InflightState,
      reason: String(row.reason),
      dispatchedAt: Number(row.dispatched_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
    }
  }
}
