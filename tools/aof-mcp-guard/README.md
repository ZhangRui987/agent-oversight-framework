# aof-mcp-guard

> **把 [agent-oversight-framework (v2.83.0)](../../README.md) 的 L2 看门狗、四类运行时上限与 TC260 3.0 审计链，封装成一行命令就能挂在任何 MCP Server 外面的零依赖运行时代理。**

- **零安装依赖**：仅需 Node.js ≥ 22（原生 `--experimental-transform-types`，零 `npm install`、零 API key、零联网）
- **先标定、再拦截**：遵循 AOF `CALIB-007–012` 实证结论——默认 `observe` 模式先采集真实「模型 × 任务族」分布与工具元数据哈希，再用 `calibrate` 按 K=4 生成策略后切 `enforce`
- **全套确定性闸门**：直接复用 AOF `EntryGuard / ConfigReviewer / ExitGuard / StepGuard / RateGuard / TaskDurationGuard / TaskResourceGuard / ResourceLedger`，并补齐 **MCP 工具元数据防 Rug-Pull 核验（`#34`）** 与 **记忆写入凭据禁写（`#30` + TC260 二、5(3)）**
- **可独立验链 + TC260 3.0 报告**：append-only SHA-256 哈希链（冻结键序）+ `verify --tamper-demo` + 一键导出对齐《人工智能安全治理框架 3.0》附件 2 的 Markdown 审计报告

---

## 快速上手（3 分钟）

### 1. 一键运行测试与实战验证（零 `npm install`、零外部依赖）

```bash
# 一键运行全部 8 套核心测试（E2E / E4 差分 / 混淆消融 / 慢环 / SQLite WAL 并发 / 在途与委托撤销 / 运维 ctl 与 wrap / 打包与主仓面板对接）
npm test

# 一键运行 2 套真实官方 MCP Server 实战验证（server-filesystem v2.6.0 + server-memory v2.2.4）
npm run live-verify

# 全量 10 套一键验证
npm run test:all

# 通过 bin 入口零标志运行（自动注入 --experimental-transform-types，Windows 自动适配 npx）
node bin/aof-mcp-guard.mjs --help
```

会启动真实的 JSON-RPC 2.0 MCP stdio 上游服务与代理管道，完整跑通：
1. `observe` 模式采集 + `calibrate` 自标定（含小样本诚实警告）
2. `enforce` 模式 10 项对抗拦截（白名单、`.env`/破坏性 SQL 参数拦截、ConfigReviewer 五项配置审查、记忆禁写凭据、ExitGuard 泄密阻断、Rug-Pull 元数据漂移拦截、以及步数/频次/累计时长/累计输出四类硬上限）
3. 独立验链 + 真实磁盘文件篡改反测（必 `FAIL` + `exit 1`）
4. TC260 3.0 附件 2 合规审计报告导出

### 2. 一键纳管客户端 `mcp_config.json` 与运行时人机审批（`wrap` + `ctl`）

无需手改 JSON 或重启代理，一行命令包裹既有 MCP Server（自动留存 `.aof-bak` 原始备份、幂等防重复嵌套、零 UTF-8 BOM）：

```bash
# 一键包裹客户端配置中的既有服务（也可在末尾加 `-- <cmd> <args>` 直接挂载新服务）
node bin/aof-mcp-guard.mjs wrap \
  --config=~/.gemini/config/mcp_config.json \
  --server=filesystem \
  --mode=enforce \
  --policy=examples/agy-filesystem.policy.json \
  --audit=logs/agy-fs-audit.jsonl \
  --revocations=logs/agy-revocations.json \
  --slow-state=logs/agy-slow-state.db

# 查看纳管状态 / 无损解包还原
node bin/aof-mcp-guard.mjs list-servers --config=~/.gemini/config/mcp_config.json
node bin/aof-mcp-guard.mjs unwrap --config=~/.gemini/config/mcp_config.json --server=filesystem

# 查看待人工审批的 defer_review 票据（含脱敏参数摘要）与未核销在途未知单
node bin/aof-mcp-guard.mjs ctl status --revocations=logs/agy-revocations.json --audit=logs/agy-fs-audit.jsonl

# 独立验链后签发单次冻结参数 SHA-256 绑定凭证（Agent 无需改参注入 _aof_proof，原样重试 1 次即放行，二次重放自动阻断）
node bin/aof-mcp-guard.mjs ctl approve --revocations=logs/agy-revocations.json --audit=logs/agy-fs-audit.jsonl --ticket=<defer-id>

# 运行期零重启热撤销与恢复
node bin/aof-mcp-guard.mjs ctl revoke --revocations=logs/agy-revocations.json --tool=search_files --reason="临时冻结"
node bin/aof-mcp-guard.mjs ctl unrevoke --revocations=logs/agy-revocations.json --tool=search_files
```

也可在 MCP 客户端配置中手工填写包裹后的配置（把原有命令放到 `--` 后面）：

```json
{
  "mcpServers": {
    "filesystem-guarded": {
      "command": "node",
      "args": [
        "E:/Gemini_product/AI监察/aof-mcp-guard/bin/aof-mcp-guard.mjs",
        "run",
        "--mode=observe",
        "--policy=E:/Gemini_product/AI监察/aof-mcp-guard/policy.example.json",
        "--audit=E:/Gemini_product/AI监察/aof-mcp-guard/logs/fs-audit.jsonl",
        "--slow-state=E:/Gemini_product/AI监察/aof-mcp-guard/logs/slow-state.db",
        "--",
        "npx",
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "E:/your-workspace"
      ]
    }
  }
}
```

### 3. 跑完观察期 → 自标定 → 验链 → 出审计报告 → 对接主仓面板

```bash
# ① 按 AOF CALIB-012 (K=4) 口径计算真实分布并生成标定策略（锁定工具哈希 + P99 建议上限）
node bin/aof-mcp-guard.mjs calibrate \
  --audit=logs/fs-audit.jsonl \
  --base-policy=policy.example.json \
  --out=logs/fs-policy.calibrated.json

# ② 独立验链 + 现场篡改反测
node bin/aof-mcp-guard.mjs verify \
  --audit=logs/fs-audit.jsonl --tamper-demo

# ③ 导出 TC260 3.0 附件 2 义务验证报告
node bin/aof-mcp-guard.mjs report \
  --audit=logs/fs-audit.jsonl \
  --out=logs/fs-tc260-report.md

# ④ 导出为主仓 tools/audit-panel 兼容格式（aof-audit-panel/1），直接接入主仓验链与 HTML 报告
node bin/aof-mcp-guard.mjs export-panel \
  --audit=logs/fs-audit.jsonl \
  --out=logs/fs-audit-panel.jsonl
node --experimental-transform-types ../audit-panel/rules/verify-chain.mts \
  --file=logs/fs-audit-panel.jsonl --source=session --tamper-demo
```

---

## 目录结构

| 路径 | 职责 |
| --- | --- |
| [`DESIGN.md`](DESIGN.md) | 架构设计、组件复用矩阵与诚实边界 |
| [`policy.example.json`](policy.example.json) | 策略模板（默认值引自 `AOE-CALIB-012` F1 族，明确标为占位） |
| [`mapping/tc260-3.0.json`](mapping/tc260-3.0.json) | TC260 3.0 附件 2 条款映射（同步自 AOF v2.83.0 + MCP 扩展项） |
| [`package.json`](package.json) | 开源包清单（零外部依赖、`bin` 入口 `aof-mcp-guard`、`npm test` / `npm run live-verify`） |
| [`bin/aof-mcp-guard.mjs`](bin/aof-mcp-guard.mjs) | 零标志 CLI 启动器（自动注入 `--experimental-transform-types`） |
| [`scripts/run-tests.mjs`](scripts/run-tests.mjs) | 跨平台（Windows/macOS/Linux）零依赖测试编排脚本 |
| [`src/panel-export.mts`](src/panel-export.mts) | 主仓 `tools/audit-panel`（`aof-audit-panel/1`）兼容导出器 |
| [`src/ctl.mts`](src/ctl.mts) | 原子化运维控制面与人机审批（`status` / `approve` 单次 SHA-256 签发 / `revoke` / `unrevoke` / `seal` / `resolve-unknown`） |
| [`src/wrap.mts`](src/wrap.mts) | 客户端 `mcp_config.json` 一键幂等纳管、状态扫描与 `.aof-bak` 无损回滚 |
| [`src/cli.mts`](src/cli.mts) | CLI 入口（`run` / `ctl` / `wrap` / `unwrap` / `list-servers` / `verify` / `calibrate` / `report` / `reconcile` / `export-panel`） |
| [`src/proxy.mts`](src/proxy.mts) | MCP stdio JSON-RPC 2.0 透明拦截代理（含冻结参数直通转发） |
| [`src/engine.mts`](src/engine.mts) | 统一裁决引擎（串联 AOF 核心守卫、二道解码/语义防线、热撤销、三态补证与慢环检测） |
| [`src/manifest-guard.mts`](src/manifest-guard.mts) | 调用前工具元数据 SHA-256 核验与 Rug-Pull 拦截（`#34`） |
| [`src/memory-guard.mts`](src/memory-guard.mts) | 记忆/规则文件写入最高级审计、凭据禁写（`#30`）与内生授权漂白拦截（PALM 2026） |
| [`src/revocation-guard.mts`](src/revocation-guard.mts) | 运行期不重启热撤销、多 Agent 祖先路径版本撤销、请求封存与三态 `defer_review` 参数哈希证明绑定 |
| [`src/inflight-ledger.mts`](src/inflight-ledger.mts) | 在途请求 SQLite WAL 状态机（`dispatch_unknown` 禁盲目重试 / `sealed` 封存 / `revocation_race_review` 撤销竞态复核） |
| [`src/obfuscation-guard.mts`](src/obfuscation-guard.mts) | 二道防线：多轮编码/NFKC/零宽/SQL 注释归一化 + 递归极性语义配置审查 + Schema 锁 |
| [`src/slow-loop-guard.mts`](src/slow-loop-guard.mts) | 慢环检测：跨调用分段走私、化整为零累积（`#43 ②`）、煮青蛙配置漂移、探测升级冻结 |
| [`src/slow-loop-store.mts`](src/slow-loop-store.mts) | 慢环状态存储层：零依赖 Node 24 原生 SQLite WAL（`BEGIN IMMEDIATE` 原子事务）+ 兼容 JSON/内存后端 |
| [`src/audit.mts`](src/audit.mts) | append-only 冻结键序 SHA-256 哈希链与独立验链 |
| [`src/reconcile.mts`](src/reconcile.mts) | E4 独立宿主回执对账（覆盖率、绕过代理、拒后执行、参数篡改、缺回执） |
| [`src/calibrate.mts`](src/calibrate.mts) | `CALIB-012` K=4 分布自标定与策略生成器 |
| [`src/report.mts`](src/report.mts) | TC260 3.0 附件 2 Markdown 审计报告生成器 |
| [`test/mock-mcp-server.mts`](test/mock-mcp-server.mts) | 真实 JSON-RPC 2.0 MCP 上游模拟服务（含 Rug-Pull 触发器） |
| [`test/e2e.mts`](test/e2e.mts) | 端到端对抗与四类运行时硬上限测试套件（32 项） |
| [`test/differential.mts`](test/differential.mts) | E4 差分对账、三态暂缓补证、热撤销与授权漂白测试套件（15 项） |
| [`test/obfuscation-bench.mts`](test/obfuscation-bench.mts) | 二道防线前后消融基准测试（L1-only vs L1+L2 vs L1+L2+Schema） |
| [`test/slow-loop.mts`](test/slow-loop.mts) | 慢环 4 类检测、跨会话持久化、通道隔离与残余盲区测试套件（17 项） |
| [`test/slow-loop-wal-concurrency.mts`](test/slow-loop-wal-concurrency.mts) | SQLite WAL 4 进程并发写锤、TOCTOU 防抢跑与双真实 Server 零重启实时联动测试（14 项） |
| [`test/inflight-and-delegation.mts`](test/inflight-and-delegation.mts) | 在途未知防重试、取消先到封存、撤销竞态转复核、祖先路径版本热撤销与官方 `zod v4` 兼容测试（17 项） |
| [`test/ctl-and-wrap.mts`](test/ctl-and-wrap.mts) | 运维 `ctl` 单次载荷哈希审批、篡改审计链拒签、防二次重放与 `wrap`/`unwrap` 幂等纳管测试（51 项） |
| [`test/packaging-and-panel.mts`](test/packaging-and-panel.mts) | 开源打包、Windows `npx` 适配与主仓 `tools/audit-panel` 验链/HTML 渲染对接测试（17 项） |
| [`live-verify/run-live-verify.mts`](live-verify/run-live-verify.mts) | 官方 `@modelcontextprotocol/server-filesystem` v2.6.0 实战接管全链路验证（39 项） |
| [`live-verify/run-multi-server-verify.mts`](live-verify/run-multi-server-verify.mts) | 官方 `@modelcontextprotocol/server-memory` v2.2.4 + 双 Server 跨通道慢环联防 + 超快 IO 影子比防抖验证（32 项） |

---

## 诚实边界（不可省略）

1. **用户态 MCP 边界 ≠ 内核隔离（AOF G3）**：代理只能拦经过它的 MCP 调用；若 Agent 有独立 shell 权限直接读写磁盘或访问网络，需与容器/MicroVM/Sandlock 联用，或通过 `reconcile` 对账宿主回执暴露旁路。
2. **宿主哈希链 ≠ 防篡改信任根（AOF G4 / #44）**：可检出单条改写，但无法阻止同权限进程整链重算或截断链尾；强防抵赖需配合外锚 + RFC 3161 TSA。
3. **二道防线仍有不透明混淆残余盲区（AOE-DETECT-001）**：`obfuscation-guard.mts` 覆盖常见编码/零宽/同形字/SQL 注释与语义键名变形（消融检出率从 1/30 提至 30/30），但无法靠黑名单拦截完全不透明的缩写代号或自定义加密载荷；对高敏配置须启用 `strictConfigAllowedKeys` 白名单闭锁。
4. **慢环检测按槽位与纳管通道聚合**：跨调用分段走私按 `(sinkType, sinkTarget)` 聚合，若攻击者将碎片分散写入彼此无关的多个文件再由下游隐式拼装，当前确定性慢环不会触发（已在 `test/slow-loop.mts` 中显式断言登记）；跨未纳管通道拆分须靠 E4 回执或内核隔离补齐；`--slow-state=*.db` 的 SQLite WAL 闭合同机多进程高并发写竞态，但不适用于跨主机共享网络文件系统（NFS/SMB 跨机部署须改用集中式数据库/服务）。
5. **TC260 3.0 映射仅支撑义务、不支撑效能**：报告按 AOF 红线仅陈述义务验证记录，不声称「符合国标」。
