import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { resolveAllowedCorsOrigin } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { ActiveAgentCall, PendingVoiceSession } from '../voice-call-types.js';
import type { NormalizedVoicePreference } from '../voice-synthesis.js';

export type MainThreadNotice = {
  agentId: string;
  userId: string;
  kind: 'approval-needed' | 'task-completed' | 'task-failed';
  summary: string;
  subagentId?: string;
  origin?: 'voice' | 'main';
};

export class VoiceSockets {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly activeCallsByDevice = new Map<string, { callId: string; agentId: string; startedAt: number; ws: WebSocket }>();

  constructor(
    private readonly pending: Map<string, PendingVoiceSession>,
    private readonly activeCallsByAgent: Map<string, ActiveAgentCall>,
  ) {}

  get activeSessionCount(): number {
    return this.activeCallsByDevice.size;
  }

  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onConnected: (ws: WebSocket, session: PendingVoiceSession, deviceKey: string, protocol: string) => void,
  ): void {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (originHeader && !resolveAllowedCorsOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const protoHeader = req.headers['sec-websocket-protocol'] ?? '';
    const protocols = protoHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const secretProto = protocols.find((p) => p.startsWith('xai-client-secret.'));
    if (!secretProto) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const secret = secretProto.slice('xai-client-secret.'.length);
    const session = this.pending.get(secret);
    if (!session || session.expiresAtMs <= Date.now()) {
      this.pending.delete(secret);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.pending.delete(secret);

    const deviceKey = session.deviceId ?? session.userId;
    const existingCall = this.activeCallsByDevice.get(deviceKey);
    if (existingCall) {
      this.activeCallsByDevice.delete(deviceKey);
      try {
        existingCall.ws.close(1012, 'replaced by reconnect');
      } catch {
        // ignore
      }
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      onConnected(ws, session, deviceKey, secretProto);
    });
  }

  register(ws: WebSocket, session: PendingVoiceSession, deviceKey: string): ActiveAgentCall {
    const callId = session.callId || `vcall-${uuid().slice(0, 12)}`;
    const startedAt = Date.now();
    const activeCall: ActiveAgentCall = {
      callId,
      agentId: session.agentId,
      userId: session.userId,
      startedAt,
      ws,
      voice: session.voice,
      onTransferred: (nextId) => {
        activeCall.sidecar = undefined;
        session.agentId = nextId;
      },
    };
    this.activeCallsByDevice.set(deviceKey, { callId, agentId: session.agentId, startedAt, ws });
    this.activeCallsByAgent.set(session.agentId, activeCall);
    return activeCall;
  }

  unregister(deviceKey: string, agentId: string, callId: string): void {
    // A delayed close must not unregister a newer call on the same device or agent.
    const cur = this.activeCallsByDevice.get(deviceKey);
    if (cur?.callId === callId) this.activeCallsByDevice.delete(deviceKey);
    const ag = this.activeCallsByAgent.get(agentId);
    if (ag?.callId === callId) this.activeCallsByAgent.delete(agentId);
  }

  transfer(params: {
    callId: string;
    fromAgentId: string;
    toAgentId: string;
    targetName: string;
    handoffGreeting: string;
  }): void {
    const { targetName, handoffGreeting } = params;
    const active = this.activeCallsByAgent.get(params.fromAgentId);
    if (active && active.callId === params.callId) {
      this.activeCallsByAgent.delete(params.fromAgentId);
      active.agentId = params.toAgentId;
      active.onTransferred?.(params.toAgentId);
      this.activeCallsByAgent.set(params.toAgentId, active);
      for (const dev of this.activeCallsByDevice.values()) {
        if (dev.callId === params.callId) dev.agentId = params.toAgentId;
      }
      if (active.ws.readyState === active.ws.OPEN) {
        try {
          active.ws.send(
            JSON.stringify({
              event_id: uuid(),
              type: 'voice.transferred',
              callId: params.callId,
              fromAgentId: params.fromAgentId,
              toAgentId: params.toAgentId,
              toAgentName: targetName,
              handoffGreeting,
            }),
          );
        } catch {
          // ignore closed socket
        }
      }
    }
  }

  updateActiveSessionVoice(agentId: string, voice: NormalizedVoicePreference): boolean {
    const active = this.activeCallsByAgent.get(agentId);
    if (!active || active.ws.readyState !== active.ws.OPEN) {
      return false;
    }
    active.voice = voice;
    try {
      active.ws.send(
        JSON.stringify({
          event_id: uuid(),
          type: 'session.updated',
          session: {
            id: active.callId,
            callId: active.callId,
            voice: voice.voiceId,
            speed: voice.speed,
            ...(voice.language ? { language: voice.language } : {}),
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  notifyMainThreadEvent(notice: MainThreadNotice): void {
    const active = this.activeCallsByAgent.get(notice.agentId);
    if (!active || active.userId !== notice.userId || active.ws.readyState !== active.ws.OPEN) {
      return;
    }
    active.onMainThreadNotice?.({
      kind: notice.kind,
      summary: notice.summary,
      ...(notice.subagentId ? { subagentId: notice.subagentId } : {}),
      ...(notice.origin ? { origin: notice.origin } : {}),
    });
  }

  closeAll(): void {
    this.pending.clear();
    for (const c of this.activeCallsByDevice.values()) {
      c.ws.close(1001, 'server shutting down');
    }
    this.activeCallsByDevice.clear();
    this.activeCallsByAgent.clear();
    this.wss.close();
  }
}

// Give the session a chance to drain playback. Without a handler, end the socket immediately.
export function requestVoiceHangup(
  active: ActiveAgentCall,
  agentId: string,
  reason?: string,
  farewell?: string,
): void {
  if (active.onEndRequested) {
    active.onEndRequested({ reason, farewell });
    return;
  }
  if (active.ws.readyState !== active.ws.OPEN) return;
  try {
    active.ws.send(
      JSON.stringify({
        event_id: uuid(),
        type: 'voice.ended',
        callId: active.callId,
        agentId,
        endedBy: 'agent',
        ...(reason ? { reason } : {}),
        waitForPlayback: false,
      }),
    );
  } catch {
    // ignore closed socket
  }
  try {
    active.ws.close?.(1000, reason ? `Ended by assistant: ${reason}`.slice(0, 120) : 'Ended by assistant');
  } catch {
    // ignore close error
  }
}
