import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxManager } from '../src/box/client.js';
import { HostDatabase } from '../src/storage/db.js';

describe('Box VNC ticket lifetime and binding', () => {
  let db: HostDatabase;
  let boxes: BoxManager;

  beforeEach(() => {
    db = new HostDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'box-vnc-')));
    boxes = new BoxManager(db, { boxMode: 'host', hostVncUrl: 'https://host.example.test' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(db.dataDir, { recursive: true, force: true });
  });

  it('expires exactly 30 minutes after issue even after a successful validation', () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const binding = { deviceId: 'phone', userId: 'alice', boxId: 'box-a' };
    const ticket = boxes.issueVncTicket('bot-a', 'fork', '11', binding);
    const deadline = start + 30 * 60_000;
    clock.mockReturnValue(deadline - 1);
    expect(boxes.validateVncTicket(ticket)).toEqual({ ...binding, agentId: 'bot-a', slot: 'fork', token: '11' });
    clock.mockReturnValue(deadline);
    expect(boxes.validateVncTicket(ticket)).toBeNull();
  });

  it('isolates tickets across managers and revokes only the specified device or user', () => {
    const issue = (userId: string, deviceId: string) =>
      boxes.issueVncTicket('main', 'desktop', '1', { userId, deviceId });
    const phone = issue('alice', 'phone');
    const laptop = issue('alice', 'laptop');
    const tablet = issue('bob', 'tablet');
    expect(new BoxManager(db).validateVncTicket(phone)).toBeNull();
    expect(boxes.revokeTicketsForDevice('phone')).toBe(1);
    expect(boxes.validateVncTicket(phone)).toBeNull();
    expect(boxes.validateVncTicket(laptop)).toMatchObject({ deviceId: 'laptop' });
    expect(boxes.revokeTicketsForUser('alice')).toBe(1);
    expect(boxes.validateVncTicket(laptop)).toBeNull();
    expect(boxes.validateVncTicket(tablet)).toMatchObject({ userId: 'bob' });
  });

  it('never redirects a ticket for a deleted box to the host desktop', () => {
    boxes.addRegisteredBox({
      id: 'remote-a', kind: 'remote', url: 'https://box.example.test', desktopVncUrl: 'https://viewer.example.test',
    });
    const ticket = boxes.issueVncTicket('main', 'desktop', '1', { boxId: 'remote-a' });
    const binding = boxes.validateVncTicket(ticket)!;
    expect(boxes.getVncTargetForTicket(binding)).toMatchObject({ boxId: 'remote-a', origin: 'https://viewer.example.test' });
    boxes.removeRegisteredBox('remote-a');
    expect(boxes.getRemoteVncOrigin('desktop')).toBe('https://host.example.test');
    expect(boxes.getVncTargetForTicket(binding)).toMatchObject({ boxId: 'remote-a', origin: null, isHost: false });
  });
});
