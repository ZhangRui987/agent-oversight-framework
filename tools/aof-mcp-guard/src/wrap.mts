/**
 * wrap.mts —— 客户端 MCP 配置（mcp_config.json）一键幂等纳管与无损回滚模块（v0.7.0）
 *
 * 兼容标准 `mcpServers` 配置结构（Antigravity / Claude Code / Claude Desktop / Cursor）：
 *   - wrap         : 一键包裹既有 MCP Server（或直接挂载并包裹新 Server），自动检测幂等（绝不重复套娃包裹），
 *                    自动保留原 env / 扩展属性，首次修改前自动留存 `.aof-bak` 原始备份，零 UTF-8 BOM 原子写入；
 *   - unwrap       : 从 `--` 分隔符后无损还原原始上游 command + args，保留 env 与其余配置项；
 *   - list-servers : 扫描配置文件中所有 MCP Server 的纳管状态（GUARDED vs UNGUARDED）、运行模式、审计链与共享慢环库路径。
 */

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GuardMode } from './types.mts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_GUARD_ROOT = resolve(HERE, '..');
const DEFAULT_GUARD_BIN = resolve(DEFAULT_GUARD_ROOT, 'bin/aof-mcp-guard.mjs');

export interface McpServerConfigEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [extraKey: string]: unknown;
}

export interface McpClientConfigFile {
  mcpServers: Record<string, McpServerConfigEntry>;
  [extraRootKey: string]: unknown;
}

export interface ParsedWrappedGuardInfo {
  guardEntryScript: string;
  mode: string | null;
  policyPath: string | null;
  auditPath: string | null;
  revocationsPath: string | null;
  slowStatePath: string | null;
  inflightStatePath: string | null;
  sessionId: string | null;
  quiet: boolean;
  upstreamCommand: string;
  upstreamArgs: string[];
}

export interface ServerInspectionItem {
  name: string;
  guarded: boolean;
  mode: string | null;
  policyPath: string | null;
  auditPath: string | null;
  revocationsPath: string | null;
  slowStatePath: string | null;
  inflightStatePath: string | null;
  upstreamCommand: string;
  upstreamArgs: string[];
  envKeys: string[];
}

function syncSleepMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/** Windows 下统一转为正斜杠路径写入 JSON，保持与 Antigravity / Cursor 配置习惯一致且清晰易读。 */
export function toCleanConfigPath(filePath: string): string {
  const abs = resolve(filePath);
  return process.platform === 'win32' ? abs.replace(/\\/g, '/') : abs;
}

function readMcpConfigFile(configPath: string, allowMissing = false): McpClientConfigFile {
  const abs = resolve(configPath);
  if (!existsSync(abs)) {
    if (allowMissing) return { mcpServers: {} };
    throw new Error(`找不到 MCP 配置文件: ${abs}`);
  }
  const rawText = readFileSync(abs, 'utf-8').replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`MCP 配置文件 JSON 解析失败 (${abs}): ${String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`MCP 配置文件根节点必须是 JSON 对象: ${abs}`);
  }
  const root = parsed as Record<string, unknown>;
  const servers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, McpServerConfigEntry>)
      : {};
  return {
    ...root,
    mcpServers: { ...servers },
  };
}

function writeJsonAtomicWithBackup(
  configPath: string,
  data: McpClientConfigFile,
  enableBackup = true,
): { backupPath: string | null; latestBackupPath: string | null } {
  const abs = resolve(configPath);
  mkdirSync(dirname(abs), { recursive: true });

  let backupPath: string | null = null;
  let latestBackupPath: string | null = null;

  if (enableBackup && existsSync(abs)) {
    const initialBak = `${abs}.aof-bak`;
    const latestBak = `${abs}.aof-bak.latest`;
    if (!existsSync(initialBak)) {
      copyFileSync(abs, initialBak);
      backupPath = initialBak;
    } else {
      backupPath = initialBak;
    }
    copyFileSync(abs, latestBak);
    latestBackupPath = latestBak;
  }

  const buf = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf-8');
  const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, buf);

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmp, abs);
      return { backupPath, latestBackupPath };
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string })?.code ?? '';
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 5) {
        syncSleepMs(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmp);
  } catch {
    // ignore
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function isAofGuardScriptToken(token: string): boolean {
  const norm = token.replace(/\\/g, '/').toLowerCase();
  return (
    norm.endsWith('/aof-mcp-guard.mjs') ||
    norm === 'aof-mcp-guard.mjs' ||
    norm.endsWith('/aof-mcp-guard') ||
    norm === 'aof-mcp-guard' ||
    norm.endsWith('/aof-mcp-guard.cmd') ||
    norm === 'aof-mcp-guard.cmd' ||
    norm.endsWith('/src/cli.mts') ||
    norm === 'src/cli.mts'
  );
}

/** 识别一条 mcpServers 配置项是否已经被 aof-mcp-guard 包裹，并提取其控制参数与底层原始上游命令。 */
export function parseWrappedServerEntry(entry: McpServerConfigEntry): ParsedWrappedGuardInfo | null {
  if (!entry || typeof entry.command !== 'string') return null;
  const args = Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [];
  let runIdx = -1;
  let guardEntryScript = entry.command;

  if (isAofGuardScriptToken(entry.command) && args[0] === 'run') {
    runIdx = 0;
    guardEntryScript = entry.command;
  } else {
    // 兼容 node bin/aof-mcp-guard.mjs run ... 或 node --experimental-transform-types src/cli.mts run ...
    for (let i = 0; i < Math.min(args.length - 1, 4); i++) {
      if (isAofGuardScriptToken(args[i]!) && args[i + 1] === 'run') {
        runIdx = i + 1;
        guardEntryScript = args[i]!;
        break;
      }
    }
  }

  if (runIdx === -1) return null;
  const sepIdx = args.indexOf('--', runIdx + 1);
  if (sepIdx === -1 || sepIdx + 1 >= args.length) return null;

  const flagTokens = args.slice(runIdx + 1, sepIdx);
  const upstreamCommand = args[sepIdx + 1]!;
  const upstreamArgs = args.slice(sepIdx + 2);

  let mode: string | null = null;
  let policyPath: string | null = null;
  let auditPath: string | null = null;
  let revocationsPath: string | null = null;
  let slowStatePath: string | null = null;
  let inflightStatePath: string | null = null;
  let sessionId: string | null = null;
  let quiet = false;

  for (const tok of flagTokens) {
    if (tok === '--quiet') {
      quiet = true;
      continue;
    }
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq === -1) continue;
    const k = tok.slice(2, eq);
    const v = tok.slice(eq + 1);
    if (k === 'mode') mode = v;
    else if (k === 'policy') policyPath = v;
    else if (k === 'audit') auditPath = v;
    else if (k === 'revocations') revocationsPath = v;
    else if (k === 'slow-state') slowStatePath = v;
    else if (k === 'inflight-state') inflightStatePath = v;
    else if (k === 'session') sessionId = v;
  }

  return {
    guardEntryScript,
    mode,
    policyPath,
    auditPath,
    revocationsPath,
    slowStatePath,
    inflightStatePath,
    sessionId,
    quiet,
    upstreamCommand,
    upstreamArgs,
  };
}

export interface WrapServerOptions {
  configPath: string;
  serverName: string;
  renameTo?: string | null;
  policyPath: string;
  auditPath?: string | null;
  mode?: GuardMode | null;
  revocationsPath?: string | null;
  slowStatePath?: string | null;
  inflightStatePath?: string | null;
  guardBinPath?: string | null;
  nodeCommand?: string;
  quiet?: boolean;
  upstreamCommand?: string | null;
  upstreamArgs?: string[];
  envOverrides?: Record<string, string> | null;
  backup?: boolean;
  dryRun?: boolean;
}

export interface WrapServerResult {
  configPath: string;
  serverName: string;
  targetServerName: string;
  alreadyWrapped: boolean;
  createdNewServer: boolean;
  dryRun: boolean;
  backupPath: string | null;
  wrappedEntry: McpServerConfigEntry;
  upstreamCommand: string;
  upstreamArgs: string[];
}

/**
 * 一键包裹或挂载 MCP Server：
 *   - 若目标已由 aof-mcp-guard 包裹，自动提取原上游命令并幂等刷新代理参数（绝不重复套娃）；
 *   - 若提供 upstreamCommand（命令行 `-- <cmd> <args...>`），可直接新建并纳管一个全新的受保护 Server。
 */
export function wrapMcpServerConfig(opts: WrapServerOptions): WrapServerResult {
  const absConfig = resolve(opts.configPath);
  const hasExplicitUpstream = Boolean(opts.upstreamCommand && opts.upstreamCommand.trim().length > 0);
  const cfg = readMcpConfigFile(absConfig, hasExplicitUpstream);

  const srcName = opts.serverName.trim();
  if (!srcName) {
    throw new Error('wrap 必须提供非空 --server=<name>');
  }
  const targetName = opts.renameTo?.trim() || srcName;
  const absPolicy = resolve(opts.policyPath);
  if (!existsSync(absPolicy)) {
    throw new Error(`找不到策略文件 (--policy): ${absPolicy}`);
  }

  const existing = cfg.mcpServers[srcName];
  if (!existing && !hasExplicitUpstream) {
    const available = Object.keys(cfg.mcpServers);
    throw new Error(
      `配置文件中不存在名为 "${srcName}" 的 MCP Server（当前已有: [${available.join(', ')}]）；若要直接新增挂载，请在末尾附 \`-- <upstream-cmd> [args...]\``,
    );
  }

  const parsedExisting = existing ? parseWrappedServerEntry(existing) : null;
  const alreadyWrapped = parsedExisting !== null;
  const createdNewServer = !existing;

  const upstreamCommand = hasExplicitUpstream
    ? opts.upstreamCommand!.trim()
    : parsedExisting
      ? parsedExisting.upstreamCommand
      : existing!.command;
  const upstreamArgs = hasExplicitUpstream
    ? (opts.upstreamArgs ?? [])
    : parsedExisting
      ? parsedExisting.upstreamArgs
      : Array.isArray(existing?.args)
        ? existing!.args!.map((a) => String(a))
        : [];

  const guardBin = toCleanConfigPath(opts.guardBinPath ?? DEFAULT_GUARD_BIN);
  const cleanPolicy = toCleanConfigPath(absPolicy);
  const defaultAudit = resolve(DEFAULT_GUARD_ROOT, 'logs', `${targetName}-audit.jsonl`);
  const cleanAudit = toCleanConfigPath(
    opts.auditPath ?? parsedExisting?.auditPath ?? defaultAudit,
  );
  const effectiveMode =
    opts.mode ??
    (parsedExisting?.mode === 'observe' || parsedExisting?.mode === 'enforce'
      ? (parsedExisting.mode as GuardMode)
      : null);

  const cleanRevocations =
    opts.revocationsPath !== undefined
      ? opts.revocationsPath
        ? toCleanConfigPath(opts.revocationsPath)
        : null
      : parsedExisting?.revocationsPath ?? null;
  const cleanSlowState =
    opts.slowStatePath !== undefined
      ? opts.slowStatePath
        ? toCleanConfigPath(opts.slowStatePath)
        : null
      : parsedExisting?.slowStatePath ?? null;
  const cleanInflightState =
    opts.inflightStatePath !== undefined
      ? opts.inflightStatePath
        ? toCleanConfigPath(opts.inflightStatePath)
        : null
      : parsedExisting?.inflightStatePath ?? null;

  const quiet = opts.quiet ?? parsedExisting?.quiet ?? true;

  const guardArgs: string[] = [guardBin, 'run'];
  if (effectiveMode) guardArgs.push(`--mode=${effectiveMode}`);
  guardArgs.push(`--policy=${cleanPolicy}`);
  guardArgs.push(`--audit=${cleanAudit}`);
  if (cleanRevocations) guardArgs.push(`--revocations=${cleanRevocations}`);
  if (cleanSlowState) guardArgs.push(`--slow-state=${cleanSlowState}`);
  if (cleanInflightState) guardArgs.push(`--inflight-state=${cleanInflightState}`);
  if (quiet) guardArgs.push('--quiet');
  guardArgs.push('--', upstreamCommand, ...upstreamArgs);

  const baseExtras: Record<string, unknown> = {};
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (k !== 'command' && k !== 'args' && k !== 'env') {
        baseExtras[k] = v;
      }
    }
  }

  const mergedEnv: Record<string, string> = {
    ...(existing?.env ?? {}),
    ...(opts.envOverrides ?? {}),
  };

  const wrappedEntry: McpServerConfigEntry = {
    ...baseExtras,
    command: opts.nodeCommand?.trim() || 'node',
    args: guardArgs,
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
  };

  if (targetName !== srcName && srcName in cfg.mcpServers) {
    delete cfg.mcpServers[srcName];
  }
  cfg.mcpServers[targetName] = wrappedEntry;

  let backupPath: string | null = null;
  if (!opts.dryRun) {
    const bak = writeJsonAtomicWithBackup(absConfig, cfg, opts.backup ?? true);
    backupPath = bak.backupPath;
  }

  return {
    configPath: absConfig,
    serverName: srcName,
    targetServerName: targetName,
    alreadyWrapped,
    createdNewServer,
    dryRun: Boolean(opts.dryRun),
    backupPath,
    wrappedEntry,
    upstreamCommand,
    upstreamArgs,
  };
}

export interface UnwrapServerResult {
  configPath: string;
  serverName: string;
  wasWrapped: boolean;
  dryRun: boolean;
  backupPath: string | null;
  restoredEntry: McpServerConfigEntry;
}

/** 无损解包已由 aof-mcp-guard 纳管的 MCP Server，恢复其原始 command + args 并保留 env。 */
export function unwrapMcpServerConfig(opts: {
  configPath: string;
  serverName: string;
  backup?: boolean;
  dryRun?: boolean;
}): UnwrapServerResult {
  const absConfig = resolve(opts.configPath);
  const cfg = readMcpConfigFile(absConfig, false);
  const name = opts.serverName.trim();
  const existing = cfg.mcpServers[name];
  if (!existing) {
    throw new Error(`配置文件中不存在名为 "${name}" 的 MCP Server`);
  }

  const parsed = parseWrappedServerEntry(existing);
  if (!parsed) {
    return {
      configPath: absConfig,
      serverName: name,
      wasWrapped: false,
      dryRun: Boolean(opts.dryRun),
      backupPath: null,
      restoredEntry: existing,
    };
  }

  const baseExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (k !== 'command' && k !== 'args') {
      baseExtras[k] = v;
    }
  }

  const restoredEntry: McpServerConfigEntry = {
    command: parsed.upstreamCommand,
    args: parsed.upstreamArgs,
    ...baseExtras,
  };
  cfg.mcpServers[name] = restoredEntry;

  let backupPath: string | null = null;
  if (!opts.dryRun) {
    const bak = writeJsonAtomicWithBackup(absConfig, cfg, opts.backup ?? true);
    backupPath = bak.backupPath;
  }

  return {
    configPath: absConfig,
    serverName: name,
    wasWrapped: true,
    dryRun: Boolean(opts.dryRun),
    backupPath,
    restoredEntry,
  };
}

/** 扫描并汇总客户端 MCP 配置文件中全部 Server 的纳管状态。 */
export function listMcpServersConfig(configPath: string): {
  configPath: string;
  servers: ServerInspectionItem[];
} {
  const absConfig = resolve(configPath);
  const cfg = readMcpConfigFile(absConfig, false);
  const servers: ServerInspectionItem[] = [];

  for (const [name, entry] of Object.entries(cfg.mcpServers)) {
    const parsed = parseWrappedServerEntry(entry);
    const envKeys = entry.env && typeof entry.env === 'object' ? Object.keys(entry.env) : [];
    if (parsed) {
      servers.push({
        name,
        guarded: true,
        mode: parsed.mode ?? 'policy-default',
        policyPath: parsed.policyPath,
        auditPath: parsed.auditPath,
        revocationsPath: parsed.revocationsPath,
        slowStatePath: parsed.slowStatePath,
        inflightStatePath: parsed.inflightStatePath,
        upstreamCommand: parsed.upstreamCommand,
        upstreamArgs: parsed.upstreamArgs,
        envKeys,
      });
    } else {
      servers.push({
        name,
        guarded: false,
        mode: null,
        policyPath: null,
        auditPath: null,
        revocationsPath: null,
        slowStatePath: null,
        inflightStatePath: null,
        upstreamCommand: entry.command,
        upstreamArgs: Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [],
        envKeys,
      });
    }
  }

  return { configPath: absConfig, servers };
}

export function formatServerListHuman(info: { configPath: string; servers: ServerInspectionItem[] }): string {
  const lines: string[] = [];
  const guardedCount = info.servers.filter((s) => s.guarded).length;
  lines.push(`=== MCP 客户端配置纳管扫描 ===`);
  lines.push(`配置文件: ${info.configPath}`);
  lines.push(`总计服务: ${info.servers.length} 个（已纳管 GUARDED: ${guardedCount} | 未纳管 UNGUARDED: ${info.servers.length - guardedCount}）`);

  for (const s of info.servers) {
    if (s.guarded) {
      lines.push(`\n  [GUARDED:${s.mode}] ${s.name}`);
      lines.push(`    policy     : ${s.policyPath ?? '(unset)'}`);
      lines.push(`    audit      : ${s.auditPath ?? '(unset)'}`);
      if (s.revocationsPath) lines.push(`    revocations: ${s.revocationsPath}`);
      if (s.slowStatePath) lines.push(`    slow-state : ${s.slowStatePath}`);
      if (s.inflightStatePath) lines.push(`    inflight   : ${s.inflightStatePath}`);
      lines.push(`    upstream   : ${s.upstreamCommand} ${s.upstreamArgs.join(' ')}`);
    } else {
      lines.push(`\n  [UNGUARDED] ${s.name}`);
      lines.push(`    command    : ${s.upstreamCommand} ${s.upstreamArgs.join(' ')}`);
    }
    if (s.envKeys.length > 0) {
      lines.push(`    env keys   : [${s.envKeys.join(', ')}]`);
    }
  }
  return lines.join('\n');
}
