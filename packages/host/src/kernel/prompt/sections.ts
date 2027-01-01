import { createHash } from 'node:crypto';
import type { ChatMessage } from '../providers/types.js';
import type { AssembledPrompt, RuntimeContextSection } from './types.js';

/** The bot profile is the first private section after the shared catalog.
 * Find the actual section in the pinned text: a runtime catalog delta can
 * change its offset in the fresh assembly without replacing the baseline. */
export function systemPromptMessage(assembled: AssembledPrompt, content = assembled.prompt): ChatMessage {
  const profile = assembled.sections.find(s => s.key === 'profile');
  const end = profile ? content.indexOf('\n\n' + profile.content) : -1;
  return { role: 'system', content, ...(end > 0 ? { cachePrefixLength: end } : {}) };
}

export const RUNTIME_CONTEXT_SECTION_KEYS = new Set([
  'remote_box',
  'timezone',
  'memory',
  'automations',
  'tasks',
  'skills',
  'agent_directory',
  'deferred_tools',
  'active_plan',
  'active_goal',
  'working_state',
  'external_memory',
  'synced_attachments',
]);

export function hashPromptSections(sections: ReadonlyArray<{ key: string; content: string }>): string {
  const hash = createHash('sha256');
  for (const s of sections) {
    hash.update(s.key);
    hash.update('\x00');
    hash.update(s.content);
    hash.update('\x01');
  }
  return hash.digest('hex').slice(0, 24);
}

export function formatRuntimeContextDeltaReminder(
  prevSections: ReadonlyArray<RuntimeContextSection>,
  nextSections: ReadonlyArray<RuntimeContextSection>,
): string | null {
  const prevByKey = new Map(prevSections.map((s) => [s.key, s.content]));
  const nextByKey = new Map(nextSections.map((s) => [s.key, s.content]));
  const changed: string[] = [];
  for (const sec of nextSections) {
    if (prevByKey.get(sec.key) !== sec.content) {
      changed.push(sec.content);
    }
  }
  const removedKeys: string[] = [];
  for (const sec of prevSections) {
    if (!nextByKey.has(sec.key)) {
      removedKeys.push(sec.key);
    }
  }
  if (changed.length === 0 && removedKeys.length === 0) return null;
  if (removedKeys.length > 0) {
    changed.push(
      `[Removed runtime context section(s): ${removedKeys.join(', ')}. Earlier entries for those sections no longer apply.]`,
    );
  }
  return [
    '<system-reminder>',
    'The following runtime context has been updated and supersedes earlier versions in the system prompt or prior reminders:',
    '',
    changed.join('\n\n'),
    '</system-reminder>',
  ].join('\n');
}
