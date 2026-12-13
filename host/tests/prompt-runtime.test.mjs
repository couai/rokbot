import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installLocalPromptPolicy, VOICE_CALL_DIRECTIVE } from '../runtime/prompt-runtime.mjs';
import { promptId } from '../server/prompt-settings.mjs';

test('enabled voice calls tell parent prompts that a voice-call turn answers in plain text', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'prompt-runtime-'));
  const previous = globalThis.__rokbotPromptPolicy;
  await writeFile(join(directory, 'voice.json'), JSON.stringify({ enabled: true, tts: { apiKey: 'fixture' } }));
  const runtime = await installLocalPromptPolicy(directory, null, {
    pollMs: 60_000, memoryMounts: false, taskProgressGuide: false,
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete globalThis.__rokbotPromptPolicy;
    else globalThis.__rokbotPromptPolicy = previous;
    await rm(directory, { recursive: true, force: true });
  });

  const render = globalThis.__rokbotPromptPolicy.snapshot();
  assert.equal(render('parent', 'Original parent prompt'), `Original parent prompt\n\n${VOICE_CALL_DIRECTIVE}`);
  assert.match(VOICE_CALL_DIRECTIVE, /user's active voice call request/);
  assert.match(VOICE_CALL_DIRECTIVE, /plain text and do not also put it in SendToUser/);
  assert.equal(render('automation', 'Original automation prompt'), 'Original automation prompt');

  // A snapshot keeps the switch it started with; the next one follows voice.json.
  await writeFile(join(directory, 'voice.json'), JSON.stringify({ enabled: false }));
  await runtime.refresh();
  assert.match(render('parent', 'Original parent prompt'), /Voice calls are enabled/);
  assert.equal(globalThis.__rokbotPromptPolicy.snapshot()('parent', 'Original parent prompt'), 'Original parent prompt');

  // An unreadable file never blocks prompt settings and leaves the directive off.
  await writeFile(join(directory, 'voice.json'), '{');
  await runtime.refresh();
  assert.equal(globalThis.__rokbotPromptPolicy.snapshot()('parent', 'Original parent prompt'), 'Original parent prompt');
});

test('the voice directive follows memory/task directives and keeps custom parent prompts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'prompt-runtime-'));
  const previous = globalThis.__rokbotPromptPolicy;
  await writeFile(join(directory, 'voice.json'), JSON.stringify({ enabled: true }));
  const runtime = await installLocalPromptPolicy(directory, {}, {
    pollMs: 60_000, memoryRoot: '/data/runtime/host-data', memoryMounts: true, taskProgressGuide: true,
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete globalThis.__rokbotPromptPolicy;
    else globalThis.__rokbotPromptPolicy = previous;
    await rm(directory, { recursive: true, force: true });
  });

  const original = 'Original parent prompt';
  const id = promptId('parent', original);
  await writeFile(join(directory, 'prompt-settings.json'), JSON.stringify({
    version: 1,
    entries: { [id]: { revisions: [{ number: 1, content: 'Custom parent prompt' }] } },
  }));
  await runtime.refresh();
  const parent = globalThis.__rokbotPromptPolicy.snapshot()('parent', original);
  assert.match(parent, /^Custom parent prompt\n\nMemory access is configured for this turn:[^\n]+\n\nTask progress & proactive collaboration:[^\n]+\n\n## RokBot app UI & settings links[\s\S]+\n\nVoice calls are enabled\./);
  assert.ok(parent.endsWith(VOICE_CALL_DIRECTIVE));
});
