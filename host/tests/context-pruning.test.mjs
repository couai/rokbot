import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMITTED_PAGE_STATE_NOTE,
  OMITTED_TOOL_RESULT_MARKER,
  pruneHistoricalToolResults,
} from '../runtime/context-pruning.mjs';
import { createModelSession } from '../runtime/model-session.mjs';

function makeLargeToolConversation(count, { charLen = 10_000, tailOnly = false } = {}) {
  const messages = [];
  if (tailOnly) {
    messages.push({ role: 'user', content: 'start' });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'running tools' }] });
    for (let i = 0; i < count; i++) {
      messages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: `call_${i}`,
          toolName: 'Shell',
          result: `HEAD_${i}_` + 'x'.repeat(charLen) + `_TAIL_${i}`,
        }],
      });
    }
    return messages;
  }

  for (let i = 0; i < count; i++) {
    messages.push({ role: 'user', content: `ask ${i}` });
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `call_${i}`, toolName: 'Shell', args: { cmd: `echo ${i}` } }],
    });
    const payload = `HEAD_${i}_` + 'x'.repeat(charLen) + `_TAIL_${i}`;
    if (i % 2 === 0) {
      messages.push({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: `call_${i}`, toolName: 'Shell', result: payload }],
      });
    } else {
      messages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: `call_${i}`,
          toolName: 'Read',
          result: undefined,
          experimental_content: [{ type: 'text', text: payload }],
        }],
      });
    }
    if (i < count - 1) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: `done ${i}` }] });
    }
  }
  return messages;
}

function countToolResults(messages) {
  let kept = 0;
  let omitted = 0;
  for (const m of messages) {
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p.type !== 'tool-result') continue;
      if (typeof p.result === 'string') {
        if (p.result.includes(OMITTED_TOOL_RESULT_MARKER)) omitted++;
        else kept++;
      } else if (Array.isArray(p.experimental_content)) {
        for (const e of p.experimental_content) {
          if (e.type === 'text') {
            if (e.text.includes(OMITTED_TOOL_RESULT_MARKER)) omitted++;
            else kept++;
          }
        }
      }
    }
  }
  return { kept, omitted };
}

test('pruneHistoricalToolResults uses step-function batches for KV-cache stability and never mutates input', () => {
  for (let n = 1; n <= 8; n++) {
    const msgs = makeLargeToolConversation(n);
    const pruned = pruneHistoricalToolResults(msgs);
    assert.equal(pruned, msgs, `n=${n} should not evict`);
    assert.deepEqual(countToolResults(pruned), { kept: n, omitted: 0 });
  }

  const orig9 = makeLargeToolConversation(9);
  const snapshot = structuredClone(orig9);
  const pruned9 = pruneHistoricalToolResults(orig9);
  assert.deepEqual(orig9, snapshot, 'input must not be mutated');
  assert.deepEqual(countToolResults(pruned9), { kept: 5, omitted: 4 });

  // Evicted entries keep head and tail previews with omission marker.
  const firstEvicted = pruned9[2].content[0].result;
  assert.ok(firstEvicted.startsWith('HEAD_0_'));
  assert.ok(firstEvicted.includes(OMITTED_TOOL_RESULT_MARKER));
  assert.ok(firstEvicted.endsWith('_TAIL_0'));

  const pruned10 = pruneHistoricalToolResults(makeLargeToolConversation(10));
  const pruned11 = pruneHistoricalToolResults(makeLargeToolConversation(11));
  assert.deepEqual(countToolResults(pruned10), { kept: 6, omitted: 4 });
  assert.deepEqual(countToolResults(pruned11), { kept: 7, omitted: 4 });
  assert.deepEqual(
    pruned10.slice(0, pruned9.length),
    pruned9,
    'prefix must stay identical from 9 to 10 results to preserve KV cache',
  );
  assert.deepEqual(
    pruned11.slice(0, pruned9.length),
    pruned9,
    'prefix must stay identical from 9 to 11 results to preserve KV cache',
  );

  const pruned13 = pruneHistoricalToolResults(makeLargeToolConversation(13));
  assert.deepEqual(countToolResults(pruned13), { kept: 5, omitted: 8 });
});

test('pruneHistoricalToolResults never prunes current-turn tool results, small results, or when disabled', () => {
  const tail = makeLargeToolConversation(10, { tailOnly: true });
  assert.deepEqual(countToolResults(pruneHistoricalToolResults(tail)), { kept: 10, omitted: 0 });

  const small = makeLargeToolConversation(12, { charLen: 500 });
  assert.equal(pruneHistoricalToolResults(small), small);
  assert.deepEqual(countToolResults(small), { kept: 12, omitted: 0 });

  const large = makeLargeToolConversation(9);
  assert.equal(pruneHistoricalToolResults(large, { enabled: false }), large);

  const prevEnv = process.env.ROKBOT_TOOL_RESULT_PRUNE;
  process.env.ROKBOT_TOOL_RESULT_PRUNE = '0';
  try {
    assert.equal(pruneHistoricalToolResults(large), large);
  } finally {
    if (prevEnv === undefined) delete process.env.ROKBOT_TOOL_RESULT_PRUNE;
    else process.env.ROKBOT_TOOL_RESULT_PRUNE = prevEnv;
  }
});

function sseForFormat(apiFormat) {
  if (apiFormat === 'anthropic') {
    const events = [
      { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  if (apiFormat === 'openai-responses') {
    const events = [
      { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: 'ok' },
      { type: 'response.completed', response: { id: 'r1', model: 'm', output: [{ id: 'msg_1', type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 1 } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  const events = [
    { id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('createModelSession prunes oversized historical tool results across all 3 API formats', async () => {
  const messages = makeLargeToolConversation(9);
  for (const apiFormat of ['openai', 'openai-responses', 'anthropic']) {
    let capturedBody;
    const session = createModelSession({
      apiFormat,
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'test-key',
      model: 'test-model',
      fetchImpl: async (_url, options) => {
        capturedBody = JSON.parse(options.body);
        return sseForFormat(apiFormat);
      },
    });
    const res = session.getExecutor(messages).stream({}, 'inv-prune', []);
    for await (const _ of res.fullStream) { /* drain */ }
    await res.response;

    const serialized = JSON.stringify(capturedBody);
    const matches = serialized.match(/\[Earlier tool output omitted/g) || [];
    assert.equal(matches.length, 4, `${apiFormat} should omit 4 oversized historical tool outputs`);
  }
});

test('pruneHistoricalToolResults preserves error results and prunes superseding page-state snapshots', () => {
  const largeErrorBody = 'ERR_TRACE_' + 'e'.repeat(10_000);
  const withErrors = [];
  for (let i = 0; i < 10; i++) {
    withErrors.push({ role: 'user', content: `step ${i}` });
    withErrors.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `err_${i}`, toolName: 'Shell', args: {} }],
    });
    withErrors.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `err_${i}`,
        toolName: 'Shell',
        isError: i % 3 === 0,
        result: i % 3 === 1 ? JSON.stringify({ error: largeErrorBody }) : largeErrorBody,
      }],
    });
    withErrors.push({ role: 'assistant', content: [{ type: 'text', text: `ack ${i}` }] });
  }
  withErrors.push({ role: 'user', content: 'next' });
  const prunedErrors = pruneHistoricalToolResults(withErrors);
  for (const m of prunedErrors) {
    if (m.role !== 'tool') continue;
    const part = m.content[0];
    const isErr = part.isError || (typeof part.result === 'string' && part.result.startsWith('{'));
    if (isErr) {
      assert.ok(!part.result.includes(OMITTED_TOOL_RESULT_MARKER), 'error tool results must never be pruned');
    }
  }

  // Superseding page-state snapshots (browser_snapshot / computer_observe) >= 1,000 chars:
  // keeps latest 3, prunes older ones in batches of 2 with OMITTED_PAGE_STATE_NOTE.
  const pageMessages = [];
  for (let i = 0; i < 7; i++) {
    pageMessages.push({ role: 'user', content: `browse ${i}` });
    pageMessages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `snap_${i}`, toolName: i % 2 === 0 ? 'browser_snapshot' : 'computer_observe', args: {} }],
    });
    pageMessages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `snap_${i}`,
        toolName: i % 2 === 0 ? 'browser_snapshot' : 'computer_observe',
        isError: i === 0, // i=0 error snapshot must stay intact
        result: `SNAPSHOT_${i}_` + 's'.repeat(1_500),
      }],
    });
    pageMessages.push({ role: 'assistant', content: [{ type: 'text', text: `viewed ${i}` }] });
  }
  pageMessages.push({ role: 'user', content: 'summarize' });

  const prunedSnapshots = pruneHistoricalToolResults(pageMessages);
  const toolResults = prunedSnapshots.filter(m => m.role === 'tool').map(m => m.content[0]);
  assert.ok(toolResults[0].result.startsWith('SNAPSHOT_0_'), 'error page-state snapshot is preserved');
  assert.equal(toolResults[1].result, OMITTED_PAGE_STATE_NOTE);
  assert.equal(toolResults[2].result, OMITTED_PAGE_STATE_NOTE);
  assert.ok(toolResults[3].result.startsWith('SNAPSHOT_3_'));
  assert.ok(toolResults[4].result.startsWith('SNAPSHOT_4_'));
  assert.ok(toolResults[5].result.startsWith('SNAPSHOT_5_'));
  assert.ok(toolResults[6].result.startsWith('SNAPSHOT_6_'));

  // CUA accessibility-tree snapshots (prefixed by native-mcp provider) are pruned as page states too.
  const cuaMessages = [];
  for (let i = 0; i < 6; i++) {
    cuaMessages.push({ role: 'user', content: `cua ${i}` });
    cuaMessages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `cua_${i}`, toolName: 'local_mac_abc123-cua_get_window_state', args: {} }],
    });
    cuaMessages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `cua_${i}`,
        toolName: 'local_mac_abc123-cua_get_window_state',
        result: `CUA_TREE_${i}_` + 't'.repeat(1_500),
      }],
    });
    cuaMessages.push({ role: 'assistant', content: [{ type: 'text', text: `cua ack ${i}` }] });
  }
  cuaMessages.push({ role: 'user', content: 'next cua step' });

  const prunedCua = pruneHistoricalToolResults(cuaMessages);
  const cuaResults = prunedCua.filter(m => m.role === 'tool').map(m => m.content[0].result);
  assert.equal(cuaResults[0], OMITTED_PAGE_STATE_NOTE);
  assert.equal(cuaResults[1], OMITTED_PAGE_STATE_NOTE);
  assert.ok(cuaResults[2].startsWith('CUA_TREE_2_'));
  assert.ok(cuaResults[5].startsWith('CUA_TREE_5_'));
});
