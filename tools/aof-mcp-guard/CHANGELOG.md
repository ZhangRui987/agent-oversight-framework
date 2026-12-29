# Changelog — `tools/aof-mcp-guard`

本文件记录 `aof-mcp-guard`（AOF 零依赖 MCP 运行时代理）在特性分支 `feat/aof-mcp-guard` 上的独立演进，不改动主仓 `VERSION` 及 54 项发布门禁。

## v0.7.0 (2026-12-30)
- **原子化运行时运维控制面与人机审批闭环**（`src/ctl.mts` + `src/revocation-guard.mts` + `src/engine.mts`）：
  - 新增 `ctl` 子命令族：`status` / `approve` / `revoke` / `unrevoke` / `bump-version` / `seal` / `resolve-unknown` / `prune-proofs`，全程零 UTF-8 BOM 临时文件原子替换写入；
  - 新增**免改参单次载荷 SHA-256 绑定放行**（`matchByPayloadHash: true` + `singleUse: true`）：`ctl approve --ticket=<defer-id>` 先对审计链执行独立 `verifyAuditFile`（篡改必 fail-closed 拒签），随后签发精确绑定 `(tool, boundPayloadSha256)` 的一次性短期凭证；Agent 无需在参数中注入 `_aof_proof`（100% 兼容开启 `additionalProperties: false` 严格校验的真实 MCP 客户端），原样重试放行 1 次后立即原子标记 `consumedAt`，二次重放自动阻断；
  - `defer_review` 事件新增脱敏参数摘要（`frozen_args_preview`，自动掩码 `sk-...` / `AKIA...` / PEM 私钥 / 口令键值），供运维在 `ctl status` 中安全核验待批参数。
- **客户端 `mcp_config.json` 一键幂等纳管与无损回滚**（`src/wrap.mts`）：
  - 新增 `wrap` / `unwrap` / `list-servers` 子命令，自动留存 `.aof-bak` 原始基线备份，支持既有服务幂等更新（防双层套娃包裹）与直接新增挂载新服务，保留原有 `env` 与扩展属性。
- 新增 `examples/agy-filesystem.policy.json` 与 `test/ctl-and-wrap.mts`（51 项端到端对抗断言）。

## v0.6.0 (2026-12-28)
- **在途未知结果与撤销竞态控制面**（`src/inflight-ledger.mts`）：
  - 支持上游超时（`inflight.upstreamTimeoutMs`）与断连/崩溃持久化记为 `dispatch_unknown`，跨重启禁止盲目重试（`unknown-retry-blocked`）；
  - 支持取消先到永久封存（`request-sealed`），迟到请求零写入；
  - 支持在途撤销竞态诚实转人工复核（`revocation_race_review`，标 `sideEffectMayHaveOccurred=true`，绝不宣称已阻止）；
  - 与 E4 独立宿主回执对账（`src/reconcile.mts`）及 TC260 3.0 报告（`src/report.mts`）完整闭环，精准区分 `unknownResolvedExecuted` / `unknownConfirmedNotExecuted` / `revocationRaceExecuted` 与 `postDenyExecution`。
- **多 Agent 祖先路径版本热撤销**（`src/revocation-guard.mts`）：
  - 支持 `_aof_delegation_path` / `_aof_path_versions` / `_aof_idempotency_key`（转发上游前彻底剥离，兼容官方 `zod v4` 严格参数校验）；
  - 按 `/` 段边界精准撤销子树（`"1/2"` 不误伤 `"1/20"`），无关分支撤销或版本递增零重审。
- **Windows UTF-8 BOM 兼容**：读取策略与热撤销 JSON 时自动剥离 PowerShell 5.1 / 记事本写入的 UTF-8 BOM。
- 新增 `test/inflight-and-delegation.mts`（17 项断言）。

## v0.5.0 (2026-12-28)
- **慢环状态存储升级为 Node 24 原生 SQLite WAL**（`src/slow-loop-store.mts`）：零外部依赖，`BEGIN IMMEDIATE` 原子化检查+记账，新增 `test/slow-loop-wal-concurrency.mts`（14 项断言：4 进程写锤 80/80 零丢失、TOCTOU 20 笔抢跑精确 6/14、双真实官方 Server 零重启联动）。
- **开源打包与主仓 `tools/audit-panel` 对接**：新增 `package.json`、`bin/aof-mcp-guard.mjs`、`scripts/run-tests.mjs`、`src/panel-export.mts`（`export-panel` 子命令）、Windows `npx`/`npm`/`.cmd` 自动适配，及 `test/packaging-and-panel.mts`（17 项断言，实测通过主仓原版 `verify-chain.mts` 与 `buildReportHtml()`）。

## v0.4.0 – v0.4.2 (2026-12-28)
- **慢环检测层**（`src/slow-loop-guard.mts`）：覆盖跨调用分段走私、化整为零累积（`#43 ②`）、煮青蛙配置退化与自适应探测升级（严格通道隔离，不计 `defer_review`）。
- **双真实官方 MCP Server 实战接管**：实测接管官方 `@modelcontextprotocol/server-filesystem v2.6.0`（39/39 PASS）与 `@modelcontextprotocol/server-memory v2.2.4`（32/32 PASS），并修复本地超快 IO `shadow-deviation` 毫秒级抖动（`ledger.shadowMinActualDurationMs`）。

## v0.3.0 (2026-12-27)
- **二道解码与语义配置防线**（`src/obfuscation-guard.mts`）：多轮 URL/NFKC/零宽/实体/Base64/SQL 注释归一化 + 递归极性语义配置审查 + `strictConfigAllowedKeys` 白名单闭锁，消融基准从 `1/30` 提至 `30/30`（良性误报 `0/12`）。

## v0.2.0 (2026-12-27)
- 运行期热撤销、三态 `defer_review` 与冻结载荷哈希证明绑定、NeurIPS PALM 2026 记忆内生授权漂白防护、E4 独立宿主回执对账（`src/reconcile.mts`）。

## v0.1.0 (2026-12-27)
- 零依赖 MCP stdio 运行时代理初版：复用 AOF v2.83.0 核心守卫与四类硬上限，补齐 `#34` Rug-Pull 清单锁、`#30` 记忆凭据禁写、冻结键序 SHA-256 审计链、`CALIB-012` K=4 自标定与 TC260 3.0 报告。
