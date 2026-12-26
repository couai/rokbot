/**
 * Trimmed port of `@anysphere/agent` `loop-detection/single-message-loop-detector.js`
 * and `loop-detection/agent-loop-detector.js` (from `7891cb0`) with `f998b54` deltas
 * (`noProgress`, `transientRetryKinds`, `isExemptToolResult`, `skippedRetryBudget`).
 *
 * Strips OpenTelemetry histograms/counters, Statsig shims, ConnectError/proto wrappers,
 * and Cursor logger contexts while keeping exact detection constants and algorithms.
 */

import { createHash } from 'node:crypto';
import type { DecisionProvider } from '../providers/decision.js';
import type { ChatMessage } from '../providers/types.js';

export const SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_REPETITIONS = 2;
export const SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_REPETITIONS_IN_CODE_FENCE = 3;
export const SINGLE_MESSAGE_LOOP_DETECTOR_MAX_LINE_LENGTH = 10_000;
export const SINGLE_LINE_LOOP_MIN_REPETITIONS = 3;
export const SINGLE_LINE_LOOP_MIN_REPETITIONS_IN_CODE_FENCE = 4;
export const SINGLE_LINE_LOOP_MIN_P_TIMES_K = 100;
export const SINGLE_LINE_LOOP_MIN_P_TIMES_K_IN_CODE_FENCE = 200;
export const SINGLE_LINE_LOOP_MAX_P = 256;
export const SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_P_TIMES_K = 3;
export const SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_P_TIMES_K_IN_CODE_FENCE = 4;
export const MULTI_LINE_LOOP_MIN_TOTAL_CHARS = 50;
export const MULTI_LINE_LOOP_MIN_TOTAL_CHARS_IN_CODE_FENCE = 100;
export const SINGLE_MESSAGE_LOOP_DETECTOR_MAX_CHECK_TIME_MS = 500;

const BINARY_LIKE_MULTI_LINE_MIN_REPETITIONS = 16;
const BINARY_LIKE_MULTI_LINE_MIN_P_TIMES_K = 16;
const BINARY_LIKE_MULTI_LINE_MIN_TOTAL_CHARS = 384;
const BINARY_LIKE_SINGLE_LINE_MIN_P_TIMES_K = 256;
const INITIAL_CURRENT_LINE_UNITS_CAPACITY = 256;
const LOOP_TOOL_RESULT_TEXT_MAX_CHARS = 4096;
const LOOP_EVIDENCE_FINGERPRINT_DOMAIN = 'rokbot-agent-loop-evidence-v1';

const BOX_DRAWING_CHARS = new Set([
  '\u2500', '\u2501', '\u2550', '-', '_',
  '\u2502', '\u2503', '\u2551', '|',
  '\u250C', '\u2510', '\u2514', '\u2518',
  '\u2554', '\u2557', '\u255A', '\u255D',
  '\u250F', '\u2513', '\u2517', '\u251B',
  '\u2553', '\u2556', '\u2559', '\u255C',
  '\u251C', '\u2524', '\u252C', '\u2534', '\u253C',
  '\u255F', '\u2562', '\u2564', '\u2567', '\u256B',
  '\u2560', '\u2563', '\u2566', '\u2569', '\u256C',
  '\u255E', '\u2561', '\u2565', '\u2568', '\u256A',
  '+',
]);

export type LoopChannel = 'response' | 'reasoning';

export type SingleMessageLoopKind =
  | 'single_message_single_line'
  | 'single_message_multi_line'
  | 'single_message_reasoning_single_line'
  | 'single_message_reasoning_multi_line';

export type MultiMessageLoopKind =
  | 'multi_message'
  | 'multi_message_only_toolcall_args'
  | 'multi_message_ignoring_toolcall_args'
  | 'multi_message_outbound_flood';

export interface SingleMessageLoopInfo {
  loopKind: SingleMessageLoopKind;
  pattern: string;
  repetitions: number;
  period?: number;
  evidenceFingerprint: string;
}

export interface LoopMessageToolCall {
  toolName: string;
  args: unknown;
}

export interface LoopMessage {
  role: 'user' | 'assistant';
  text: string;
  toolCalls?: LoopMessageToolCall[];
  toolResultTexts?: string[];
  transientRetryKinds?: string[];
  toolResultWaited?: boolean;
}

export interface AgentMessageLoopResult {
  loopDetected: boolean;
  loopKind?: MultiMessageLoopKind;
  patternLength?: number;
  patternKeys?: string[];
  isReoccurrence?: boolean;
  evidenceFingerprint?: string;
  noProgress?: boolean;
}

const SINGLE_MESSAGE_LOOP_KIND_BY_CHANNEL: Record<
  LoopChannel,
  { single_line: SingleMessageLoopKind; multi_line: SingleMessageLoopKind }
> = {
  response: {
    single_line: 'single_message_single_line',
    multi_line: 'single_message_multi_line',
  },
  reasoning: {
    single_line: 'single_message_reasoning_single_line',
    multi_line: 'single_message_reasoning_multi_line',
  },
};

function isBoxBorder(boxChars: number, nonWhitespace: number): boolean {
  return nonWhitespace > 0 && boxChars / nonWhitespace >= 0.8;
}

function isCountedLine(line: string): boolean {
  if (line.trim().length === 0) return false;
  let boxChars = 0;
  let nonWhitespace = 0;
  for (const ch of line) {
    if (ch !== ' ' && ch !== '\t') nonWhitespace += 1;
    if (BOX_DRAWING_CHARS.has(ch)) boxChars += 1;
  }
  return !isBoxBorder(boxChars, nonWhitespace);
}

function isBinaryLikeLine(line: string): boolean {
  let hasBit = false;
  for (const ch of line) {
    if (ch === '0' || ch === '1') {
      hasBit = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '_' || ch === ':' || ch === '|' || ch === '.' || ch === '-') {
      continue;
    }
    return false;
  }
  return hasBit;
}

export interface SingleMessageLoopDetectorOptions {
  channel?: LoopChannel;
  bufferedSingleLineScan?: boolean;
  maxCheckTimeMs?: number;
  quotableText?: { holdsCopies: (pattern: string[], repetitions: number) => boolean };
}

export class SingleMessageLoopDetector {
  private readonly channel: LoopChannel;
  private readonly maxCheckTimeMs: number;
  private readonly maxLineLength = SINGLE_MESSAGE_LOOP_DETECTOR_MAX_LINE_LENGTH;
  private readonly multiLineMinReps = SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_REPETITIONS;
  private readonly multiLineMinRepsInFence = SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_REPETITIONS_IN_CODE_FENCE;
  private readonly maxLineQueueSize = 50 * SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_REPETITIONS;
  private readonly singleLineMinReps = SINGLE_LINE_LOOP_MIN_REPETITIONS;
  private readonly singleLineMinRepsInFence = SINGLE_LINE_LOOP_MIN_REPETITIONS_IN_CODE_FENCE;
  private readonly singleLineMaxPLimit = SINGLE_LINE_LOOP_MAX_P;
  private readonly quotableText: { holdsCopies: (pattern: string[], repetitions: number) => boolean };

  private currentLine = '';
  private currentLineBoxChars = 0;
  private currentLineNonWhitespace = 0;
  private currentLineBinaryHasBit = false;
  private currentLineBinaryInvalid = false;
  private currentLineUnits: Uint16Array | null;
  private periodMatchRunLengths: Int32Array | number[];
  private multiLinePeriodMatchRunLengths: number[];
  private lineBuffer: Array<string | undefined>;
  private insideCodeFence = false;
  private startIdx = 0;
  private lineCount = 0;
  private detectedMultiLinePattern: string[] | null = null;
  private detectedSingleLineLoop: { start: number; period: number; repetitions: number; root: string } | null = null;
  private didTimeout = false;

  constructor(options: SingleMessageLoopDetectorOptions = {}) {
    this.channel = options.channel ?? 'response';
    const configuredMax = options.maxCheckTimeMs ?? SINGLE_MESSAGE_LOOP_DETECTOR_MAX_CHECK_TIME_MS;
    this.maxCheckTimeMs = configuredMax > 0 ? configuredMax : Number.POSITIVE_INFINITY;
    this.quotableText = options.quotableText ?? { holdsCopies: () => false };
    this.lineBuffer = new Array<string | undefined>(this.maxLineQueueSize);
    if (options.bufferedSingleLineScan === true) {
      this.currentLineUnits = new Uint16Array(INITIAL_CURRENT_LINE_UNITS_CAPACITY);
      this.periodMatchRunLengths = new Int32Array(this.singleLineMaxPLimit + 1);
    } else {
      this.currentLineUnits = null;
      this.periodMatchRunLengths = new Array<number>(this.singleLineMaxPLimit + 1).fill(0);
    }
    this.multiLinePeriodMatchRunLengths = new Array<number>(this.maxLineQueueSize + 1).fill(0);
  }

  loopDetected(): boolean {
    return this.detectedSingleLineLoop !== null || this.detectedMultiLinePattern !== null;
  }

  timedOut(): boolean {
    return this.didTimeout;
  }

  push(chunk: string): boolean {
    if (this.loopDetected() || this.didTimeout) {
      return this.loopDetected();
    }
    const deadlineMs = performance.now() + this.maxCheckTimeMs;
    for (const ch of chunk) {
      if (ch === '\n') {
        this.updateCodeFenceStateOnLineEnd(this.currentLine);
        if (isCountedLine(this.currentLine)) {
          this.addLineToQueue(this.currentLine);
          const detected = this.checkForMultiLineLoop(deadlineMs);
          if (this.didTimeout) return false;
          if (detected !== null) {
            this.detectedMultiLinePattern = detected;
            return true;
          }
        }
        this.clearCurrentLine();
        this.periodMatchRunLengths.fill(0);
      } else {
        if (this.currentLine.length >= this.maxLineLength) continue;
        this.appendToCurrentLine(ch);
        if (!this.isCurrentLineBoxBorder() && !/\s/.test(ch)) {
          const pos = this.currentLine.length - 1;
          const maxP = Math.min(this.singleLineMaxPLimit, pos);
          const minReps = this.insideCodeFence ? this.singleLineMinRepsInFence : this.singleLineMinReps;
          let minPTimesK = this.insideCodeFence
            ? SINGLE_LINE_LOOP_MIN_P_TIMES_K_IN_CODE_FENCE
            : SINGLE_LINE_LOOP_MIN_P_TIMES_K;
          if (this.currentLineBinaryHasBit && !this.currentLineBinaryInvalid) {
            minPTimesK = Math.max(minPTimesK, BINARY_LIKE_SINGLE_LINE_MIN_P_TIMES_K);
          }
          const units = this.currentLineUnits;
          if (units === null) {
            const arr = this.periodMatchRunLengths as number[];
            for (let p = 1; p <= maxP; p++) {
              if ((p & 31) === 0 && performance.now() >= deadlineMs) {
                this.didTimeout = true;
                return false;
              }
              if (this.currentLine[pos] === this.currentLine[pos - p]) {
                const matched = (arr[p] ?? 0) + 1;
                arr[p] = matched;
                const repetitions = Math.floor(matched / p) + 1;
                if (repetitions >= minReps && p * repetitions >= minPTimesK) {
                  this.recordSingleLineLoop(p, repetitions);
                  return true;
                }
              } else {
                arr[p] = 0;
              }
            }
          } else {
            if (maxP >= 32 && performance.now() >= deadlineMs) {
              this.didTimeout = true;
              return false;
            }
            const arr = this.periodMatchRunLengths as Int32Array;
            const unit = units[pos];
            for (let p = 1; p <= maxP; p++) {
              if (unit === units[pos - p]) {
                const matched = (arr[p] ?? 0) + 1;
                arr[p] = matched;
                const repetitions = Math.floor(matched / p) + 1;
                if (repetitions >= minReps && p * repetitions >= minPTimesK) {
                  this.recordSingleLineLoop(p, repetitions);
                  return true;
                }
              } else {
                arr[p] = 0;
              }
            }
          }
        }
      }
    }
    return false;
  }

  getSingleLineLoopInfo(): { pattern: string; repetitions: number; period: number } | null {
    if (!this.detectedSingleLineLoop) return null;
    return {
      pattern: this.detectedSingleLineLoop.root,
      repetitions: this.detectedSingleLineLoop.repetitions,
      period: this.detectedSingleLineLoop.period,
    };
  }

  getMultiLineLoopInfo(): { pattern: string; repetitions: number } | null {
    if (!this.detectedMultiLinePattern) return null;
    return {
      pattern: this.detectedMultiLinePattern.join('\n'),
      repetitions: this.insideCodeFence ? this.multiLineMinRepsInFence : this.multiLineMinReps,
    };
  }

  check(): SingleMessageLoopInfo | null {
    const single = this.getSingleLineLoopInfo();
    const multi = this.getMultiLineLoopInfo();
    const info = single ?? multi;
    if (!info) return null;
    const loopKind = SINGLE_MESSAGE_LOOP_KIND_BY_CHANNEL[this.channel][single ? 'single_line' : 'multi_line'];
    return {
      loopKind,
      pattern: info.pattern,
      repetitions: info.repetitions,
      period: single?.period,
      evidenceFingerprint: fingerprintAgentLoopEvidence(loopKind, [info.pattern]),
    };
  }

  reset(): void {
    this.clearCurrentLine();
    this.insideCodeFence = false;
    this.didTimeout = false;
    this.lineCount = 0;
    this.startIdx = 0;
    this.detectedMultiLinePattern = null;
    this.detectedSingleLineLoop = null;
    this.periodMatchRunLengths.fill(0);
    this.multiLinePeriodMatchRunLengths.fill(0);
  }

  private appendToCurrentLine(ch: string): void {
    this.currentLine += ch;
    if (this.currentLineUnits !== null) {
      const end = this.currentLine.length;
      let buffer = this.currentLineUnits;
      if (end > buffer.length) {
        buffer = new Uint16Array(Math.max(end, buffer.length * 2));
        buffer.set(this.currentLineUnits);
        this.currentLineUnits = buffer;
      }
      const start = end - ch.length;
      for (let i = 0; i < ch.length; i++) {
        buffer[start + i] = ch.charCodeAt(i);
      }
    }
    if (ch !== ' ' && ch !== '\t') this.currentLineNonWhitespace += 1;
    if (BOX_DRAWING_CHARS.has(ch)) this.currentLineBoxChars += 1;
    if (this.currentLineBinaryInvalid) return;
    if (ch === '0' || ch === '1') {
      this.currentLineBinaryHasBit = true;
      return;
    }
    if (ch === ' ' || ch === '\t' || ch === '_' || ch === ':' || ch === '|' || ch === '.' || ch === '-') {
      return;
    }
    this.currentLineBinaryInvalid = true;
  }

  private clearCurrentLine(): void {
    this.currentLine = '';
    this.currentLineBoxChars = 0;
    this.currentLineNonWhitespace = 0;
    this.currentLineBinaryHasBit = false;
    this.currentLineBinaryInvalid = false;
  }

  private isCurrentLineBoxBorder(): boolean {
    return isBoxBorder(this.currentLineBoxChars, this.currentLineNonWhitespace);
  }

  private recordSingleLineLoop(period: number, repetitions: number): void {
    const root = this.currentLine.slice(this.currentLine.length - period, this.currentLine.length);
    this.detectedSingleLineLoop = {
      start: this.currentLine.length - period,
      period,
      repetitions,
      root,
    };
  }

  private addLineToQueue(line: string): void {
    const insertIdx = (this.startIdx + this.lineCount) % this.maxLineQueueSize;
    this.lineBuffer[insertIdx] = line;
    if (this.lineCount < this.maxLineQueueSize) {
      this.lineCount += 1;
    } else {
      this.startIdx = (this.startIdx + 1) % this.maxLineQueueSize;
    }
  }

  private getLineAt(logicalIndex: number): string {
    const physicalIndex = (this.startIdx + logicalIndex) % this.maxLineQueueSize;
    return this.lineBuffer[physicalIndex] ?? '';
  }

  private isBinaryLikeMultiLineRoot(period: number): boolean {
    const startOfRoot = this.lineCount - period;
    for (let j = startOfRoot; j < this.lineCount; j++) {
      if (!isBinaryLikeLine(this.getLineAt(j))) return false;
    }
    return true;
  }

  private checkForMultiLineLoop(deadlineMs: number): string[] | null {
    const currentLine = this.getLineAt(this.lineCount - 1);
    const maxPeriod = Math.min(this.lineCount - 1, this.maxLineQueueSize - 1);
    for (let p = 1; p <= maxPeriod; p++) {
      if ((p & 7) === 0 && performance.now() >= deadlineMs) {
        this.didTimeout = true;
        return null;
      }
      const priorLine = this.getLineAt(this.lineCount - 1 - p);
      if (currentLine === priorLine) {
        const matched = (this.multiLinePeriodMatchRunLengths[p] ?? 0) + 1;
        this.multiLinePeriodMatchRunLengths[p] = matched;
        const repetitions = Math.floor(matched / p) + 1;
        const pTimesK = p * repetitions;
        let minReps = this.insideCodeFence ? this.multiLineMinRepsInFence : this.multiLineMinReps;
        let minPTimesK = this.insideCodeFence
          ? SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_P_TIMES_K_IN_CODE_FENCE
          : SINGLE_MESSAGE_MULTI_LINE_LOOP_MIN_P_TIMES_K;
        let minTotalChars = this.insideCodeFence
          ? MULTI_LINE_LOOP_MIN_TOTAL_CHARS_IN_CODE_FENCE
          : MULTI_LINE_LOOP_MIN_TOTAL_CHARS;
        if (this.isBinaryLikeMultiLineRoot(p)) {
          minReps = Math.max(minReps, BINARY_LIKE_MULTI_LINE_MIN_REPETITIONS);
          minPTimesK = Math.max(minPTimesK, BINARY_LIKE_MULTI_LINE_MIN_P_TIMES_K);
          minTotalChars = Math.max(minTotalChars, BINARY_LIKE_MULTI_LINE_MIN_TOTAL_CHARS);
        }
        if (repetitions >= minReps && pTimesK >= minPTimesK) {
          const pattern: string[] = [];
          const startOfRoot = this.lineCount - p;
          for (let j = startOfRoot; j < this.lineCount; j++) {
            pattern.push(this.getLineAt(j));
          }
          const rootChars = pattern.reduce((sum, line) => sum + line.length, 0);
          if (rootChars * repetitions < minTotalChars) continue;
          if (this.quotableText.holdsCopies(pattern, repetitions)) continue;
          return pattern;
        }
      } else {
        this.multiLinePeriodMatchRunLengths[p] = 0;
      }
    }
    return null;
  }

  private updateCodeFenceStateOnLineEnd(line: string): void {
    if (line.length === 0) return;
    const matches = line.match(/```+(?!`)/g);
    if (!matches || matches.length === 0) return;
    if (matches.length % 2 === 1) {
      this.insideCodeFence = !this.insideCodeFence;
    }
  }
}

export function fingerprintAgentLoopEvidence(loopKind: string, evidenceParts: string[]): string {
  const hash = createHash('sha256');
  hash.update(`${LOOP_EVIDENCE_FINGERPRINT_DOMAIN}:${loopKind}:`);
  for (const part of evidenceParts) {
    hash.update(`${Buffer.byteLength(part, 'utf8')}:`);
    hash.update(part, 'utf8');
  }
  return hash.digest('hex');
}

export function smallestRotation(keys: string[]): string[] {
  let best = keys;
  for (let start = 1; start < keys.length; start++) {
    const rotation = [...keys.slice(start), ...keys.slice(0, start)];
    const differs = rotation.findIndex((key, index) => key !== best[index]);
    if (differs !== -1 && (rotation[differs] ?? '') < (best[differs] ?? '')) {
      best = rotation;
    }
  }
  return best;
}

export function stripThinkingTags(text: string): string {
  let startIndex = text.indexOf('<think>');
  let current = text;
  while (startIndex !== -1) {
    const endIndex = current.indexOf('</think>', startIndex);
    if (endIndex === -1) break;
    current = current.slice(0, startIndex) + current.slice(endIndex + '</think>'.length);
    startIndex = current.indexOf('<think>', startIndex);
  }
  return current;
}

export function extractToolResultTextForLoopDetection(
  result: unknown,
  maxChars: number = LOOP_TOOL_RESULT_TEXT_MAX_CHARS,
): string {
  if (typeof result === 'string') return result.slice(0, maxChars);
  if (result === null || result === undefined) return '';
  if (typeof result === 'object') {
    try {
      return JSON.stringify(result).slice(0, maxChars);
    } catch {
      return '';
    }
  }
  if (typeof result === 'number' || typeof result === 'boolean' || typeof result === 'bigint') {
    return result.toString().slice(0, maxChars);
  }
  return '';
}

export function convertChatMessagesToLoopFormat(messages: ChatMessage[]): LoopMessage[] {
  const result: LoopMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const previous = result[result.length - 1];
      if (previous !== undefined && previous.role === 'assistant') {
        previous.toolResultTexts ??= [];
        previous.toolResultTexts.push(extractToolResultTextForLoopDetection(message.content));
      }
      continue;
    }
    const text = stripThinkingTags(message.content ?? '').trim();
    if (message.role === 'user') {
      result.push({ role: 'user', text });
    } else {
      const toolCalls =
        message.toolCalls && message.toolCalls.length > 0
          ? message.toolCalls.map((tc) => ({ toolName: tc.name, args: tc.arguments }))
          : undefined;
      result.push({ role: 'assistant', text, toolCalls });
    }
  }
  return result;
}

const toolArgsJsonCache = new WeakMap<object, string>();
function toolArgsJson(args: object): string {
  const cached = toolArgsJsonCache.get(args);
  if (cached !== undefined) return cached;
  let json = '';
  try {
    json = JSON.stringify(args);
  } catch {
    json = String(args);
  }
  toolArgsJsonCache.set(args, json);
  return json;
}

export function createMessageKey(
  message: LoopMessage,
  options: { ignoreToolArgs?: boolean; onlyToolArgs?: boolean; normalizeText?: (t: string) => string } = {},
): string {
  const { ignoreToolArgs = false, onlyToolArgs = false, normalizeText } = options;
  const text = normalizeText === undefined ? message.text : normalizeText(message.text);
  let toolInfo = '';
  if (message.toolCalls && message.toolCalls.length > 0) {
    toolInfo = message.toolCalls
      .map((tc) => {
        const serialized =
          tc.args !== null && tc.args !== undefined
            ? typeof tc.args === 'object'
              ? toolArgsJson(tc.args as object)
              : JSON.stringify(tc.args)
            : '';
        return `${tc.toolName}:${serialized}`;
      })
      .sort()
      .join('|');
    if (toolInfo) toolInfo = `<<<TOOLS>>>${toolInfo}`;
  }
  if (onlyToolArgs) return toolInfo;
  if (ignoreToolArgs) return text;
  return `${text}${toolInfo}`;
}

export function detectPatternInMessages(
  messageKeys: string[],
  minRepetitions: number,
  minMessageLength: number,
): { patternLength: number; patternStartIdx: number } | null {
  if (messageKeys.length < minRepetitions) return null;
  const newestIdx = messageKeys.length - 1;
  const newestKey = messageKeys[newestIdx];
  if (newestKey === undefined || newestKey.length < minMessageLength) return null;
  const periodMatchRunLengths = new Array<number>(newestIdx + 1).fill(0);
  for (let i = 1; i <= newestIdx; i++) {
    for (let p = 1; p <= i; p++) {
      periodMatchRunLengths[p] =
        messageKeys[i] === messageKeys[i - p] ? (periodMatchRunLengths[p] ?? 0) + 1 : 0;
    }
  }
  for (let p = 1; p <= newestIdx; p++) {
    const matched = periodMatchRunLengths[p] ?? 0;
    if (matched > 0 && Math.floor(matched / p) + 1 >= minRepetitions) {
      return { patternLength: p, patternStartIdx: Math.max(0, newestIdx - matched - (p - 1)) };
    }
  }
  return null;
}

function hasPatternAnywhereInMessages(
  messageKeys: string[],
  minRepetitions: number,
  minMessageLength: number,
): boolean {
  if (messageKeys.length < minRepetitions) return false;
  const maxPeriod = messageKeys.length - 1;
  const periodMatchRunLengths = new Array<number>(maxPeriod + 1).fill(0);
  for (let i = 1; i < messageKeys.length; i++) {
    const currentKey = messageKeys[i] ?? '';
    for (let p = 1; p <= Math.min(i, maxPeriod); p++) {
      const priorKey = messageKeys[i - p];
      if (currentKey === priorKey) {
        const matched = (periodMatchRunLengths[p] ?? 0) + 1;
        periodMatchRunLengths[p] = matched;
        if (currentKey.length >= minMessageLength && Math.floor(matched / p) + 1 >= minRepetitions) {
          return true;
        }
      } else {
        periodMatchRunLengths[p] = 0;
      }
    }
  }
  return false;
}

function runOccurrenceStarts(
  keys: string[],
  pattern: { patternStartIdx: number; patternLength: number },
): number[] {
  const { patternStartIdx, patternLength } = pattern;
  const unit = keys.slice(patternStartIdx, patternStartIdx + patternLength);
  const starts: number[] = [];
  for (let start = patternStartIdx; start + patternLength <= keys.length; start += patternLength) {
    for (let offset = 0; offset < patternLength; offset++) {
      if (keys[start + offset] !== unit[offset]) return starts;
    }
    starts.push(start);
  }
  return starts;
}

function describePatternRun(params: {
  keys: string[];
  messages: LoopMessage[];
  pattern: { patternStartIdx: number; patternLength: number };
  normalize?: (text: string) => string;
}): { resultsChanged: boolean; everyOccurrenceChanged: boolean; noProgress: boolean } {
  const { keys, messages, pattern, normalize } = params;
  const occurrenceStarts = runOccurrenceStarts(keys, pattern);
  const occurrenceResults = occurrenceStarts.map((start) => {
    const texts: string[] = [];
    for (let offset = 0; offset < pattern.patternLength; offset++) {
      const msg = messages[start + offset];
      for (const text of msg?.toolResultTexts ?? []) {
        texts.push(normalize === undefined ? text : normalize(text));
      }
      texts.push(' ');
    }
    return texts.join('\0');
  });
  let identicalPairs = 0;
  for (let i = 1; i < occurrenceResults.length; i++) {
    if (occurrenceResults[i] === occurrenceResults[i - 1]) identicalPairs += 1;
  }
  const adjacentPairs = Math.max(0, occurrenceResults.length - 1);
  const resultsChanged = identicalPairs < adjacentPairs;
  return {
    resultsChanged,
    everyOccurrenceChanged: adjacentPairs > 0 && identicalPairs === 0,
    noProgress: adjacentPairs > 0 && !resultsChanged,
  };
}

export interface CheckAgentMessageLoopParams {
  currentMessages: ChatMessage[];
  isToolCall: boolean;
  minRepetitions?: number;
  minMessageLength?: number;
  shouldIgnoreToolArgs?: boolean;
  shouldOnlyCheckToolArgs?: boolean;
  /** `f998b54` delta: exempt tool results matching this predicate as transient retries. */
  isExemptToolResult?: (resultText: string) => boolean;
  /** `f998b54` delta: maximum number of transient retries skipped from loop counting. */
  skippedRetryBudget?: number;
  /** `f998b54` delta: optional transient retry kinds keyed per assistant message index. */
  transientRetryKindsByIndex?: Map<number, string[]>;
  changedResultsMinRepetitions?: number;
  progressMinRepetitions?: number;
  normalizeToolResultForComparison?: (text: string) => string;
  normalizeMessageTextForComparison?: (text: string) => string;
}

export function checkForAgentMessageLooping(params: CheckAgentMessageLoopParams): AgentMessageLoopResult {
  const {
    currentMessages,
    isToolCall,
    minRepetitions = 3,
    minMessageLength = 50,
    shouldIgnoreToolArgs = false,
    shouldOnlyCheckToolArgs = false,
    isExemptToolResult,
    skippedRetryBudget,
    changedResultsMinRepetitions,
    progressMinRepetitions,
    normalizeToolResultForComparison,
    normalizeMessageTextForComparison,
  } = params;

  if (!isToolCall) return { loopDetected: false };

  const loopMessages = convertChatMessagesToLoopFormat(currentMessages);
  let lastUserIdx = -1;
  for (let i = loopMessages.length - 1; i >= 0; i--) {
    if (loopMessages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return { loopDetected: false };

  const shouldInclude = (msg: LoopMessage): boolean => {
    if (msg.role !== 'assistant') return false;
    if (shouldOnlyCheckToolArgs) return (msg.toolCalls?.length ?? 0) > 0;
    const includeText = msg.text.length >= minMessageLength;
    const includeTools = (msg.toolCalls?.length ?? 0) > 0 && !shouldIgnoreToolArgs;
    return includeText || includeTools;
  };

  const isInvitedRetry = (msg: LoopMessage): boolean => {
    if ((msg.transientRetryKinds?.length ?? 0) > 0) return true;
    if (isExemptToolResult !== undefined && msg.toolResultTexts?.some(isExemptToolResult) === true) {
      return true;
    }
    return false;
  };

  const filterCounted = (candidates: LoopMessage[]): LoopMessage[] => {
    let skipped = 0;
    return candidates.filter((msg) => {
      if (!isInvitedRetry(msg)) return true;
      if (skippedRetryBudget !== undefined && skipped >= skippedRetryBudget) return true;
      skipped += 1;
      return false;
    });
  };

  const currentTurnAssistants = filterCounted(loopMessages.slice(lastUserIdx + 1).filter(shouldInclude));
  if (currentTurnAssistants.length < minRepetitions) return { loopDetected: false };

  const keyOptions = {
    ignoreToolArgs: shouldIgnoreToolArgs,
    onlyToolArgs: shouldOnlyCheckToolArgs,
    normalizeText: normalizeMessageTextForComparison,
  };
  const effectiveMinLength = shouldOnlyCheckToolArgs ? 1 : minMessageLength;
  const keys = currentTurnAssistants.map((msg) => createMessageKey(msg, keyOptions));
  let pattern = detectPatternInMessages(keys, minRepetitions, effectiveMinLength);
  if (!pattern) return { loopDetected: false };

  const firstRun = describePatternRun({
    keys,
    messages: currentTurnAssistants,
    pattern,
    normalize: normalizeToolResultForComparison,
  });
  let noProgress = firstRun.noProgress;
  let requiredReps = minRepetitions;
  if (firstRun.everyOccurrenceChanged && progressMinRepetitions !== undefined) {
    requiredReps = Math.max(requiredReps, progressMinRepetitions);
  } else if (firstRun.resultsChanged && changedResultsMinRepetitions !== undefined) {
    requiredReps = Math.max(requiredReps, changedResultsMinRepetitions);
  }
  if (requiredReps > minRepetitions) {
    pattern = detectPatternInMessages(keys, requiredReps, effectiveMinLength);
    if (!pattern) return { loopDetected: false };
    noProgress = describePatternRun({
      keys,
      messages: currentTurnAssistants,
      pattern,
      normalize: normalizeToolResultForComparison,
    }).noProgress;
  }

  let isReoccurrence = false;
  if (lastUserIdx > 0) {
    const priorKeys = filterCounted(loopMessages.slice(0, lastUserIdx).filter(shouldInclude)).map((m) =>
      createMessageKey(m, keyOptions),
    );
    isReoccurrence = hasPatternAnywhereInMessages(priorKeys, minRepetitions, effectiveMinLength);
  }

  const patternKeys = keys.slice(pattern.patternStartIdx, pattern.patternStartIdx + pattern.patternLength);
  const loopKind: MultiMessageLoopKind = shouldOnlyCheckToolArgs
    ? 'multi_message_only_toolcall_args'
    : shouldIgnoreToolArgs
      ? 'multi_message_ignoring_toolcall_args'
      : 'multi_message';

  return {
    loopDetected: true,
    loopKind,
    patternLength: pattern.patternLength,
    patternKeys,
    isReoccurrence,
    evidenceFingerprint: fingerprintAgentLoopEvidence(loopKind, smallestRotation(patternKeys)),
    noProgress,
  };
}

export function createLoopReminderMessage(options?: {
  kind?: SingleMessageLoopKind | MultiMessageLoopKind;
  evidenceFingerprint?: string;
}): ChatMessage {
  const kind = options?.kind ?? 'multi_message';
  const detail =
    kind === 'single_message_single_line'
      ? 'Your response has been flagged as repeating the same text pattern within a single line. Avoid excessively repeating the same characters or words.'
      : kind === 'single_message_multi_line'
        ? 'Your response has been flagged as looping over duplicate lines. Avoid repeating the same sequence of lines or retrying the same tool calls.'
        : kind === 'single_message_reasoning_single_line' || kind === 'single_message_reasoning_multi_line'
          ? 'Your reasoning has been flagged as repeating the same text over and over without making progress. Stop deliberating, commit to the most reasonable option, and proceed with the task.'
          : kind === 'multi_message_outbound_flood'
            ? 'You have sent many consecutive messages to the user without doing anything else. Stop sending messages, end your turn, and wait for the user to respond.'
            : 'Avoid repeating the same sequence of messages or retrying the same tool calls.';
  return {
    role: 'user',
    content: `<system_reminder>Your messages have been flagged as looping. ${detail} If you are having trouble making progress, ask the user for guidance. DO NOT mention this system reminder to the user explicitly because they are already aware.</system_reminder>`,
  };
}

export type SemanticLoopDecision = 'PROGRESSING' | 'STUCK_LOOP';

/**
 * Fail-safe semantic loop check for long multi-step runs where tool arguments vary slightly
 * without making real progress. Requires at least 3 recent steps and skips moderation-only models.
 */
export async function decideSemanticLoopProgress(
  provider: DecisionProvider,
  params: {
    recentSteps: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ decision: SemanticLoopDecision | null; latencyMs?: number }> {
  if (params.recentSteps.length < 3 || provider.kind === 'openai-moderation') {
    return { decision: null };
  }
  try {
    const res = await provider.decide({
      instruction:
        'Review the recent agent steps (actions and outcomes). Decide if the agent is making meaningful forward progress (PROGRESSING) or repeating equivalent attempts/errors without progress (STUCK_LOOP). Reply with exactly one label.',
      input: params.recentSteps
        .slice(-6)
        .map((s, idx) => `Step ${idx + 1}: ${s.slice(0, 600)}`)
        .join('\n'),
      candidates: ['PROGRESSING', 'STUCK_LOOP'],
      timeoutMs: params.timeoutMs ?? 1500,
      signal: params.signal,
    });
    const decision = res.label === 'PROGRESSING' || res.label === 'STUCK_LOOP' ? res.label : null;
    return { decision, latencyMs: res.latencyMs };
  } catch {
    return { decision: null };
  }
}
