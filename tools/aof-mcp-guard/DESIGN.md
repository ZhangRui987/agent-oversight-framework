# aof-mcp-guard — 架构设计与 MVP 规格（v0.1.0）

> 定位：[`agent-oversight-framework`](../../README.md)（v2.83.0 LTS）的**独立可插拔 MCP 运行时代理实现**——零安装依赖（Node.js 22+ 原生运行），不改动主仓 54 项规范门禁，直接复用其 L2 看门狗与资源账本核心类。

## 1. 解决什么真实问题

开发者和企业把 Claude Code / Cursor / OpenClaw / Dify 等 Agent 接到 MCP Server 时，面临四个即期风险：
1. **静默越权与配置退化**：工具未在白名单、路径越界、或在已授权工作流中关闭审批/明文内联凭据/公网暴露网关（AOF `spec/02` 第四条）；
2. **工具投毒与 Rug-Pull（调用前元数据漂移）**：MCP Server 在 `tools/list` 之后或升级时暗改工具描述/参数 schema，诱骗模型执行危险动作（AOF `spec/13 #34` + TC260 3.0 `二、4(1)`）；
3. **不报错的失控消耗（busy-but-stuck）与静态阈值误伤**：死循环烧步数/时长/输出字节，但用未经标定的硬阈值一刀切会误杀正常任务（AOF `CALIB-008/011/012` 实证）；
4. **记忆态污染与事后无证可查**：Agent 把密钥/凭据写入长期记忆或规则文件（AOF `spec/13 #30` + TC260 3.0 `二、5(3)`），且出事后没有可独立验链、可重放的合规审计证据。

## 2. 系统架构

```mermaid
flowchart LR
    Client["MCP Client<br/>(Claude Code / Cursor / Agent)"] <-->|"JSON-RPC 2.0 (stdio)"| Proxy["aof-mcp-guard Proxy"]
    Proxy -->|"1. tools/list 哈希锁"| Manifest["ToolManifestGuard (#34)"]
    Proxy -->|"2. 执行前硬闸门"| Entry["AOF EntryGuard + ConfigReviewer<br/>StepGuard / RateGuard<br/>TaskDurationGuard / TaskResourceGuard"]
    Entry -->|"allow / observe"| Upstream["Upstream MCP Server"]
    Upstream -->|"response"| Exit["AOF ExitGuard + ResourceLedger<br/>输出泄密检查 / 记忆写入审计 / 预算信号"]
    Exit -->|"accept / redacted error"| Client
    Proxy -->|"append-only SHA-256 链"| Audit["audit.jsonl"]
    Audit --> Verify["cli verify (验链 + 篡改反测)"]
    Audit --> Calib["cli calibrate (CALIB-012 K=4 自标定)"]
    Audit --> Report["cli report (TC260 3.0 证据报告)"]
```

## 3. 两种运行模式（落实 AOF「先标定、再拦截」原则）

| 模式 | 行为 | 适用阶段 |
| --- | --- | --- |
| `observe`（默认） | 全部工具调用放行，但在阴影中运行全部守卫；将违规记录为 `observe_would_block`，并采集步数、频次、耗时、输出字节与工具清单哈希 | 新接 MCP Server 或换模型后的前 30+ 次调用，跑完用 `calibrate` 生成按任务族标定的策略 |
| `enforce` | 入口守卫 / 限额守卫 / 元数据漂移检查不通过即**阻断（不发往上游 MCP）**，返回结构化 JSON-RPC 错误（SDB 四段式 reject signal）；出口守卫不通过则**拦截并脱敏响应** | 完成策略确认与基线标定后的受控运行 |

## 4. 复用的 AOF 核心组件与新增闭环

| 模块 | 来源 | 覆盖风险 / AOF 锚点 |
| --- | --- | --- |
| `EntryGuard` + `ConfigReviewer` | 直接导入 `agent-oversight-framework/.../index.ts` | 白名单、参数策略、五项配置审查（`G9` / `spec/02`） |
| `StepGuard` / `RateGuard` / `TaskDurationGuard` / `TaskResourceGuard` | 直接导入 `index.ts`（v2.83.0） | TC260 3.0 `二、5(5)` 四类运行时参数硬限制（`spec/09` / `#33`） |
| `ExitGuard` + `ResourceLedger` | 直接导入 `index.ts` | 出口泄密拦截、预算/影子比/记忆写入最高级审计（`spec/10` / `G5`） |
| `ToolManifestGuard` | 本项目新增（`src/manifest-guard.mts`） | 调用前校验 `tools/list` 的 canonical SHA-256 哈希，拦 Rug-Pull 与未登记工具（`#34` / TC260 `二、4(1)`） |
| `MemoryWriteGuard` | 本项目新增（`src/memory-guard.mts`） | 识别记忆/提示/策略文件写入 → 强制调用 `ResourceLedger.auditMemoryWrite`，并可拦明文凭据入记忆（`#30` / TC260 `二、5(3)`） |
| `AuditChainWriter` + `verify` | 本项目新增（对齐 `tools/disposition` 冻结键序规范） | 落盘 `sha256(prev_hash + "\|" + JSON.stringify(body))` 链，同时记录放行摘要（支撑标定）与拦截详情 |
| `calibrate` + `report` | 本项目新增 | `CALIB-012` 同口径 `max(P99, P50×4)` 标定（含小样本 `n<30` 警告）；导出 TC260 3.0 附录 2 义务映射报告 |

## 5. 诚实边界（继承 AOF 纪律，绝不省略）

1. **进程内代理 ≠ 内核级隔离（G3/G4 未闭合）**：本代理运行在用户态 MCP stdio 边界；若 Agent 拥有独立 shell 权限直接绕过 MCP 访问文件/网络，代理无法拦截。须与沙箱（Sandlock / Docker / MicroVM）配合。
2. **本地哈希链 ≠ 防篡改信任根**：本链可检出事后单条篡改，但与宿主同权限时整链可被重算且尾部截断需域外锚定（可配合主仓 `tools/disposition/anchor.mts` + RFC 3161 TSA）。
3. **ConfigReviewer 与输出泄密为确定性规则**：按 `AOE-DETECT-001` 实证，字段名/正则枚举对混淆变体存在漏检；"未告警"不等于"绝对安全"。
4. **TC260 3.0 条款映射只支撑义务，不支撑效能**：报告按主仓红线明确标注「框架 3.0 附件 2 要求 X，本代理提供其验证机制」，不声称「符合国标」或「满足监管要求」。
