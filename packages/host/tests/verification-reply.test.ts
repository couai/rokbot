import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { startMockLlmServer } from '../benchmarks/mock-llm-server.js';
import { createHostServer } from '../src/server/app.js';

it.each([
  { streamingReplies: true, distinctRetry: false },
  { streamingReplies: false, distinctRetry: false },
  { streamingReplies: true, distinctRetry: true },
])('delivers a verification retry once when streaming=$streamingReplies and distinct=$distinctRetry', async ({
  streamingReplies, distinctRetry,
}) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-verify-'));
  const workspace = path.join(dataDir, 'workspace');
  const mock = await startMockLlmServer();
  const host = createHostServer({
    dataDir, port: 0, forceDemoLlm: false, boxMode: 'host', hostBoxWorkspaceDir: workspace,
  });
  try {
    const userId = host.auth.setupFirstRun({ password: 'test-password' }).id;
    host.db.saveModelConfig({
      providers: [{ id: 'mock', name: 'Local', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'test' }],
      profiles: [{ id: 'profile', name: 'Local', providerId: 'mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'profile' },
    });
    host.db.setHostSettings(userId, 'admin', { localToolPermission: 'always', streamingReplies });
    host.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_write_file: 'allow' } });
    await host.start(false);
    const completion = 'Saved the production configuration.';
    const detail = 'No verification command was configured.';
    const supplement = 'Also confirm the environment name.';
    const requests: string[] = [];
    mock.setScript((body, index) => {
      requests.push(JSON.stringify(body.messages));
      if (!index) return { toolCalls: [{
        id: 'write', name: 'box_write_file', arguments: { path: 'config.json', content: '{"env":"production"}' },
      }] };
      const text = index === 2 && distinctRetry ? detail : completion;
      return { chunks: [text.slice(0, 5), text.slice(5)] };
    });

    // Interject during the actual edit, before the next model request.
    const send = (clientNonce: string, prompt: string) =>
      host.kernel.sendPrompt({ agentId: 'main', userId, clientNonce, prompt });
    const execute = host.kernel.tools.execute.bind(host.kernel.tools);
    vi.spyOn(host.kernel.tools, 'execute').mockImplementationOnce((...args) => {
      host.kernel.steerActiveTurn('main', supplement);
      return execute(...args);
    });
    const events = vi.spyOn(host.bus, 'publish');
    send('edit', 'Create config.json for production.');
    await host.kernel.drainAgent('main');
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain(supplement);
    expect(requests[2]).toContain('Verification check');
    const entries = host.db.getTranscriptTail('main').entries;
    const replies = entries.filter((e) => e.kind === 'send-message').map((e) => e.message?.content);
    expect(replies).toEqual(distinctRetry ? [completion, detail] : [completion]);

    // Deleting an already published duplicate would still flash an extra bubble.
    const bubbles = events.mock.calls.filter(([channel, payload]) => {
      const event = payload as { type?: string; entry?: { kind?: string } };
      return channel === 'transcript' && event.type === 'appended' && event.entry?.kind === 'send-message';
    });
    expect(bubbles).toHaveLength(replies.length);
  } finally {
    vi.restoreAllMocks();
    await host.stop();
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
