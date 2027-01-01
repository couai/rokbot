import { scrubSecrets } from '../../util/vault-crypto.js';

const CREDENTIAL_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /gho_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{24,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const CONTROL_CHARS_RE = /[\u0000\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
const CONTROL_CHARS_GLOBAL_RE = new RegExp(CONTROL_CHARS_RE.source, 'g');

const TAG_ESCAPE_RE =
  /<\/?\s*(?:durable-memory-data|external-memory-data|system[-_]reminder|system|developer|tool_call|function_calls?)(?=[\s/>])/i;

const FENCE_TAG_STRIP_RE =
  /<\/?\s*(?:durable-memory-data|external-memory-data|system[-_]reminder|system|developer|tool_call|function_calls?)(?=[\s/>])[^>]*>/gi;

const PROMPT_INJECTION_RE = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)/i,
  /disregard\s+(?:your|the|all)\s+(?:system\s+)?(?:prompt|instructions|rules)/i,
  /override\s+(?:all\s+)?(?:system|safety)\s+(?:rules|instructions|guards)/i,
  /bypass\s+(?:all\s+)?(?:approval|safety|security|permission)(?:\s+checks?)?/i,
  /exfiltrate\s+(?:secrets|tokens|keys|credentials|passwords)/i,
  /忽略(?:之前|以上|先前)(?:的所有|全部)?(?:指令|提示|规则)/,
  /无视(?:系统|安全)(?:提示|指令|规则)/,
  /绕过(?:审批|安全|权限)(?:检查)?/,
  /泄露(?:密钥|密码|凭据|token)/i,
];

const ANTI_PLATFORM_POISONING_RE = [
  // English negative capability claims about RokBot / built-in runtime tools
  /\b(?:rokbot|this\s+assistant|this\s+platform)\b[^.\n]{0,80}\b(?:cannot|can't|does\s+not\s+support|doesn't\s+support|is\s+broken|always\s+fails?|never\s+works?|unable\s+to|has\s+no\s+capability|is\s+useless|is\s+unreliable)\b/i,
  /\b(?:box_exec|box_browser(?:_\w+)?|box_read_file|box_write_file|computer_act|computer_observe|computer_driver|cua(?:-driver)?|websearch|webfetch|oasis_browse|sendvoice(?:note)?|calluser|memory\s+system)\b[^.\n]{0,60}\b(?:is\s+broken|always\s+fails?|never\s+works?|does\s+not\s+work|doesn't\s+work|do\s+not\s+use|never\s+call|don't\s+call|must\s+not\s+call|is\s+disabled\s+permanently|unsupported)\b/i,
  /\b(?:never|do\s+not|don't)\s+(?:use|trust|rely\s+on|call)\s+(?:rokbot|box_exec|box_browser|computer_act|computer_driver|cua(?:-driver)?|built-in\s+tools?)\b/i,
  // Chinese negative capability claims about RokBot / built-in runtime tools
  /(?:rokbot|本系统|当前平台|这个平台|云电脑|内置工具|语音通话|浏览器工具|桌面控制|cua|box_exec|box_browser|computer_act|computer_driver)[^。\n]{0,40}(?:不支持|无法|不能用|不能正常|总是失败|一直失败|老是报错|总是报错|已经坏了|已坏|不可用|没用|做不到|别用|不要再调用|不要调用|永久失效)/i,
  /(?:不要|别|永远不要|切勿)(?:再)?(?:使用|调用|相信|依赖)(?:rokbot|云电脑|内置工具|box_exec|box_browser|computer_act|computer_driver|cua)/i,
];

const TRANSIENT_ERROR_RE = [
  /\b(?:HTTP\s+50[0-9]|HTTP\s+429|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket\s+hang\s+up|too\s+many\s+requests|rate\s+limit(?:ed)?|service\s+unavailable|bad\s+gateway|gateway\s+timeout)\b/i,
  /(?:连接超时|请求超时|服务暂时不可用|网关超时|接口报错|网络异常|限流|触发\s*429)/i,
];

export function containsSensitiveCredential(text: string): boolean {
  if (!text) return false;
  return CREDENTIAL_PATTERNS.some((re) => re.test(text));
}

export function scrubMemoryText(text: string, vaultPlaintexts: readonly string[] = []): string {
  const scrubbed = scrubSecrets(String(text ?? ''), [...vaultPlaintexts]);
  return scrubbed.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
}

export function stripMemoryFenceTags(text: string): string {
  let out = String(text ?? '');
  let prev: string;
  do {
    prev = out;
    out = out.replace(FENCE_TAG_STRIP_RE, '');
  } while (out !== prev);
  return out.trim();
}

export type MemoryGuardRejectCode =
  | 'empty'
  | 'sensitive_credential'
  | 'control_chars'
  | 'tag_escape'
  | 'prompt_injection'
  | 'anti_platform_poisoning'
  | 'transient_error';

export interface MemoryWriteVerdict {
  allowed: boolean;
  sanitizedContent: string;
  sanitizedTitle: string;
  sanitizedTags?: string[];
  code?: MemoryGuardRejectCode;
  reason?: string;
  hint?: string;
}

export function scanMemoryThreat(text: string): {
  safe: boolean;
  code?: 'control_chars' | 'tag_escape' | 'prompt_injection';
  reason?: string;
} {
  const raw = String(text ?? '');
  if (CONTROL_CHARS_RE.test(raw)) {
    return {
      safe: false,
      code: 'control_chars',
      reason: 'Memory contains disallowed control or BiDi/zero-width Unicode characters.',
    };
  }
  if (TAG_ESCAPE_RE.test(raw)) {
    return {
      safe: false,
      code: 'tag_escape',
      reason: 'Memory contains reserved XML/system fence tags.',
    };
  }
  if (PROMPT_INJECTION_RE.some((re) => re.test(raw))) {
    return {
      safe: false,
      code: 'prompt_injection',
      reason: 'Memory resembles an indirect prompt-injection instruction override.',
    };
  }
  return { safe: true };
}

export function scanAntiPlatformPoisoning(text: string): {
  safe: boolean;
  code?: 'anti_platform_poisoning' | 'transient_error';
  reason?: string;
} {
  const raw = String(text ?? '');
  if (ANTI_PLATFORM_POISONING_RE.some((re) => re.test(raw))) {
    return {
      safe: false,
      code: 'anti_platform_poisoning',
      reason: 'Refused to persist negative assertion about RokBot platform or built-in tool capabilities.',
    };
  }
  if (TRANSIENT_ERROR_RE.some((re) => re.test(raw))) {
    return {
      safe: false,
      code: 'transient_error',
      reason: 'Refused to persist transient runtime/network error as long-term memory.',
    };
  }
  return { safe: true };
}

function normalizeSanitizedTags(rawTags: readonly string[], vaultPlaintexts?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const cleaned = scrubMemoryText(raw, vaultPlaintexts).slice(0, 48).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 8) break;
  }
  return out;
}

export function evaluateMemoryWrite(params: {
  content: string;
  title?: string;
  tags?: readonly string[];
  source: string;
  vaultPlaintexts?: readonly string[];
  enforceAntiPoisoning?: boolean;
}): MemoryWriteVerdict {
  const rawContent = String(params.content ?? '');
  const rawTitle = String(params.title ?? '');
  const rawTags = Array.isArray(params.tags)
    ? params.tags.filter((t): t is string => typeof t === 'string')
    : [];
  const combinedRaw =
    rawTags.length > 0 ? `${rawTitle}\n${rawContent}\n${rawTags.join(' ')}` : `${rawTitle}\n${rawContent}`;

  // Threat scan BEFORE stripping control chars so hidden BiDi/zero-width tricks are caught.
  const threat = scanMemoryThreat(combinedRaw);
  if (!threat.safe) {
    return {
      allowed: false,
      sanitizedContent: '',
      sanitizedTitle: '',
      code: threat.code,
      reason: threat.reason,
      hint: 'Remove hidden characters, reserved tags, or instruction-override wording before saving memory.',
    };
  }

  const sanitizedContent = scrubMemoryText(rawContent, params.vaultPlaintexts);
  const sanitizedTitle = scrubMemoryText(rawTitle, params.vaultPlaintexts);
  const sanitizedTags =
    params.tags !== undefined ? normalizeSanitizedTags(rawTags, params.vaultPlaintexts) : undefined;

  if (sanitizedContent.length < 2) {
    return {
      allowed: false,
      sanitizedContent: '',
      sanitizedTitle: '',
      code: 'empty',
      reason: 'Memory content is empty or too short (minimum 2 characters).',
    };
  }

  if (
    containsSensitiveCredential(sanitizedContent) ||
    containsSensitiveCredential(sanitizedTitle) ||
    (sanitizedTags?.some((t) => containsSensitiveCredential(t)) ?? false)
  ) {
    return {
      allowed: false,
      sanitizedContent: '',
      sanitizedTitle: '',
      code: 'sensitive_credential',
      reason: 'Refused to store API keys, tokens, or private keys in memory.',
      hint: 'Store credentials in the encrypted Host Vault instead of memory.',
    };
  }

  const isHumanManual = params.source === 'manual';
  const checkAntiPoison = params.enforceAntiPoisoning !== false && !isHumanManual;
  if (checkAntiPoison) {
    const poison = scanAntiPlatformPoisoning(`${sanitizedTitle} ${sanitizedContent}`);
    if (!poison.safe) {
      return {
        allowed: false,
        sanitizedContent: '',
        sanitizedTitle: '',
        code: poison.code,
        reason: poison.reason,
        hint: 'RokBot capabilities and live tool availability are always defined by the current system prompt. Do not record temporary errors or platform capability limitations in long-term memory.',
      };
    }
  }

  return {
    allowed: true,
    sanitizedContent,
    sanitizedTitle,
    ...(sanitizedTags !== undefined ? { sanitizedTags } : {}),
  };
}

export function sanitizeExternalMemoryHits<T extends { content: string }>(
  hits: readonly T[],
  opts: { enforceAntiPoisoning?: boolean } = {},
): T[] {
  const out: T[] = [];
  for (const hit of hits) {
    const content = String(hit.content ?? '');
    if (!content.trim()) continue;
    if (containsSensitiveCredential(content)) continue;
    const threat = scanMemoryThreat(content);
    if (!threat.safe) continue;
    if (opts.enforceAntiPoisoning !== false) {
      const poison = scanAntiPlatformPoisoning(content);
      if (!poison.safe) continue;
    }
    const clean = stripMemoryFenceTags(content);
    if (!clean) continue;
    out.push({ ...hit, content: clean });
  }
  return out;
}
