#!/usr/bin/env node
/**
 * cli.mts —— aof-mcp-guard 命令行入口（v0.2.0）
 *
 * 子命令：
 *   run        启动 MCP stdio 透明审计代理（支持 --revocations=<path> 热撤销与补证注册表）
 *   verify     独立验证审计链 JSONL（支持 --tamper-demo）
 *   reconcile  E4 独立宿主回执交叉核对（抓绕过代理、拒绝后泄漏、参数篡改、超时漏回执）
 *   calibrate  基于真实审计日志按 AOF CALIB-012 K=4 口径标定阈值并可选生成策略文件
 *   report     生成对齐 TC260 3.0 附件 2 的 Markdown 合规审计报告（可选附 E4 对账段落）
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runTamperDemo, verifyAuditFile } from './audit.mts';
import { calibrateFromAudit, writeCalibratedPolicy } from './calibrate.mts';
import { exportToAuditPanel } from './panel-export.mts';
import { runMcpStdioProxy } from './proxy.mts';
import { reconcileWithHostReceipts } from './reconcile.mts';
import { generateTc260Report } from './report.mts';
import type { GuardMode, PolicyConfig } from './types.mts';

function parseFlags(argv: string[]): { flags: Record<string, string | boolean>; rest: string[] } {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const rest = sep === -1 ? [] : argv.slice(sep + 1);
  const flags: Record<string, string | boolean> = {};
  for (const arg of head) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags[arg.slice(2)] = true;
    } else {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return { flags, rest };
}

function usage(): void {
  process.stderr.write(
    [
      'aof-mcp-guard v0.6.0 — AOF L2 MCP 运行时看门狗与合规审计代理',
      '',
      '用法:',
      '  cli.mts run --policy=<path> --audit=<path> [--mode=observe|enforce] [--revocations=<path>] [--slow-state=<path>] [--inflight-state=<path>] [--session=<id>] [--quiet] -- <cmd> [args...]',
      '  cli.mts verify --audit=<path> [--tamper-demo]',
      '  cli.mts reconcile --audit=<path> --receipts=<path>',
      '  cli.mts calibrate --audit=<path> [--base-policy=<path> --out=<path>]',
      '  cli.mts report --audit=<path> [--receipts=<path>] [--out=<path>]',
      '  cli.mts export-panel --audit=<path> --out=<path>',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    usage();
    process.exit(0);
  }

  const { flags, rest } = parseFlags(args.slice(1));

  if (sub === 'run') {
    const policyPath = String(flags.policy ?? '');
    const auditPath = String(flags.audit ?? '');
    if (!policyPath || !auditPath || rest.length === 0) {
      process.stderr.write('错误: run 必须提供 --policy, --audit 以及 `-- <upstream-cmd>`\n');
      usage();
      process.exit(1);
    }
    const policy = JSON.parse(readFileSync(resolve(policyPath), 'utf-8').replace(/^\uFEFF/, '')) as PolicyConfig;
    const modeArg = flags.mode ? String(flags.mode) : policy.mode;
    if (modeArg !== 'observe' && modeArg !== 'enforce') {
      process.stderr.write(`错误: --mode 必须是 observe 或 enforce，收到 ${modeArg}\n`);
      process.exit(1);
    }
    const sessionId = flags.session
      ? String(flags.session)
      : `sess-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const revocationsPath = flags.revocations ? resolve(String(flags.revocations)) : null;
    const slowStatePath = flags['slow-state'] ? resolve(String(flags['slow-state'])) : null;
    const inflightStatePath = flags['inflight-state'] ? resolve(String(flags['inflight-state'])) : null;
    const exitCode = await runMcpStdioProxy({
      policy,
      mode: modeArg as GuardMode,
      auditPath: resolve(auditPath),
      sessionId,
      revocationsPath,
      slowStatePath,
      inflightStatePath,
      upstreamCommand: rest[0]!,
      upstreamArgs: rest.slice(1),
      quiet: Boolean(flags.quiet),
    });
    process.exit(exitCode);
  }

  if (sub === 'verify') {
    const auditPath = String(flags.audit ?? '');
    if (!auditPath) {
      process.stderr.write('错误: verify 必须提供 --audit=<path>\n');
      process.exit(1);
    }
    const absPath = resolve(auditPath);
    const res = verifyAuditFile(absPath);
    console.log(
      `[verify] file=${absPath} status=${res.ok ? 'PASS' : 'FAIL'} count=${res.count} lastHash=${res.lastHash.slice(0, 16)}`,
    );
    if (!res.ok) {
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    if (flags['tamper-demo']) {
      const demo = runTamperDemo(absPath);
      console.log(
        `[tamper-demo] detected=${demo.detected ? 'YES (PASS)' : 'NO (FAIL)'} detail=${demo.errors[0] ?? ''}`,
      );
      if (!demo.detected) process.exit(1);
    }
    process.exit(0);
  }

  if (sub === 'reconcile') {
    const auditPath = String(flags.audit ?? '');
    const receiptsPath = String(flags.receipts ?? '');
    if (!auditPath || !receiptsPath) {
      process.stderr.write('错误: reconcile 必须提供 --audit=<path> 与 --receipts=<path>\n');
      process.exit(1);
    }
    const res = reconcileWithHostReceipts(resolve(auditPath), resolve(receiptsPath));
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 2);
  }

  if (sub === 'calibrate') {
    const auditPath = String(flags.audit ?? '');
    if (!auditPath) {
      process.stderr.write('错误: calibrate 必须提供 --audit=<path>\n');
      process.exit(1);
    }
    const calib = calibrateFromAudit(resolve(auditPath));
    console.log(JSON.stringify(calib, null, 2));
    if (flags.out && flags['base-policy']) {
      const outPath = resolve(String(flags.out));
      writeCalibratedPolicy(resolve(String(flags['base-policy'])), calib, outPath);
      process.stderr.write(`[calibrate] 已写出标定后策略文件: ${outPath}\n`);
    }
    process.exit(0);
  }

  if (sub === 'report') {
    const auditPath = String(flags.audit ?? '');
    if (!auditPath) {
      process.stderr.write('错误: report 必须提供 --audit=<path>\n');
      process.exit(1);
    }
    const receiptsPath = flags.receipts ? resolve(String(flags.receipts)) : null;
    const md = generateTc260Report(resolve(auditPath), receiptsPath);
    if (flags.out) {
      const outPath = resolve(String(flags.out));
      writeFileSync(outPath, md, 'utf-8');
      console.log(`[report] 已生成 TC260 3.0 合规审计报告: ${outPath}`);
    } else {
      process.stdout.write(md);
    }
    process.exit(0);
  }

  if (sub === 'export-panel') {
    const auditPath = String(flags.audit ?? '');
    const outPath = String(flags.out ?? '');
    if (!auditPath || !outPath) {
      process.stderr.write('错误: export-panel 必须提供 --audit=<path> 与 --out=<path>\n');
      process.exit(1);
    }
    const summary = exportToAuditPanel(resolve(auditPath), resolve(outPath));
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }

  process.stderr.write(`未知子命令: ${sub}\n`);
  usage();
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`[aof-mcp-guard] fatal: ${String(err)}\n`);
  process.exit(1);
});
