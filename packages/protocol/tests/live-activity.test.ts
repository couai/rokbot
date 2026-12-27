import { describe, expect, it } from 'vitest';
import {
  APNS_LIVE_ACTIVITY_MAX_BYTES,
  LiveActivitySnapshotSchema,
  buildLiveActivityDeepLink,
  buildRunLiveActivitySnapshot,
  formatLiveActivityShortText,
} from '../src/schemas/live-activity.js';

describe('live-activity protocol contract', () => {
  it('truncates shortText to compact capsule budget', () => {
    expect(formatLiveActivityShortText('  3/5  ')).toBe('3/5');
    expect(formatLiveActivityShortText('待审批')).toBe('待审批');
    expect(formatLiveActivityShortText('正在执行一个超级长的命令名称')).toHaveLength(7);
  });

  it('builds a valid run snapshot with progress ratio and fits under 4KB', () => {
    const snap = buildRunLiveActivitySnapshot({
      agentId: 'atlas',
      agentName: 'Atlas',
      avatarShape: 'hexagon',
      avatarColor: '#059669',
      summary: '执行命令: pnpm test',
      phase: 'tool_running',
      done: 3,
      total: 5,
      runningWorkers: 2,
      isRunning: true,
      startedAtMs: 1700000000000,
      updatedAtMs: 1700000010000,
    });

    const parsed = LiveActivitySnapshotSchema.parse(snap);
    expect(parsed.activityId).toBe('run:atlas');
    expect(parsed.phase).toBe('subagents');
    expect(parsed.shortText).toBe('3/5');
    expect(parsed.progress).toEqual({ done: 3, total: 5, percent: 60 });
    expect(parsed.deepLink).toBe(buildLiveActivityDeepLink('atlas'));
    expect(Buffer.byteLength(JSON.stringify(parsed), 'utf8')).toBeLessThan(APNS_LIVE_ACTIVITY_MAX_BYTES);
  });

  it('marks completed runs with dismissal grace window', () => {
    const snap = buildRunLiveActivitySnapshot({
      agentId: 'nova',
      agentName: 'Nova',
      isRunning: false,
      done: 5,
      total: 5,
      startedAtMs: 1000,
      updatedAtMs: 5000,
    });
    expect(snap.phase).toBe('done');
    expect(snap.shortText).toBe('已完成');
    expect(snap.dismissAfterSec).toBe(60);
  });
});
