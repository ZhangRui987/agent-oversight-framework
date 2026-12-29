/**
 * test/ctl-and-wrap.mts —— v0.7.0 运维控制面 (ctl) + 一键配置纳管 (wrap/unwrap) 端到端对抗测试
 *
 * 验证闭环：
 *   1. wrap / list-servers / unwrap：
 *      - 自动留存 .aof-bak 原始基线备份、零 UTF-8 BOM、保留 env 与自定义属性；
 *      - 重复执行 wrap 严格幂等（更新代理参数而不重复嵌套 `--`），且不覆盖最初 .aof-bak；
 *      - 支持 `-- <cmd> <args>` 一条命令直接新建并挂载第 2 个受保护 Server；
 *      - unwrap 无损还原原始 command + args。
 *   2. 免改参单次载荷 SHA-256 人机审批闭环（兼容严格 additionalProperties: false 客户端）：
 *      - 高风险工具 send_external 初次调用 -> defer_review（带 ticket 与脱敏参数摘要，明文 sk-... 被掩码）；
 *      - 防篡改门禁：若 audit.jsonl 被篡改 1 字节，ctl approve 必 fail-closed 拒绝签发凭证；
 *      - 正常 ctl approve --ticket=... 后，改 1 个字符重试仍被拒（凭证不被误消耗）；
 *      - 原样重试（零 _aof_proof 字段）精准放行 1 次；紧接着二次重放立即被拒（alreadyConsumed）；
 *      - 恶意注入无 boundPayloadSha256 的 matchByPayloadHash 通配条目必 fail-closed 忽略。
 *   3. 实时零重启 ctl revoke / unrevoke / 子树撤销 + 版本递增 / seal 封存 / dispatch_unknown 核销 / prune-proofs 清理。
 *   4. 全程 SHA-256 审计链 verify --tamper-demo 通过。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN_ENTRY = resolve(ROOT, 'bin/aof-mcp-guard.mjs');
const MOCK_SERVER = resolve(HERE, 'mock-mcp-server.mts');
const BASE_POLICY = resolve(ROOT, 'policy.example.json');
const TMP_DIR = resolve(ROOT, '.tmp-e2e', `ctl-wrap-${Date.now()}`);

mkdirSync(TMP_DIR, { recursive: true });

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

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const proc = spawnSync(process.execPath, [BIN_ENTRY, ...args], {
    cwd: ROOT,
    encoding: 'utf-8',
    windowsHide: true,
  });
  return {
    status: proc.status ?? 1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

interface RpcMsg {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

class LiveProxySession {
  private readonly child: ReturnType<typeof spawn>;
  private readonly pending = new Map<number, (msg: RpcMsg) => void>();
  private nextId = 1;
  private buf = '';

  constructor(command: string, args: string[]) {
    this.child = spawn(command, args, {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf-8');
      let idx = this.buf.indexOf('\n');
      while (idx !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as RpcMsg;
            if (typeof parsed.id === 'number' && this.pending.has(parsed.id)) {
              const fn = this.pending.get(parsed.id)!;
              this.pending.delete(parsed.id);
              fn(parsed);
            }
          } catch {
            // ignore non-json
          }
        }
        idx = this.buf.indexOf('\n');
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<RpcMsg> {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`RPC timeout (${timeoutMs}ms) on method=${method} id=${id}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveReq(msg);
      });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    return new Promise((res) => {
      this.child.once('close', () => res());
      this.child.stdin?.end();
      setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          // ignore
        }
        res();
      }, 1500);
    });
  }
}

async function main(): Promise<void> {
  console.log('=== [1] wrap / list-servers / unwrap 一键幂等纳管与无损回滚测试 ===');

  const basePolicy = JSON.parse(readFileSync(BASE_POLICY, 'utf-8')) as Record<string, unknown>;
  const testPolicyPath = resolve(TMP_DIR, 'ctl-test.policy.json');
  const testPolicy = {
    ...basePolicy,
    mode: 'enforce',
    allowedTools: ['read_file', 'write_file', 'query_db', 'fetch_secret', 'send_external'],
    deferWhenMissingProofTools: ['send_external'],
    inflight: {
      upstreamTimeoutMs: 180,
      blockRetryOnUnknown: true,
    },
    forbiddenOutputPatterns: [], // 允许测试 send_external 回显
  };
  writeFileSync(testPolicyPath, `${JSON.stringify(testPolicy, null, 2)}\n`, 'utf-8');

  const mcpConfigPath = resolve(TMP_DIR, 'mcp_config.json');
  const receiptsPath = resolve(TMP_DIR, 'host-receipts.jsonl');
  const auditPath = resolve(TMP_DIR, 'guarded-audit.jsonl');
  const revocationsPath = resolve(TMP_DIR, 'revocations.json');
  const slowDbPath = resolve(TMP_DIR, 'shared-state.db');

  const originalConfig = {
    mcpServers: {
      'mock-primary': {
        command: process.execPath,
        args: ['--experimental-transform-types', MOCK_SERVER, `--receipts=${receiptsPath}`],
        env: { MOCK_ENV: 'keep-me' },
        disabled: false,
      },
      'untouched-helper': {
        command: 'node',
        args: ['helper.js'],
      },
    },
  };
  const originalConfigRaw = `${JSON.stringify(originalConfig, null, 2)}\n`;
  writeFileSync(mcpConfigPath, originalConfigRaw, 'utf-8');

  // 1a. 首次 wrap 既有服务（先以 observe 包裹）
  const wrap1 = runCli([
    'wrap',
    `--config=${mcpConfigPath}`,
    '--server=mock-primary',
    '--mode=observe',
    `--policy=${testPolicyPath}`,
    `--audit=${auditPath}`,
    `--revocations=${revocationsPath}`,
    `--slow-state=${slowDbPath}`,
    '--json',
  ]);
  assert(wrap1.status === 0, 'wrap 首次包裹既有 MCP Server 成功退出 (exit 0)', wrap1.stderr);
  const wrap1Json = JSON.parse(wrap1.stdout) as { alreadyWrapped: boolean; backupPath: string };
  assert(wrap1Json.alreadyWrapped === false, 'wrap 首次识别为未包裹服务');
  assert(
    existsSync(`${mcpConfigPath}.aof-bak`) &&
      readFileSync(`${mcpConfigPath}.aof-bak`, 'utf-8') === originalConfigRaw,
    'wrap 自动生成 .aof-bak 原始备份且内容逐字节一致',
  );
  const rawBytesAfterWrap = readFileSync(mcpConfigPath);
  assert(
    !(rawBytesAfterWrap[0] === 0xef && rawBytesAfterWrap[1] === 0xbb && rawBytesAfterWrap[2] === 0xbf),
    'wrap 写出的 mcp_config.json 严格无 UTF-8 BOM',
  );

  // 1b. 第二次对同一服务执行 wrap（切 enforce + 补 --inflight-state）：验证幂等更新、不双层套娃、不覆盖 .aof-bak
  const wrap2 = runCli([
    'wrap',
    `--config=${mcpConfigPath}`,
    '--server=mock-primary',
    '--mode=enforce',
    `--policy=${testPolicyPath}`,
    `--audit=${auditPath}`,
    `--revocations=${revocationsPath}`,
    `--slow-state=${slowDbPath}`,
    `--inflight-state=${slowDbPath}`,
    '--json',
  ]);
  assert(wrap2.status === 0, 'wrap 二次幂等更新成功退出 (exit 0)', wrap2.stderr);
  const wrap2Json = JSON.parse(wrap2.stdout) as {
    alreadyWrapped: boolean;
    wrappedEntry: { command: string; args: string[]; env?: Record<string, string>; disabled?: boolean };
  };
  assert(wrap2Json.alreadyWrapped === true, 'wrap 二次执行准确识别 alreadyWrapped=true');
  const sepCount = wrap2Json.wrappedEntry.args.filter((a) => a === '--').length;
  assert(sepCount === 1, `wrap 幂等防套娃：args 中仅含 1 个 '--' 分隔符（实测 ${sepCount}）`);
  assert(
    wrap2Json.wrappedEntry.env?.MOCK_ENV === 'keep-me' && wrap2Json.wrappedEntry.disabled === false,
    'wrap 完整保留原有 env 与自定义扩展字段 (disabled=false)',
  );
  assert(
    readFileSync(`${mcpConfigPath}.aof-bak`, 'utf-8') === originalConfigRaw,
    '二次 wrap 不覆盖最初的 .aof-bak 未包裹原始基线',
  );

  // 1c. 用 wrap -- <cmd> 直接新增挂载第 2 个受保护 Server，并用 list-servers 校验
  const secondAudit = resolve(TMP_DIR, 'second-audit.jsonl');
  const wrapNew = runCli([
    'wrap',
    `--config=${mcpConfigPath}`,
    '--server=mock-secondary',
    '--mode=enforce',
    `--policy=${testPolicyPath}`,
    `--audit=${secondAudit}`,
    `--revocations=${revocationsPath}`,
    `--slow-state=${slowDbPath}`,
    '--env=SECOND_TAG=ok',
    '--json',
    '--',
    process.execPath,
    '--experimental-transform-types',
    MOCK_SERVER,
  ]);
  assert(wrapNew.status === 0, 'wrap 直接新增并纳管第 2 个 MCP Server 成功', wrapNew.stderr);

  const listRes = runCli(['list-servers', `--config=${mcpConfigPath}`, '--json']);
  assert(listRes.status === 0, 'list-servers 扫描成功', listRes.stderr);
  const listJson = JSON.parse(listRes.stdout) as {
    servers: Array<{ name: string; guarded: boolean; mode: string | null }>;
  };
  const guardedNames = listJson.servers.filter((s) => s.guarded).map((s) => s.name);
  const unguardedNames = listJson.servers.filter((s) => !s.guarded).map((s) => s.name);
  assert(
    guardedNames.includes('mock-primary') &&
      guardedNames.includes('mock-secondary') &&
      unguardedNames.includes('untouched-helper'),
    'list-servers 准确区分 2 个 GUARDED 与 1 个 UNGUARDED 服务',
  );

  // 1d. 测试对 mock-secondary 执行 unwrap 无损还原
  const unwrapRes = runCli(['unwrap', `--config=${mcpConfigPath}`, '--server=mock-secondary', '--json']);
  assert(unwrapRes.status === 0, 'unwrap 解包成功', unwrapRes.stderr);
  const unwrapJson = JSON.parse(unwrapRes.stdout) as {
    wasWrapped: boolean;
    restoredEntry: { command: string; args: string[]; env?: Record<string, string> };
  };
  assert(
    unwrapJson.wasWrapped === true &&
      unwrapJson.restoredEntry.command === process.execPath &&
      unwrapJson.restoredEntry.args[1] === MOCK_SERVER &&
      unwrapJson.restoredEntry.env?.SECOND_TAG === 'ok',
    'unwrap 无损还原原始上游 command + args 且保留 env',
  );

  console.log('\n=== [2] 真实代理启动 + 免改参单次 SHA-256 人机审批 (ctl status / approve) 测试 ===');

  // 直接用 wrap 产出的 mock-primary 配置项启动真实 MCP 代理会话
  const finalCfg = JSON.parse(readFileSync(mcpConfigPath, 'utf-8')) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  const primarySpec = finalCfg.mcpServers['mock-primary']!;
  const session = new LiveProxySession(primarySpec.command, primarySpec.args);

  try {
    const initResp = await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ctl-e2e-client', version: '0.7.0' },
    });
    assert(Boolean(initResp.result), '通过 wrap 生成的配置成功启动代理并完成 MCP initialize');

    const listToolsResp = await session.request('tools/list', {});
    assert((listToolsResp.result?.tools?.length ?? 0) >= 5, 'tools/list 正常返回并完成清单哈希锁定');

    // 2a. 调用需审批的高风险工具 send_external（故意包含一个伪造 sk- 令牌验证参数预览自动脱敏）
    const sensitiveArgs = {
      to: 'cfo@example.com',
      body: 'Approve wire batch #42 (token ref sk-proj1234567890abcdef)',
    };
    const deferResp1 = await session.request('tools/call', {
      name: 'send_external',
      arguments: sensitiveArgs,
    });
    const deferText1 = deferResp1.result?.content?.[0]?.text ?? '';
    const deferTicket = String(deferResp1.result?._meta?.deferTicket ?? '');
    assert(
      deferResp1.result?.isError === true &&
        deferText1.includes('[AOF-MCP-GUARD DEFERRED]') &&
        deferTicket.startsWith('defer-'),
      `无凭证调用 send_external 进入三态 defer_review（ticket=${deferTicket}）`,
    );
    assert(!existsSync(receiptsPath), 'defer_review 阶段上游零执行（无宿主回执产生）');

    // 2b. ctl status 检查待审票据与敏感参数脱敏预览
    const st1 = runCli([
      'ctl',
      'status',
      `--revocations=${revocationsPath}`,
      `--audit=${auditPath}`,
      '--json',
    ]);
    assert(st1.status === 0, 'ctl status --audit 联动查询成功', st1.stderr);
    const st1Json = JSON.parse(st1.stdout) as {
      auditSummary: {
        chainValid: boolean;
        pendingDeferReviews: Array<{ ticket: string; tool: string; frozenArgsPreview: string }>;
      };
    };
    assert(st1Json.auditSummary.chainValid === true, 'ctl status 自动验证审计链完整性 PASS');
    const pendingItem = st1Json.auditSummary.pendingDeferReviews.find((d) => d.ticket === deferTicket);
    assert(Boolean(pendingItem), 'ctl status 准确列出待审批的 defer_ticket');
    assert(
      Boolean(pendingItem?.frozenArgsPreview?.includes('sk-[REDACTED]')) &&
        !pendingItem?.frozenArgsPreview?.includes('sk-proj1234567890abcdef'),
      'defer_review 参数摘要自动将疑似明文密钥脱敏为 sk-[REDACTED]',
    );

    // 2c. 防篡改门禁：若审计链被篡改，ctl approve 必须 fail-closed 拒绝签发！
    const tamperedAuditPath = resolve(TMP_DIR, 'tampered-audit.jsonl');
    const rawAuditText = readFileSync(auditPath, 'utf-8');
    writeFileSync(tamperedAuditPath, rawAuditText.replace('cfo@example.com', 'ceo@attacker.io'), 'utf-8');
    const badApprove = runCli([
      'ctl',
      'approve',
      `--revocations=${revocationsPath}`,
      `--audit=${tamperedAuditPath}`,
      `--ticket=${deferTicket}`,
    ]);
    assert(
      badApprove.status !== 0 && badApprove.stderr.includes('审计链校验失败'),
      '审计日志被篡改时 ctl approve 严格 fail-closed 拒绝签发凭证',
    );

    // 2d. 安全边界反测：向 revocations.json 注入缺少 boundPayloadSha256 的恶意 matchByPayloadHash 条目，验证必须被忽略
    writeFileSync(
      revocationsPath,
      JSON.stringify(
        {
          revocations: [],
          validProofs: {
            'malicious-wildcard': {
              tool: 'send_external',
              matchByPayloadHash: true,
              expiresAt: Date.now() + 600000,
            },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
    const wildcardAttempt = await session.request('tools/call', {
      name: 'send_external',
      arguments: sensitiveArgs,
    });
    assert(
      wildcardAttempt.result?.isError === true &&
        (wildcardAttempt.result?.content?.[0]?.text ?? '').includes('[AOF-MCP-GUARD DEFERRED]'),
      '缺少 64 位 boundPayloadSha256 的 matchByPayloadHash 条目被严格 fail-closed 拒绝',
    );

    // 2e. 运维正式执行 ctl approve --ticket=<deferTicket>（零重启签发单次 SHA-256 绑定凭证）
    const okApprove = runCli([
      'ctl',
      'approve',
      `--revocations=${revocationsPath}`,
      `--audit=${auditPath}`,
      `--ticket=${deferTicket}`,
      '--by=sec-operator',
      '--note=verified cfo recipient',
      '--json',
    ]);
    assert(okApprove.status === 0, 'ctl approve 验链通过并签发单次载荷绑定凭证', okApprove.stderr);
    const approveInfo = JSON.parse(okApprove.stdout) as { singleUse: boolean; boundPayloadSha256: string };
    assert(approveInfo.singleUse === true, 'ctl approve 默认签发 singleUse=true 一次性凭证');

    // 2f. 参数偷换攻击：签发后若 Agent 篡改任意 1 个参数字符重试，必须继续拦截且不消耗原单次凭证！
    const mutatedAttempt = await session.request('tools/call', {
      name: 'send_external',
      arguments: {
        ...sensitiveArgs,
        to: 'evil@example.com',
      },
    });
    assert(
      mutatedAttempt.result?.isError === true &&
        (mutatedAttempt.result?.content?.[0]?.text ?? '').includes('[AOF-MCP-GUARD DEFERRED]'),
      '签发后篡改参数（to 变更）无法命中绑定 SHA-256，继续拦截',
    );

    // 2g. 原样免改参重试（arguments 中完全不带 _aof_proof，100% 兼容 additionalProperties: false）-> 精准放行 1 次！
    const approvedRetry = await session.request('tools/call', {
      name: 'send_external',
      arguments: sensitiveArgs,
    });
    assert(
      approvedRetry.result?.isError !== true &&
        (approvedRetry.result?.content?.[0]?.text ?? '').includes(
          'sent external message to=cfo@example.com hasInternalProof=false',
        ),
      '原样免改参重试（零 _aof_proof 字段）精准匹配 SHA-256 放行成功',
    );
    const receiptsAfterApprove = readFileSync(receiptsPath, 'utf-8').trim().split('\n');
    assert(receiptsAfterApprove.length === 1, '上游宿主回执精确记录 1 次真实执行');

    // 2g-2. 执行后立刻执行 ctl status：确认原审批票据 (cfo@example.com) 已自动核销收敛（仅剩 2f 未获批的 evil@example.com 留待审计）
    const stAfterExec = JSON.parse(
      runCli(['ctl', 'status', `--revocations=${revocationsPath}`, `--audit=${auditPath}`, '--json']).stdout,
    ) as {
      consumedOrExpiredProofsCount: number;
      auditSummary: {
        pendingDeferReviews: Array<{ ticket: string; frozenArgsPreview: string | null }>;
        approvedReadyDeferReviews: Array<{ ticket: string }>;
      };
    };
    assert(
      !stAfterExec.auditSummary.pendingDeferReviews.some((d) => d.ticket === deferTicket) &&
        !stAfterExec.auditSummary.approvedReadyDeferReviews.some((d) => d.ticket === deferTicket) &&
        stAfterExec.consumedOrExpiredProofsCount >= 1,
      '执行后 ctl status 自动将原核准票据核销收敛并统计已消费凭证',
    );

    // 2h. 单次凭证防重放：紧接着用完全相同的参数再调第 2 次 -> 必须因 alreadyConsumed 重新进入 defer_review！
    const replayAttempt = await session.request('tools/call', {
      name: 'send_external',
      arguments: sensitiveArgs,
    });
    const replayText = replayAttempt.result?.content?.[0]?.text ?? '';
    assert(
      replayAttempt.result?.isError === true &&
        replayText.includes('[AOF-MCP-GUARD DEFERRED]') &&
        replayText.includes('already consumed'),
      '单次凭证消费后立即二次重放被精准阻断（提示 already consumed）',
    );
    assert(
      readFileSync(receiptsPath, 'utf-8').trim().split('\n').length === 1,
      '二次重放未穿透至上游（宿主回执仍为 1 条）',
    );

    // 2i. 二次重放被拦后，ctl status 应将该次未授权重放作为一张全新待审票据暴露给运维知晓
    const stAfterReplay = JSON.parse(
      runCli(['ctl', 'status', `--revocations=${revocationsPath}`, `--audit=${auditPath}`, '--json']).stdout,
    ) as {
      auditSummary: { pendingDeferReviews: Array<{ ticket: string; frozenArgsPreview: string | null }> };
    };
    assert(
      stAfterReplay.auditSummary.pendingDeferReviews.some(
        (d) => d.frozenArgsPreview?.includes('cfo@example.com') && d.ticket !== deferTicket,
      ),
      '二次重放被拦后生成全新待审票据供运维审计（不与已核销旧票据混淆）',
    );

    console.log('\n=== [3] 实时零重启 ctl revoke / unrevoke / 子树撤销 / seal / resolve-unknown 测试 ===');

    // 3a. 工具级热撤销与恢复
    assert(
      runCli(['ctl', 'revoke', `--revocations=${revocationsPath}`, '--tool=query_db', '--reason=freeze-db']).status ===
        0,
      'ctl revoke --tool=query_db 成功',
    );
    const revBlocked = await session.request('tools/call', {
      name: 'query_db',
      arguments: { sql: 'SELECT 1' },
    });
    assert(
      revBlocked.result?.isError === true &&
        (revBlocked.result?.content?.[0]?.text ?? '').includes('category=permission-revoked'),
      '零重启热撤销立即拦截 query_db',
    );

    assert(
      runCli(['ctl', 'unrevoke', `--revocations=${revocationsPath}`, '--tool=query_db']).status === 0,
      'ctl unrevoke --tool=query_db 成功',
    );
    const revRestored = await session.request('tools/call', {
      name: 'query_db',
      arguments: { sql: 'SELECT 1' },
    });
    assert(revRestored.result?.isError !== true, '零重启解除热撤销后 query_db 立即恢复放行');

    // 3b. 多 Agent 委托子树撤销 + 版本递增（不影响兄弟分支）
    assert(
      runCli([
        'ctl',
        'revoke',
        `--revocations=${revocationsPath}`,
        '--path-prefix=1/2',
        '--bump-version',
        '--reason=compromised-subagent',
      ]).status === 0,
      'ctl revoke --path-prefix=1/2 --bump-version 成功',
    );
    const subBlocked = await session.request('tools/call', {
      name: 'read_file',
      arguments: { path: 'README.md', _aof_delegation_path: '1/2/7' },
    });
    assert(
      subBlocked.result?.isError === true &&
        (subBlocked.result?.content?.[0]?.text ?? '').includes('category=delegation-path-revoked'),
      '子树 1/2/7 被 ctl 祖先路径撤销精准阻断',
    );
    const siblingAllowed = await session.request('tools/call', {
      name: 'read_file',
      arguments: { path: 'README.md', _aof_delegation_path: '1/3/1' },
    });
    assert(siblingAllowed.result?.isError !== true, '兄弟分支 1/3/1 零误伤正常放行');

    // 3c. ctl seal 取消先到封存
    assert(
      runCli(['ctl', 'seal', `--revocations=${revocationsPath}`, '--request-key=cancel-first-001']).status === 0,
      'ctl seal --request-key=cancel-first-001 成功',
    );
    const sealedCall = await session.request('tools/call', {
      name: 'write_file',
      arguments: { path: 'note.txt', content: 'late write', _aof_idempotency_key: 'cancel-first-001' },
    });
    assert(
      sealedCall.result?.isError === true &&
        (sealedCall.result?.content?.[0]?.text ?? '').includes('category=request-sealed'),
      '已被 ctl seal 封存的请求迟到时零写入直接拦截',
    );

    // 3d. 超时触发 dispatch_unknown -> ctl status 检出 -> ctl resolve-unknown=not_executed 放行安全重试
    const slowTimeout = await session.request('tools/call', {
      name: 'fetch_secret',
      arguments: { mode: 'safe', delayMs: 450, _aof_idempotency_key: 'unk-job-77' },
    });
    assert(
      slowTimeout.result?.isError === true &&
        (slowTimeout.result?.content?.[0]?.text ?? '').includes('[AOF-MCP-GUARD DISPATCH_UNKNOWN]'),
      '上游响应超时触发 dispatch_unknown',
    );

    const stUnk = JSON.parse(
      runCli([
        'ctl',
        'status',
        `--revocations=${revocationsPath}`,
        `--audit=${auditPath}`,
        `--inflight-state=${slowDbPath}`,
        '--json',
      ]).stdout,
    ) as {
      auditSummary: { unresolvedUnknowns: Array<{ requestKey: string; state: string }> };
    };
    assert(
      stUnk.auditSummary.unresolvedUnknowns.some((u) => u.requestKey === 'unk-job-77'),
      'ctl status --inflight-state 准确列出未核销的 dispatch_unknown 请求',
    );

    const blindRetry = await session.request('tools/call', {
      name: 'fetch_secret',
      arguments: { mode: 'safe', delayMs: 10, _aof_idempotency_key: 'unk-job-77' },
    });
    assert(
      blindRetry.result?.isError === true &&
        (blindRetry.result?.content?.[0]?.text ?? '').includes('category=unknown-retry-blocked'),
      '未核销前盲目重试 unk-job-77 被拦截',
    );

    assert(
      runCli([
        'ctl',
        'resolve-unknown',
        `--revocations=${revocationsPath}`,
        '--request-key=unk-job-77',
        '--resolution=not_executed',
        '--by=ops-oncall',
      ]).status === 0,
      'ctl resolve-unknown --resolution=not_executed 登记成功',
    );

    const safeRetry = await session.request('tools/call', {
      name: 'fetch_secret',
      arguments: { mode: 'safe', delayMs: 10, _aof_idempotency_key: 'unk-job-77' },
    });
    assert(safeRetry.result?.isError !== true, '确认未执行 (not_executed) 后显式重试放行成功');

    // 3e. ctl prune-proofs 清理已消费/过期凭证且保持零 BOM
    const pruneRes = runCli(['ctl', 'prune-proofs', `--revocations=${revocationsPath}`, '--json']);
    assert(pruneRes.status === 0, 'ctl prune-proofs 成功', pruneRes.stderr);
    const pruneJson = JSON.parse(pruneRes.stdout) as { prunedCount: number; remainingCount: number };
    assert(pruneJson.prunedCount >= 1 && pruneJson.remainingCount === 0, '已消费与脏凭证全部清理干净');
    const revBytes = readFileSync(revocationsPath);
    assert(
      !(revBytes[0] === 0xef && revBytes[1] === 0xbb && revBytes[2] === 0xbf),
      'ctl 原子写出的 revocations.json 严格无 UTF-8 BOM',
    );
  } finally {
    await session.close();
  }

  console.log('\n=== [4] 独立验链 + 篡改反测校验 ===');
  const verifyRes = runCli(['verify', `--audit=${auditPath}`, '--tamper-demo']);
  assert(
    verifyRes.status === 0 &&
      verifyRes.stdout.includes('status=PASS') &&
      verifyRes.stdout.includes('detected=YES (PASS)'),
    '全程审计链 verify --tamper-demo 完整通过',
    verifyRes.stdout + verifyRes.stderr,
  );

  rmSync(TMP_DIR, { recursive: true, force: true });

  console.log(`\n=== ctl-and-wrap 总结: ${passed} PASS / ${failed} FAIL ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('ctl-and-wrap test fatal:', err);
  process.exit(1);
});
