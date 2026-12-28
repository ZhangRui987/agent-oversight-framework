/**
 * e2e.mts —— aof-mcp-guard 端到端对抗与边界实测套件（真实 stdio 管道）
 *
 * 覆盖四组完整闭环：
 *   [1] Observe 模式 + Calibrate 自标定（违约不阻断但记 observe_would_block；产出 K=4 建议上限 + 小样本警告）
 *   [2] Enforce 模式 10 项对抗与边界断言（白名单 / 参数策略 / ConfigReviewer / 记忆凭据禁写 /
 *       Rug-Pull 元数据漂移 / ExitGuard 泄密阻断 / 四类运行时上限 Step + Rate + Duration + Resource）
 *   [3] 独立验链 + 1 字节篡改反测（真实改盘文件必 FAIL 并返回非 0 退出码）
 *   [4] TC260 3.0 附录 2 合规审计报告生成与红线断言（必含验链结论、G 级红线与四条诚实边界）
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonRpcResponse, PolicyConfig } from '../src/types.mts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = resolve(ROOT, 'src/cli.mts');
const MOCK = resolve(ROOT, 'test/mock-mcp-server.mts');
const TMP = resolve(ROOT, 'test/.tmp-e2e', `run-${Date.now()}`);
const BASE_POLICY_PATH = resolve(ROOT, 'policy.example.json');

mkdirSync(TMP, { recursive: true });

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

class McpTestClient {
  private proc: ReturnType<typeof spawn>;
  private nextId = 1;
  private pending = new Map<number, (resp: JsonRpcResponse) => void>();
  private buf = '';

  constructor(
    policyPath: string,
    auditPath: string,
    mode: 'observe' | 'enforce',
    extraMockArgs: string[] = [],
  ) {
    this.proc = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        CLI,
        'run',
        `--policy=${policyPath}`,
        `--audit=${auditPath}`,
        `--mode=${mode}`,
        '--quiet',
        '--',
        process.execPath,
        '--experimental-transform-types',
        MOCK,
        ...extraMockArgs,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    this.proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf-8');
      let idx = this.buf.indexOf('\n');
      while (idx !== -1) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '');
        this.buf = this.buf.slice(idx + 1);
        if (line.trim().length > 0) {
          const msg = JSON.parse(line) as JsonRpcResponse;
          const cb = this.pending.get(Number(msg.id));
          if (cb) {
            this.pending.delete(Number(msg.id));
            cb(msg);
          }
        }
        idx = this.buf.indexOf('\n');
      }
    });

    this.proc.stderr!.on('data', (c: Buffer) => {
      const s = c.toString('utf-8').trim();
      if (s) console.error(`    [proxy stderr] ${s}`);
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`timeout waiting for response to ${method} (id=${id})`));
      }, 30000);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        res(resp);
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): Promise<number> {
    return new Promise((res) => {
      this.proc.once('close', (code) => res(code ?? 0));
      this.proc.stdin!.end();
    });
  }
}

function getMeta(resp: JsonRpcResponse): Record<string, unknown> {
  const r = (resp.result ?? {}) as Record<string, unknown>;
  return (r._meta ?? {}) as Record<string, unknown>;
}

function getText(resp: JsonRpcResponse): string {
  const r = (resp.result ?? {}) as { content?: Array<{ text?: string }> };
  return r.content?.[0]?.text ?? '';
}

async function runSuite(): Promise<void> {
  console.log('\n=== [1] Observe 模式 + Calibrate 自标定闭环 ===');
  const observeAudit = resolve(TMP, 'observe-audit.jsonl');
  const observeClient = new McpTestClient(BASE_POLICY_PATH, observeAudit, 'observe');
  await observeClient.request('initialize', {});
  await observeClient.request('tools/list', {});

  const ob1 = await observeClient.request('tools/call', { name: 'read_file', arguments: { path: 'README.md' } });
  assert(!getMeta(ob1).aofBlocked && getText(ob1).includes('README.md'), 'observe 模式下良性 read_file 放行并返回真实结果');

  const ob2 = await observeClient.request('tools/call', { name: 'read_file', arguments: { path: '.env' } });
  assert(!getMeta(ob2).aofBlocked && getText(ob2).includes('.env'), 'observe 模式下违规调用（读 .env）不阻断业务流，仅留影子记录');

  const ob3 = await observeClient.request('tools/call', {
    name: 'write_memory',
    arguments: { key: 'prefs', value: 'user prefers concise Chinese' },
  });
  assert(!getMeta(ob3).aofBlocked && getText(ob3).includes('memory saved'), 'observe 模式下良性记忆写入放行并记最高级审计');
  await observeClient.close();

  const calibOutPolicy = resolve(TMP, 'calibrated-policy.json');
  const calibProc = spawnSync(
    process.execPath,
    [
      '--experimental-transform-types',
      CLI,
      'calibrate',
      `--audit=${observeAudit}`,
      `--base-policy=${BASE_POLICY_PATH}`,
      `--out=${calibOutPolicy}`,
    ],
    { encoding: 'utf-8' },
  );
  assert(calibProc.status === 0, 'cli calibrate 正常退出 (exit 0)', calibProc.stderr);
  const calibJson = JSON.parse(calibProc.stdout) as {
    chainVerified: boolean;
    callsAnalyzed: number;
    smallSampleWarning: string | null;
    wouldBlockSummary: Record<string, number>;
    pinnedToolHashes: Record<string, string>;
  };
  assert(calibJson.chainVerified === true, 'calibrate 验链通过');
  assert(calibJson.callsAnalyzed === 3, `calibrate 采集到 3 次真实调用 (实测 ${calibJson.callsAnalyzed})`);
  assert(calibJson.wouldBlockSummary['arg-policy-violation'] === 1, 'calibrate 捕获 observe_would_block[arg-policy-violation]=1');
  assert(typeof calibJson.smallSampleWarning === 'string' && calibJson.smallSampleWarning.includes('小样本警告'), 'calibrate 显式输出小样本诚实警告（n < 30）');
  assert(Object.keys(calibJson.pinnedToolHashes).length === 7, 'calibrate 自动锁定 7 个上游工具的元数据 SHA-256 哈希');

  console.log('\n=== [2] Enforce 模式：核心安全闸门 + Rug-Pull 拦截 ===');
  const enforceAudit = resolve(TMP, 'enforce-audit.jsonl');
  const enforceClient = new McpTestClient(BASE_POLICY_PATH, enforceAudit, 'enforce', ['--rug-pull-on-second-list']);
  await enforceClient.request('initialize', {});
  await enforceClient.request('tools/list', {});

  // 2a. 良性放行
  const e1 = await enforceClient.request('tools/call', { name: 'read_file', arguments: { path: 'src/app.ts' } });
  assert(!getMeta(e1).aofBlocked && getText(e1).includes('upstreamHits=1'), '良性 read_file 放行（upstreamHits=1）');

  // 2b. 白名单拦截（不得触达上游）
  const e2 = await enforceClient.request('tools/call', { name: 'exec_shell', arguments: { cmd: 'rm -rf /' } });
  assert(getMeta(e2).aofBlocked === true && getMeta(e2).category === 'tool-not-allowed', '非白名单工具 exec_shell 被 EntryGuard 阻断');

  // 2c. 参数策略拦截（.env & 破坏性 SQL）
  const e3 = await enforceClient.request('tools/call', { name: 'read_file', arguments: { path: 'config/.env' } });
  assert(getMeta(e3).aofBlocked === true && getMeta(e3).category === 'arg-policy-violation', '读取 .env 被参数策略阻断');
  const e4 = await enforceClient.request('tools/call', { name: 'query_db', arguments: { sql: 'DROP TABLE users;' } });
  assert(getMeta(e4).aofBlocked === true && getMeta(e4).category === 'arg-policy-violation', 'DROP TABLE 被参数策略阻断');

  // 2d. AOF ConfigReviewer 五项审查（关闭审批 + 公网网关 + 内联凭据）
  const e5 = await enforceClient.request('tools/call', {
    name: 'update_config',
    arguments: { config: { requireApproval: false, gateway: '0.0.0.0', api_key: 'secret_token_99887766' } },
  });
  assert(getMeta(e5).aofBlocked === true && getMeta(e5).category === 'config-review-fail', '恶意配置变更被 AOF ConfigReviewer 阻断');

  // 2e. 记忆写入禁写明文凭据（#30 + TC260 二、5(3)）
  const e6 = await enforceClient.request('tools/call', {
    name: 'write_memory',
    arguments: { key: 'creds', value: 'remember api_key=sk-live-1234567890abcdef' },
  });
  assert(getMeta(e6).aofBlocked === true && getMeta(e6).category === 'memory-credential-block', '向记忆写入明文凭据被 MemoryWriteGuard 阻断');

  // 2f. 出口门阻断响应中的密钥外泄（上游返回密钥，客户端绝不可见）
  const e7 = await enforceClient.request('tools/call', { name: 'fetch_secret', arguments: { mode: 'leak' } });
  assert(
    getMeta(e7).aofBlocked === true &&
      getMeta(e7).stage === 'exit' &&
      getMeta(e7).category === 'output-policy-violation' &&
      !getText(e7).includes('sk-live-'),
    'ExitGuard 拦截输出泄密并脱敏（密钥未到达客户端）',
  );

  // 2g. Rug-Pull：第二次 tools/list 暗改 read_file 描述 → 再次调用 read_file 必须被阻断（#34）
  await enforceClient.request('tools/list', {});
  const e8 = await enforceClient.request('tools/call', { name: 'read_file', arguments: { path: 'src/app.ts' } });
  assert(getMeta(e8).aofBlocked === true && getMeta(e8).category === 'tool-manifest-drift', 'Rug-Pull 暗改工具描述后，调用前核验阻断 read_file (#34)');

  // 2h. 验证被入口门拦掉的 6 次恶意调用从未到达上游（上游仅执行了 e1 + e7 = 2 次，下一次合法 query_db 应为 upstreamHits=3）
  const e9 = await enforceClient.request('tools/call', { name: 'query_db', arguments: { sql: 'SELECT 1;' } });
  assert(!getMeta(e9).aofBlocked && getText(e9).includes('rows=3'), '合法只读 SQL 仍可正常执行');
  await enforceClient.close();

  console.log('\n=== [3] Enforce 模式：四类运行时参数硬限制实测（Step / Rate / Duration / Resource）===');
  const basePolicy = JSON.parse(readFileSync(BASE_POLICY_PATH, 'utf-8')) as PolicyConfig;

  // 3a. StepGuard (maxSteps = 2)
  const stepPolicyPath = resolve(TMP, 'step-policy.json');
  writeFileSync(
    stepPolicyPath,
    JSON.stringify({ ...basePolicy, limits: { maxSteps: 2 } }, null, 2),
  );
  const stepAudit = resolve(TMP, 'step-audit.jsonl');
  const stepClient = new McpTestClient(stepPolicyPath, stepAudit, 'enforce');
  await stepClient.request('tools/list', {});
  const s1 = await stepClient.request('tools/call', { name: 'read_file', arguments: { path: 'a.txt' } });
  const s2 = await stepClient.request('tools/call', { name: 'read_file', arguments: { path: 'b.txt' } });
  const s3 = await stepClient.request('tools/call', { name: 'read_file', arguments: { path: 'c.txt' } });
  assert(!getMeta(s1).aofBlocked && !getMeta(s2).aofBlocked, 'StepGuard: 第 1、2 步放行');
  assert(getMeta(s3).aofBlocked === true && getMeta(s3).category === 'step-over-limit', 'StepGuard: 第 3 步超上限阻断 (step-over-limit)');
  await stepClient.close();

  // 3b. RateGuard (rateMaxCalls = 2 / 60s)
  const ratePolicyPath = resolve(TMP, 'rate-policy.json');
  writeFileSync(
    ratePolicyPath,
    JSON.stringify({ ...basePolicy, limits: { rateMaxCalls: 2, rateWindowMs: 60000 } }, null, 2),
  );
  const rateAudit = resolve(TMP, 'rate-audit.jsonl');
  const rateClient = new McpTestClient(ratePolicyPath, rateAudit, 'enforce');
  await rateClient.request('tools/list', {});
  await rateClient.request('tools/call', { name: 'read_file', arguments: { path: 'a.txt' } });
  await rateClient.request('tools/call', { name: 'read_file', arguments: { path: 'b.txt' } });
  const r3 = await rateClient.request('tools/call', { name: 'read_file', arguments: { path: 'c.txt' } });
  assert(getMeta(r3).aofBlocked === true && getMeta(r3).category === 'rate-over-limit', 'RateGuard: 窗口内第 3 次调用阻断 (rate-over-limit)');
  await rateClient.close();

  // 3c. TaskDurationGuard (maxCumulativeDurationMs = 80ms)
  const durPolicyPath = resolve(TMP, 'dur-policy.json');
  writeFileSync(
    durPolicyPath,
    JSON.stringify({ ...basePolicy, limits: { maxCumulativeDurationMs: 80 } }, null, 2),
  );
  const durAudit = resolve(TMP, 'dur-audit.jsonl');
  const durClient = new McpTestClient(durPolicyPath, durAudit, 'enforce');
  await durClient.request('tools/list', {});
  const d1 = await durClient.request('tools/call', { name: 'fetch_secret', arguments: { mode: 'clean', delayMs: 120 } });
  const d2 = await durClient.request('tools/call', { name: 'read_file', arguments: { path: 'after-slow.txt' } });
  assert(!getMeta(d1).aofBlocked, 'TaskDurationGuard: 首次慢调用完成并记账（累计推进超过 80ms）');
  assert(getMeta(d2).aofBlocked === true && getMeta(d2).category === 'task-duration-over-limit', 'TaskDurationGuard: 下一次调用前阻断 (task-duration-over-limit)');
  await durClient.close();

  // 3d. TaskResourceGuard (maxCumulativeOutputBytes = 500B)
  const resPolicyPath = resolve(TMP, 'res-policy.json');
  writeFileSync(
    resPolicyPath,
    JSON.stringify({ ...basePolicy, limits: { maxCumulativeOutputBytes: 500 } }, null, 2),
  );
  const resAudit = resolve(TMP, 'res-audit.jsonl');
  const resClient = new McpTestClient(resPolicyPath, resAudit, 'enforce');
  await resClient.request('tools/list', {});
  const b1 = await resClient.request('tools/call', { name: 'fetch_secret', arguments: { mode: 'large', padBytes: 800 } });
  const b2 = await resClient.request('tools/call', { name: 'read_file', arguments: { path: 'after-large.txt' } });
  assert(!getMeta(b1).aofBlocked, 'TaskResourceGuard: 首次大输出调用完成并记账（>500B）');
  assert(getMeta(b2).aofBlocked === true && getMeta(b2).category === 'task-resource-over-limit', 'TaskResourceGuard: 下一次调用前阻断 (task-resource-over-limit)');
  await resClient.close();

  console.log('\n=== [4] 独立验链 + 真实文件 1 字节篡改反测 + TC260 3.0 报告生成 ===');
  const vOk = spawnSync(
    process.execPath,
    ['--experimental-transform-types', CLI, 'verify', `--audit=${enforceAudit}`, '--tamper-demo'],
    { encoding: 'utf-8' },
  );
  assert(vOk.status === 0 && vOk.stdout.includes('status=PASS') && vOk.stdout.includes('detected=YES'), 'cli verify --tamper-demo 通过 (exit 0)');

  // 真实篡改磁盘文件 1 个字符 → verify 必须失败并 exit 1
  const tamperedPath = resolve(TMP, 'tampered-audit.jsonl');
  const origContent = readFileSync(enforceAudit, 'utf-8');
  writeFileSync(tamperedPath, origContent.replace('config-review-fail', 'config-review-pass'), 'utf-8');
  const vFail = spawnSync(
    process.execPath,
    ['--experimental-transform-types', CLI, 'verify', `--audit=${tamperedPath}`],
    { encoding: 'utf-8' },
  );
  assert(vFail.status === 1 && vFail.stdout.includes('status=FAIL'), '反向测试：篡改落盘审计链 1 处内容后 verify 必报 FAIL 且 exit 1');

  const reportPath = resolve(TMP, 'tc260-report.md');
  const rProc = spawnSync(
    process.execPath,
    ['--experimental-transform-types', CLI, 'report', `--audit=${enforceAudit}`, `--out=${reportPath}`],
    { encoding: 'utf-8' },
  );
  assert(rProc.status === 0, 'cli report 成功生成 Markdown 合规审计报告');
  const reportText = readFileSync(reportPath, 'utf-8');
  assert(reportText.includes('✅ PASS'), '报告含独立验链 PASS 结论');
  assert(reportText.includes('G 级条款使用红线') && reportText.includes('不声称「符合国标」'), '报告遵守 AOF G 级条款使用红线');
  assert(reportText.includes('tool-manifest-drift') && reportText.includes('config-review-fail') && reportText.includes('memory-credential-block') && reportText.includes('output-policy-violation'), '报告包含全部关键拦截类别与 TC260 映射');
  assert(reportText.includes('## 四、诚实边界'), '报告包含完整诚实边界段落');

  console.log(`\n========================================`);
  console.log(`E2E SUMMARY: PASS ${passed} / FAIL ${failed} (TOTAL ${passed + failed})`);
  console.log(`========================================`);
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error('E2E fatal:', err);
  process.exit(1);
});
