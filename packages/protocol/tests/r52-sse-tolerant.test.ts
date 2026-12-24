import { describe, expect, it } from 'vitest';
import {
  AgentSummarySchema,
  HostSettingsSchema,
  parseHostSseEnvelope,
  parseTolerantAgentSummary,
} from '../src/schemas/index.js';

describe('r52 tolerant AgentSummary and SSE envelope parsing', () => {
  it('accepts official and custom avatarStyle values without failing validation', () => {
    const agent = AgentSummarySchema.parse({
      id: 'strata-manage',
      name: 'strata manage',
      avatarStyle: 'official',
      isRunning: true,
      lastMessagePreview: '好，开始发 v0.2.71',
      lastMessageAt: '2026-12-22T15:44:00.000Z',
    });
    expect(agent.id).toBe('strata-manage');
    expect(agent.avatarStyle).toBe('official');
    expect(agent.isRunning).toBe(true);
    expect(agent.lastMessageAt).toBe(Date.parse('2026-12-22T15:44:00.000Z'));

    const settings = HostSettingsSchema.parse({ defaultBotAvatarStyle: 'official' });
    expect(settings.defaultBotAvatarStyle).toBe('official');
  });

  it('tolerates legacy Host null booleans, null counts, ISO dates, variant pendingAction and pushMessageContent', () => {
    const parsed = parseTolerantAgentSummary({
      id: 'a-legacy',
      name: 'Legacy Bot',
      isActive: null,
      isRunning: true,
      isComposingMessage: null,
      hasUnread: null,
      unreadCount: null,
      lastMessageAt: '2026-12-22T15:44:12Z',
      lastViewedAt: null,
      lastActivityAt: '2026-12-22T15:44:15Z',
      pendingAction: {
        kind: 'approval_request',
        since: '2026-12-22T15:44:00Z',
      },
      pushMessageContent: {
        v: 2,
        kind: 'unexpected',
      },
      activeProgress: 'running step 2',
      memberIds: ['u1', 123, null, 'u2'],
      isMain: null,
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.isActive).toBe(false);
    expect(parsed!.isRunning).toBe(true);
    expect(parsed!.isComposingMessage).toBe(false);
    expect(parsed!.unreadCount).toBe(0);
    expect(parsed!.pendingAction).toEqual({
      kind: 'approval',
      since: Date.parse('2026-12-22T15:44:00Z'),
      entryId: null,
    });
    expect(parsed!.pushMessageContent).toBeNull();
    expect(parsed!.memberIds).toEqual(['u1', 'u2']);
    expect(parsed!.isMain).toBeUndefined();
  });

  it('parses agents and agent-upserted SSE envelopes with activeAgentId: null and fallback event channel', () => {
    const envAgents = parseHostSseEnvelope({
      channel: 'agents',
      payload: {
        activeAgentId: null,
        agents: [
          { id: 'ok-1', name: 'Strata Manage', avatarStyle: 'official', isRunning: true },
          { id: '', name: 'Corrupt' },
          { id: 'ok-2', name: 'ikun', lastMessageAt: '2026-12-22T15:40:00Z' },
        ],
      },
    });
    expect(envAgents).not.toBeNull();
    expect(envAgents!.channel).toBe('agents');
    if (envAgents!.channel === 'agents') {
      expect(envAgents!.payload.agents.map((a) => a.id)).toEqual(['ok-1', 'ok-2']);
      expect(envAgents!.payload.activeAgentId).toBeUndefined();
    }

    const envUpserted = parseHostSseEnvelope(
      {
        activeAgentId: null,
        agent: {
          id: 'ok-1',
          name: 'Strata Manage',
          avatarStyle: 'official',
          isRunning: true,
          lastMessagePreview: '正在发新版…',
        },
      },
      'agent-upserted',
    );
    expect(envUpserted).not.toBeNull();
    expect(envUpserted!.channel).toBe('agent-upserted');
    if (envUpserted!.channel === 'agent-upserted') {
      expect(envUpserted!.payload.agent.id).toBe('ok-1');
      expect(envUpserted!.payload.agent.isRunning).toBe(true);
      expect(envUpserted!.payload.activeAgentId).toBeUndefined();
    }
  });
});
