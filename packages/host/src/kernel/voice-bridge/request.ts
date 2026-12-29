import type { AgentRecord, HostDatabase } from '../../storage/db.js';
import type { ChatHistory } from '../chat-history.js';
import { formatLocalTimestamp } from '../prompt-assembler.js';
import { isLoopbackBaseUrl } from '../providers/canonical-json.js';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import type { ModelRouter } from '../router.js';
import {
  buildVoiceOrchestrationTools,
  capVoiceReasoningEffort,
  normalizeVoiceSidecarMessages,
  type VoiceCallTurnInput,
  type VoiceSidecarState,
} from '../voice-tools.js';
import type { PreparedVoiceVision } from './vision.js';

export interface VoiceTurnInput {
  agentId: string;
  userId: string;
  userText: string;
  onTextDelta: (delta: string) => void;
  signal?: AbortSignal;
  priorCallTurns?: VoiceCallTurnInput[];
  live?: { responseId: string; session: VoiceSidecarState; caller: VoiceCallTurnInput };
}

export function resolveVoiceRoute(router: ModelRouter, agentId: string) {
  const voiceRouteInfo = router.resolveVoiceCallRoute(agentId);
  const activeCandidate = router.resolveCandidates(agentId, 'voiceCall')[0];
  const voiceVisionSupported = activeCandidate?.supportsVision === true;
  const isExplicitVoiceEffort = Boolean(
    voiceRouteInfo.hasDedicatedRoute &&
      voiceRouteInfo.route?.effort &&
      voiceRouteInfo.route.effort !== 'default' &&
      voiceRouteInfo.route.effort !== 'auto',
  );
  const isLoopbackVoiceProvider = isLoopbackBaseUrl(activeCandidate?.providerConfig?.baseUrl ?? '');
  const voiceEffort = capVoiceReasoningEffort(
    activeCandidate?.effort,
    activeCandidate?.efforts,
    isExplicitVoiceEffort,
    { preserveDefaultEffort: isLoopbackVoiceProvider },
  );
  return { voiceRouteInfo, voiceVisionSupported, voiceEffort };
}

export interface PreparedVoiceTurn extends VoiceTurnInput {
  agent: AgentRecord;
  route: ReturnType<typeof resolveVoiceRoute>;
  vision: PreparedVoiceVision;
  messages: ChatMessage[];
  voiceOrchestrationTools: ToolSpec[];
}

export function buildVoiceRequest(
  deps: { db: HostDatabase; history: ChatHistory },
  agent: AgentRecord,
  turn: VoiceTurnInput,
  route: ReturnType<typeof resolveVoiceRoute>,
  vision: PreparedVoiceVision,
  readStatusBlock: () => string,
): PreparedVoiceTurn {
  const { agentId, userId, userText, live, priorCallTurns } = turn;
  const { voiceVisionSupported } = route;
  const { visionBlock, visionImages } = vision;
  live?.session.prepare(priorCallTurns ?? []);
  let pendingVoiceRuntimeDelta: string | null = null;
  const rawMessages = deps.history.buildChatHistory(agentId, agent, {
    role: 'parent',
    userId,
    voiceCallMode: true,
    scenario: 'voiceCall',
    includeUserTimestamps: true,
    pinSystemBaseline: true,
    voiceSession: live?.session,
    onVoiceRuntime: (delta) => { pendingVoiceRuntimeDelta = delta; },
  });
  const voiceStatusBlock = readStatusBlock();

  const voiceUserTz = deps.db.getHostSettings(userId).userTimeZone || 'Asia/Shanghai';
  const voicePrompt = [
    ...(pendingVoiceRuntimeDelta ? [pendingVoiceRuntimeDelta] : []),
    '[Voice call — live voice]',
    voiceStatusBlock,
    ...(visionBlock ? [visionBlock] : []),
    `Current local time: ${formatLocalTimestamp(Date.now(), voiceUserTz)} (${voiceUserTz})`,
    `Caller just said: ${userText}`,
  ].join('\n');

  if (live) live.session.remember(live.caller, voicePrompt, voiceVisionSupported ? visionImages : undefined);
  const messages = normalizeVoiceSidecarMessages({
    rawMessages,
    priorCallTurns,
    session: live?.session,
    voicePrompt,
    visionImages,
    modelSupportsVision: voiceVisionSupported,
  });

  const includeTransfer = deps.db
    .listAgentRecordsForUser(userId, 'member')
    .some((a) => !a.isGroup && a.id !== agentId);
  const voiceOrchestrationTools = buildVoiceOrchestrationTools({ includeTransfer });
  return { ...turn, agent, route, vision, messages, voiceOrchestrationTools };
}
