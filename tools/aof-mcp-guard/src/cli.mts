#!/usr/bin/env node
/**
 * cli.mts —— aof-mcp-guard 命令行入口（v0.7.0）
 *
 * 子命令：
 *   run          启动 MCP stdio 透明审计代理（支持 --revocations / --slow-state / --inflight-state）
 *   ctl          运行时运维控制面与人机审批（status / approve / revoke / unrevoke / bump-version / seal / resolve-unknown / prune-proofs）
 *   wrap         一键幂等纳管或新增挂载客户端 mcp_config.json 中的 MCP Server（自动留存 .aof-bak 备份）
 *   unwrap       无损解包客户端 mcp_config.json 中已纳管的 MCP Server
 *   list-servers 扫描客户端 mcp_config.json 中全部 MCP Server 的纳管状态
 *   verify       独立验证审计链 JSONL（支持 --tamper-demo）
 *   reconcile    E4 独立宿主回执交叉核对（抓绕过代理、拒绝后泄漏、参数篡改、超时漏回执）
 *   calibrate    基于真实审计日志按 AOF CALIB-012 K=4 口径标定阈值并可选生成策略文件
 *   report       生成对齐 TC260 3.0 附件 2 的 Markdown 合规审计报告（可选附 E4 对账段落）
 *   export-panel 导出为主仓 tools/audit-panel（aof-audit-panel/1）兼容格式
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runTamperDemo, verifyAuditFile } from './audit.mts';
import { calibrateFromAudit, writeCalibratedPolicy } from './calibrate.mts';
import {
  ctlApproveDefer,
  ctlBumpPathVersion,
  ctlPruneProofs,
  ctlResolveUnknown,
  ctlRevoke,
  ctlSealRequest,
  ctlStatus,
  ctlUnrevoke,
  formatCtlStatusHuman,
} from './ctl.mts';
import { exportToAuditPanel } from './panel-export.mts';
import { runMcpStdioProxy } from './proxy.mts';
import { reconcileWithHostReceipts } from './reconcile.mts';
import { generateTc260Report } from './report.mts';
import type { GuardMode, PolicyConfig } from './types.mts';
import {
  formatServerListHuman,
  listMcpServersConfig,
  unwrapMcpServerConfig,
  wrapMcpServerConfig,
} from './wrap.mts';

function parseFlags(argv: string[]): {
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
  rest: string[];
} {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const rest = sep === -1 ? [] : argv.slice(sep + 1);
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};
  for (const arg of head) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags[arg.slice(2)] = true;
    } else {
      const k = arg.slice(2, eq);
      const v = arg.slice(eq + 1);
      flags[k] = v;
      if (!multiFlags[k]) multiFlags[k] = [];
      multiFlags[k]!.push(v);
    }
  }
  return { flags, multiFlags, rest };
}

function usage(): void {
  process.stderr.write(
    [
      'aof-mcp-guard v0.7.0 — AOF L2 MCP 运行时看门狗、运维控制面与合规审计代理',
      '',
      '用法:',
      '  aof-mcp-guard run --policy=<path> --audit=<path> [--mode=observe|enforce] [--revocations=<path>] [--slow-state=<path>] [--inflight-state=<path>] [--session=<id>] [--quiet] -- <cmd> [args...]',
      '  aof-mcp-guard ctl status --revocations=<path> [--audit=<path>] [--inflight-state=<path>] [--json]',
      '  aof-mcp-guard ctl approve --revocations=<path> (--ticket=<defer-id> --audit=<path> | --tool=<name> --sha256=<64hex>) [--ttl-sec=300] [--multi-use] [--by=<actor>] [--note=<text>] [--json]',
      '  aof-mcp-guard ctl revoke --revocations=<path> (--tool=<name|*> [--target-contains=<s>] | --path-prefix=<1/2> [--bump-version]) [--reason=<text>] [--json]',
      '  aof-mcp-guard ctl unrevoke --revocations=<path> (--tool=<name> [--target-contains=<s>] | --path-prefix=<1/2> | --all) [--json]',
      '  aof-mcp-guard ctl bump-version --revocations=<path> --path-prefix=<1/2> [--to=<ver>] [--json]',
      '  aof-mcp-guard ctl seal --revocations=<path> (--request-key=<key> | --sha256=<64hex>) [--reason=<text>] [--json]',
      '  aof-mcp-guard ctl resolve-unknown --revocations=<path> --request-key=<key> --resolution=executed|not_executed|compensated [--by=<actor>] [--note=<text>] [--json]',
      '  aof-mcp-guard ctl prune-proofs --revocations=<path> [--json]',
      '  aof-mcp-guard wrap --config=<mcp_config.json> --server=<name> --policy=<path> [--audit=<path>] [--mode=observe|enforce] [--revocations=<path>] [--slow-state=<path>] [--inflight-state=<path>] [--rename=<new>] [--env=K=V] [--dry-run] [-- <upstream-cmd> [args...]]',
      '  aof-mcp-guard unwrap --config=<mcp_config.json> --server=<name> [--dry-run] [--json]',
      '  aof-mcp-guard list-servers --config=<mcp_config.json> [--json]',
      '  aof-mcp-guard verify --audit=<path> [--tamper-demo]',
      '  aof-mcp-guard reconcile --audit=<path> --receipts=<path>',
      '  aof-mcp-guard calibrate --audit=<path> [--base-policy=<path> --out=<path>]',
      '  aof-mcp-guard report --audit=<path> [--receipts=<path>] [--out=<path>]',
      '  aof-mcp-guard export-panel --audit=<path> --out=<path>',
      '',
    ].join('\n'),
  );
}

function handleCtl(argv: string[]): void {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h') {
    usage();
    process.exit(0);
  }
  const { flags } = parseFlags(argv.slice(1));
  const revPath = typeof flags.revocations === 'string' ? flags.revocations : '';
  if (!revPath) {
    process.stderr.write(`错误: ctl ${action} 必须提供 --revocations=<path>\n`);
    process.exit(1);
  }
  const asJson = Boolean(flags.json);

  if (action === 'status' || action === 'pending') {
    const rep = ctlStatus({
      revocationsPath: revPath,
      auditPath: typeof flags.audit === 'string' ? flags.audit : null,
      inflightStatePath: typeof flags['inflight-state'] === 'string' ? flags['inflight-state'] : null,
    });
    if (asJson) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(formatCtlStatusHuman(rep));
    }
    process.exit(0);
  }

  if (action === 'approve') {
    const res = ctlApproveDefer({
      revocationsPath: revPath,
      auditPath: typeof flags.audit === 'string' ? flags.audit : null,
      ticket: typeof flags.ticket === 'string' ? flags.ticket : null,
      tool: typeof flags.tool === 'string' ? flags.tool : null,
      payloadSha256: typeof flags.sha256 === 'string' ? flags.sha256 : null,
      ttlSec: typeof flags['ttl-sec'] === 'string' ? Number(flags['ttl-sec']) : undefined,
      singleUse: !flags['multi-use'],
      proofId: typeof flags['proof-id'] === 'string' ? flags['proof-id'] : null,
      approvedBy: typeof flags.by === 'string' ? flags.by : undefined,
      note: typeof flags.note === 'string' ? flags.note : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[ctl approve] 已签发${res.singleUse ? '单次' : '多次'}载荷哈希绑定凭证: proofId=${res.proofId} tool=${res.tool} sha256=${res.boundPayloadSha256.slice(0, 16)}… ttl=${res.ttlSec}s`,
      );
      if (res.frozenArgsPreview) {
        console.log(`  核准参数摘要: ${res.frozenArgsPreview}`);
      }
      console.log('  提示: 现在可直接让 Agent 原样重新调用该工具（无需改参数注入 _aof_proof）。');
    }
    process.exit(0);
  }

  if (action === 'revoke') {
    const res = ctlRevoke({
      revocationsPath: revPath,
      tool: typeof flags.tool === 'string' ? flags.tool : null,
      targetContains: typeof flags['target-contains'] === 'string' ? flags['target-contains'] : null,
      pathPrefix: typeof flags['path-prefix'] === 'string' ? flags['path-prefix'] : null,
      bumpVersion: Boolean(flags['bump-version']),
      reason: typeof flags.reason === 'string' ? flags.reason : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      if (res.revokedTool) {
        console.log(
          `[ctl revoke] 工具热撤销已生效（零重启）: tool=${res.revokedTool.tool}${res.revokedTool.targetContains ? ` targetContains="${res.revokedTool.targetContains}"` : ''}`,
        );
      }
      if (res.revokedPath) {
        console.log(
          `[ctl revoke] 委托子树热撤销已生效: pathPrefix="${res.revokedPath.pathPrefix}"${res.bumpedVersion ? ` newVersion=v${res.bumpedVersion.version}` : ''}`,
        );
      }
    }
    process.exit(0);
  }

  if (action === 'unrevoke') {
    const res = ctlUnrevoke({
      revocationsPath: revPath,
      tool: typeof flags.tool === 'string' ? flags.tool : null,
      targetContains: typeof flags['target-contains'] === 'string' ? flags['target-contains'] : null,
      pathPrefix: typeof flags['path-prefix'] === 'string' ? flags['path-prefix'] : null,
      all: Boolean(flags.all),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[ctl unrevoke] 已解除热撤销: 移除工具撤销 ${res.removedToolRevocations} 条, 移除路径撤销 ${res.removedPathRevocations} 条`,
      );
    }
    process.exit(0);
  }

  if (action === 'bump-version') {
    const prefix = typeof flags['path-prefix'] === 'string' ? flags['path-prefix'] : '';
    if (!prefix) {
      process.stderr.write('错误: ctl bump-version 必须提供 --path-prefix=<1/2>\n');
      process.exit(1);
    }
    const res = ctlBumpPathVersion({
      revocationsPath: revPath,
      pathPrefix: prefix,
      toVersion: typeof flags.to === 'string' ? Number(flags.to) : null,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[ctl bump-version] 路径 "${res.pathPrefix}" 权威版本已更新: v${res.previousVersion} -> v${res.newVersion}`,
      );
    }
    process.exit(0);
  }

  if (action === 'seal') {
    const res = ctlSealRequest({
      revocationsPath: revPath,
      requestKey: typeof flags['request-key'] === 'string' ? flags['request-key'] : null,
      payloadSha256: typeof flags.sha256 === 'string' ? flags.sha256 : null,
      reason: typeof flags.reason === 'string' ? flags.reason : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[ctl seal] 已封存请求: requestKey=${res.requestKey ?? '(none)'} sha256=${res.payloadSha256 ?? '(none)'}`,
      );
    }
    process.exit(0);
  }

  if (action === 'resolve-unknown') {
    const rk = typeof flags['request-key'] === 'string' ? flags['request-key'] : '';
    const resolution = typeof flags.resolution === 'string' ? flags.resolution : '';
    if (!rk || !resolution) {
      process.stderr.write(
        '错误: ctl resolve-unknown 必须提供 --request-key=<key> 与 --resolution=executed|not_executed|compensated\n',
      );
      process.exit(1);
    }
    const res = ctlResolveUnknown({
      revocationsPath: revPath,
      requestKey: rk,
      resolution: resolution as 'executed' | 'not_executed' | 'compensated',
      resolvedBy: typeof flags.by === 'string' ? flags.by : undefined,
      note: typeof flags.note === 'string' ? flags.note : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[ctl resolve-unknown] 已登记核查结论: requestKey="${res.requestKey}" resolution=${res.entry.resolution}`,
      );
    }
    process.exit(0);
  }

  if (action === 'prune-proofs') {
    const res = ctlPruneProofs({ revocationsPath: revPath });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[ctl prune-proofs] 已清理过期/已消费凭证 ${res.prunedCount} 张，剩余活跃 ${res.remainingCount} 张`);
    }
    process.exit(0);
  }

  process.stderr.write(`未知 ctl 动作: ${action}\n`);
  usage();
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    usage();
    process.exit(0);
  }

  if (sub === 'ctl') {
    handleCtl(args.slice(1));
    return;
  }

  const { flags, multiFlags, rest } = parseFlags(args.slice(1));

  if (sub === 'wrap') {
    const configPath = typeof flags.config === 'string' ? flags.config : '';
    if (!configPath) {
      process.stderr.write('错误: wrap 必须提供 --config=<mcp_config.json>\n');
      process.exit(1);
    }
    if (flags.list) {
      const info = listMcpServersConfig(configPath);
      console.log(flags.json ? JSON.stringify(info, null, 2) : formatServerListHuman(info));
      process.exit(0);
    }
    const serverName = typeof flags.server === 'string' ? flags.server : '';
    const policyPath = typeof flags.policy === 'string' ? flags.policy : '';
    if (!serverName || !policyPath) {
      process.stderr.write('错误: wrap 必须提供 --config=<path> --server=<name> --policy=<path>\n');
      process.exit(1);
    }
    const modeFlag = typeof flags.mode === 'string' ? flags.mode : null;
    if (modeFlag !== null && modeFlag !== 'observe' && modeFlag !== 'enforce') {
      process.stderr.write(`错误: --mode 必须是 observe 或 enforce，收到 ${modeFlag}\n`);
      process.exit(1);
    }

    const envOverrides: Record<string, string> = {};
    for (const kv of multiFlags.env ?? []) {
      const eq = kv.indexOf('=');
      if (eq <= 0) {
        throw new Error(`--env 格式必须为 KEY=VALUE，收到: "${kv}"`);
      }
      envOverrides[kv.slice(0, eq)] = kv.slice(eq + 1);
    }

    const res = wrapMcpServerConfig({
      configPath,
      serverName,
      renameTo: typeof flags.rename === 'string' ? flags.rename : null,
      policyPath,
      auditPath: typeof flags.audit === 'string' ? flags.audit : undefined,
      mode: modeFlag as GuardMode | null,
      revocationsPath:
        typeof flags.revocations === 'string' ? flags.revocations : undefined,
      slowStatePath:
        typeof flags['slow-state'] === 'string' ? flags['slow-state'] : undefined,
      inflightStatePath:
        typeof flags['inflight-state'] === 'string' ? flags['inflight-state'] : undefined,
      guardBinPath: typeof flags['guard-bin'] === 'string' ? flags['guard-bin'] : undefined,
      nodeCommand: typeof flags['node-cmd'] === 'string' ? flags['node-cmd'] : undefined,
      quiet: flags['no-quiet'] ? false : undefined,
      upstreamCommand: rest.length > 0 ? rest[0]! : null,
      upstreamArgs: rest.length > 1 ? rest.slice(1) : [],
      envOverrides: Object.keys(envOverrides).length > 0 ? envOverrides : null,
      backup: !flags['no-backup'],
      dryRun: Boolean(flags['dry-run']),
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const tag = res.dryRun ? '[wrap dry-run]' : '[wrap]';
      const actionDesc = res.createdNewServer
        ? '已新建并纳管'
        : res.alreadyWrapped
          ? '已幂等更新既有纳管配置（未重复嵌套）'
          : '已纳管既有服务';
      console.log(`${tag} ${actionDesc}: server="${res.targetServerName}" config=${res.configPath}`);
      if (res.backupPath) console.log(`  原始备份: ${res.backupPath}`);
      console.log(`  上游命令: ${res.upstreamCommand} ${res.upstreamArgs.join(' ')}`);
    }
    process.exit(0);
  }

  if (sub === 'unwrap') {
    const configPath = typeof flags.config === 'string' ? flags.config : '';
    const serverName = typeof flags.server === 'string' ? flags.server : '';
    if (!configPath || !serverName) {
      process.stderr.write('错误: unwrap 必须提供 --config=<mcp_config.json> --server=<name>\n');
      process.exit(1);
    }
    const res = unwrapMcpServerConfig({
      configPath,
      serverName,
      backup: !flags['no-backup'],
      dryRun: Boolean(flags['dry-run']),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.wasWrapped) {
      console.log(`[unwrap] 服务 "${res.serverName}" 当前未被 aof-mcp-guard 包裹，无需变更`);
    } else {
      console.log(
        `${res.dryRun ? '[unwrap dry-run]' : '[unwrap]'} 已无损还原服务 "${res.serverName}" -> ${res.restoredEntry.command} ${(res.restoredEntry.args ?? []).join(' ')}`,
      );
    }
    process.exit(0);
  }

  if (sub === 'list-servers') {
    const configPath = typeof flags.config === 'string' ? flags.config : '';
    if (!configPath) {
      process.stderr.write('错误: list-servers 必须提供 --config=<mcp_config.json>\n');
      process.exit(1);
    }
    const info = listMcpServersConfig(configPath);
    console.log(flags.json ? JSON.stringify(info, null, 2) : formatServerListHuman(info));
    process.exit(0);
  }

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
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[aof-mcp-guard] fatal: ${msg}\n`);
  process.exit(1);
});
