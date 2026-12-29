import { newToken } from '../../util/ids.js';
import type { BoxdEndpoint, ScreenSeatMode, VncViewerRecord } from './types.js';

const VNC_TICKET_TTL_MS = 30 * 60 * 1000; // Fixed 30m absolute expiry (no infinite sliding extension)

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
      if (u.port === '6081') {
        u.port = '6080';
      } else if (u.port === '16081') {
        u.port = '16080';
      } else if (u.port) {
        const p = Number(u.port);
        if (Number.isFinite(p) && p > 1) {
          u.port = String(p - 1);
        }
      }
      return u.toString().replace(/\/+$/, '');
    } catch {
      return def.vncBaseUrl.replace(/:6081(\/|$)/, ':6080$1').replace(/:16081(\/|$)/, ':16080$1');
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
    this.pruneExpiredVncTickets();
    const ticket = newToken();
    this.vncTickets.set(ticket, {
      agentId,
      slot,
      token: vncToken,
      ...(binding?.deviceId ? { deviceId: binding.deviceId } : {}),
      ...(binding?.userId ? { userId: binding.userId } : {}),
      ...(binding?.boxId ? { boxId: binding.boxId } : {}),
      expiresAtMs: Date.now() + VNC_TICKET_TTL_MS,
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

  registerVncViewer(rec: VncViewerRecord): void {
    this.vncViewers.set(rec.id, rec);
  }

  unregisterVncViewer(id: string): void {
    this.vncViewers.delete(id);
  }

  listVncViewers(): VncViewerRecord[] {
    return [...this.vncViewers.values()];
  }

  getScreenSeat(agentId: string): ScreenSeatMode {
    return this.screenSeats.get(agentId) ?? 'agent';
  }

  setScreenSeat(agentId: string, seat: ScreenSeatMode): ScreenSeatMode {
    this.screenSeats.set(agentId, seat);
    return seat;
  }
}
