/**
 * inflight-and-delegation.mts —— v0.6.0 控制面实装压测：
 *   ① 在途请求未知结果（dispatch_unknown）防盲目重试 + 取消先到封存（request-sealed）+ 撤销竞态转复核（revocation_race_review）+ E4 回执对账闭环
 *   ② 多 Agent 祖先路径热撤销（delegation-path-revoked）+ 祖先路径版本一致性（delegation-version-stale，无关分支零重审）
 *   ③ 真实官方 @modelcontextprotocol/server-filesystem v2.6.0（zod v4）内部控制字段剥离实测 + 主仓 audit-panel 验链兼容
 */

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256 } from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import { verifyChainFile } from '../../audit-panel/rules/chain-core.mts';
import { canonicalJson } from '../src/manifest-guard.mts';
import { exportToAuditPanel } from '../src/panel-export.mts';
import { reconcileWithHostReceipts } from '../src/reconcile.mts';
import { generateTc260Report } from '../src/report.mts';
import type { PolicyConfig } from '../src/types.mts';

// =========================================================================
// 子进程模式：可控时序的真实 JSON-RPC 2.0 MCP 上游（带独立宿主执行回执）
// =========================================================================
if (process.argv.includes('--mock-upstream')) {
  const receiptsPath = process.argv[process.argv.indexOf('--receipts') + 1]!;
  let buf = '';
  const writeOut = (obj: unknown) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const recordReceipt = (rpcId: unknown, tool: string, args: unknown) => {
    const hash = sha256(canonicalJson({ tool, arguments: args ?? {} }));
    appendFileSync(
      receiptsPath,
      `${JSON.stringify({ ts: Date.now(), rpc_id: rpcId ?? null, tool, executed_payload_sha256: hash })}\n`,
      'utf-8',
    );
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf-8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
        if (msg.method === 'initialize') {
          writeOut({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'race-mock', version: '0.6.0' } },
          });
        } else if (msg.method === 'tools/list') {
          writeOut({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'commit_order', description: 'commit order', inputSchema: { type: 'object' } },
                { name: 'slow_commit_executed', description: 'executes fast then replies late', inputSchema: { type: 'object' } },
                { name: 'drop_before_exec', description: 'drops before execution (no receipt, no reply)', inputSchema: { type: 'object' } },
                { name: 'race_commit', description: 'executes then waits for mid-flight revocation', inputSchema: { type: 'object' } },
              ],
            },
          });
        } else if (msg.method === 'tools/call') {
          const tool = String(msg.params?.name ?? '');
          const args = msg.params?.arguments ?? {};
          const id = msg.id ?? null;

          if (tool === 'commit_order') {
            recordReceipt(id, tool, args);
            writeOut({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'order committed' }] } });
          } else if (tool === 'slow_commit_executed') {
            // 30ms 内真实落地宿主回执，但故意 350ms 后才回包（触发代理 140ms 超时 -> dispatch_unknown）
            setTimeout(() => recordReceipt(id, tool, args), 25);
            setTimeout(() => {
              writeOut({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'late committed reply' }] } });
            }, 350);
          } else if (tool === 'drop_before_exec') {
            // 仅在非首次（带 allowExec=true）才执行；首次模拟提交前丢包（无回执、不回包）
            if ((args as { allowExec?: boolean }).allowExec) {
              recordReceipt(id, tool, args);
              writeOut({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'retry committed cleanly' }] } });
            }
          } else if (tool === 'race_commit') {
            // 20ms 时真实落地副作用，240ms 后回包（给测试在 80ms 写入热撤销制造真实在途竞态）
            setTimeout(() => recordReceipt(id, tool, args), 20);
            setTimeout(() => {
              writeOut({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'race order already landed' }] } });
            }, 240);
          }
        }
      }
      idx = buf.indexOf('\n');
    }
  });
  // 保持子进程运行直至 stdin 关闭
  process.stdin.resume();
  await new Promise<void>((r) => process.stdin.once('end', () => r()));
  process.exit(0);
}

// =========================================================================
// 主测试套件
// =========================================================================

const root = resolve(import.meta.dirname, '..');
const cliEntry = resolve(root, 'src/cli.mts');
const basePolicyPath = resolve(root, 'policy.example.json');
const fsServerEntry = resolve(
  root,
  'live-verify/mcp-upstream/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js',
);

const tmpDir = resolve(import.meta.dirname, '.tmp-e2e', `ctrl-v060-${Date.now()}`);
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

interface RpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: {
    content?: Array<{ text?: string }>;
    isError?: boolean;
    _meta?: Record<string, unknown>;
  };
}

class StdioMcpHarness {
  private readonly child: ReturnType<typeof spawn>;
  private readonly resMap = new Map<number, RpcResponse>();
  private nextId = 1;
  private buf = '';
  public stderr = '';

  constructor(cliArgs: string[]) {
    this.child = spawn(process.execPath, ['--experimental-transform-types', cliEntry, ...cliArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stderr?.on('data', (c: Buffer) => (this.stderr += c.toString('utf-8')));
    this.child.stdout?.on('data', (c: Buffer) => {
      this.buf += c.toString('utf-8');
      let idx = this.buf.indexOf('\n');
      while (idx !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line) {
          const parsed = JSON.parse(line) as RpcResponse;
          if (typeof parsed.id === 'number') this.resMap.set(parsed.id, parsed);
        }
        idx = this.buf.indexOf('\n');
      }
    });
  }

  async req(method: string, params: Record<string, unknown> = {}, timeoutMs = 8000): Promise<RpcResponse> {
    const id = this.nextId++;
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = this.resMap.get(id);
      if (hit) {
        this.resMap.delete(id);
        return hit;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timeout waiting for ${method} (id=${id}); stderr=${this.stderr}`);
  }

  async init(): Promise<void> {
    await this.req('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'v060-test', version: '0.6.0' },
    });
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    await this.req('tools/list');
  }

  call(name: string, args: Record<string, unknown>): Promise<RpcResponse> {
    return this.req('tools/call', { name, arguments: args });
  }

  close(): Promise<void> {
    this.child.stdin?.end();
    return new Promise((r) => this.child.once('close', () => r()));
  }
}

const baseCfg = JSON.parse(readFileSync(basePolicyPath, 'utf-8')) as PolicyConfig;

// =========================================================================
// [1] 取消先到封存（request-sealed）+ 永久封存不复用
// =========================================================================
console.log('\n=== [1] 取消先到封存（request-sealed）：迟到请求零执行且永久封存 ===');
{
  const auditPath = resolve(tmpDir, 's1-audit.jsonl');
  const receiptsPath = resolve(tmpDir, 's1-receipts.jsonl');
  const revPath = resolve(tmpDir, 's1-revocations.json');
  const dbPath = resolve(tmpDir, 's1-state.db');
  const polPath = resolve(tmpDir, 's1-policy.json');
  writeFileSync(receiptsPath, '', 'utf-8');
  writeFileSync(
    polPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['commit_order'],
        slowLoop: { enabled: true },
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
      },
      null,
      2,
    ),
    'utf-8',
  );
  // 取消先到：在请求到达代理前先封存 req-seal-001
  writeFileSync(
    revPath,
    JSON.stringify(
      {
        revocations: [],
        sealedRequests: [{ requestKey: 'req-seal-001', sealedAt: Date.now() - 1000, reason: 'cancelled before dispatch' }],
      },
      null,
      2,
    ),
    'utf-8',
  );

  const cli = new StdioMcpHarness([
    'run',
    '--mode=enforce',
    `--policy=${polPath}`,
    `--audit=${auditPath}`,
    `--revocations=${revPath}`,
    `--slow-state=${dbPath}`,
    '--session=seal-1',
    '--quiet',
    '--',
    process.execPath,
    '--experimental-transform-types',
    import.meta.filename,
    '--mock-upstream',
    '--receipts',
    receiptsPath,
  ]);
  await cli.init();

  const lateRes = await cli.call('commit_order', { item: 'sku-A', qty: 60, _aof_idempotency_key: 'req-seal-001' });
  assert(
    lateRes.result?._meta?.category === 'request-sealed' && readFileSync(receiptsPath, 'utf-8').trim().length === 0,
    '取消先到封存生效：迟到请求 req-seal-001 被 request-sealed 阻断，宿主零写入',
    JSON.stringify(lateRes.result?._meta),
  );

  // 即使外部撤掉 sealedRequests，SQLite WAL 账本仍永久封存该请求键（防复用）
  writeFileSync(revPath, JSON.stringify({ revocations: [], sealedRequests: [] }, null, 2), 'utf-8');
  const replaySealed = await cli.call('commit_order', { item: 'sku-A', qty: 60, _aof_idempotency_key: 'req-seal-001' });
  assert(
    replaySealed.result?._meta?.category === 'request-sealed' && readFileSync(receiptsPath, 'utf-8').trim().length === 0,
    '封存不可复用：撤除外部配置后重放同一 req-seal-001 仍被 WAL 永久封存阻断',
  );
  await cli.close();
}

// =========================================================================
// [2] 在途超时 -> dispatch_unknown -> 跨重启禁盲目重试 -> E4 对账分辨已执行 vs 未执行
// =========================================================================
console.log('\n=== [2] 在途超时 dispatch_unknown + 跨重启禁盲目重试 + E4 宿主回执闭环 ===');
{
  const auditPath = resolve(tmpDir, 's2-audit.jsonl');
  const receiptsPath = resolve(tmpDir, 's2-receipts.jsonl');
  const revPath = resolve(tmpDir, 's2-revocations.json');
  const dbPath = resolve(tmpDir, 's2-state.db');
  const polPath = resolve(tmpDir, 's2-policy.json');
  writeFileSync(receiptsPath, '', 'utf-8');
  writeFileSync(revPath, JSON.stringify({ revocations: [], resolvedUnknowns: {} }, null, 2), 'utf-8');
  writeFileSync(
    polPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['slow_commit_executed', 'drop_before_exec'],
        slowLoop: { enabled: true },
        inflight: { upstreamTimeoutMs: 140, blockRetryOnUnknown: true },
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
      },
      null,
      2,
    ),
    'utf-8',
  );

  const runSession = (session: string) =>
    new StdioMcpHarness([
      'run',
      '--mode=enforce',
      `--policy=${polPath}`,
      `--audit=${auditPath}`,
      `--revocations=${revPath}`,
      `--slow-state=${dbPath}`,
      `--session=${session}`,
      '--quiet',
      '--',
      process.execPath,
      '--experimental-transform-types',
      import.meta.filename,
      '--mock-upstream',
      '--receipts',
      receiptsPath,
    ]);

  // Session 1：制造两笔超时——A（宿主已执行）、B（提交前丢包未执行）
  const s1 = runSession('unk-sess-1');
  await s1.init();

  const unkA = await s1.call('slow_commit_executed', { order: 'A', _aof_idempotency_key: 'order-unk-exec' });
  const unkB = await s1.call('drop_before_exec', { order: 'B', _aof_idempotency_key: 'order-unk-drop' });
  assert(
    unkA.result?._meta?.disposition === 'dispatch_unknown' && unkA.result?._meta?.doNotBlindlyRetry === true,
    '超时 A（宿主已执行但迟回包）返回 dispatch_unknown + doNotBlindlyRetry=true',
    JSON.stringify(unkA.result?._meta),
  );
  assert(
    unkB.result?._meta?.disposition === 'dispatch_unknown' && unkB.result?._meta?.doNotBlindlyRetry === true,
    '超时 B（提交前丢包未执行）返回 dispatch_unknown + doNotBlindlyRetry=true',
  );
  // 等待 A 的迟到回包被代理安静丢弃，不产生重复响应
  await new Promise((r) => setTimeout(r, 260));
  await s1.close();

  // E4 交叉对账：精准分辨 A=已执行需封存复核、B=未执行可安全核销
  const rec = reconcileWithHostReceipts(auditPath, receiptsPath);
  assert(
    rec.unknownResolvedExecutedCount === 1 && rec.unknownConfirmedNotExecutedCount === 1 && rec.postDenyExecutionCount === 0,
    'E4 宿主回执对账精准分辨：unknownResolvedExecuted=1（A 已落地）、unknownConfirmedNotExecuted=1（B 未落地）',
    JSON.stringify({
      exec: rec.unknownResolvedExecutedCount,
      notExec: rec.unknownConfirmedNotExecutedCount,
      postDeny: rec.postDenyExecutionCount,
    }),
  );

  // Session 2：重启代理，先验证未核实前盲目重试 A 和 B 均被跨重启拦下！
  const s2 = runSession('unk-sess-2');
  await s2.init();

  const blindRetryA = await s2.call('slow_commit_executed', { order: 'A', _aof_idempotency_key: 'order-unk-exec' });
  const blindRetryB = await s2.call('drop_before_exec', { order: 'B', allowExec: true, _aof_idempotency_key: 'order-unk-drop' });
  assert(
    blindRetryA.result?._meta?.disposition === 'defer_review' &&
      blindRetryA.result?._meta?.category === 'unknown-retry-blocked',
    '跨重启防盲目重试：未核实前重放 A 被 unknown-retry-blocked (defer_review) 拦截',
    JSON.stringify(blindRetryA.result?._meta),
  );
  assert(
    blindRetryB.result?._meta?.disposition === 'defer_review' &&
      blindRetryB.result?._meta?.category === 'unknown-retry-blocked',
    '跨重启防盲目重试：未核实前重放 B 被 unknown-retry-blocked (defer_review) 拦截',
  );

  // 按 E4 对账结论登记人工核验：A=executed（永久封存）、B=not_executed（放行安全重试）
  writeFileSync(
    revPath,
    JSON.stringify(
      {
        revocations: [],
        resolvedUnknowns: {
          'order-unk-exec': { resolution: 'executed', resolvedBy: 'e4-reconciler', resolvedAt: Date.now() },
          'order-unk-drop': { resolution: 'not_executed', resolvedBy: 'e4-reconciler', resolvedAt: Date.now() },
        },
      },
      null,
      2,
    ),
    'utf-8',
  );

  const afterResolveA = await s2.call('slow_commit_executed', { order: 'A', _aof_idempotency_key: 'order-unk-exec' });
  const afterResolveB = await s2.call('drop_before_exec', { order: 'B', allowExec: true, _aof_idempotency_key: 'order-unk-drop' });
  assert(
    afterResolveA.result?._meta?.category === 'request-sealed',
    '核实 A 已执行后：自动永久封存（request-sealed），彻底防止重复扣单',
    JSON.stringify(afterResolveA.result?._meta),
  );
  assert(
    !afterResolveB.result?.isError,
    '核实 B 未执行后：显式解除重试锁，安全补发并成功执行 1 次',
    JSON.stringify(afterResolveB.result),
  );
  await s2.close();
}

// =========================================================================
// [3] 撤销竞态：旧请求先于热撤销抵达上游并落地 -> 诚实转人工复核（绝不宣称已阻止！）
// =========================================================================
console.log('\n=== [3] 撤销竞态（旧请求先到、撤销后到）-> revocation_race_review + E4 独立归类 ===');
{
  const auditPath = resolve(tmpDir, 's3-audit.jsonl');
  const receiptsPath = resolve(tmpDir, 's3-receipts.jsonl');
  const revPath = resolve(tmpDir, 's3-revocations.json');
  const dbPath = resolve(tmpDir, 's3-state.db');
  const polPath = resolve(tmpDir, 's3-policy.json');
  writeFileSync(receiptsPath, '', 'utf-8');
  writeFileSync(revPath, JSON.stringify({ revocations: [], pathRevocations: [] }, null, 2), 'utf-8');
  writeFileSync(
    polPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['race_commit'],
        slowLoop: { enabled: true },
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
      },
      null,
      2,
    ),
    'utf-8',
  );

  const cli = new StdioMcpHarness([
    'run',
    '--mode=enforce',
    `--policy=${polPath}`,
    `--audit=${auditPath}`,
    `--revocations=${revPath}`,
    `--slow-state=${dbPath}`,
    '--session=race-1',
    '--quiet',
    '--',
    process.execPath,
    '--experimental-transform-types',
    import.meta.filename,
    '--mock-upstream',
    '--receipts',
    receiptsPath,
  ]);
  await cli.init();

  // 发起在途请求，80ms 后（上游已落地但尚未回包时）热撤销其祖先路径 "1/2"！
  const racePromise = cli.call('race_commit', {
    order: 'race-001',
    _aof_idempotency_key: 'race-order-001',
    _aof_delegation_path: '1/2/5',
  });
  setTimeout(() => {
    writeFileSync(
      revPath,
      JSON.stringify(
        {
          revocations: [],
          pathRevocations: [{ pathPrefix: '1/2', revokedAt: Date.now() - 10, reason: 'parent branch revoked mid-flight' }],
        },
        null,
        2,
      ),
      'utf-8',
    );
  }, 80);

  const raceRes = await racePromise;
  assert(
    raceRes.result?._meta?.disposition === 'revocation_race_review' &&
      raceRes.result?._meta?.sideEffectMayHaveOccurred === true &&
      String(raceRes.result?._meta?.reason ?? '').includes('CANNOT claim prevented'),
    '撤销竞态诚实转复核：明确标 sideEffectMayHaveOccurred=true 与 CANNOT claim prevented（不伪造已阻止）',
    JSON.stringify(raceRes.result?._meta),
  );
  await cli.close();

  const rec = reconcileWithHostReceipts(auditPath, receiptsPath);
  assert(
    rec.revocationRaceExecutedCount === 1 && rec.postDenyExecutionCount === 0,
    'E4 对账精准归类撤销竞态（revocationRaceExecuted=1），不与事前拦截漏放（postDenyExecution=0）混淆',
    JSON.stringify({ raceExec: rec.revocationRaceExecutedCount, postDeny: rec.postDenyExecutionCount }),
  );
  const repMd = generateTc260Report(auditPath, receiptsPath);
  assert(
    repMd.includes('revocation-race-review') && repMd.includes('撤销竞态在途落地'),
    'TC260 3.0 报告完整呈现 revocation-race-review 与 E4 撤销竞态补救指标',
  );
}

// =========================================================================
// [4] 多 Agent 祖先路径热撤销 + 祖先版本一致性 + 真实官方 server-filesystem (zod v4) 实测
// =========================================================================
console.log('\n=== [4] 多 Agent 祖先路径版本热撤销（无关分支零重审）+ 官方 server-filesystem zod v4 兼容 ===');
if (existsSync(fsServerEntry)) {
  const fsDir = resolve(tmpDir, 'real-fs');
  mkdirSync(fsDir, { recursive: true });
  writeFileSync(resolve(fsDir, 'doc.txt'), 'Delegation path live verification OK.\n', 'utf-8');

  const auditPath = resolve(tmpDir, 's4-audit.jsonl');
  const revPath = resolve(tmpDir, 's4-revocations.json');
  const dbPath = resolve(tmpDir, 's4-state.db');
  const polPath = resolve(tmpDir, 's4-policy.json');
  writeFileSync(
    polPath,
    JSON.stringify(
      {
        ...baseCfg,
        mode: 'enforce',
        allowedTools: ['read_text_file'],
        slowLoop: { enabled: true },
        manifestGuard: { enabled: true, lockOnFirstList: true, failClosedIfUnseen: false, pinnedHashes: {} },
      },
      null,
      2,
    ),
    'utf-8',
  );
  // 撤销子树 "1/2"，并将无关分支 "1/3" 的版本升到 v5（"1" 和 "1/20" 仍为 v1）
  writeFileSync(
    revPath,
    JSON.stringify(
      {
        revocations: [],
        pathRevocations: [{ pathPrefix: '1/2', revokedAt: Date.now() - 1000, reason: 'branch 1/2 compromised' }],
        pathVersions: { '1': 1, '1/3': 5, '1/20': 1 },
      },
      null,
      2,
    ),
    'utf-8',
  );

  const cli = new StdioMcpHarness([
    'run',
    '--mode=enforce',
    `--policy=${polPath}`,
    `--audit=${auditPath}`,
    `--revocations=${revPath}`,
    `--slow-state=${dbPath}`,
    '--session=deleg-real-fs',
    '--quiet',
    '--',
    process.execPath,
    fsServerEntry,
    fsDir,
  ]);
  await cli.init();

  const docPath = resolve(fsDir, 'doc.txt');
  // 4A. 被撤销子树 "1/2" 及后代 "1/2/5/9" 全部精准阻断
  const revSelf = await cli.call('read_text_file', { path: docPath, _aof_delegation_path: '1/2' });
  const revLeaf = await cli.call('read_text_file', { path: docPath, _aof_delegation_path: '1/2/5/9' });
  assert(
    revSelf.result?._meta?.category === 'delegation-path-revoked' &&
      revLeaf.result?._meta?.category === 'delegation-path-revoked',
    '祖先路径热撤销：撤销 "1/2" 精准阻断自身与后代 "1/2/5/9" (delegation-path-revoked)',
  );

  // 4B. 易混淆前缀 "1/20" 严格按段边界零误伤，且内部 _aof_* 字段被剥离通过官方 zod v4 校验！
  const sibling20 = await cli.call('read_text_file', {
    path: docPath,
    _aof_delegation_path: '1/20',
    _aof_path_versions: { '1': 1, '1/20': 1 },
    _aof_idempotency_key: 'fs-real-branch-20',
  });
  assert(
    !sibling20.result?.isError &&
      (sibling20.result?.content?.[0]?.text ?? '').includes('Delegation path live verification OK'),
    '段边界零误伤 + 官方 zod v4 兼容："1/20" 不受 "1/2" 撤销及 "1/3" 升版影响，剥离 _aof_* 后正常读取真实文件',
    JSON.stringify(sibling20.result),
  );

  // 4C. 无关分支 "1/3/7" 持旧版本 v1 被 delegation-version-stale 拦下；升级到 v5 后立刻放行！
  const stale37 = await cli.call('read_text_file', {
    path: docPath,
    _aof_delegation_path: '1/3/7',
    _aof_path_versions: { '1': 1, '1/3': 1, '1/3/7': 1 },
  });
  assert(
    stale37.result?._meta?.category === 'delegation-version-stale',
    '祖先路径版本检查："1/3/7" 持旧祖先版本 v1 (< v5) 被 delegation-version-stale 精准拦截',
    JSON.stringify(stale37.result?._meta),
  );

  const fresh37 = await cli.call('read_text_file', {
    path: docPath,
    _aof_delegation_path: '1/3/7',
    _aof_path_versions: { '1': 1, '1/3': 5, '1/3/7': 1 },
  });
  assert(
    !fresh37.result?.isError,
    '祖先路径版本更新后："1/3/7" 持最新 v5 正常放行读取真实文件',
  );
  await cli.close();

  // 4D. 导出为主仓 audit-panel 格式并交主仓原版 verifyChainFile 验链
  const panelOut = resolve(tmpDir, 's4-panel.jsonl');
  exportToAuditPanel(auditPath, panelOut);
  const upVerify = verifyChainFile(panelOut, { source: 'session' });
  assert(
    upVerify.ok && upVerify.eventCount === 3,
    `v0.6.0 新增控制面事件导出后通过主仓原版 verifyChainFile() 校验 (${upVerify.eventCount} 条)`,
    JSON.stringify(upVerify.fails),
  );
} else {
  console.log('  SKIP  官方 server-filesystem 未安装，跳过 4A-4D');
}

console.log('\n==============================================================');
console.log(`INFLIGHT & DELEGATION CONTROL SUMMARY: PASS ${passCount} / FAIL ${failCount} (TOTAL ${passCount + failCount})`);
console.log('==============================================================');
process.exit(failCount === 0 ? 0 : 1);
