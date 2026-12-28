import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanupItems: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanupItems.length > 0) {
    const item = cleanupItems.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-peer-hint-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  cleanupItems.push({ server, dir });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const login = server.auth.login(
    { deviceName: 'Test', platform: 'desktop', clientDeviceId: 'peer-hint-1', username: 'admin', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: login.token });
  return { server, admin, client };
}

function buildHistory(server: HostServer, agentId: string, userId: string) {
  const agent = server.db.getAgentRecord(agentId)!;
  return (
    server.kernel as unknown as {
      buildChatHistory: (
        id: string,
        speaker: typeof agent,
        opts: Record<string, unknown>,
      ) => Array<{ role: string; content: string }>;
    }
  ).buildChatHistory(agentId, agent, { role: 'parent', userId, pinSystemBaseline: true });
}

describe('incoming peer message carries an explicit reply hint', () => {
  it('tells the receiving bot to answer the peer via message_agent (not just its own chat)', async () => {
    const { server, admin, client } = await startHost();
    const a = (await client.createAgent({ name: 'Peer Sender' })).agent;
    const b = (await client.createAgent({ name: 'Peer Receiver' })).agent;

    const res = server.kernel.sendAgentMessage({
      fromAgentId: a.id,
      toAgentId: b.id,
      userId: admin.id,
      message: 'Need today leads breakdown',
      dispatchTurn: false,
    });
    expect(res.ok).toBe(true);

    const history = buildHistory(server, b.id, admin.id);
    const inbound = history
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .find((c) => c.includes('Need today leads breakdown')) ?? '';
    expect(inbound).toContain('Peer Sender');
    expect(inbound).toContain('message_agent');
    expect(inbound).toMatch(/reply|answer/i);
  });

  it('does not add the 1:1 reply hint inside a group room (seeded directly on the room transcript)', async () => {
    const { server, admin, client } = await startHost();
    const a = (await client.createAgent({ name: 'Group Sender' })).agent;
    const b = (await client.createAgent({ name: 'Group Receiver' })).agent;
    const grp = (await client.createGroup({ name: 'Peer Room', memberAgentIds: [a.id, b.id] })).agent;

    // Seed the peer message directly onto the group transcript so the assertion below cannot pass vacuously.
    server.db.appendTranscriptEntry(grp.id, {
      kind: 'message',
      id: `msg-${Date.now()}`,
      role: 'assistant',
      content: 'Group ping',
      fromAgent: { id: a.id, name: a.name, kind: 'agent' },
      isStreaming: false,
      timestampMs: Date.now(),
    });

    const groupHistory = buildHistory(server, grp.id, admin.id);
    const all = groupHistory.map((m) => m.content).join('\n');
    expect(all).toContain('Group ping');
    expect(all).not.toContain('Peer-bot message:');
  });

  it('omits the reply target argument when the sender has no name/id (no empty toAgentId="")', async () => {
    const { server, admin, client } = await startHost();
    const b = (await client.createAgent({ name: 'Solo Receiver' })).agent;

    server.db.appendTranscriptEntry(b.id, {
      kind: 'message',
      id: `msg-${Date.now()}`,
      role: 'assistant',
      content: 'anonymous ping',
      fromAgent: {},
      isStreaming: false,
      timestampMs: Date.now(),
    });

    const history = buildHistory(server, b.id, admin.id);
    const inbound = history.map((m) => m.content).find((c) => c.includes('anonymous ping')) ?? '';
    expect(inbound).toContain('[Message from peer agent]:');
    expect(inbound).not.toContain('toAgentId=""');
    expect(inbound).not.toContain('toAgentName=""');
  });
});
