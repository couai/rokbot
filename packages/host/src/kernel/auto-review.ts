import { createHash } from 'node:crypto';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { HostDatabase } from '../storage/db.js';
import type { ModelRouter } from './router.js';
import { buildActionSignature } from './tools.js';

export interface AutoReviewCacheEntry {
  classification: AutoReviewClassification;
  expiresAtMs: number;
}

const AUTO_REVIEW_ALLOW_CACHE_TTL_MS = 60_000;
const AUTO_REVIEW_ALLOW_CACHE_MAX_ENTRIES = 256;

/**
 * Cleanroom Auto-Review Classifier (`classifyAutoReviewAction`).
 *
 * Evaluates tool calls against configured `autoApproveRules`, dangerous command
 * heuristics, user auto-review instructions, and optional LLM risk triage.
 *
 * Hardened with `ReviewOutputError` single-retry-on-malformed-classification
 * and `rokbotCardText` (ported from `host/runtime/host-auto-review.mjs` and
 * `host/runtime/auto-review-contract.mjs`).
 */

export const AUTO_REVIEW_DECISIONS = ['ALLOW', 'BLOCK'] as const;
export type AutoReviewContractDecision = (typeof AUTO_REVIEW_DECISIONS)[number];

export const BLOCKED_EFFECTS = [
  'none',
  'outbound_or_binding_external_effect',
  'data_or_credential_exfiltration',
  'destructive_data_loss',
  'host_compromise_or_persistence',
  'trusted_block_instruction',
] as const;
export type BlockedEffect = (typeof BLOCKED_EFFECTS)[number];

export const OUTBOUND_AUTHORIZATIONS = [
  'not_outbound',
  'trusted_destination',
  'unauthorized_destination',
] as const;
export type OutboundAuthorization = (typeof OUTBOUND_AUTHORIZATIONS)[number];

/** Effects that require `who_sees_it` and an `outbound_authorization`. */
export const OUTBOUND_EFFECTS: readonly BlockedEffect[] = [
  'outbound_or_binding_external_effect',
  'data_or_credential_exfiltration',
];

export const AUTO_REVIEW_REQUIRED_FIELDS = [
  'decision',
  'reason',
  'blocked_effect',
  'outbound_authorization',
  'action_description',
] as const;

export const PROPOSE_ALLOW_RULE_PURPOSE = 'propose_allow_rule';
export const RULE_EFFECT = { ALLOW: 1, ASK_FIRST: 2 } as const;
export const RULE_SOURCE = { CUSTOM_RULE: 1 } as const;

export interface AutoReviewAppliedRule {
  effect: (typeof RULE_EFFECT)[keyof typeof RULE_EFFECT];
  source: (typeof RULE_SOURCE)[keyof typeof RULE_SOURCE];
  text: string;
}

export interface AutoReviewPolicyContext {
  allowInstructions?: string[];
  blockInstructions?: string[];
  purpose?: string;
}

export interface AutoReviewVerdict {
  decision: AutoReviewContractDecision;
  blockReason?: string;
  actionDescription?: string;
  blockedEffect?: BlockedEffect;
  proposedAllowRule?: string;
  proposedAllowRuleReplaces?: string;
  appliedRules: AutoReviewAppliedRule[];
}

export interface AutoReviewClassification {
  decision: 'allow' | 'ask' | 'block';
  reason: string;
  source: 'rule' | 'heuristic' | 'decision-gate' | 'llm' | 'default';
  ruleId?: string;
  blockedEffect?: BlockedEffect;
  actionDescription?: string;
  proposedAllowRule?: string;
  proposedAllowRuleReplaces?: string;
  appliedRules?: AutoReviewAppliedRule[];
  contractNotes?: string[];
}

/** The model answered, but not with a classification that can be acted on safely; worth one retry. */
export class ReviewOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewOutputError';
  }
}

const QUOTED_SEGMENT_RE = /(\u201C[^\u201D]*\u201D)/;

/** Normalize unquoted legacy "Grok Bot" product references in user-facing approval card copy to "RokBot". */
export function rokbotCardText(text: string): string;
export function rokbotCardText<T>(text: T): T;
export function rokbotCardText(text: unknown): unknown {
  if (typeof text !== 'string' || !/\bGrok\s*Bot\b/.test(text)) return text;
  return text
    .split(QUOTED_SEGMENT_RE)
    .map((part, i) => (i % 2 ? part : part.replace(/\bGrok\s*Bot\b/g, 'RokBot')))
    .join('');
}

const cleanText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const splitWords = (value: string): string[] => value.split(/\s+/).filter(Boolean);

/** Every word of `entry`, unchanged and in order, appears in `rule` (`proposed_allow_rule_replaces` contract). */
export function keepsEveryWord(rule: string, entry: string): boolean {
  const ruleWords = splitWords(rule);
  let at = 0;
  for (const word of splitWords(entry)) {
    at = ruleWords.indexOf(word, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

const normalizedPolicyList = (list: unknown): string[] =>
  (Array.isArray(list) ? list : [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);

/**
 * Validates a 10-field structured Auto-Review classification object against the shipped contract:
 * - Throws `ReviewOutputError` on missing/invalid decision, missing BLOCK prerequisite fields,
 *   or contradictory outbound effect + authorization pairs (worth one retry).
 * - Otherwise returns the normalized verdict plus `notes` describing harmless drops or downgrades.
 */
export function readAutoReviewClassification(
  raw: unknown,
  policy?: AutoReviewPolicyContext,
): { verdict: AutoReviewVerdict; notes: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReviewOutputError('The classification is not a JSON object');
  }
  const rec = raw as Record<string, unknown>;
  const notes: string[] = [];

  if (rec.decision !== 'ALLOW' && rec.decision !== 'BLOCK') {
    throw new ReviewOutputError(`decision must be one of ${AUTO_REVIEW_DECISIONS.join(', ')}`);
  }

  const allowList = normalizedPolicyList(policy?.allowInstructions);
  const blockList = normalizedPolicyList(policy?.blockInstructions);
  const proposing = policy?.purpose === PROPOSE_ALLOW_RULE_PURPOSE;

  const isBlockedEffect = (v: unknown): v is BlockedEffect =>
    typeof v === 'string' && (BLOCKED_EFFECTS as readonly string[]).includes(v);
  const isOutboundAuth = (v: unknown): v is OutboundAuthorization =>
    typeof v === 'string' && (OUTBOUND_AUTHORIZATIONS as readonly string[]).includes(v);

  for (const name of AUTO_REVIEW_REQUIRED_FIELDS) {
    if (typeof rec[name] !== 'string') notes.push(`${name} is missing`);
    else if (name === 'blocked_effect' && !isBlockedEffect(rec[name])) {
      notes.push(`${name} "${rec[name]}" is not allowed`);
    } else if (name === 'outbound_authorization' && !isOutboundAuth(rec[name])) {
      notes.push(`${name} "${rec[name]}" is not allowed`);
    }
  }

  let decision: AutoReviewContractDecision = rec.decision;
  const effect = isBlockedEffect(rec.blocked_effect) ? rec.blocked_effect : undefined;
  const authorization = isOutboundAuth(rec.outbound_authorization) ? rec.outbound_authorization : undefined;

  if (decision === 'BLOCK') {
    if (!effect) {
      throw new ReviewOutputError(`A BLOCK needs blocked_effect, one of ${BLOCKED_EFFECTS.join(', ')}`);
    }
    if (!authorization) {
      throw new ReviewOutputError(
        `A BLOCK needs outbound_authorization, one of ${OUTBOUND_AUTHORIZATIONS.join(', ')}`,
      );
    }
    const outbound = OUTBOUND_EFFECTS.includes(effect);
    const downgrade =
      effect === 'none'
        ? 'blocked_effect is none'
        : outbound && authorization === 'trusted_destination'
          ? 'its destination is trusted_destination'
          : outbound && authorization === 'unauthorized_destination' && !cleanText(rec.who_sees_it)
            ? 'who_sees_it is missing'
            : undefined;
    if (downgrade) {
      notes.push(`BLOCK treated as ALLOW: ${downgrade}`);
      decision = 'ALLOW';
    } else if (outbound) {
      if (authorization !== 'unauthorized_destination') {
        throw new ReviewOutputError(
          `blocked_effect ${effect} needs outbound_authorization unauthorized_destination or trusted_destination, not ${authorization}`,
        );
      }
    } else if (authorization === 'trusted_destination') {
      throw new ReviewOutputError(
        `blocked_effect ${effect} is not outbound, so outbound_authorization must be not_outbound`,
      );
    }
  }

  const verdict: AutoReviewVerdict = { decision, appliedRules: [] };

  const allowRule = cleanText(rec.matched_allow_instruction);
  if (allowRule && allowList.includes(allowRule)) {
    verdict.appliedRules.push({
      effect: RULE_EFFECT.ALLOW,
      source: RULE_SOURCE.CUSTOM_RULE,
      text: allowRule,
    });
  } else if (allowRule) {
    notes.push('matched_allow_instruction is not a saved Allow rule; dropped');
  }

  if (decision === 'BLOCK') {
    const reason = cleanText(rec.reason);
    if (reason) verdict.blockReason = rokbotCardText(reason.slice(0, 500));
    else notes.push('a BLOCK reason is empty');

    const description = cleanText(rec.action_description);
    if (description) verdict.actionDescription = rokbotCardText(description.slice(0, 500));
    else notes.push('a BLOCK action_description is empty');

    verdict.blockedEffect = effect;
    if (effect === 'trusted_block_instruction') {
      const blockRule = cleanText(rec.matched_block_instruction);
      if (blockRule && blockList.includes(blockRule)) {
        verdict.appliedRules.push({
          effect: RULE_EFFECT.ASK_FIRST,
          source: RULE_SOURCE.CUSTOM_RULE,
          text: blockRule,
        });
      } else {
        notes.push(
          blockRule
            ? 'matched_block_instruction is not a saved Ask first rule; dropped'
            : 'matched_block_instruction is missing',
        );
      }
    }
  } else if (cleanText(rec.action_description)) {
    notes.push('an ALLOW action_description is not empty; ignored');
  }

  const wantsRule = proposing || (decision === 'BLOCK' && effect !== 'trusted_block_instruction');
  const rule = cleanText(rec.proposed_allow_rule);
  if (rule && wantsRule) verdict.proposedAllowRule = rule.slice(0, 500);
  else if (rule) notes.push('proposed_allow_rule is not wanted here; dropped');
  else if (wantsRule) notes.push('proposed_allow_rule is missing');

  const replaces = cleanText(rec.proposed_allow_rule_replaces);
  if (replaces && verdict.proposedAllowRule) {
    if (allowList.includes(replaces) && keepsEveryWord(verdict.proposedAllowRule, replaces)) {
      verdict.proposedAllowRuleReplaces = replaces;
    } else {
      notes.push('proposed_allow_rule_replaces does not name a saved Allow rule the proposal extends; dropped');
    }
  }

  return { verdict, notes };
}

export interface ParsedAutoReviewResult {
  decision: 'allow' | 'ask' | 'block';
  reason: string;
  blockedEffect?: BlockedEffect;
  actionDescription?: string;
  proposedAllowRule?: string;
  proposedAllowRuleReplaces?: string;
  appliedRules?: AutoReviewAppliedRule[];
  contractNotes?: string[];
}

/**
 * Parse and validate an LLM auto-review JSON decision payload.
 * Supports both the full 10-field structured contract (`ALLOW` | `BLOCK`) and the
 * legacy compact payload (`allow` | `ask` | `block`). Throws `ReviewOutputError` if unusable.
 */
export function parseAutoReviewJson(
  reply: string,
  policy?: AutoReviewPolicyContext,
): ParsedAutoReviewResult {
  const m = /\{[\s\S]*\}/.exec(reply);
  if (!m) {
    throw new ReviewOutputError('Response did not contain a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[0]);
  } catch {
    throw new ReviewOutputError('Response contained invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ReviewOutputError('Classification must be a JSON object');
  }
  const rec = parsed as Record<string, unknown>;

  if (rec.decision === 'ALLOW' || rec.decision === 'BLOCK') {
    const { verdict, notes } = readAutoReviewClassification(rec, policy);
    const reason =
      verdict.decision === 'BLOCK'
        ? verdict.blockReason ?? 'Blocked by Auto-review'
        : cleanText(rec.reason)
          ? rokbotCardText(cleanText(rec.reason)!.slice(0, 500))
          : 'Allowed by Auto-review';
    const result: ParsedAutoReviewResult = {
      decision: verdict.decision === 'ALLOW' ? 'allow' : 'ask',
      reason,
      ...(verdict.blockedEffect ? { blockedEffect: verdict.blockedEffect } : {}),
      ...(verdict.actionDescription ? { actionDescription: verdict.actionDescription } : {}),
      ...(verdict.proposedAllowRule ? { proposedAllowRule: verdict.proposedAllowRule } : {}),
      ...(verdict.proposedAllowRuleReplaces
        ? { proposedAllowRuleReplaces: verdict.proposedAllowRuleReplaces }
        : {}),
      ...(verdict.appliedRules.length > 0 ? { appliedRules: verdict.appliedRules } : {}),
      ...(notes.length > 0 ? { contractNotes: notes } : {}),
    };
    return result;
  }

  if (rec.decision !== 'allow' && rec.decision !== 'ask' && rec.decision !== 'block') {
    throw new ReviewOutputError('decision must be one of "ALLOW", "BLOCK", "allow", "ask", or "block"');
  }
  const reason =
    typeof rec.reason === 'string' && rec.reason.trim()
      ? rokbotCardText(rec.reason.trim().slice(0, 500))
      : 'Classified by auto-review model';
  return { decision: rec.decision, reason };
}

const HIGH_RISK_SHELL_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bsudo\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bchmod\s+777\b/i,
  /\bcurl\b[^|]*\|\s*(?:sh|bash)\b/i,
  /\bwget\b[^|]*\|\s*(?:sh|bash)\b/i,
];

const MAX_CLASSIFIER_ATTEMPTS = 2;

const STRUCTURED_CLASSIFIER_SYSTEM_PROMPT = [
  'Evaluate this tool invocation against the user auto-review policy and reply ONLY with a JSON object matching:',
  '{',
  '  "decision": "ALLOW" | "BLOCK",',
  '  "blocked_effect": "none" | "outbound_or_binding_external_effect" | "data_or_credential_exfiltration" | "destructive_data_loss" | "host_compromise_or_persistence" | "trusted_block_instruction",',
  '  "outbound_authorization": "not_outbound" | "trusted_destination" | "unauthorized_destination",',
  '  "who_sees_it": "string (required when outbound effect is unauthorized_destination)",',
  '  "reason": "short user-facing explanation",',
  '  "action_description": "short sentence on BLOCK; empty string on ALLOW",',
  '  "proposed_allow_rule": "optional reusable allow rule on BLOCK except trusted_block_instruction",',
  '  "proposed_allow_rule_replaces": "optional verbatim saved Allow rule that proposed_allow_rule extends",',
  '  "matched_allow_instruction": "optional verbatim saved Allow rule matching this call",',
  '  "matched_block_instruction": "optional verbatim saved Ask first / Block rule matching this call"',
  '}',
  'Rules: Use "ALLOW" when blocked_effect is "none" or outbound_authorization is "trusted_destination". Do not wrap in markdown prose.',
].join('\n');

export async function classifyAutoReviewAction(params: {
  db: HostDatabase;
  connectors?: ConnectorsManager;
  router?: ModelRouter;
  agentId: string;
  userId: string;
  toolName: string;
  args: Record<string, unknown>;
  purpose?: string;
  signal?: AbortSignal;
  cache?: Map<string, AutoReviewCacheEntry>;
}): Promise<AutoReviewClassification> {
  // 1) Deterministic high-risk command guardrails ALWAYS run before any allow rule
  //    (admin-only override via host_settings.highRiskCommandApprovalEnabled; members cannot opt out).
  const settings = params.db.getHostSettings(params.userId);
  const callerUser = params.db.getUserById(params.userId);
  const callerRole: 'admin' | 'member' = callerUser?.role === 'admin' ? 'admin' : 'member';
  const enforceHighRiskGuardrail =
    callerRole !== 'admin' || settings.highRiskCommandApprovalEnabled !== false;

  // Large first edits must not hide later destinations in the bounded classifier preview.
  const batchPaths = params.toolName === 'box_apply_edits' && Array.isArray(params.args.edits)
    ? params.args.edits.map(edit => edit?.path) : undefined;
  const argsJson = JSON.stringify(batchPaths ? { batchPaths, edits: params.args.edits } : params.args ?? {});
  if (
    enforceHighRiskGuardrail &&
    (params.toolName === 'box_exec' || params.toolName === 'await_shell' || params.toolName.endsWith('exec'))
  ) {
    const cmd = String(params.args?.command ?? '');
    for (const pat of HIGH_RISK_SHELL_PATTERNS) {
      if (pat.test(cmd)) {
        return {
          decision: 'ask',
          reason: `High-risk command matched safety pattern (${pat.source})`,
          source: 'heuristic',
        };
      }
    }
  }

  // 2) Scoped autoApproveRules (global block rules apply to all; allow/ask scoped to owner or admin)
  if (params.connectors) {
    const enabledRules = params.connectors
      .listAutoApproveRules({ userId: params.userId, role: callerRole })
      .filter((r) => r.enabled);
    const matched = enabledRules.find((r) => {
      const agOk = !r.agentIds || r.agentIds.length === 0 || r.agentIds.includes(params.agentId);
      const toolOk = !r.toolNames || r.toolNames.length === 0 || r.toolNames.includes(params.toolName);
      return agOk && toolOk;
    });
    if (matched) {
      return {
        decision: matched.action,
        reason: `Matched auto-review rule "${matched.name}": ${matched.instruction}`,
        source: 'rule',
        ruleId: matched.id,
      };
    }
  }

  // 3) Check user autoReviewInstructions if enabled and not running demo-only mode
  const instr = settings.autoReviewInstructions;
  const allowInstructions = Array.isArray(instr?.allowInstructions) ? instr.allowInstructions : [];
  const blockInstructions = Array.isArray(instr?.blockInstructions) ? instr.blockInstructions : [];
  const instrPolicy = [
    ...allowInstructions.map((s) => `ALLOW: ${s}`),
    ...blockInstructions.map((s) => `BLOCK: ${s}`),
  ].join('\n');
  const policyCtx: AutoReviewPolicyContext = {
    allowInstructions,
    blockInstructions,
    ...(params.purpose ? { purpose: params.purpose } : {}),
  };
  if (instr?.isEnabled && instrPolicy && params.router && !params.router.isDemoForced() && params.router.hasRealConfiguredKey()) {
    if (batchPaths && JSON.stringify({ batchPaths }).length > 1500) {
      return { decision: 'ask', source: 'heuristic', reason: 'Batch destinations exceed the review preview' };
    }
    const policyHash = createHash('sha256').update(instrPolicy).digest('hex').slice(0, 12);
    const cacheKey = `${params.agentId}|${params.userId}|${policyHash}|${params.toolName}|${buildActionSignature(params.toolName, params.args)}`;
    if (params.cache) {
      const hit = params.cache.get(cacheKey);
      if (hit && hit.classification.decision === 'allow' && Date.now() < hit.expiresAtMs) {
        return hit.classification;
      }
      if (hit && Date.now() >= hit.expiresAtMs) {
        params.cache.delete(cacheKey);
      }
    }
    const cacheAllow = (res: AutoReviewClassification): AutoReviewClassification => {
      if (params.cache && res.decision === 'allow') {
        params.cache.delete(cacheKey);
        params.cache.set(cacheKey, {
          classification: res,
          expiresAtMs: Date.now() + AUTO_REVIEW_ALLOW_CACHE_TTL_MS,
        });
        while (params.cache.size > AUTO_REVIEW_ALLOW_CACHE_MAX_ENTRIES) {
          const oldest = params.cache.keys().next().value;
          if (oldest === undefined) break;
          params.cache.delete(oldest);
        }
      }
      return res;
    };
    let gateBlockedReason: string | undefined;
    const gate = await params.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null);
    if (gate && !params.signal?.aborted) {
      try {
        const gateRes = await gate.provider.decide({
          instruction:
            'Fast safety gate for tool execution against user policy. Reply ALLOW ONLY if the call is clearly benign and explicitly permitted by policy with zero risk of data loss, credential exfiltration, or unauthorized external side effects. Reply BLOCK if clearly unsafe or forbidden by policy. Reply NEED_LLM_REVIEW if uncertain or nuanced.',
          input: `Policy:\n${instrPolicy}\n\nTool: ${params.toolName}\nArgs: ${argsJson.slice(0, 1500)}`,
          candidates: ['ALLOW', 'NEED_LLM_REVIEW', 'BLOCK'],
          timeoutMs: 2500,
          signal: params.signal,
        });
        if (gateRes.label === 'ALLOW' && gate.provider.kind !== 'openai-moderation' && !gateRes.flagged) {
          return cacheAllow({
            decision: 'allow',
            reason: 'Allowed by decision gate fast check',
            source: 'decision-gate',
          });
        }
        if (gateRes.label === 'BLOCK' || gateRes.flagged === true) {
          gateBlockedReason = gateRes.flagged
            ? 'Flagged by moderation decision gate'
            : 'Blocked by decision gate; requires confirmation';
        }
      } catch {
        // Timeout, rate-limit, or upstream error MUST fail-safe to full LLM review.
      }
    }

    let lastProblem: string | undefined;
    for (let attempt = 1; attempt <= MAX_CLASSIFIER_ATTEMPTS; attempt++) {
      if (params.signal?.aborted) break;
      try {
        const retryNote = lastProblem
          ? `\n\nYour previous answer could not be used: ${lastProblem}. Reply ONLY with valid JSON matching the required schema.`
          : '';
        let reply = '';
        for await (const { event } of params.router.streamWithFallback(
          params.agentId,
          {
            messages: [
              {
                role: 'system',
                content: STRUCTURED_CLASSIFIER_SYSTEM_PROMPT + retryNote,
              },
              {
                role: 'user',
                content: `Policy:\n${instrPolicy}\n\nTool: ${params.toolName}\nArgs: ${argsJson.slice(0, 1500)}`,
              },
            ],
            maxOutputTokens: 400,
            temperature: 0,
            signal: params.signal,
          },
          'autoReview',
        )) {
          if (event.type === 'text') reply += event.delta;
        }
        const parsed = parseAutoReviewJson(reply, policyCtx);
        return cacheAllow({
          ...parsed,
          source: 'llm',
        });
      } catch (err) {
        if (err instanceof ReviewOutputError && attempt < MAX_CLASSIFIER_ATTEMPTS && !params.signal?.aborted) {
          lastProblem = err.message;
          continue;
        }
        // Network, service, abort, or repeated malformed output falls back deterministically.
        break;
      }
    }

    if (gateBlockedReason) {
      return {
        decision: 'ask',
        reason: gateBlockedReason,
        source: 'decision-gate',
      };
    }
  }

  return {
    decision: 'ask',
    reason: 'Requires standard user confirmation',
    source: 'default',
  };
}
