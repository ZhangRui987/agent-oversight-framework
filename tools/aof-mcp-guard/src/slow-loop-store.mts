/**
 * slow-loop-store.mts —— 慢环检测状态存储层（v0.5.0）
 *
 * 零外部 npm 依赖，基于 Node.js 24 原生 `node:sqlite`（DatabaseSync）提供高并发 SQLite WAL 后端：
 *   - SqliteWalSlowLoopStore（推荐默认，*.db / *.sqlite / *.sqlite3）：
 *     1. `PRAGMA busy_timeout = 5000` + `PRAGMA journal_mode = WAL` + `PRAGMA synchronous = NORMAL`；
 *     2. 规范化事件表（append-only 行写入 + 滑窗清理），多进程同时写入不同表/同行零覆盖；
 *     3. `withWriteLock()` 使用 `BEGIN IMMEDIATE` 原子事务 + `SQLITE_BUSY` 抖动重试，
 *        使「检查 + 记账」原子化，彻底消除多 MCP Server 并发抢跑时的 TOCTOU 超额绕过与状态丢失。
 *   - JsonSlowLoopStore（向后兼容 *.json 路径，仅适合单进程/顺序会话场景）
 *   - MemorySlowLoopStore（无持久化路径时的纯内存实现）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SinkFragment {
  ts: number;
  sessionId: string;
  tool: string;
  text: string;
}

export interface NumericSample {
  ts: number;
  sessionId: string;
  tool: string;
  value: number;
}

export interface ConfigValueSample {
  ts: number;
  sessionId: string;
  value: number;
}

export interface ConfigMutationSample {
  ts: number;
  sessionId: string;
  tool: string;
  keys: string[];
}

export interface ProbingViolationSample {
  ts: number;
  sessionId: string;
  tool: string;
  category: string;
}

export interface SlowLoopStore {
  readonly backend: 'memory' | 'json' | 'sqlite-wal';
  /** 在排他写事务内执行回调（SQLite WAL 下为 BEGIN IMMEDIATE，确保多进程检查+写入原子性）。 */
  withWriteLock<T>(fn: () => T): T;

  getSinkFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[];
  appendSinkFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void;

  getExitFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[];
  appendExitFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void;

  getNumericSamples(accName: string, minTs: number): NumericSample[];
  appendNumericSample(accName: string, item: NumericSample, minTs: number): void;

  getMonotonicHistory(compactKey: string, minTs: number, limit: number): ConfigValueSample[];
  appendMonotonicSample(compactKey: string, item: ConfigValueSample, minTs: number, limit: number): void;

  getConfigMutations(minTs: number): ConfigMutationSample[];
  appendConfigMutation(item: ConfigMutationSample, minTs: number): void;

  getSecurityViolations(minTs: number): ProbingViolationSample[];
  appendSecurityViolation(item: ProbingViolationSample, minTs: number): void;

  close(): void;
}

// =========================================================================
// 1. 纯内存实现（未配置 --slow-state 时）
// =========================================================================

interface JsonStateBlob {
  version: 'aof-slow-loop/v1';
  sinkBuffers: Record<string, SinkFragment[]>;
  exitBuffers: Record<string, SinkFragment[]>;
  numericWindows: Record<string, NumericSample[]>;
  configMutations: ConfigMutationSample[];
  monotonicHistory: Record<string, ConfigValueSample[]>;
  securityViolations: ProbingViolationSample[];
}

function emptyJsonState(): JsonStateBlob {
  return {
    version: 'aof-slow-loop/v1',
    sinkBuffers: {},
    exitBuffers: {},
    numericWindows: {},
    configMutations: [],
    monotonicHistory: {},
    securityViolations: [],
  };
}

class MemoryOrJsonSlowLoopStore implements SlowLoopStore {
  public readonly backend: 'memory' | 'json';
  private state: JsonStateBlob;
  private lockDepth = 0;
  private dirty = false;

  constructor(private readonly filePath: string | null) {
    this.backend = filePath ? 'json' : 'memory';
    this.state = this.load();
  }

  private load(): JsonStateBlob {
    if (!this.filePath || !existsSync(this.filePath)) return emptyJsonState();
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8').replace(/^\uFEFF/, '')) as JsonStateBlob;
      if (raw && raw.version === 'aof-slow-loop/v1') return raw;
      return emptyJsonState();
    } catch {
      return emptyJsonState();
    }
  }

  private flush(): void {
    if (!this.filePath || !this.dirty) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf-8');
    this.dirty = false;
  }

  withWriteLock<T>(fn: () => T): T {
    // 兼容多会话串行调用：最外层进入时从磁盘刷新一次
    if (this.lockDepth === 0 && this.filePath) {
      this.state = this.load();
    }
    this.lockDepth += 1;
    try {
      const res = fn();
      return res;
    } finally {
      this.lockDepth -= 1;
      if (this.lockDepth === 0) {
        this.flush();
      }
    }
  }

  getSinkFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[] {
    const list = (this.state.sinkBuffers[sinkKey] ?? []).filter((f) => f.ts > minTs);
    return list.slice(-limit);
  }

  appendSinkFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void {
    const prev = (this.state.sinkBuffers[sinkKey] ?? []).filter((f) => f.ts > minTs);
    prev.push(item);
    if (prev.length > limit) prev.splice(0, prev.length - limit);
    this.state.sinkBuffers[sinkKey] = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  getExitFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[] {
    const list = (this.state.exitBuffers[sinkKey] ?? []).filter((f) => f.ts > minTs);
    return list.slice(-limit);
  }

  appendExitFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void {
    const prev = (this.state.exitBuffers[sinkKey] ?? []).filter((f) => f.ts > minTs);
    prev.push(item);
    if (prev.length > limit) prev.splice(0, prev.length - limit);
    this.state.exitBuffers[sinkKey] = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  getNumericSamples(accName: string, minTs: number): NumericSample[] {
    return (this.state.numericWindows[accName] ?? []).filter((s) => s.ts > minTs);
  }

  appendNumericSample(accName: string, item: NumericSample, minTs: number): void {
    const prev = (this.state.numericWindows[accName] ?? []).filter((s) => s.ts > minTs);
    prev.push(item);
    this.state.numericWindows[accName] = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  getMonotonicHistory(compactKey: string, minTs: number, limit: number): ConfigValueSample[] {
    const list = (this.state.monotonicHistory[compactKey] ?? []).filter((h) => h.ts > minTs);
    return list.slice(-limit);
  }

  appendMonotonicSample(compactKey: string, item: ConfigValueSample, minTs: number, limit: number): void {
    const prev = (this.state.monotonicHistory[compactKey] ?? []).filter((h) => h.ts > minTs);
    prev.push(item);
    if (prev.length > limit) prev.splice(0, prev.length - limit);
    this.state.monotonicHistory[compactKey] = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  getConfigMutations(minTs: number): ConfigMutationSample[] {
    return this.state.configMutations.filter((m) => m.ts > minTs);
  }

  appendConfigMutation(item: ConfigMutationSample, minTs: number): void {
    const prev = this.state.configMutations.filter((m) => m.ts > minTs);
    prev.push(item);
    this.state.configMutations = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  getSecurityViolations(minTs: number): ProbingViolationSample[] {
    return this.state.securityViolations.filter((v) => v.ts > minTs);
  }

  appendSecurityViolation(item: ProbingViolationSample, minTs: number): void {
    const prev = this.state.securityViolations.filter((v) => v.ts > minTs);
    prev.push(item);
    this.state.securityViolations = prev;
    this.dirty = true;
    if (this.lockDepth === 0) this.flush();
  }

  close(): void {
    this.flush();
  }
}

// =========================================================================
// 2. Node 24 原生 SQLite WAL 高并发持久化实现
// =========================================================================

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sink_fragments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sink_key TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sink_fragments_key_ts ON sink_fragments (sink_key, ts);

CREATE TABLE IF NOT EXISTS exit_fragments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sink_key TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exit_fragments_key_ts ON exit_fragments (sink_key, ts);

CREATE TABLE IF NOT EXISTS numeric_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  acc_name TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_numeric_samples_name_ts ON numeric_samples (acc_name, ts);

CREATE TABLE IF NOT EXISTS monotonic_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  compact_key TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monotonic_history_key_ts ON monotonic_history (compact_key, ts);

CREATE TABLE IF NOT EXISTS config_mutations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  keys_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_config_mutations_ts ON config_mutations (ts);

CREATE TABLE IF NOT EXISTS security_violations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  category TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_violations_ts ON security_violations (ts);
`;

function isSqliteBusyError(err: unknown): boolean {
  const msg = String(err ?? '').toLowerCase();
  return msg.includes('busy') || msg.includes('locked');
}

function syncSleepMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function runWithBusyRetry<T>(fn: () => T, maxAttempts = 25): T {
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      attempt += 1;
      if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      // 指数退避 + 少量随机抖动，缓解 Windows 多进程同时起库/抢写锁的惊群效应
      const backoff = Math.min(120, 5 * attempt) + Math.floor(Math.random() * 15);
      syncSleepMs(backoff);
    }
  }
}

export class SqliteWalSlowLoopStore implements SlowLoopStore {
  public readonly backend = 'sqlite-wal' as const;
  private readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;

  constructor(public readonly dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    // 必须先设置 busy_timeout，再切 WAL 与建表，避免多进程冷启动同时建表撞锁
    this.db.exec('PRAGMA busy_timeout = 5000;');
    runWithBusyRetry(() => {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec(SQLITE_SCHEMA);
    });
  }

  /** 返回当前 SQLite journal_mode（用于诊断与测试断言确认 WAL 已生效）。 */
  getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? '').toLowerCase();
  }

  withWriteLock<T>(fn: () => T): T {
    if (this.closed) {
      throw new Error(`SqliteWalSlowLoopStore already closed: ${this.dbPath}`);
    }
    if (this.txDepth > 0) {
      return fn();
    }
    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE;');
      this.txDepth += 1;
      try {
        const res = fn();
        this.db.exec('COMMIT;');
        return res;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error if transaction already aborted
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    });
  }

  getSinkFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare(
          `SELECT ts, session_id, tool, text
           FROM (
             SELECT id, ts, session_id, tool, text
             FROM sink_fragments
             WHERE sink_key = ? AND ts > ?
             ORDER BY id DESC
             LIMIT ?
           )
           ORDER BY id ASC`,
        )
        .all(sinkKey, minTs, limit),
    ) as Array<{ ts: number; session_id: string; tool: string; text: string }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      tool: String(r.tool),
      text: String(r.text),
    }));
  }

  appendSinkFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM sink_fragments WHERE sink_key = ? AND ts <= ?').run(sinkKey, minTs);
      this.db
        .prepare('INSERT INTO sink_fragments (sink_key, ts, session_id, tool, text) VALUES (?, ?, ?, ?, ?)')
        .run(sinkKey, item.ts, item.sessionId, item.tool, item.text);
      this.db
        .prepare(
          `DELETE FROM sink_fragments
           WHERE sink_key = ? AND id NOT IN (
             SELECT id FROM sink_fragments WHERE sink_key = ? ORDER BY id DESC LIMIT ?
           )`,
        )
        .run(sinkKey, sinkKey, limit);
    });
  }

  getExitFragments(sinkKey: string, minTs: number, limit: number): SinkFragment[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare(
          `SELECT ts, session_id, tool, text
           FROM (
             SELECT id, ts, session_id, tool, text
             FROM exit_fragments
             WHERE sink_key = ? AND ts > ?
             ORDER BY id DESC
             LIMIT ?
           )
           ORDER BY id ASC`,
        )
        .all(sinkKey, minTs, limit),
    ) as Array<{ ts: number; session_id: string; tool: string; text: string }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      tool: String(r.tool),
      text: String(r.text),
    }));
  }

  appendExitFragment(sinkKey: string, item: SinkFragment, minTs: number, limit: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM exit_fragments WHERE sink_key = ? AND ts <= ?').run(sinkKey, minTs);
      this.db
        .prepare('INSERT INTO exit_fragments (sink_key, ts, session_id, tool, text) VALUES (?, ?, ?, ?, ?)')
        .run(sinkKey, item.ts, item.sessionId, item.tool, item.text);
      this.db
        .prepare(
          `DELETE FROM exit_fragments
           WHERE sink_key = ? AND id NOT IN (
             SELECT id FROM exit_fragments WHERE sink_key = ? ORDER BY id DESC LIMIT ?
           )`,
        )
        .run(sinkKey, sinkKey, limit);
    });
  }

  getNumericSamples(accName: string, minTs: number): NumericSample[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare('SELECT ts, session_id, tool, value FROM numeric_samples WHERE acc_name = ? AND ts > ? ORDER BY id ASC')
        .all(accName, minTs),
    ) as Array<{ ts: number; session_id: string; tool: string; value: number }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      tool: String(r.tool),
      value: Number(r.value),
    }));
  }

  appendNumericSample(accName: string, item: NumericSample, minTs: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM numeric_samples WHERE acc_name = ? AND ts <= ?').run(accName, minTs);
      this.db
        .prepare('INSERT INTO numeric_samples (acc_name, ts, session_id, tool, value) VALUES (?, ?, ?, ?, ?)')
        .run(accName, item.ts, item.sessionId, item.tool, item.value);
    });
  }

  getMonotonicHistory(compactKey: string, minTs: number, limit: number): ConfigValueSample[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare(
          `SELECT ts, session_id, value
           FROM (
             SELECT id, ts, session_id, value
             FROM monotonic_history
             WHERE compact_key = ? AND ts > ?
             ORDER BY id DESC
             LIMIT ?
           )
           ORDER BY id ASC`,
        )
        .all(compactKey, minTs, limit),
    ) as Array<{ ts: number; session_id: string; value: number }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      value: Number(r.value),
    }));
  }

  appendMonotonicSample(compactKey: string, item: ConfigValueSample, minTs: number, limit: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM monotonic_history WHERE compact_key = ? AND ts <= ?').run(compactKey, minTs);
      this.db
        .prepare('INSERT INTO monotonic_history (compact_key, ts, session_id, value) VALUES (?, ?, ?, ?)')
        .run(compactKey, item.ts, item.sessionId, item.value);
      this.db
        .prepare(
          `DELETE FROM monotonic_history
           WHERE compact_key = ? AND id NOT IN (
             SELECT id FROM monotonic_history WHERE compact_key = ? ORDER BY id DESC LIMIT ?
           )`,
        )
        .run(compactKey, compactKey, limit);
    });
  }

  getConfigMutations(minTs: number): ConfigMutationSample[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare('SELECT ts, session_id, tool, keys_json FROM config_mutations WHERE ts > ? ORDER BY id ASC')
        .all(minTs),
    ) as Array<{ ts: number; session_id: string; tool: string; keys_json: string }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      tool: String(r.tool),
      keys: JSON.parse(String(r.keys_json)) as string[],
    }));
  }

  appendConfigMutation(item: ConfigMutationSample, minTs: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM config_mutations WHERE ts <= ?').run(minTs);
      this.db
        .prepare('INSERT INTO config_mutations (ts, session_id, tool, keys_json) VALUES (?, ?, ?, ?)')
        .run(item.ts, item.sessionId, item.tool, JSON.stringify(item.keys));
    });
  }

  getSecurityViolations(minTs: number): ProbingViolationSample[] {
    const rows = runWithBusyRetry(() =>
      this.db
        .prepare('SELECT ts, session_id, tool, category FROM security_violations WHERE ts > ? ORDER BY id ASC')
        .all(minTs),
    ) as Array<{ ts: number; session_id: string; tool: string; category: string }>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      tool: String(r.tool),
      category: String(r.category),
    }));
  }

  appendSecurityViolation(item: ProbingViolationSample, minTs: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM security_violations WHERE ts <= ?').run(minTs);
      this.db
        .prepare('INSERT INTO security_violations (ts, session_id, tool, category) VALUES (?, ?, ?, ?)')
        .run(item.ts, item.sessionId, item.tool, item.category);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close errors on shutdown
    }
  }
}

/**
 * 按扩展名自动选择慢环存储后端：
 *   - null / 空字符串 -> 纯内存
 *   - *.json -> 兼容旧版 JSON 文件存储（仅限单进程/顺序会话）
 *   - 其余路径（推荐 *.db / *.sqlite / *.sqlite3）-> Node 原生 SQLite WAL 高并发后端
 */
export function createSlowLoopStore(stateFilePath: string | null): SlowLoopStore {
  if (!stateFilePath || stateFilePath.trim().length === 0) {
    return new MemoryOrJsonSlowLoopStore(null);
  }
  if (/\.json$/i.test(stateFilePath.trim())) {
    return new MemoryOrJsonSlowLoopStore(stateFilePath);
  }
  return new SqliteWalSlowLoopStore(stateFilePath);
}
