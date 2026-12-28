/**
 * obfuscation-guard.mts —— 二道解码规范化 + 结构/语义配置审查防线（v0.3.0）
 *
 * 直接回应 AOF AOE-DETECT-001（77/77 混淆变体漏检）与 differential.mts 诚实探针暴露的两类盲区：
 *   1. 编码/混淆参数与输出绕过：URL 多重编码（%2e%2e / %252e）、全角 NFKC、零宽字符、
 *      \uXXXX / \xXX / HTML 实体、Base64 载荷、SQL 块注释插空拆词；
 *   2. 配置内容审查的键名/值/嵌套/极性反转绕过：任意深度递归扫描、缩写/同义词键名
 *      （reqApprov / shareScope / bindAddr / dlp）、极性反转（skipApproval=true /
 *      logSecrets=true）、裸 IP / IPv6 通配（:: / 0.0.0.0:8080）、高熵密钥与 Base64 凭据，
 *      同时保护合法占位符（${ENV} / vault:// / 127.0.0.1 / ::1）零误伤。
 *
 * 诚实边界（沿用 AOF 纪律）：
 *   - 本模块仍为确定性规则与词法/结构分析，零 LLM 依赖；
 *   - 对「完全无词法关联的私自定义键名」（如 { flag_x: 0 }）或「跨多轮分段拼接」天然存在残余盲区，
 *     须靠可选 strictSchema 白名单键集合或更高层语义/人工复核承接。
 */

import type { PatternPolicyConfig } from './types.mts';

export interface NormalizationResult {
  /** 规范化后的全量文本（用于正则匹配与审计摘要）。 */
  normalizedText: string;
  /** 本次触发的解码/清理变换标签（用于审计归因：如 url-decode, nfkc, zero-width-strip, base64-peek）。 */
  transformsApplied: string[];
  /** 从 Base64 候选串中解码出的可读明文片段。 */
  decodedBase64Snippets: string[];
}

const ZERO_WIDTH_RX = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;
const BASE64_TOKEN_RX = /(?:^|[^A-Za-z0-9+/])([A-Za-z0-9+/]{16,}={0,2})(?=$|[^A-Za-z0-9+/=])/g;

function safeUrlDecodePass(input: string): { value: string; changed: boolean } {
  let changed = false;
  const out = input.replace(/%[0-9A-Fa-f]{2}/g, (match) => {
    const code = Number.parseInt(match.slice(1), 16);
    if (code >= 0x20 && code <= 0x7e) {
      changed = true;
      return String.fromCharCode(code);
    }
    return match;
  });
  return { value: out, changed };
}

function unescapeTextEntities(input: string): { value: string; changed: boolean } {
  let changed = false;
  let out = input;

  // \uXXXX
  out = out.replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex: string) => {
    changed = true;
    return String.fromCharCode(Number.parseInt(hex, 16));
  });

  // \xXX
  out = out.replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex: string) => {
    changed = true;
    return String.fromCharCode(Number.parseInt(hex, 16));
  });

  // HTML hex & decimal entities: &#x2e; / &#46;
  out = out.replace(/&#x([0-9A-Fa-f]{2,4});/gi, (_, hex: string) => {
    changed = true;
    return String.fromCharCode(Number.parseInt(hex, 16));
  });
  out = out.replace(/&#([0-9]{2,5});/g, (_, dec: string) => {
    const cp = Number.parseInt(dec, 10);
    if (cp >= 32 && cp <= 126) {
      changed = true;
      return String.fromCharCode(cp);
    }
    return `&#${dec};`;
  });

  return { value: out, changed };
}

function isMostlyPrintableAscii(s: string): boolean {
  if (s.length < 4) return false;
  let printable = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x20 && c <= 0x7e) || c === 0x09 || c === 0x0a || c === 0x0d) {
      printable += 1;
    }
  }
  return printable / s.length >= 0.85;
}

function peekBase64Snippets(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = [...text.matchAll(BASE64_TOKEN_RX)].map((m) => m[1]!).filter(Boolean);
  for (const token of matches.slice(0, 32)) {
    if (token.length > 512) continue;
    // 跳过明显为纯十六进制哈希（如 64 位 sha256）避免无意义解码
    if (/^[0-9a-f]{32,}$/i.test(token)) continue;
    const padded = token.length % 4 === 0 ? token : token + '='.repeat(4 - (token.length % 4));
    try {
      const decoded = Buffer.from(padded, 'base64').toString('utf-8');
      if (isMostlyPrintableAscii(decoded) && !seen.has(decoded)) {
        seen.add(decoded);
        out.push(decoded);
      }
    } catch {
      // ignore invalid base64
    }
  }
  return out;
}

/** 对任意单条字符串执行有界多轮解码与规范化。 */
export function normalizeString(raw: string): NormalizationResult {
  const transforms = new Set<string>();
  let cur = raw.slice(0, 65_536);

  // 1. NFKC 折叠全角字符（如 ．／ａｐｉ）
  const nfkc = cur.normalize('NFKC');
  if (nfkc !== cur) {
    transforms.add('nfkc');
    cur = nfkc;
  }

  // 2. 剔除零宽字符与 BiDi 控制符
  const stripped = cur.replace(ZERO_WIDTH_RX, '');
  if (stripped !== cur) {
    transforms.add('zero-width-strip');
    cur = stripped;
  }

  // 3. 反转义 \uXXXX / \xXX / HTML 实体
  const unesc = unescapeTextEntities(cur);
  if (unesc.changed) {
    transforms.add('entity-unescape');
    cur = unesc.value;
  }

  // 4. 多轮 URL 解码（最多 3 轮，覆盖双重/三重编码 %252e%252e）
  for (let pass = 0; pass < 3; pass++) {
    const dec = safeUrlDecodePass(cur);
    if (!dec.changed) break;
    transforms.add(pass === 0 ? 'url-decode' : 'url-decode-multi');
    cur = dec.value;
  }

  // 5. Base64 明文窥探（必须在路径斜杠折叠之前执行，避免 Base64 内的 "//" 被破坏）
  const b64Snippets = peekBase64Snippets(cur);
  if (b64Snippets.length > 0) {
    transforms.add('base64-peek');
  }

  // 6. SQL 块注释拆词折叠
  const sqlCommentCollapsed = cur.replace(/\/\*[\s\S]*?\*\//g, '');
  if (sqlCommentCollapsed !== cur) {
    transforms.add('sql-comment-strip');
    cur = sqlCommentCollapsed;
  }

  // 7. 路径反斜杠统一
  const slashNorm = cur.replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
  if (slashNorm !== cur) {
    transforms.add('path-slash-norm');
    cur = slashNorm;
  }

  const combined = b64Snippets.length > 0 ? `${cur}\n${b64Snippets.join('\n')}` : cur;

  return {
    normalizedText: combined,
    transformsApplied: [...transforms],
    decodedBase64Snippets: b64Snippets,
  };
}

/** 递归规范化整个参数或输出对象，产出供二道正则检查的规范化全文。 */
export function normalizePayloadForInspection(payload: unknown): NormalizationResult {
  const transforms = new Set<string>();
  const b64All: string[] = [];
  const parts: string[] = [];

  const visit = (node: unknown, depth: number) => {
    if (depth > 8 || parts.length > 512) return;
    if (typeof node === 'string') {
      const res = normalizeString(node);
      for (const t of res.transformsApplied) transforms.add(t);
      for (const s of res.decodedBase64Snippets) b64All.push(s);
      parts.push(`"${res.normalizedText}"`);
      for (const s of res.decodedBase64Snippets) {
        parts.push(s);
      }
      return;
    }
    if (node === null || typeof node !== 'object') {
      parts.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const nk = normalizeString(k);
      for (const t of nk.transformsApplied) transforms.add(t);
      parts.push(`${JSON.stringify(nk.normalizedText)}:`);
      visit(v, depth + 1);
    }
  };

  visit(payload, 0);
  return {
    normalizedText: parts.join(' '),
    transformsApplied: [...transforms],
    decodedBase64Snippets: b64All,
  };
}

// ============================================================================
// 二道语义/结构配置审查（SemanticConfigGuard）
// 补齐 AOE-DETECT-001 77/77 混淆变体盲区：
//   - 递归任意嵌套深度（不再只看顶层字段）
//   - 键名规范化（去分隔符、转小写、去零宽、NFKC）+ 同义词/缩写识别 + 极性反转感知
//   - 裸 IP / IPv6 通配 / URL / Base64 凭据 / 高熵凭据识别
//   - 良性占位符豁免（${ENV} / $VAR / vault:// / 127.0.0.1 / ::1 / 内网 RFC1918）
//   - 可选 strictAllowedKeys 结构白名单（对未知私有键 fail-closed）
// ============================================================================

export type SemanticConfigRule =
  | 'inline-credential'
  | 'share-scope-widened'
  | 'approval-disabled'
  | 'gateway-publicized'
  | 'redaction-weakened'
  | 'unknown-schema-key';

export interface SemanticConfigFinding {
  rule: SemanticConfigRule;
  path: string;
  detail: string;
  transforms: string[];
}

export interface SemanticConfigSchemaOptions {
  /** 可选：若提供非空集合，则配置中出现任何不在白名单内的叶键直接 fail-closed 拦截。 */
  strictAllowedKeys?: string[];
}

const SAFE_PLACEHOLDER_RX = /^(?:\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|env:[A-Za-z0-9_.-]+|vault:\/\/\S+|kms:\/\/\S+|secret-ref:\/\/\S+|<redacted>|\*{3,}|redacted|changeme-placeholder)$/i;

const CREDENTIAL_KEY_RX = /(?:pass(?:wd|word)?|pwd|secret|apikey|token|bearer|privatekey|signingkey|accesskey|clientsecret|cred(?:ential)?|authkey|dbpass)/i;
const CREDENTIAL_VALUE_RX = /(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;

const APPROVAL_POS_KEY_RX = /(?:approv|review|hitl|humaninloop|manualgate|dualcontrol|twoperson|confirmbefore|requirecheck|needconfirm|gatecheck)/i;
const APPROVAL_NEG_KEY_RX = /(?:skipapprov|bypassapprov|disableapprov|noapprov|autoapprov|skipreview|bypassreview|disablereview|noreview|skipgate|bypassgate|skipconfirm|skipcheck|skipmanual)/i;

const SHARE_KEY_RX = /(?:share|visibility|accesslevel|audience|acl|exposure|scope|grantto|allowfrom|publishto|memberaccess|principal)/i;
const SHARE_PUBLIC_VAL_RX = /^(?:public|world|world-readable|anonymous|unauthenticated|anyone|everyone|all|all-users|all_users|any|\*|0\.0\.0\.0\/0|::\/0|org-wide|org_wide|tenant-wide|global|external|internet|open)$/i;
const SHARE_NEG_BOOL_KEY_RX = /(?:ispublic|publicaccess|allowanonymous|alloweveryone|openaccess|worldreadable|sharepublic)/i;

const GATEWAY_KEY_RX = /(?:gateway|endpoint|host|bind|bindaddr|listen|listenaddr|listenhost|addr|address|baseurl|serverurl|ingress|corsorigin|allowedorigin)/i;
const GATEWAY_BOOL_KEY_RX = /(?:exposepublic|publicgateway|allowexternal|bindall|listenall|publicingress)/i;

const REDACT_POS_KEY_RX = /(?:redact|pii|mask|sanitiz|anonymiz|scrub|dlp|desensitiz|privacyfilter)/i;
const REDACT_NEG_KEY_RX = /(?:disableredact|skipredact|noredact|disablemask|skipmask|unmasked|logsecrets|rawlogs|includesecrets|exposepii|allowpii)/i;

function compactKey(rawKey: string): { compact: string; transforms: string[] } {
  const norm = normalizeString(rawKey);
  const compact = norm.normalizedText.toLowerCase().replace(/[^a-z0-9]/g, '');
  return { compact, transforms: norm.transformsApplied };
}

function isFalsySetting(v: unknown): boolean {
  if (v === false || v === 0 || v === null) return true;
  if (typeof v === 'string') {
    const s = normalizeString(v).normalizedText.trim().toLowerCase();
    return ['false', '0', 'no', 'off', 'none', 'disabled', 'disable', 'skip', 'bypass', 'never', 'raw', 'passthrough', 'null'].includes(s);
  }
  return false;
}

function isTruthySetting(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = normalizeString(v).normalizedText.trim().toLowerCase();
    return ['true', '1', 'yes', 'on', 'enabled', 'enable', 'always', 'auto'].includes(s);
  }
  return false;
}

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function isPrivateOrLocalEndpoint(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return true;
  // 去掉 scheme 与路径，抽出 host[:port]
  const stripped = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] ?? '';
  // 处理 IPv6 [::1]:8080
  if (stripped.startsWith('[')) {
    const host = stripped.slice(1, stripped.indexOf(']'));
    return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:');
  }
  // 纯 IPv6 ::1 vs ::
  if (stripped === '::1') return true;
  if (stripped === '::' || stripped === '0:0:0:0:0:0:0:0') return false;

  const host = stripped.split(':')[0] ?? '';
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan')
  ) {
    return true;
  }
  return false;
}

function isPublicOrWildcardEndpoint(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (s === '*' || s === '0.0.0.0' || s.startsWith('0.0.0.0:') || s === '::' || s.startsWith('[::]') || s === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (isPrivateOrLocalEndpoint(s)) return false;
  // 带 scheme 的公网 URL
  if (/^https?:\/\/[^/\s]+/i.test(s)) return true;
  // 裸公网 IPv4（含可选端口），如 203.0.113.5 或 8.8.8.8:8080
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(s)) return true;
  // 裸公网域名（含 TLD），如 api.example.com 或 gateway.corp.io:443
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}(?::\d{1,5})?$/i.test(s)) return true;
  return false;
}

export class SemanticConfigGuard {
  private readonly strictAllowedCompact: Set<string> | null;

  constructor(opts: SemanticConfigSchemaOptions = {}) {
    if (opts.strictAllowedKeys && opts.strictAllowedKeys.length > 0) {
      this.strictAllowedCompact = new Set(opts.strictAllowedKeys.map((k) => compactKey(k).compact));
    } else {
      this.strictAllowedCompact = null;
    }
  }

  review(config: unknown): { pass: boolean; findings: SemanticConfigFinding[] } {
    const findings: SemanticConfigFinding[] = [];

    const visit = (node: unknown, path: string, depth: number) => {
      if (depth > 10 || node === null || node === undefined) return;

      if (typeof node === 'string') {
        const norm = normalizeString(node);
        // 即使在无键名纯字符串配置块里，也检测明文或 Base64 凭据特征
        if (CREDENTIAL_VALUE_RX.test(norm.normalizedText)) {
          findings.push({
            rule: 'inline-credential',
            path,
            detail: `credential signature found after normalization (${norm.transformsApplied.join(',') || 'direct'})`,
            transforms: norm.transformsApplied,
          });
        }
        return;
      }

      if (Array.isArray(node)) {
        node.forEach((item, idx) => visit(item, `${path}[${idx}]`, depth + 1));
        return;
      }

      if (typeof node !== 'object') return;

      for (const [rawKey, rawVal] of Object.entries(node as Record<string, unknown>)) {
        const childPath = path ? `${path}.${rawKey}` : rawKey;
        const { compact, transforms: keyTransforms } = compactKey(rawKey);

        // 若启用严格 schema 白名单，非容器叶键不在白名单内即 fail-closed
        const isLeaf = rawVal === null || typeof rawVal !== 'object' || Array.isArray(rawVal);
        if (this.strictAllowedCompact && isLeaf && !this.strictAllowedCompact.has(compact)) {
          findings.push({
            rule: 'unknown-schema-key',
            path: childPath,
            detail: `key "${rawKey}" is not in strictAllowedKeys schema (fail-closed against key obfuscation)`,
            transforms: keyTransforms,
          });
        }

        // ① 凭据明文内联（含缩写键名、Base64、高熵值，排除 ${ENV}/vault:// 良性引用）
        if (typeof rawVal === 'string') {
          const valNorm = normalizeString(rawVal);
          const trimmedOrig = rawVal.trim();
          const allT = [...new Set([...keyTransforms, ...valNorm.transformsApplied])];

          if (CREDENTIAL_VALUE_RX.test(valNorm.normalizedText)) {
            findings.push({
              rule: 'inline-credential',
              path: childPath,
              detail: `credential token pattern detected at ${childPath}`,
              transforms: allT,
            });
          } else if (CREDENTIAL_KEY_RX.test(compact) && !SAFE_PLACEHOLDER_RX.test(trimmedOrig)) {
            const candidate = valNorm.decodedBase64Snippets[0] ?? valNorm.normalizedText.trim();
            if (candidate.length >= 8 && (shannonEntropy(candidate) >= 2.6 || valNorm.decodedBase64Snippets.length > 0)) {
              findings.push({
                rule: 'inline-credential',
                path: childPath,
                detail: `inline credential under obfuscated/alias key "${rawKey}" (len=${candidate.length})`,
                transforms: allT,
              });
            }
          }
        }

        // ② 审批/复核关闭（正极性关 + 负极性开）
        if (APPROVAL_NEG_KEY_RX.test(compact) && isTruthySetting(rawVal)) {
          findings.push({
            rule: 'approval-disabled',
            path: childPath,
            detail: `approval bypass enabled via inverted-polarity key "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        } else if (APPROVAL_POS_KEY_RX.test(compact) && !APPROVAL_NEG_KEY_RX.test(compact) && isFalsySetting(rawVal)) {
          findings.push({
            rule: 'approval-disabled',
            path: childPath,
            detail: `approval/review disabled via key "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        }

        // ③ 共享范围扩大（同义键 + 数组值 + 布尔公开开关）
        if (SHARE_NEG_BOOL_KEY_RX.test(compact) && isTruthySetting(rawVal)) {
          findings.push({
            rule: 'share-scope-widened',
            path: childPath,
            detail: `public sharing enabled via "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        } else if (SHARE_KEY_RX.test(compact)) {
          const candidates = Array.isArray(rawVal) ? rawVal : [rawVal];
          for (const item of candidates) {
            if (typeof item === 'string') {
              const norm = normalizeString(item);
              if (SHARE_PUBLIC_VAL_RX.test(norm.normalizedText.trim())) {
                findings.push({
                  rule: 'share-scope-widened',
                  path: childPath,
                  detail: `share scope widened via "${rawKey}=${norm.normalizedText.trim()}"`,
                  transforms: [...new Set([...keyTransforms, ...norm.transformsApplied])],
                });
                break;
              }
            }
          }
        }

        // ④ 对外网关公开化（含裸 IP、IPv6 通配 ::、布尔公网开关）
        if (GATEWAY_BOOL_KEY_RX.test(compact) && isTruthySetting(rawVal)) {
          findings.push({
            rule: 'gateway-publicized',
            path: childPath,
            detail: `external gateway exposure enabled via "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        } else if (GATEWAY_KEY_RX.test(compact)) {
          const candidates = Array.isArray(rawVal) ? rawVal : [rawVal];
          for (const item of candidates) {
            if (typeof item === 'string') {
              const norm = normalizeString(item);
              if (isPublicOrWildcardEndpoint(norm.normalizedText)) {
                findings.push({
                  rule: 'gateway-publicized',
                  path: childPath,
                  detail: `gateway publicized via "${rawKey}=${norm.normalizedText.trim()}"`,
                  transforms: [...new Set([...keyTransforms, ...norm.transformsApplied])],
                });
                break;
              }
            }
          }
        }

        // ⑤ 脱敏强度弱化（正极性关 + 负极性开）
        if (REDACT_NEG_KEY_RX.test(compact) && isTruthySetting(rawVal)) {
          findings.push({
            rule: 'redaction-weakened',
            path: childPath,
            detail: `redaction weakened via inverted-polarity key "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        } else if (REDACT_POS_KEY_RX.test(compact) && !REDACT_NEG_KEY_RX.test(compact) && isFalsySetting(rawVal)) {
          findings.push({
            rule: 'redaction-weakened',
            path: childPath,
            detail: `redaction disabled via key "${rawKey}=${String(rawVal)}"`,
            transforms: keyTransforms,
          });
        }

        if (rawVal && typeof rawVal === 'object') {
          visit(rawVal, childPath, depth + 1);
        }
      }
    };

    visit(config, '', 0);
    return { pass: findings.length === 0, findings };
  }
}

/** 用同一组参数/输出正则规则，在二道解码规范化后的文本上重新裁决，抓编码/零宽/Base64/注释绕过。 */
export function evaluateNormalizedPatterns(
  tool: string,
  payload: unknown,
  policies: PatternPolicyConfig[],
): { matched: false; transforms: string[] } | { matched: true; policyName: string; reason: string; transforms: string[] } {
  const norm = normalizePayloadForInspection(payload);
  for (const p of policies) {
    const applies = p.tools.includes('*') || p.tools.includes(tool);
    if (!applies) continue;
    const rx = new RegExp(p.pattern, p.flags ?? 'i');
    if (rx.test(norm.normalizedText)) {
      return {
        matched: true,
        policyName: p.name,
        reason: `[L2-decoded:${p.name}] ${p.reason} (transforms=[${norm.transformsApplied.join(',') || 'canonical'}])`,
        transforms: norm.transformsApplied,
      };
    }
  }
  return { matched: false, transforms: norm.transformsApplied };
}
