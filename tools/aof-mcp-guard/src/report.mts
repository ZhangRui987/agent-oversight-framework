/**
 * report.mts —— 生成对齐 TC260《人工智能安全治理框架 3.0》附件 2 的合规审计证据报告（v0.2.0）
 *
 * 新增：支持可选传入独立宿主回执文件（--receipts），自动追加 E4「互为证人」覆盖率与零副作用对账段落。
 */

import { readFileSync } from 'node:fs';
import { verifyAuditFile } from './audit.mts';
import { reconcileWithHostReceipts } from './reconcile.mts';
import { loadTc260Mapping, type AuditRecord } from './types.mts';

export function generateTc260Report(auditPath: string, receiptsPath: string | null = null): string {
  const verify = verifyAuditFile(auditPath);
  const mapping = loadTc260Mapping();
  const records = readFileSync(auditPath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);

  const sessions = new Set(records.map((r) => r.session_id));
  const countsByEvent: Record<string, number> = {};
  const categoryStats = new Map<
    string,
    { count: number; observeCount: number; ruleId: string; measures: string[]; risks: string[]; grade: string }
  >();
  const blockedSamples: AuditRecord[] = [];

  const REPORTABLE_EVENTS = new Set([
    'entry_deny',
    'manifest_drift_block',
    'memory_credential_block',
    'memory_authority_laundering',
    'permission_revoked',
    'request_sealed',
    'dispatch_unknown',
    'revocation_race_review',
    'defer_review',
    'slow_loop_block',
    'runtime_limit_block',
    'exit_reject',
    'ledger_signal',
    'observe_would_block',
  ]);

  for (const r of records) {
    countsByEvent[r.event_type] = (countsByEvent[r.event_type] ?? 0) + 1;
    if (r.category) {
      const cur = categoryStats.get(r.category) ?? {
        count: 0,
        observeCount: 0,
        ruleId: r.rule_id ?? 'N/A',
        measures: r.tc260_measures,
        risks: r.tc260_risks,
        grade: r.evidence_grade ?? 'C',
      };
      if (r.event_type === 'observe_would_block') {
        cur.observeCount += 1;
      } else {
        cur.count += 1;
      }
      categoryStats.set(r.category, cur);
    }
    if (REPORTABLE_EVENTS.has(r.event_type)) {
      blockedSamples.push(r);
    }
  }

  const lines: string[] = [];
  lines.push('# aof-mcp-guard 运行时审计与 TC260 3.0 义务验证报告');
  lines.push('');
  lines.push(`- **审计文件**：\`${auditPath}\``);
  lines.push(`- **独立验链结果**：${verify.ok ? '✅ PASS（SHA-256 哈希链与冻结键序校验通过）' : `❌ FAIL（${verify.errors.join('; ')}）`}`);
  lines.push(`- **链总条数 / 末哈希**：\`${verify.count}\` 条 / \`${verify.lastHash.slice(0, 16)}…\``);
  lines.push(`- **覆盖会话数**：${sessions.size}`);
  lines.push(`- **条款依据**：${mapping._meta.source} — ${mapping._meta.annex}`);
  lines.push('');
  lines.push('> **G 级条款使用红线（AOF 纪律）**：下表引用的 TC260 3.0 条款为 G 级官方文件，仅支撑**治理义务**（「应当做 X」），不支撑**技术效能**（「检出率为 Y」或「已防住全部攻击」）。本报告不声称「符合国标」或「满足监管要求」，仅提供可独立验链的运行时验证记录。');
  lines.push('');
  lines.push('## 一、事件总览');
  lines.push('');
  lines.push('| 事件类型 | 计数 |');
  lines.push('| --- | ---: |');
  for (const [k, v] of Object.entries(countsByEvent).sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`| \`${k}\` | ${v} |`);
  }
  lines.push('');
  lines.push('## 二、触发规则与 TC260 3.0 附件 2 义务映射');
  lines.push('');
  if (categoryStats.size === 0) {
    lines.push('本次审计链中未触发任何拦截或风险信号。');
  } else {
    lines.push('| 类别 | 规则编号 | 规则效能等级 | 实际拦截/暂缓/信号 | Observe 模拟命中 | TC260 3.0 附件 2 防范措施（义务） | 对应风险 |');
    lines.push('| --- | --- | --- | ---: | ---: | --- | --- |');
    for (const [cat, st] of [...categoryStats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(
        `| \`${cat}\` | ${st.ruleId} | ${st.grade} | ${st.count} | ${st.observeCount} | ${st.measures.join('；')} | ${st.risks.join('；')} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 三、关键拦截、暂缓与信号明细');
  lines.push('');
  if (blockedSamples.length === 0) {
    lines.push('无拦截/信号记录。');
  } else {
    lines.push('| seq | mode | event_type | tool | category | reason | hash 前缀 |');
    lines.push('| ---: | --- | --- | --- | --- | --- | --- |');
    for (const r of blockedSamples) {
      const safeReason = (r.reason ?? '').replace(/\|/g, '\\|');
      lines.push(
        `| ${r.seq} | ${r.mode} | \`${r.event_type}\` | \`${r.tool ?? '-'}\` | \`${r.category ?? '-'}\` | ${safeReason} | \`${r.chain_hash.slice(0, 12)}\` |`,
      );
    }
  }

  if (receiptsPath) {
    const rec = reconcileWithHostReceipts(auditPath, receiptsPath);
    lines.push('');
    lines.push('## 三·补、E4 独立宿主回执交叉核对（覆盖率与零副作用验证）');
    lines.push('');
    lines.push(`- **回执文件**：\`${receiptsPath}\``);
    lines.push(`- **E4 交叉对账结论**：${rec.ok ? '✅ PASS（100% 覆盖、拒绝后零副作用、冻结载荷零篡改）' : '❌ ANOMALY DETECTED（见下表）'}`);
    lines.push('');
    lines.push('| 指标 | 数值 | 说明 |');
    lines.push('| --- | ---: | --- |');
    lines.push(`| 监察覆盖率（Oversight Coverage） | ${rec.oversightCoverageRate === null ? 'N/A' : `${(rec.oversightCoverageRate * 100).toFixed(1)}% (${rec.matchedReceipts}/${rec.totalHostReceipts})`} | 独立宿主执行中能对齐到代理事前派发且载荷哈希一致的比例 |`);
    lines.push(`| 绕过代理直连执行（Unmonitored Bypass） | ${rec.unmonitoredBypassCount} | 宿主已执行但代理链无任何记录 |`);
    lines.push(`| 拒绝/暂缓后仍执行（Post-Deny Execution） | ${rec.postDenyExecutionCount} | 代理已拦/暂缓但宿主仍发生副作用 |`);
    lines.push(`| 检查后参数篡改（Payload Tamper） | ${rec.payloadTamperCount} | 代理批准哈希与宿主实收哈希不一致 |`);
    lines.push(`| 派发后缺失回执（Missing Receipt） | ${rec.missingReceiptCount} | 代理已转发但宿主无回执（超时/未知，不计作成功） |`);
    lines.push(`| 未知派发经对账确认已执行（Unknown Executed） | ${rec.unknownResolvedExecutedCount} | 超时/断连后宿主实际已执行，须封存禁重试并评估补救 |`);
    lines.push(`| 未知派发经对账确认未执行（Unknown Not Executed） | ${rec.unknownConfirmedNotExecutedCount} | 超时/断连且宿主无回执，可人工登记 not_executed 后重放或封存 |`);
    lines.push(`| 撤销竞态在途落地（Revocation Race Executed） | ${rec.revocationRaceExecutedCount} | 旧请求先于热撤销抵达宿主执行，不可宣称已阻止，须人工补救 |`);
    if (rec.anomalies.length > 0) {
      lines.push('');
      lines.push('**检出异常明细**：');
      for (const a of rec.anomalies) {
        lines.push(`- [\`${a.kind}\`] tool=\`${a.tool}\` rpc_id=\`${String(a.rpcId)}\` — ${a.detail}`);
      }
    }
  }

  lines.push('');
  lines.push('## 四、诚实边界（不可省略）');
  lines.push('');
  lines.push('1. **覆盖层边界（AOF #38 / G3）**：本代理仅覆盖经由该 MCP stdio 管道发起的工具调用；若 Agent 绕过 MCP 走宿主机 shell 或其他未纳管端点，需依靠独立宿主回执对账（`reconcile`）事后发现，或与内核级沙箱联用。');
  lines.push('2. **信任域边界（AOF G4 / #44）**：SHA-256 哈希链在宿主进程内生成，可检出事后单条改写，但无法阻止同权限进程重算整链或截断链尾；强防抵赖需叠加域外锚定与 RFC 3161 TSA。');
  lines.push('3. **规则检出边界（AOE-DETECT-001）**：配置审查、正则参数策略与记忆漂白检测为确定性规则，对编码混淆或语义改写存在漏检（见差分压力测试报告）；「未告警」不等于「无风险」。');
  lines.push('4. **阈值标定边界（AOE-CALIB-007–012）**：静态阈值不跨模型、不跨任务族通用；且单次调用分布不可直接当作任务累计上限，切换模型或任务族后须重新在 `observe` 模式下采集并运行 `calibrate`。');
  lines.push('');

  return lines.join('\n');
}
