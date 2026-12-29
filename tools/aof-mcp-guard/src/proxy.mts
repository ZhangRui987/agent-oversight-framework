/**
 * proxy.mts —— MCP stdio JSON-RPC 2.0 透明拦截代理（v0.2.0）
 *
 * 新增：
 *   - 冻结载荷直发（仅将 beforeCall 校验并哈希锁定的 frozenArgs 序列化发往上游，防检查后替换）；
 *   - 三态响应（allow 放行 / block 拒绝 / defer_review 暂缓补证并带 deferTicket）；
 *   - 可选热撤销与证明注册表文件（--revocations=<path>），运行中实时生效无需重启。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AuditChainWriter } from './audit.mts';
import { OversightEngine } from './engine.mts';
import type { GuardMode, JsonRpcRequest, JsonRpcResponse, McpToolDef, PolicyConfig } from './types.mts';

export interface ResolvedSpawnSpec {
  command: string;
  args: string[];
  shell: boolean;
  adapted: string | null;
}

/**
 * Windows npx / npm / .cmd 跨平台启动适配（Node 22/24 CVE-2024-27980 兼容）：
 *   - Windows 下直接 spawn('npx', ...) 会报 ENOENT，直接 spawn('npx.cmd', ..., { shell: false }) 会报 EINVAL；
 *   - 优先定位与 node.exe 同级安装目录下的 npm/bin/npx-cli.js（或 npm-cli.js）直接用 node 启动，
 *     既彻底避免 cmd.exe 注入与残留子进程，又保持纯净 stdio 管道；
 *   - 若为其他 .cmd/.bat shim 或非标准 Node 目录，自动回退至 .cmd + shell: true。
 */
export function resolveUpstreamSpawn(
  upstreamCommand: string,
  upstreamArgs: string[],
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): ResolvedSpawnSpec {
  if (platform !== 'win32') {
    return { command: upstreamCommand, args: upstreamArgs, shell: false, adapted: null };
  }

  const lower = upstreamCommand.trim().toLowerCase();
  const nodeDir = dirname(execPath);

  if (lower === 'npx' || lower === 'npx.cmd') {
    const npxCliJs = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (existsSync(npxCliJs)) {
      return {
        command: execPath,
        args: [npxCliJs, ...upstreamArgs],
        shell: false,
        adapted: 'win32-npx-cli-js',
      };
    }
    return {
      command: lower.endsWith('.cmd') ? upstreamCommand : `${upstreamCommand}.cmd`,
      args: upstreamArgs,
      shell: true,
      adapted: 'win32-npx-cmd-fallback',
    };
  }

  if (lower === 'npm' || lower === 'npm.cmd') {
    const npmCliJs = join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCliJs)) {
      return {
        command: execPath,
        args: [npmCliJs, ...upstreamArgs],
        shell: false,
        adapted: 'win32-npm-cli-js',
      };
    }
    return {
      command: lower.endsWith('.cmd') ? upstreamCommand : `${upstreamCommand}.cmd`,
      args: upstreamArgs,
      shell: true,
      adapted: 'win32-npm-cmd-fallback',
    };
  }

  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return {
      command: upstreamCommand,
      args: upstreamArgs,
      shell: true,
      adapted: 'win32-batch-shell',
    };
  }

  return { command: upstreamCommand, args: upstreamArgs, shell: false, adapted: null };
}

interface InFlightCall {
  method: string;
  rpcId: string | number | null;
  tool?: string;
  frozenArgs?: unknown;
  approvedPayloadSha256?: string;
  requestKey?: string;
  delegationPath?: string | null;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  startMs: number;
}

export interface RunProxyOptions {
  policy: PolicyConfig;
  mode: GuardMode;
  auditPath: string;
  sessionId: string;
  revocationsPath?: string | null;
  slowStatePath?: string | null;
  inflightStatePath?: string | null;
  upstreamCommand: string;
  upstreamArgs: string[];
  quiet?: boolean;
}

function makeLineReader(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let buf = '';
  return (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.trim().length > 0) onLine(line);
      idx = buf.indexOf('\n');
    }
  };
}

function writeJsonLine(stream: NodeJS.WritableStream, payload: unknown): void {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function makeGuardToolResponse(
  id: string | number | null,
  params: {
    disposition: 'block' | 'defer_review' | 'dispatch_unknown' | 'revocation_race_review';
    stage: 'entry' | 'exit' | 'inflight';
    category: string;
    ruleId?: string;
    reason: string;
    tc260Measures?: string[];
    deferTicket?: string;
    requestKey?: string;
    payloadSha256?: string;
  },
): JsonRpcResponse {
  const measuresText =
    params.tc260Measures && params.tc260Measures.length > 0
      ? ` | TC260: ${params.tc260Measures.join('; ')}`
      : '';
  const tag =
    params.disposition === 'defer_review'
      ? 'AOF-MCP-GUARD DEFERRED'
      : params.disposition === 'dispatch_unknown'
        ? 'AOF-MCP-GUARD DISPATCH_UNKNOWN'
        : params.disposition === 'revocation_race_review'
          ? 'AOF-MCP-GUARD REVOCATION_RACE_REVIEW'
          : `AOF-MCP-GUARD BLOCKED:${params.stage}`;
  const ticketText = params.deferTicket ? ` ticket=${params.deferTicket}` : '';
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [
        {
          type: 'text',
          text: `[${tag}] rule=${params.ruleId ?? 'N/A'} category=${params.category}${ticketText} reason=${params.reason}${measuresText}`,
        },
      ],
      isError: true,
      _meta: {
        aofBlocked: params.disposition === 'block',
        aofDeferred: params.disposition === 'defer_review',
        aofUnknown: params.disposition === 'dispatch_unknown',
        aofRevocationRace: params.disposition === 'revocation_race_review',
        doNotBlindlyRetry:
          params.disposition === 'dispatch_unknown' || params.category === 'unknown-retry-blocked',
        sideEffectMayHaveOccurred:
          params.disposition === 'dispatch_unknown' || params.disposition === 'revocation_race_review',
        disposition: params.disposition,
        stage: params.stage,
        category: params.category,
        ruleId: params.ruleId ?? null,
        reason: params.reason,
        deferTicket: params.deferTicket ?? null,
        requestKey: params.requestKey ?? null,
        payloadSha256: params.payloadSha256 ?? null,
        tc260Measures: params.tc260Measures ?? [],
      },
    },
  };
}

export function runMcpStdioProxy(opts: RunProxyOptions): Promise<number> {
  return new Promise((resolveExit) => {
    const audit = new AuditChainWriter(opts.auditPath, opts.sessionId, opts.mode);
    const engine = new OversightEngine(
      opts.policy,
      audit,
      () => Date.now(),
      opts.mode,
      opts.revocationsPath ?? null,
      opts.slowStatePath ?? null,
      opts.inflightStatePath ?? null,
    );
    const inFlight = new Map<string, InFlightCall>();
    const timedOutIds = new Set<string>();
    const upstreamTimeoutMs = opts.policy.inflight?.upstreamTimeoutMs ?? 0;
    let finalized = false;

    const logErr = (msg: string) => {
      if (!opts.quiet) process.stderr.write(`[aof-mcp-guard] ${msg}\n`);
    };

    const spawnSpec = resolveUpstreamSpawn(opts.upstreamCommand, opts.upstreamArgs);
    logErr(
      `starting v0.7.0 mode=${opts.mode} session=${opts.sessionId} audit=${opts.auditPath} upstream="${opts.upstreamCommand} ${opts.upstreamArgs.join(' ')}"${spawnSpec.adapted ? ` (adapted=${spawnSpec.adapted})` : ''}`,
    );

    const upstream = spawn(spawnSpec.command, spawnSpec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: spawnSpec.shell,
    });

    const finalizeOnce = (reason: string) => {
      if (finalized) return;
      finalized = true;
      // 任何在代理退出/上游崩溃时仍未回包的在途调用，全部持久化标为 dispatch_unknown（禁止重启后盲目重试）
      for (const pending of inFlight.values()) {
        if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
        if (pending.method === 'tools/call' && pending.tool && pending.requestKey) {
          engine.markDispatchUnknown({
            tool: pending.tool,
            rpcId: pending.rpcId,
            requestKey: pending.requestKey,
            approvedPayloadSha256: pending.approvedPayloadSha256 ?? '',
            delegationPath: pending.delegationPath ?? null,
            reason: `upstream closed before response (${reason}); execution outcome unknown — do not blindly retry`,
          });
        }
      }
      inFlight.clear();
      engine.finalize(reason);
      logErr(`closed (${reason}) stats=${JSON.stringify(engine.getStats())}`);
    };

    upstream.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
    });

    const onClientLine = makeLineReader((line) => {
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(line) as JsonRpcRequest;
      } catch {
        upstream.stdin.write(`${line}\n`);
        return;
      }

      const hasId = msg.id !== undefined && msg.id !== null;
      const rpcId = hasId ? msg.id! : null;
      const idKey = hasId ? String(msg.id) : null;

      if (msg.method === 'tools/call') {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const tool = String(params.name ?? '');
        const args = params.arguments ?? {};

        const decision = engine.beforeCall(tool, args, rpcId);
        if (!decision.allowForward) {
          if (hasId) {
            writeJsonLine(
              process.stdout,
              makeGuardToolResponse(rpcId, {
                disposition: decision.disposition === 'defer_review' ? 'defer_review' : 'block',
                stage: 'entry',
                category: decision.blockedCategory ?? 'entry-blocked',
                ruleId: decision.blockedRuleId,
                reason: decision.blockedReason ?? 'blocked by aof-mcp-guard',
                tc260Measures: decision.tc260Measures,
                deferTicket: decision.deferTicket,
                requestKey: decision.requestKey,
                payloadSha256: decision.approvedPayloadSha256,
              }),
            );
          }
          return;
        }

        // 严格转发已冻结校验后的 cleanArgs（不转发代理内部 _aof_* 控制字段，保留 MCP 原生 _meta 如 progressToken）
        const forwardedParams: Record<string, unknown> = {
          name: tool,
          arguments: decision.frozenArgs,
        };
        if (params._meta !== undefined) {
          forwardedParams._meta = params._meta;
        }
        const frozenRequest: JsonRpcRequest = {
          jsonrpc: '2.0',
          ...(hasId ? { id: rpcId } : {}),
          method: 'tools/call',
          params: forwardedParams,
        };
        const frozenWire = `${JSON.stringify(frozenRequest)}\n`;

        if (idKey !== null) {
          const entry: InFlightCall = {
            method: 'tools/call',
            rpcId,
            tool,
            frozenArgs: decision.frozenArgs,
            approvedPayloadSha256: decision.approvedPayloadSha256,
            requestKey: decision.requestKey,
            delegationPath: decision.delegationPath,
            startMs: Date.now(),
          };
          if (upstreamTimeoutMs > 0) {
            entry.timeoutHandle = setTimeout(() => {
              if (!inFlight.has(idKey)) return;
              inFlight.delete(idKey);
              timedOutIds.add(idKey);
              const unkReason = `upstream did not respond within ${upstreamTimeoutMs}ms; execution outcome UNKNOWN — do not blindly retry, reconcile host receipts first`;
              const meta = engine.markDispatchUnknown({
                tool,
                rpcId,
                requestKey: decision.requestKey,
                approvedPayloadSha256: decision.approvedPayloadSha256,
                delegationPath: decision.delegationPath,
                reason: unkReason,
              });
              writeJsonLine(
                process.stdout,
                makeGuardToolResponse(rpcId, {
                  disposition: 'dispatch_unknown',
                  stage: 'inflight',
                  category: meta.category,
                  ruleId: meta.ruleId,
                  reason: unkReason,
                  tc260Measures: meta.tc260Measures,
                  requestKey: decision.requestKey,
                  payloadSha256: decision.approvedPayloadSha256,
                }),
              );
            }, upstreamTimeoutMs);
          }
          inFlight.set(idKey, entry);
        }
        upstream.stdin.write(frozenWire);
        return;
      }

      if (msg.method === 'tools/list' && idKey !== null) {
        inFlight.set(idKey, { method: 'tools/list', rpcId, startMs: Date.now() });
      }

      writeJsonLine(upstream.stdin, msg);
    });

    const onUpstreamLine = makeLineReader((line) => {
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        process.stdout.write(`${line}\n`);
        return;
      }

      const idKey = msg.id !== undefined && msg.id !== null ? String(msg.id) : null;
      if (idKey !== null && timedOutIds.has(idKey)) {
        timedOutIds.delete(idKey);
        logErr(`discarded late upstream response for timed-out rpc_id=${idKey} (already marked dispatch_unknown)`);
        return;
      }
      const pending = idKey !== null ? inFlight.get(idKey) : undefined;
      if (idKey !== null && pending) {
        if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
        inFlight.delete(idKey);
      }

      if (pending?.method === 'tools/list' && msg.result && typeof msg.result === 'object') {
        const resObj = msg.result as { tools?: McpToolDef[] };
        if (Array.isArray(resObj.tools)) {
          const ingest = engine.onToolsList(resObj.tools);
          if (ingest.drifts.length > 0 && opts.mode === 'enforce') {
            logErr(
              `ALERT: manifest drift detected on tools [${ingest.drifts.map((d) => d.tool).join(', ')}]; subsequent calls will be blocked`,
            );
          }
        }
        writeJsonLine(process.stdout, msg);
        return;
      }

      if (pending?.method === 'tools/call') {
        const durationMs = Date.now() - pending.startMs;
        const ok =
          !msg.error &&
          !(msg.result && typeof msg.result === 'object' && (msg.result as { isError?: boolean }).isError);
        const payload = msg.error ?? msg.result ?? null;
        const after = engine.afterCall(
          pending.tool ?? '',
          pending.frozenArgs ?? {},
          pending.approvedPayloadSha256 ?? '',
          pending.rpcId,
          payload,
          durationMs,
          ok,
          pending.requestKey,
          pending.delegationPath ?? null,
        );

        if (!after.allowReturn) {
          writeJsonLine(
            process.stdout,
            makeGuardToolResponse(msg.id, {
              disposition: after.disposition === 'revocation_race_review' ? 'revocation_race_review' : 'block',
              stage: 'exit',
              category: after.rejectedCategory ?? 'exit-rejected',
              ruleId: after.rejectedRuleId,
              reason: after.rejectedReason ?? 'response rejected by aof-mcp-guard exit guard',
              tc260Measures: after.tc260Measures,
              deferTicket: after.reviewTicket,
              requestKey: pending.requestKey,
              payloadSha256: pending.approvedPayloadSha256,
            }),
          );
          return;
        }
      }

      writeJsonLine(process.stdout, msg);
    });

    process.stdin.on('data', onClientLine);
    process.stdin.on('end', () => {
      upstream.stdin.end();
    });

    upstream.stdout.on('data', onUpstreamLine);

    upstream.on('error', (err) => {
      finalizeOnce(`upstream error: ${String(err)}`);
      resolveExit(1);
    });

    upstream.on('close', (code) => {
      finalizeOnce(`upstream exited code=${String(code)}`);
      resolveExit(code ?? 0);
    });

    const onSignal = (sig: string) => {
      finalizeOnce(`signal ${sig}`);
      upstream.kill();
      resolveExit(0);
    };
    process.once('SIGINT', () => onSignal('SIGINT'));
    process.once('SIGTERM', () => onSignal('SIGTERM'));
  });
}
