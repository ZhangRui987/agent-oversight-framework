#!/usr/bin/env node
/**
 * scripts/run-tests.mjs —— 跨平台零依赖测试编排器（Windows/macOS/Linux 统一入口）
 *
 * 用法：
 *   node ./scripts/run-tests.mjs core   # 6 套核心测试（零联网）
 *   node ./scripts/run-tests.mjs live   # 2 套真实官方 MCP Server 实战验证
 *   node ./scripts/run-tests.mjs all    # 全部 8 套
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const group = process.argv[2] ?? 'core';

const CORE_SUITES = [
  'test/e2e.mts',
  'test/differential.mts',
  'test/obfuscation-bench.mts',
  'test/slow-loop.mts',
  'test/slow-loop-wal-concurrency.mts',
  'test/inflight-and-delegation.mts',
  'test/ctl-and-wrap.mts',
  'test/packaging-and-panel.mts',
];

const LIVE_SUITES = [
  'live-verify/run-live-verify.mts',
  'live-verify/run-multi-server-verify.mts',
];

const suites =
  group === 'core'
    ? CORE_SUITES
    : group === 'live'
      ? LIVE_SUITES
      : group === 'all'
        ? [...LIVE_SUITES, ...CORE_SUITES]
        : null;

if (!suites) {
  console.error(`未知测试组: ${group}（支持 core | live | all）`);
  process.exit(1);
}

const results = [];
for (const rel of suites) {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) {
    console.error(`找不到测试文件: ${abs}`);
    process.exit(1);
  }
  console.log(`\n==================== RUN ${rel} ====================`);
  const t0 = Date.now();
  const proc = spawnSync(process.execPath, ['--experimental-transform-types', abs], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  const ms = Date.now() - t0;
  const ok = proc.status === 0;
  results.push({ rel, ok, code: proc.status ?? 1, ms });
  if (!ok) {
    console.error(`\n[FAILED] ${rel} exited with code ${proc.status}`);
  }
}

console.log('\n==================== TEST SUITE SUMMARY ====================');
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.rel} (${(r.ms / 1000).toFixed(1)}s, exit=${r.code})`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`TOTAL: ${results.length - failed}/${results.length} PASSED, ${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
