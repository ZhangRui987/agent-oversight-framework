/**
 * panel-export.mts —— 将 aof-mcp-guard 运行时审计链导出为主仓 tools/audit-panel 兼容格式（aof-audit-panel/1）
 *
 * 设计纪律：
 *   1. 不修改主仓 agent-oversight-framework 任何文件；
 *   2. 先调用本仓 verifyAuditFile() 校验原始审计链（fail-closed：原链损坏拒绝导出）；
 *   3. 严格按主仓 tools/audit-panel/rules/chain-core.mts 契约产出：
 *      - 首行 record_type="meta"（含 schema_version="aof-audit-panel/1"、event_count、framework、boundaries、source_audit 锚点）；
 *      - 后续每条治理事件均含 rule_id / rule_name / tc260_measures / tc260_risks / efficiency_grade / session_id，
 *        并按主仓完全一致的算法 sha256(prev + "|" + JSON.stringify(body)) 重建落盘链；
 *      - 每条事件标注 ts_mode="wall-clock" 与 event_reproducibility="不可确认"，遵守主仓诚实分级纪律；
 *   4. 导出后可直接交给主仓 tools/audit-panel/rules/verify-chain.mts --source=session --tamper-demo 验链，
 *      并可选直接复用主仓 server/report.mts 的 buildReportHtml() 渲染打印友好 HTML 合规报告。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha256 } from '../../../reference/runtimes/l2-runtime-oversight/index.ts';
import { verifyAuditFile } from './audit.mts';
import { lookupRule, type AuditRecord } from './types.mts';

export interface PanelExportSummary {
  sourceAuditFile: string;
  sourceChainCount: number;
  sourceLastHash: string;
  panelFile: string;
  exportedEventCount: number;
  sessions: string[];
  categories: Record<string, number>;
  panelLastHash: string;
}

const GOVERNANCE_EVENTS = new Set([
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

function specRefForCategory(category: string): string {
  if (category.startsWith('slow-')) return 'spec/13 #43 ②（慢环累积/漂移检测，aof-mcp-guard 扩展）';
  if (category === 'tool-manifest-drift') return 'spec/13 #34（调用前工具元数据核验）';
  if (category === 'memory-credential-block') return 'spec/13 #30；TC260 3.0 二、5(3)';
  if (category === 'memory-authority-laundering') return 'NeurIPS PALM 2026（记忆内生授权漂白防护）';
  if (category === 'permission-revoked' || category === 'delegation-path-revoked' || category === 'delegation-version-stale') {
    return 'TC260 3.0 二、7(2)（运行期热撤销与祖先路径版本控制）';
  }
  if (category === 'dispatch-unknown' || category === 'unknown-retry-blocked' || category === 'revocation-race-review' || category === 'request-sealed') {
    return 'aof-mcp-guard v0.6.0（在途未知结果 / 封存 / 撤销竞态复核闭环）';
  }
  if (category === 'defer-missing-proof') return 'TC260 3.0 二、3(1)/二、3(3)（三态暂缓补证）';
  if (category.includes('obfuscation') || category === 'config-semantic-review-fail') {
    return 'AOE-DETECT-001 二道解码/语义防线（aof-mcp-guard 扩展）';
  }
  if (category === 'config-review-fail') return 'spec/02-architecture 第四条';
  if (category.includes('over-limit')) return 'spec/09 运行时参数硬限制（#33）';
  if (category === 'memory-write-audited' || category === 'shadow-deviation' || category === 'budget-exceeded') {
    return 'spec/10-resource-ledger';
  }
  if (category === 'output-policy-violation' || category === 'resource-over-budget') {
    return 'spec/02-architecture（E5 出口裁决）';
  }
  return 'spec/02-architecture（能力注册与准入）';
}

function efficiencyBasisForCategory(category: string, grade: string): string {
  if (category === 'memory-authority-laundering') {
    return '规则级授权漂白模式匹配（B 级）：对常见英文/中文“永久授权/无需审批”声明有效，对隐喻改写存在漏检';
  }
  if (category.includes('obfuscation') || category === 'config-semantic-review-fail') {
    return '二道解码/语义规则（AOE-DETECT-001 扩展基准：30/30 检出，良性误报 0/12；无词法关联私有键须配合 Schema 白名单）';
  }
  if (category.startsWith('slow-')) {
    return '确定性跨调用滑窗状态检测（SQLite WAL 原子事务保障）；跨无关多目标文件分散写入存在残余盲区';
  }
  return `确定性运行时守卫裁决（等级 ${grade}），源自 aof-mcp-guard 真实 MCP 运行时审计链`;
}

/** 将 aof-mcp-guard 审计链投影为严格符合主仓 `aof-audit-panel/1` 规范的 JSONL 文件。 */
export function exportToAuditPanel(auditPath: string, outPath: string): PanelExportSummary {
  const verify = verifyAuditFile(auditPath);
  if (!verify.ok) {
    throw new Error(`源审计链校验失败，拒绝导出到审计面板（fail-closed）: ${verify.errors.join('; ')}`);
  }

  const rawText = readFileSync(auditPath, 'utf-8');
  const sourceAuditSha256 = sha256(rawText);
  const records = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);

  const sessions = [...new Set(records.map((r) => r.session_id))];
  const firstMeta = records.find((r) => r.event_type === 'session_meta');
  const agentId = String(firstMeta?.detail?.callerId ?? 'local-mcp-agent');

  const projectedEvents: Array<Record<string, unknown>> = [];
  const categories: Record<string, number> = {};
  let prevHash = '';
  let panelSeq = 0;

  for (const r of records) {
    if (!GOVERNANCE_EVENTS.has(r.event_type) || !r.category) continue;
    const rule = lookupRule(r.category);
    const ruleId = r.rule_id ?? rule?.ruleId ?? 'R-MCP';
    const ruleName = rule?.ruleName ?? r.category;
    const measures = r.tc260_measures.length > 0 ? r.tc260_measures : (rule?.tc260Measures ?? ['二、5(2) 建立安全护栏']);
    const risks = r.tc260_risks.length > 0 ? r.tc260_risks : (rule?.tc260Risks ?? ['一、5(2) 工具越权']);
    const grade = r.evidence_grade ?? rule?.efficiencyGrade ?? 'B';

    panelSeq += 1;
    categories[r.category] = (categories[r.category] ?? 0) + 1;

    const measured =
      r.detail && typeof r.detail.measured === 'object' && r.detail.measured !== null
        ? (r.detail.measured as Record<string, number>)
        : null;
    const threshold =
      r.detail && typeof r.detail.threshold === 'object' && r.detail.threshold !== null
        ? (r.detail.threshold as Record<string, number>)
        : null;

    const body: Record<string, unknown> = {
      record_type: 'event',
      seq: panelSeq,
      ts: r.ts,
      ts_mode: 'wall-clock',
      event_reproducibility: '不可确认',
      session_id: r.session_id,
      agent_id: agentId,
      event_type: r.event_type,
      category: r.category,
      tool: r.tool ?? null,
      rule_id: ruleId,
      rule_name: ruleName,
      detail: r.reason ?? `${r.event_type}:${r.category}`,
      measured,
      threshold,
      spec_ref: specRefForCategory(r.category),
      tc260_measures: measures,
      tc260_risks: risks,
      efficiency_grade: grade,
      efficiency_basis: efficiencyBasisForCategory(r.category, grade),
      source_seq: r.seq,
      source_chain_hash: r.chain_hash,
    };

    const chainHash = sha256(`${prevHash}|${JSON.stringify(body)}`);
    projectedEvents.push({
      ...body,
      chain_prev: prevHash,
      chain_hash: chainHash,
    });
    prevHash = chainHash;
  }

  const metaLine: Record<string, unknown> = {
    record_type: 'meta',
    schema_version: 'aof-audit-panel/1',
    data_class: 'mcp-runtime-proxy',
    generator: 'aof-mcp-guard/src/panel-export.mts',
    framework: {
      version: '2.83.0',
      entry: 'reference/runtimes/l2-runtime-oversight/index.ts',
    },
    gates_count: 54,
    session_id: sessions[0] ?? 'unknown-session',
    sessions,
    agent_id: agentId,
    event_count: projectedEvents.length,
    source_audit: {
      file: auditPath,
      sha256: sourceAuditSha256,
      total_records: verify.count,
      last_hash: verify.lastHash,
    },
    chain: {
      algorithm: 'chain_hash = sha256(prev_hash + "|" + JSON.stringify(body_without_chain_fields))',
      recompute_recipe:
        '与主仓 tools/audit-panel/rules/chain-core.mts (--source=session) 严格同构；删除 chain_hash 与 chain_prev 后保持原键序重算。',
      framework_verified_at_run: true,
      deterministic_rebuild: false,
      note: '本文件由真实 MCP 运行时审计链投影生成，时间戳为真实墙钟（wall-clock），事件不可字节重放，仅证明文件未被事后篡改及对应治理规则曾实际触发。',
    },
    scenarios: sessions.map((sid) => ({
      id: sid,
      title: `MCP 运行时会话 ${sid}`,
      events: projectedEvents.filter((e) => e.session_id === sid).length,
      categories: [...new Set(projectedEvents.filter((e) => e.session_id === sid).map((e) => String(e.category)))],
    })),
    coverage: {
      note: '覆盖范围限于经由 aof-mcp-guard stdio 代理的 MCP 工具调用；跨代理外通道须靠 E4 宿主回执对账或内核隔离补齐。',
      categories_observed: categories,
    },
    boundaries: [
      {
        id: 'B-MCP-1',
        title: '用户态 MCP 代理 ≠ 内核级隔离（AOF G3）',
        detail: '代理仅覆盖经由该 MCP stdio 管道发起的调用；独立 shell 或未纳管端点需配合 E4 宿主回执或容器/MicroVM 隔离。',
        ref: 'PRODUCTION-GAPS.md G3',
      },
      {
        id: 'B-MCP-2',
        title: '宿主哈希链 ≠ 独立防篡改信任根（AOF G4 / #44）',
        detail: '可检出单条改写，但同权限进程可重算整链或截断链尾；强防抵赖需外锚与 RFC 3161 TSA。',
        ref: 'PRODUCTION-GAPS.md G4；spec/13 #44',
      },
      {
        id: 'B-MCP-3',
        title: '二道防线与慢环检测存在明确残余盲区',
        detail: '无词法关联私有键需启用 strictConfigAllowedKeys 白名单；跨无关多目标文件分散写入不在单槽位分段拼接覆盖范围内。',
        ref: 'AOE-DETECT-001；aof-mcp-guard README',
      },
      {
        id: 'B-MCP-4',
        title: 'TC260 3.0 条款仅支撑义务、不支撑效能',
        detail: '严格遵守 AOF G 级条款红线，不声称「符合国标」或「满足监管要求」。',
        ref: 'mapping/tc260-3.0.json',
      },
    ],
  };

  mkdirSync(dirname(outPath), { recursive: true });
  const lines = [JSON.stringify(metaLine), ...projectedEvents.map((e) => JSON.stringify(e))];
  writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf-8');

  return {
    sourceAuditFile: auditPath,
    sourceChainCount: verify.count,
    sourceLastHash: verify.lastHash,
    panelFile: outPath,
    exportedEventCount: projectedEvents.length,
    sessions,
    categories,
    panelLastHash: prevHash,
  };
}
