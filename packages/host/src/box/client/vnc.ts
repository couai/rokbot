import { newToken } from '../../util/ids.js';
import type { BoxdEndpoint, ScreenSeatMode, VncViewerRecord } from './types.js';

const VNC_TICKET_TTL_MS = 30 * 60 * 1000; // Fixed 30m absolute expiry (no infinite sliding extension)
const VNC_TICKET_REUSE_MIN_TTL_MS = 15 * 60 * 1000;
const MAX_VNC_TICKETS = 1024;
export const MAX_VNC_VIEWERS = 512;
export const VNC_VIEWER_TTL_MS = 12 * 60 * 60 * 1000; // Safety TTL for orphaned viewer entries

interface VncTicketEntry {
  agentId: string;
  slot: 'desktop' | 'fork';
  token: string;
  deviceId?: string;
  userId?: string;
  boxId?: string;
  expiresAtMs: number;
}

export function buildVncUrl(ticket: string, slot: 'desktop' | 'fork' = 'desktop', vncToken?: string): string {
  const wsPath =
    slot === 'fork' && vncToken
      ? `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}&token=${encodeURIComponent(vncToken)}`
      : `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}`;
  return `/vnc/${slot}/vnc.html?path=${encodeURIComponent(wsPath)}&autoconnect=true&resize=scale`;
}

export function resolveVncOriginForEndpoint(def: BoxdEndpoint | null, slot: 'desktop' | 'fork'): string | null {
  if (!def) return null;
  if (slot === 'desktop') {
    const explicitDesktop = def.desktopVncBaseUrl ?? '';
    if (explicitDesktop) return explicitDesktop.replace(/\/+$/, '');
    if (!def.vncBaseUrl) return null;
    try {
      const u = new URL(def.vncBaseUrl);
      // Reverse-proxied / single-port gateway paths (/vnc/fork -> /vnc/desktop) must keep their proxy port intact.
      if (/\/vnc\/fork\/?$/i.test(u.pathname)) {
        u.pathname = u.pathname.replace(/\/vnc\/fork\/?$/i, '/vnc/desktop');
        return u.toString().replace(/\/+$/, '');
      }
      if (/\/vnc\/desktop\/?$/i.test(u.pathname)) {
        return u.toString().replace(/\/+$/, '');
      }
      if (u.port === '6081') {
        u.port = '6080';
      } else if (u.port === '16081') {
        u.port = '16080';
      } else if (u.port === '6080' || u.port === '16080' || u.port === '80' || u.port === '443') {
        // Already a desktop VNC or standard web port; do not decrement.
      } else if (u.port && /^\d*081$/.test(u.port)) {
        const p = Number(u.port);
        if (Number.isFinite(p) && p > 1) {
          u.port = String(p - 1);
        }
      }
      return u.toString().replace(/\/+$/, '');
    } catch {
      return def.vncBaseUrl
        .replace(/\/vnc\/fork(\/|$)/i, '/vnc/desktop$1')
        .replace(/:6081(\/|$)/, ':6080$1')
        .replace(/:16081(\/|$)/, ':16080$1');
    }
  }
  return def.vncBaseUrl ? def.vncBaseUrl.replace(/\/+$/, '') : null;
}

export class VncSessions {
  private readonly vncTickets = new Map<string, VncTicketEntry>();
  private readonly vncViewers = new Map<string, VncViewerRecord>();
  private readonly screenSeats = new Map<string, ScreenSeatMode>();

  private pruneExpiredVncTickets(now = Date.now()): void {
    for (const [k, entry] of this.vncTickets) {
      if (entry.expiresAtMs <= now) {
        this.vncTickets.delete(k);
      }
    }
  }

  issueVncTicket(
    agentId: string,
    slot: 'desktop' | 'fork' = 'desktop',
    vncToken = '1',
    binding?: { deviceId?: string; userId?: string; boxId?: string },
  ): string {
    const now = Date.now();
    this.pruneExpiredVncTickets(now);
    const deviceId = binding?.deviceId || undefined;
    const userId = binding?.userId || undefined;
    const boxId = binding?.boxId || undefined;

    for (const [existingTicket, entry] of this.vncTickets) {
      if (
        entry.agentId === agentId &&
        entry.slot === slot &&
        entry.token === vncToken &&
        entry.deviceId === deviceId &&
        entry.userId === userId &&
        entry.boxId === boxId &&
        entry.expiresAtMs - now > VNC_TICKET_REUSE_MIN_TTL_MS
      ) {
        this.vncTickets.delete(existingTicket);
        this.vncTickets.set(existingTicket, entry);
        return existingTicket;
      }
    }

    while (this.vncTickets.size >= MAX_VNC_TICKETS) {
      const oldestKey = this.vncTickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.vncTickets.delete(oldestKey);
    }

    const ticket = newToken();
    this.vncTickets.set(ticket, {
      agentId,
      slot,
      token: vncToken,
      ...(deviceId ? { deviceId } : {}),
      ...(userId ? { userId } : {}),
      ...(boxId ? { boxId } : {}),
      expiresAtMs: now + VNC_TICKET_TTL_MS,
    });
    return ticket;
  }

  validateVncTicket(
    ticket: string | null | undefined,
  ): { agentId: string; slot: 'desktop' | 'fork'; token: string; userId?: string; deviceId?: string; boxId?: string } | null {
    if (!ticket) return null;
    const now = Date.now();
    this.pruneExpiredVncTickets(now);
    const entry = this.vncTickets.get(ticket);
    if (!entry) return null;
    if (entry.expiresAtMs <= now) {
      this.vncTickets.delete(ticket);
      return null;
    }
    this.vncTickets.delete(ticket);
    this.vncTickets.set(ticket, entry);
    return {
      agentId: entry.agentId,
      slot: entry.slot,
      token: entry.token,
      ...(entry.userId ? { userId: entry.userId } : {}),
      ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
      ...(entry.boxId ? { boxId: entry.boxId } : {}),
    };
  }

  revokeTicketsForDevice(deviceId: string): number {
    let removed = 0;
    for (const [k, v] of this.vncTickets) {
      if (v.deviceId === deviceId) {
        this.vncTickets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  revokeTicketsForUser(userId: string): number {
    let removed = 0;
    for (const [k, v] of this.vncTickets) {
      if (v.userId === userId) {
        this.vncTickets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  private pruneExpiredVncViewers(now = Date.now()): void {
    for (const [id, rec] of this.vncViewers) {
      if (now - rec.connectedAtMs >= VNC_VIEWER_TTL_MS) {
        this.vncViewers.delete(id);
      }
    }
  }

  registerVncViewer(rec: VncViewerRecord): void {
    const now = Date.now();
    this.pruneExpiredVncViewers(now);
    this.vncViewers.delete(rec.id);
    while (this.vncViewers.size >= MAX_VNC_VIEWERS) {
      const oldestKey = this.vncViewers.keys().next().value;
      if (oldestKey === undefined) break;
      this.vncViewers.delete(oldestKey);
    }
    this.vncViewers.set(rec.id, rec);
  }

  unregisterVncViewer(id: string): void {
    this.vncViewers.delete(id);
  }

  listVncViewers(): VncViewerRecord[] {
    this.pruneExpiredVncViewers();
    return [...this.vncViewers.values()];
  }

  cleanupAgent(agentId: string): void {
    for (const [ticket, entry] of this.vncTickets) {
      if (entry.agentId === agentId) {
        this.vncTickets.delete(ticket);
      }
    }
    for (const [id, rec] of this.vncViewers) {
      if (rec.agentId === agentId) {
        this.vncViewers.delete(id);
      }
    }
    this.screenSeats.delete(agentId);
  }

  getScreenSeat(agentId: string): ScreenSeatMode {
    return this.screenSeats.get(agentId) ?? 'agent';
  }

  setScreenSeat(agentId: string, seat: ScreenSeatMode): ScreenSeatMode {
    this.screenSeats.set(agentId, seat);
    return seat;
  }
}
