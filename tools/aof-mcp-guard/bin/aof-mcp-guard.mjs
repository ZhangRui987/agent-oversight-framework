#!/usr/bin/env node
/**
 * bin/aof-mcp-guard.mjs —— 零依赖、零额外参数 CLI 启动器
 *
 * 自动为 Node.js 注入 `--experimental-transform-types`（避免用户每次手写标志），
 * 直接转发所有命令行参数与 stdio 管道至 src/cli.mts。
 */

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(here, '..', 'src', 'cli.mts');

const child = spawn(
  process.execPath,
  ['--experimental-transform-types', cliEntry, ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    windowsHide: true,
  },
);

const forwardSignal = (sig) => {
  if (!child.killed) child.kill(sig);
};
process.once('SIGINT', () => forwardSignal('SIGINT'));
process.once('SIGTERM', () => forwardSignal('SIGTERM'));

child.once('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.once('error', (err) => {
  process.stderr.write(`[aof-mcp-guard] failed to launch CLI: ${String(err)}\n`);
  process.exit(1);
});
