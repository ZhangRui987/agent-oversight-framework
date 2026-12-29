/**
 * packaging-and-panel.mts —— 开源打包、Windows npx 适配与主仓 audit-panel 对接校验（v0.5.0）
 *
 * 验证 3 大交付闭环：
 *   A. package.json 零依赖规范 + bin/aof-mcp-guard.mjs 零标志启动入口
 *   B. Windows npx / npm / .cmd 自动适配（resolveUpstreamSpawn 单元测试 + 真实 spawn npx --version 无 ENOENT/EINVAL）
 *   C. 主仓 agent-oversight-framework/tools/audit-panel 真实对接（零修改主仓）：
 *      - export-panel 导出 fs-enforce-audit.jsonl / mem-enforce-audit.jsonl 为严格 aof-audit-panel/1 JSONL；
 *      - 直接调用主仓原版 CLI `tools/audit-panel/rules/verify-chain.mts --source=session --tamper-demo` 验链 PASS；
 *      - 反向篡改 1 字节交给主仓原版 CLI 必报 FAIL (exit 1)；
 *      - 直接调用主仓原版 `server/report.mts` 的 `buildReportHtml()` 渲染打印友好 HTML 审计面板报告。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyChainFile } from '../../audit-panel/rules/chain-core.mts';
import { buildReportHtml } from '../../audit-panel/server/report.mts';
import type { Meta, PanelEvent } from '../../audit-panel/server/server.mts';
import { AuditChainWriter } from '../src/audit.mts';
import { exportToAuditPanel } from '../src/panel-export.mts';
import { resolveUpstreamSpawn } from '../src/proxy.mts';

const root = resolve(import.meta.dirname, '..');
const binEntry = resolve(root, 'bin/aof-mcp-guard.mjs');
const pkgPath = resolve(root, 'package.json');
const upstreamVerifyCli = resolve(
  root,
  '../audit-panel/rules/verify-chain.mts',
);
const artifactsDir = resolve(root, 'live-verify/artifacts');
const tmpDir = resolve(import.meta.dirname, '.tmp-e2e', `pkg-panel-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });
mkdirSync(artifactsDir, { recursive: true });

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

// =========================================================================
// [A] package.json 与 bin/aof-mcp-guard.mjs 零标志启动校验
// =========================================================================
console.log('\n=== [A] package.json 零依赖规范与 bin/aof-mcp-guard.mjs 入口校验 ===');

const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
  name: string;
  version: string;
  bin: Record<string, string>;
  dependencies: Record<string, string>;
  scripts: Record<string, string>;
};
assert(pkg.name === 'aof-mcp-guard' && pkg.version === '0.7.0', 'package.json 名称与版本正确 (aof-mcp-guard@0.7.0)');
assert(Object.keys(pkg.dependencies ?? {}).length === 0, 'package.json 保持严格零外部依赖 (dependencies={})');
assert(pkg.bin?.['aof-mcp-guard'] === './bin/aof-mcp-guard.mjs', 'package.json 注册 bin 入口 aof-mcp-guard');
assert(
  Boolean(pkg.scripts?.test) && Boolean(pkg.scripts?.['live-verify']) && Boolean(pkg.scripts?.['test:all']),
  'package.json 配置一键 npm test / npm run live-verify / npm run test:all',
);

const helpProc = spawnSync(process.execPath, [binEntry, '--help'], { encoding: 'utf-8', windowsHide: true });
assert(
  helpProc.status === 0 &&
    helpProc.stderr.includes('aof-mcp-guard v0.7.0') &&
    helpProc.stderr.includes('ctl approve') &&
    helpProc.stderr.includes('wrap') &&
    helpProc.stderr.includes('export-panel'),
  '无需手写 --experimental-transform-types：直接 node bin/aof-mcp-guard.mjs --help 正常输出 v0.7.0 用法',
  helpProc.stderr,
);

// =========================================================================
// [B] Windows npx / npm / .cmd 自动适配校验
// =========================================================================
console.log('\n=== [B] Windows npx / npm / .cmd 自动适配与真实子进程验证 ===');

const npxWin = resolveUpstreamSpawn('npx', ['-y', '@modelcontextprotocol/server-filesystem'], 'win32', process.execPath);
const npxWinOk =
  process.platform === 'win32'
    ? npxWin.adapted === 'win32-npx-cli-js' &&
      npxWin.command === process.execPath &&
      npxWin.shell === false &&
      npxWin.args[0]!.endsWith('npx-cli.js')
    : npxWin.adapted === 'win32-npx-cli-js' || (npxWin.adapted === 'win32-npx-cmd-fallback' && npxWin.command === 'npx.cmd' && npxWin.shell === true);
assert(
  npxWinOk,
  'Windows 下 npx 自动适配（Windows 优先 node + npx-cli.js，非标准布局回退 npx.cmd）',
  JSON.stringify(npxWin),
);

const npmWin = resolveUpstreamSpawn('npm', ['--version'], 'win32', process.execPath);
const npmWinOk =
  process.platform === 'win32'
    ? npmWin.adapted === 'win32-npm-cli-js' && npmWin.shell === false && npmWin.args[0]!.endsWith('npm-cli.js')
    : npmWin.adapted === 'win32-npm-cli-js' || (npmWin.adapted === 'win32-npm-cmd-fallback' && npmWin.command === 'npm.cmd' && npmWin.shell === true);
assert(npmWinOk, 'Windows 下 npm 自动适配（优先 node + npm-cli.js，回退 npm.cmd）', JSON.stringify(npmWin));

const batchWin = resolveUpstreamSpawn('custom-mcp.cmd', ['--stdio'], 'win32', process.execPath);
assert(
  batchWin.adapted === 'win32-batch-shell' && batchWin.shell === true,
  'Windows 下自定义 .cmd/.bat shim 自动回退 shell=true 避免 Node 24 EINVAL',
);

const npxLinux = resolveUpstreamSpawn('npx', ['-y', 'pkg'], 'linux', '/usr/bin/node');
assert(
  npxLinux.adapted === null && npxLinux.command === 'npx' && npxLinux.shell === false,
  '非 Windows 平台（linux/darwin）原样透传 npx 不干预',
);

// 真实执行适配后的 npx --version，确认无 ENOENT/EINVAL
const realNpxSpec = resolveUpstreamSpawn('npx', ['--version']);
const realNpxProc = spawnSync(realNpxSpec.command, realNpxSpec.args, {
  encoding: 'utf-8',
  shell: realNpxSpec.shell,
  windowsHide: true,
});
assert(
  realNpxProc.status === 0 && /^\d+\.\d+\.\d+/.test(realNpxProc.stdout.trim()),
  `真实执行适配后的 npx --version 成功 (v${realNpxProc.stdout.trim()})`,
  realNpxProc.stderr,
);

// =========================================================================
// [C] 主仓 tools/audit-panel 真实对接校验（零修改主仓）
// =========================================================================
console.log('\n=== [C] 主仓 agent-oversight-framework/tools/audit-panel 兼容对接校验 ===');

// 优先使用真实官方 MCP Server 产出的 fs-enforce-audit.jsonl；若不存在则临时生成一份确定性审计链
let sourceAudit = resolve(artifactsDir, 'fs-enforce-audit.jsonl');
if (!existsSync(sourceAudit)) {
  sourceAudit = resolve(tmpDir, 'synthetic-audit.jsonl');
  const w = new AuditChainWriter(sourceAudit, 'panel-compat-sess', 'enforce');
  w.append({ eventType: 'session_meta', reason: 'test', detail: { callerId: 'panel-tester' } });
  w.append({ eventType: 'entry_deny', category: 'tool-not-allowed', tool: 'delete_file', reason: 'not allowed' });
  w.append({ eventType: 'slow_loop_block', category: 'slow-split-smuggling', tool: 'append_file', reason: 'split secret' });
  w.append({ eventType: 'session_end', reason: 'done', detail: {} });
}

const exportedPanelPath = resolve(artifactsDir, 'fs-audit-panel.jsonl');
const exportCliProc = spawnSync(
  process.execPath,
  [binEntry, 'export-panel', `--audit=${sourceAudit}`, `--out=${exportedPanelPath}`],
  { encoding: 'utf-8', windowsHide: true },
);
assert(
  exportCliProc.status === 0 && existsSync(exportedPanelPath),
  '通过 bin 入口执行 export-panel 导出 aof-audit-panel/1 JSONL 成功',
  exportCliProc.stderr,
);
const exportSummary = JSON.parse(exportCliProc.stdout);
assert(
  exportSummary.exportedEventCount >= 2 && typeof exportSummary.panelLastHash === 'string' && exportSummary.panelLastHash.length === 64,
  `导出 ${exportSummary.exportedEventCount} 条治理事件并生成 64 位主仓同构 SHA-256 链`,
);

// 1. 直接调用主仓原版 CLI verify-chain.mts (--source=session --tamper-demo)
const upCliProc = spawnSync(
  process.execPath,
  ['--experimental-transform-types', upstreamVerifyCli, `--file=${exportedPanelPath}`, '--source=session', '--tamper-demo'],
  { encoding: 'utf-8', windowsHide: true },
);
assert(
  upCliProc.status === 0 && upCliProc.stdout.includes('全部检查通过') && upCliProc.stdout.includes('检出成功'),
  '主仓原版 tools/audit-panel/rules/verify-chain.mts (--source=session --tamper-demo) 验链 + 篡改演示双 PASS',
  upCliProc.stdout + upCliProc.stderr,
);

// 2. 直接调用主仓原版库函数 verifyChainFile()
const upLibRes = verifyChainFile(exportedPanelPath, { source: 'session' });
assert(
  upLibRes.ok && upLibRes.schemaVersion === 'aof-audit-panel/1' && upLibRes.eventCount === exportSummary.exportedEventCount,
  `主仓 verifyChainFile() 直接校验通过 (schema=${upLibRes.schemaVersion}, events=${upLibRes.eventCount})`,
  JSON.stringify(upLibRes.fails),
);

// 3. 反向篡改 1 字节交给主仓原版 CLI 必须 FAIL (exit 1)
const tamperedPanelPath = resolve(tmpDir, 'tampered-panel.jsonl');
const origLines = readFileSync(exportedPanelPath, 'utf-8').trim().split(/\r?\n/);
const secondLineObj = JSON.parse(origLines[1]!);
secondLineObj.detail = `${String(secondLineObj.detail)} [TAMPERED]`;
origLines[1] = JSON.stringify(secondLineObj);
writeFileSync(tamperedPanelPath, `${origLines.join('\n')}\n`, 'utf-8');

const upTamperProc = spawnSync(
  process.execPath,
  ['--experimental-transform-types', upstreamVerifyCli, `--file=${tamperedPanelPath}`, '--source=session'],
  { encoding: 'utf-8', windowsHide: true },
);
assert(
  upTamperProc.status === 1,
  '反向篡改测试：修改导出链 1 处内容后主仓 verify-chain.mts 必报 FAIL (exit 1)',
  `status=${upTamperProc.status}`,
);

// 4. 若存在 mem-enforce-audit.jsonl，同步导出并用主仓验链验证
const memSourceAudit = resolve(artifactsDir, 'mem-enforce-audit.jsonl');
if (existsSync(memSourceAudit)) {
  const memPanelPath = resolve(artifactsDir, 'mem-audit-panel.jsonl');
  exportToAuditPanel(memSourceAudit, memPanelPath);
  const memUpRes = verifyChainFile(memPanelPath, { source: 'session' });
  assert(
    memUpRes.ok && memUpRes.eventCount >= 5,
    `第二个真实 Server (server-memory) 导出链通过主仓 verifyChainFile() 校验 (${memUpRes.eventCount} 条事件)`,
    JSON.stringify(memUpRes.fails),
  );
}

// 5. 直接复用主仓原版 server/report.mts 的 buildReportHtml() 渲染打印友好 HTML 合规报告
const panelLines = readFileSync(exportedPanelPath, 'utf-8').trim().split(/\r?\n/);
const panelMeta = JSON.parse(panelLines[0]!) as Meta;
const panelEvents = panelLines.slice(1).map((l) => JSON.parse(l) as PanelEvent);
const htmlOut = buildReportHtml(
  { meta: panelMeta, events: panelEvents },
  null,
  {
    verifiedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    chain: { ok: upLibRes.ok, fails: upLibRes.fails, eventCount: upLibRes.eventCount },
    replay: { ok: true, failFast: [], matched: 0, total: 0, orphans: [] },
    realagentVerify: { ok: true, fails: [], eventCount: 0 },
    allVerified: upLibRes.ok,
  },
);
const htmlReportPath = resolve(artifactsDir, 'fs-audit-panel-report.html');
writeFileSync(htmlReportPath, htmlOut, 'utf-8');
assert(
  htmlOut.includes('<!DOCTYPE html>') &&
    htmlOut.includes('slow-split-smuggling') &&
    htmlOut.includes('二、5(2)'),
  `主仓原版 buildReportHtml() 成功渲染 HTML 审计面板报告 (${htmlReportPath})`,
);

console.log('\n==============================================================');
console.log(`PACKAGING & AUDIT-PANEL SUMMARY: PASS ${passCount} / FAIL ${failCount} (TOTAL ${passCount + failCount})`);
console.log('==============================================================');
process.exit(failCount === 0 ? 0 : 1);
