import { describe, expect, it } from 'vitest';
import { NotificationDecider } from '../src/main/notifications.js';

describe('Proactive incoming-call notification handling (Desktop)', () => {
  it('suppresses generic NotificationDecider output for incoming-call events while keeping normal replies', () => {
    const decider = new NotificationDecider();
    const callDecisions = decider.evaluateHostEvent('notifications', {
      id: 'inc-notif-1',
      payload: {
        id: 'inc-notif-1',
        type: 'incoming-call',
        action: 'ringing',
        callId: 'inc-1',
        agentId: 'nova',
        title: 'Nova',
        body: 'Urgent check-in',
        createdAtMs: Date.now(),
      },
    });
    expect(callDecisions).toEqual([]);

    const replyDecisions = decider.evaluateHostEvent('notifications', {
      id: 'reply-notif-1',
      payload: {
        id: 'reply-notif-1',
        type: 'reply',
        agentId: 'nova',
        title: 'Nova',
        body: 'Task finished',
        createdAtMs: Date.now(),
      },
    });
    expect(replyDecisions).toHaveLength(1);
    expect(replyDecisions[0]?.title).toBe('Nova');
  });
});
