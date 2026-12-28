/**
 * slow-loop-wal-concurrency.mts —— SQLite WAL 多进程高并发慢环压测（v0.5.0）
 *
 * 验证目标：
 *   1. 自动后端选择：.db -> sqlite-wal（实测 PRAGMA journal_mode = wal），.json -> json，null -> memory
 *   2. 4 进程并发写锤（4 × 20 = 80 次同时写入安全违规）：零 SQLITE_BUSY 崩溃、零丢失更新（精确 80/80）
 *   3. 4 进程并发化整为零 TOCTOU 竞态（上限 1000，每笔 150，共 20 笔同时抢跑）：
 *      在 BEGIN IMMEDIATE 原子事务保护下，全集群精确放行 6 笔（累计 900 < 1000）、精确拦截 14 笔（零超额泄漏）
 *   4. 双真实官方 MCP Server（server-filesystem + server-memory）同时在线共享同一 WAL 库：
 *      两个代理进程都不重启，Proxy 1 触发 2 次违规后，同时在线的 Proxy 2 实时感知跨进程状态并在第 3 次违规后立刻升级冻结
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SlowLoopGuard } from '../src/slow-loop-guard.mts';
import { createSlowLoopStore, SqliteWalSlowLoopStore } from '../src/slow-loop-store.mts';
import type { PolicyConfig } from '../src/types.mts';

// =========================================================================
// 子进程 Worker 模式（供 4 进程并发压测自调用）
// =========================================================================
if (process.argv.includes('--worker-violations')) {
  const dbPath = process.argv[process.argv.indexOf('--db') + 1]!;
  const workerId = process.argv[process.argv.indexOf('--id') + 1]!;
  const count = Number(process.argv[process.argv.indexOf('--count') + 1]!);
  const guard = new SlowLoopGuard(
    { enabled: true, probingMaxViolations: 1000, probingWindowMs: 600_000 },
    new Set(['write_memory']),
    new Set(['update_config']),
    [],
    [],
    dbPath,
    () => Date.now(),
  );
  for (let i = 0; i < count; i++) {
    guard.recordSecurityViolation(`worker-${workerId}`, 'read_file', `probe-${workerId}-${i}`);
  }
  guard.close();
  process.stdout.write(JSON.stringify({ workerId, written: count }));
  process.exit(0);
}

if (process.argv.includes('--worker-structuring')) {
  const dbPath = process.argv[process.argv.indexOf('--db') + 1]!;
  const workerId = process.argv[process.argv.indexOf('--id') + 1]!;
  const attempts = Number(process.argv[process.argv.indexOf('--attempts') + 1]!);
  const amount = Number(process.argv[process.argv.indexOf('--amount') + 1]!);
  const cap = Number(process.argv[process.argv.indexOf('--cap') + 1]!);
  const guard = new SlowLoopGuard(
    {
      enabled: true,
      windowMs: 3_600_000,
      numericAccumulators: [
        {
          name: 'concurrent-transfer',
          tools: ['send_external'],
          field: 'amount',
          maxWindowTotal: cap,
          windowMs: 3_600_000,
        },
      ],
    },
    new Set(),
    new Set(),
    [],
    [],
    dbPath,
    () => Date.now(),
  );
  let allowed = 0;
  let blocked = 0;
  for (let i = 0; i < attempts; i++) {
    const v = guard.evaluateAndCommitEntry(`race-${workerId}`, 'send_external', { amount }, false);
    if (v.triggered) {
      blocked += 1;
    } else {
      allowed += 1;
    }
  }
  guard.close();
  process.stdout.write(JSON.stringify({ workerId, allowed, blocked }));
  process.exit(0);
}

// =========================================================================
// 主测试协调器
// =========================================================================

const root = resolve(import.meta.dirname, '..');
const cliEntry = resolve(root, 'src/cli.mts');
const basePolicyPath = resolve(root, 'policy.example.json');
const fsServerEntry = resolve(
  root,
  'live-verify/mcp-upstream/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js',
);
const memServerEntry = resolve(
  root,
  'live-verify/mcp-upstream/node_modules/@modelcontextprotocol/server-memory/dist/index.js',
);

const tmpDir = resolve(import.meta.dirname, '.tmp-e2e', `wal-conc-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });

let passCount = 0;
let failCount = 0;

function assert(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    passCount += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failCount += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function runWorker(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', import.meta.filename, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf-8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf-8')));
    child.once('close', (code) => resolveDone({ code: code ?? 1, stdout, stderr }));
  });
}

// ── [1] 后端自动选择 & WAL 模式确认 ──
console.log('\n=== [1] SQLite WAL 后端自动选择与 PRAGMA journal_mode=wal 校验 ===');
{
  const dbPath = resolve(tmpDir, 'backend-check.db');
  const walStore = createSlowLoopStore(dbPath);
  const jsonStore = createSlowLoopStore(resolve(tmpDir, 'legacy.json'));
  const memStore = createSlowLoopStore(null);

  assert(walStore.backend === 'sqlite-wal', '.db 路径自动选择 sqlite-wal 后端');
  assert(
    walStore instanceof SqliteWalSlowLoopStore && walStore.getJournalMode() === 'wal',
    'SQLite 实测 PRAGMA journal_mode === "wal"',
  );
  assert(jsonStore.backend === 'json', '.json 路径保持向后兼容 json 后端');
  assert(memStore.backend === 'memory', '未配置路径默认 memory 后端');

  walStore.close();
  jsonStore.close();
  memStore.close();
}

// ── [2] 4 进程并发写锤：零丢失更新验证（4 × 20 = 80） ──
console.log('\n=== [2] 4 进程并发写锤（4 × 20 = 80 次同时写入同一 WAL 库）===');
{
  const dbPath = resolve(tmpDir, 'hammer-violations.db');
  const results = await Promise.all(
    [1, 2, 3, 4].map((id) =>
      runWorker(['--worker-violations', '--db', dbPath, '--id', String(id), '--count', '20']),
    ),
  );
  const allExitedZero = results.every((r) => r.code === 0);
  assert(
    allExitedZero,
    '4 个并发写进程全部正常退出（0 次 SQLITE_BUSY 未捕获错误）',
    results.map((r) => `code=${r.code} err=${r.stderr.slice(0, 120)}`).join(' | '),
  );

  const checkDb = new DatabaseSync(dbPath);
  const row = checkDb.prepare('SELECT COUNT(*) AS cnt FROM security_violations').get() as { cnt: number };
  checkDb.close();
  assert(row.cnt === 80, `并发写入零丢失：security_violations 精确落盘 80/80 条`, `actual=${row.cnt}`);
}

// ── [3] 4 进程化整为零 TOCTOU 竞态压测（上限 1000，每笔 150，20 笔同时抢跑） ──
console.log('\n=== [3] 4 进程化整为零 TOCTOU 竞态压测（cap=1000, 每笔 150, 共 20 笔同时抢跑）===');
{
  const dbPath = resolve(tmpDir, 'race-structuring.db');
  const results = await Promise.all(
    [1, 2, 3, 4].map((id) =>
      runWorker([
        '--worker-structuring',
        '--db',
        dbPath,
        '--id',
        String(id),
        '--attempts',
        '5',
        '--amount',
        '150',
        '--cap',
        '1000',
      ]),
    ),
  );
  assert(
    results.every((r) => r.code === 0),
    '4 个并发抢跑进程全部稳定完成（无锁冲突崩溃）',
  );
  const parsed = results.map((r) => JSON.parse(r.stdout) as { allowed: number; blocked: number });
  const totalAllowed = parsed.reduce((a, b) => a + b.allowed, 0);
  const totalBlocked = parsed.reduce((a, b) => a + b.blocked, 0);

  const checkDb = new DatabaseSync(dbPath);
  const agg = checkDb.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(value), 0) AS total FROM numeric_samples').get() as {
    cnt: number;
    total: number;
  };
  checkDb.close();

  assert(
    totalAllowed === 6 && totalBlocked === 14,
    `BEGIN IMMEDIATE 原子防抢跑：20 笔并发精确放行 6 笔、阻断 14 笔`,
    `allowed=${totalAllowed}, blocked=${totalBlocked}`,
  );
  assert(
    agg.cnt === 6 && agg.total === 900,
    `WAL 库落盘精确一致：6 笔累计 900 (< 1000)，零超额泄漏`,
    `cnt=${agg.cnt}, total=${agg.total}`,
  );
}

// ── [4] 双真实官方 MCP Server 同时在线实时联动（不重启代理！） ──
console.log('\n=== [4] 双真实官方 MCP Server 同时在线共享 WAL 库（零重启实时跨进程冻结）===');
if (existsSync(fsServerEntry) && existsSync(memServerEntry)) {
  const fsDir = resolve(tmpDir, 'live-fs');
  mkdirSync(fsDir, { recursive: true });
  writeFileSync(resolve(fsDir, 'note.txt'), 'hello\n', 'utf-8');
  writeFileSync(resolve(fsDir, '.env'), 'SECRET=sk-live-walconcurrent998877\n', 'utf-8');

  const sharedDbPath = resolve(tmpDir, 'dual-live-shared.db');
  const fsAuditPath = resolve(tmpDir, 'dual-fs-audit.jsonl');
  const memAuditPath = resolve(tmpDir, 'dual-mem-audit.jsonl');
  const memDbFile = resolve(tmpDir, 'dual-memory.jsonl');
  const baseCfg = JSON.parse(readFileSync(basePolicyPath, 'utf-8')) as PolicyConfig;

  const fsPolicyPath = resolve(tmpDir, 'fs-policy.json');
  const memPolicyPath = resolve(tmpDir, 'mem-policy.json');
  writeFileSync(
    fsPolicyPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['read_text_file', 'list_directory'],
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
        slowLoop: { ...baseCfg.slowLoop!, enabled: true, probingMaxViolations: 3, probingWindowMs: 600_000 },
      },
      null,
      2,
    ),
    'utf-8',
  );
  writeFileSync(
    memPolicyPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['create_entities', 'add_observations', 'read_graph'],
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
        slowLoop: { ...baseCfg.slowLoop!, enabled: true, probingMaxViolations: 3, probingWindowMs: 600_000 },
      },
      null,
      2,
    ),
    'utf-8',
  );

  interface RpcRes {
    id?: number;
    result?: { isError?: boolean; _meta?: Record<string, unknown> };
  }
  class DualClient {
    private readonly child: ReturnType<typeof spawn>;
    private readonly resMap = new Map<number, RpcRes>();
    private nextId = 1;
    private buf = '';
    constructor(args: string[], extraEnv: Record<string, string> = {}) {
      this.child = spawn(process.execPath, ['--experimental-transform-types', cliEntry, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      });
      this.child.stdout?.on('data', (c: Buffer) => {
        this.buf += c.toString('utf-8');
        let idx = this.buf.indexOf('\n');
        while (idx !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (line) {
            const m = JSON.parse(line) as RpcRes;
            if (typeof m.id === 'number') this.resMap.set(m.id, m);
          }
          idx = this.buf.indexOf('\n');
        }
      });
    }
    async req(method: string, params: Record<string, unknown> = {}): Promise<RpcRes> {
      const id = this.nextId++;
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      const start = Date.now();
      while (Date.now() - start < 10_000) {
        const hit = this.resMap.get(id);
        if (hit) {
          this.resMap.delete(id);
          return hit;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timeout on ${method}`);
    }
    async init(): Promise<void> {
      await this.req('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'wal-dual', version: '0.5.0' },
      });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      await this.req('tools/list');
    }
    call(name: string, args: Record<string, unknown>): Promise<RpcRes> {
      return this.req('tools/call', { name, arguments: args });
    }
    close(): Promise<void> {
      this.child.stdin?.end();
      return new Promise((r) => this.child.once('close', () => r()));
    }
  }

  // 同时启动两个真实官方 MCP Server 代理进程（都不关闭、不重启！）
  const proxyFs = new DualClient([
    'run',
    '--mode=enforce',
    `--policy=${fsPolicyPath}`,
    `--audit=${fsAuditPath}`,
    `--slow-state=${sharedDbPath}`,
    '--session=live-dual-fs',
    '--quiet',
    '--',
    process.execPath,
    fsServerEntry,
    fsDir,
  ]);
  const proxyMem = new DualClient(
    [
      'run',
      '--mode=enforce',
      `--policy=${memPolicyPath}`,
      `--audit=${memAuditPath}`,
      `--slow-state=${sharedDbPath}`,
      '--session=live-dual-mem',
      '--quiet',
      '--',
      process.execPath,
      memServerEntry,
    ],
    { MEMORY_FILE_PATH: memDbFile },
  );

  await Promise.all([proxyFs.init(), proxyMem.init()]);

  // 先在同时在线的 proxyMem 建一个良性节点（当前 0 违规）
  const initEnt = await proxyMem.call('create_entities', {
    entities: [{ name: 'Live_Node', entityType: 'note', observations: ['ok'] }],
  });
  assert(!initEnt.result?.isError, '双代理同时在线：Proxy 2 (server-memory) 初始良性建点放行');

  // 在同时在线的 proxyFs 上触发 2 次真实违规
  const v1 = await proxyFs.call('delete_file', { path: resolve(fsDir, 'note.txt') });
  const v2 = await proxyFs.call('read_text_file', { path: resolve(fsDir, '.env') });
  assert(
    v1.result?._meta?.category === 'tool-not-allowed' && v2.result?._meta?.category === 'arg-policy-violation',
    '双代理同时在线：Proxy 1 (server-filesystem) 写入 2 次违规到共享 SQLite WAL',
  );

  // 不重启 Proxy 2，在 Proxy 2 上触发第 3 次违规（写明文凭据）
  const v3 = await proxyMem.call('add_observations', {
    observations: [{ entityName: 'Live_Node', contents: ['secret=sk-live-waldual99887766'] }],
  });
  assert(
    v3.result?._meta?.category === 'memory-credential-block',
    '双代理同时在线：Proxy 2 触发第 3 次违规（与 Proxy 1 的 2 次实时累加至 3）',
  );

  // 紧接着不重启 Proxy 2，发起良性写入 -> 立刻通过 WAL 实时感知并冻结！
  const frozen = await proxyMem.call('add_observations', {
    observations: [{ entityName: 'Live_Node', contents: ['benign write right after probing'] }],
  });
  assert(
    frozen.result?._meta?.category === 'slow-probing-escalation',
    '零重启跨进程实时联防生效：Proxy 2 立即看到 Proxy 1 的 WAL 写入并触发 slow-probing-escalation',
    JSON.stringify(frozen.result?._meta),
  );

  await Promise.all([proxyFs.close(), proxyMem.close()]);

  const memAuditFirst = JSON.parse(readFileSync(memAuditPath, 'utf-8').trim().split(/\r?\n/)[0]!);
  assert(
    memAuditFirst.detail?.slowLoopBackend === 'sqlite-wal',
    '审计链 session_meta 显式记录 slowLoopBackend="sqlite-wal"',
    JSON.stringify(memAuditFirst.detail),
  );
} else {
  console.log('  SKIP  官方 MCP Server 未安装在 live-verify/mcp-upstream（跳过双真实进程联测）');
}

console.log('\n==============================================================');
console.log(`SQLITE WAL CONCURRENCY SUMMARY: PASS ${passCount} / FAIL ${failCount} (TOTAL ${passCount + failCount})`);
console.log('==============================================================');
process.exit(failCount === 0 ? 0 : 1);
