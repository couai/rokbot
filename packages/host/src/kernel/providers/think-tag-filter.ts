/**
 * Stateful streaming splitter & static sanitizer that isolates reasoning blocks
 * (`<think>`, `<thinking>`, `<thought>`, `<reasoning>`, `<antThinking>`,
 * `<inner_monologue>`, `<reflection>`, `<scratchpad>`, optional attributes, and
 * `<|thought|>`, `<|think|>`, `<|begin_of_thought|>` delimiters) outside Markdown
 * code fences / inline code and routes them to `reasoning` events so internal
 * thoughts never leak into user-visible chat replies.
 *
 * Also detects orphan leading closing tags emitted by chat templates that prefill
 * `<think>` in the prompt (e.g. vLLM/Ollama/DeepSeek/Qwen/OpenRouter) and emits
 * `{ type: 'discard-prefix-as-reasoning' }` so any pre-close draft is retroactively removed.
 */

export type ThinkSplitEvent =
  | { type: 'reasoning' | 'text'; delta: string }
  | { type: 'discard-prefix-as-reasoning' };

const XML_THINK_TAGS = [
  'think',
  'thinking',
  'thought',
  'reasoning',
  'antthinking',
  'inner_monologue',
  'reflection',
  'scratchpad',
] as const;
type XmlThinkTagName = (typeof XML_THINK_TAGS)[number];

const SPECIAL_DELIMITERS = [
  { open: '<|thought|>', close: '<|/thought|>' },
  { open: '<|think|>', close: '<|/think|>' },
  { open: '<|begin_of_thought|>', close: '<|end_of_thought|>' },
] as const;

const MAX_LEADING_WS_BUFFER = 64;
const MAX_TAG_BUFFER_LEN = 64;

type TagMatchResult =
  | { kind: 'open'; closeTag: string; isXml: boolean }
  | { kind: 'close' }
  | { kind: 'prefix' }
  | { kind: 'none' };

function isTagAttrBoundary(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function classifyTagBuffer(buf: string): TagMatchResult {
  const lower = buf.toLowerCase();

  // 1. Special token delimiters (`<|thought|>`, `<|/thought|>`, `<|begin_of_thought|>`, etc.)
  for (const delim of SPECIAL_DELIMITERS) {
    if (lower === delim.open) {
      return { kind: 'open', closeTag: delim.close, isXml: false };
    }
    if (lower === delim.close) {
      return { kind: 'close' };
    }
  }
  const couldBeSpecial = SPECIAL_DELIMITERS.some(
    (d) => d.open.startsWith(lower) || d.close.startsWith(lower),
  );
  if (couldBeSpecial) {
    return { kind: 'prefix' };
  }

  // 2. XML closing tags (`</think>`, `</think >`, etc.)
  if (lower.startsWith('</')) {
    const rest = lower.slice(2);
    if (rest.length === 0) return { kind: 'prefix' };
    for (const tag of XML_THINK_TAGS) {
      if (tag.startsWith(rest)) return { kind: 'prefix' };
      if (rest.startsWith(tag)) {
        const after = rest.slice(tag.length);
        if (after === '>') return { kind: 'close' };
        if (/^[ \t\r\n]+>$/.test(after)) return { kind: 'close' };
        if (/^[ \t\r\n]*$/.test(after) && buf.length <= MAX_TAG_BUFFER_LEN) {
          return { kind: 'prefix' };
        }
        return { kind: 'none' };
      }
    }
    return { kind: 'none' };
  }

  // 3. XML opening tags (`<think>`, `<think >`, `<thought type="internal">`, etc.)
  if (!lower.startsWith('<')) return { kind: 'none' };
  const body = lower.slice(1);
  if (body.length === 0) return { kind: 'prefix' };

  for (const tag of XML_THINK_TAGS) {
    if (tag.startsWith(body)) return { kind: 'prefix' };
    if (body.startsWith(tag)) {
      const after = body.slice(tag.length);
      if (after === '>') {
        return { kind: 'open', closeTag: `</${tag}>`, isXml: true };
      }
      const nextCh = after[0];
      if (!isTagAttrBoundary(nextCh)) {
        continue;
      }
      if (after.endsWith('>')) {
        // Reject self-closing tags like `<think/>` or embedded `<` in malformed buffers.
        if (after.slice(0, -1).includes('<')) continue;
        return { kind: 'open', closeTag: `</${tag}>`, isXml: true };
      }
      if (buf.length >= MAX_TAG_BUFFER_LEN || after.includes('<')) {
        continue;
      }
      return { kind: 'prefix' };
    }
  }

  // Keep buffering `<|` prefix check was handled above; nothing else matches.
  return { kind: 'none' };
}

function findCloseTag(
  buffer: string,
  closeTag: string,
  isXml: boolean,
): { start: number; end: number } | null {
  const lower = buffer.toLowerCase();
  if (!isXml) {
    const idx = lower.indexOf(closeTag);
    return idx >= 0 ? { start: idx, end: idx + closeTag.length } : null;
  }
  const stem = closeTag.slice(0, -1); // e.g. `</think`
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(stem, searchFrom);
    if (idx < 0) return null;
    let p = idx + stem.length;
    while (p < lower.length && isTagAttrBoundary(lower[p])) p += 1;
    if (p < lower.length && lower[p] === '>') {
      return { start: idx, end: p + 1 };
    }
    searchFrom = idx + 1;
  }
  return null;
}

export class ThinkTagSplitter {
  private state: 'leading' | 'normal' | 'inside' | 'post-close' | 'done' = 'leading';
  private leadingWsBuffer = '';
  private hasEmittedText = false;
  private seenClosedThinkBlock = false;
  private tagBuffer = '';
  private closeBuffer = '';
  private activeCloseTag = '</think>';
  private activeIsXml = true;

  // Code-context tracking (outside thinking blocks) so code examples are never stripped.
  private atLineStart = true;
  private fenceProbe = '';
  private inFence: { char: '`' | '~'; len: number } | null = null;
  private backtickRun = '';
  private inlineBackticks = 0;

  push(delta: string): ThinkSplitEvent[] {
    if (!delta) return [];
    const out: ThinkSplitEvent[] = [];
    this.processChunk(delta, out);
    return out;
  }

  finish(): ThinkSplitEvent[] {
    const out: ThinkSplitEvent[] = [];
    if (this.state === 'inside') {
      if (this.closeBuffer.length > 0) {
        this.emitReasoning(this.closeBuffer, out);
        this.closeBuffer = '';
      }
    } else {
      const trailing = this.leadingWsBuffer + this.fenceProbe + this.backtickRun + this.tagBuffer;
      this.leadingWsBuffer = '';
      this.fenceProbe = '';
      this.backtickRun = '';
      this.tagBuffer = '';
      if (trailing.length > 0) {
        this.emitText(trailing, out);
      }
    }
    this.state = 'done';
    return out;
  }

  private emitText(text: string, out: ThinkSplitEvent[]): void {
    if (!text) return;
    if (!this.hasEmittedText && text.trim().length > 0) {
      this.hasEmittedText = true;
    }
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text') {
      prev.delta += text;
    } else {
      out.push({ type: 'text', delta: text });
    }
  }

  private emitReasoning(text: string, out: ThinkSplitEvent[]): void {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === 'reasoning') {
      prev.delta += text;
    } else {
      out.push({ type: 'reasoning', delta: text });
    }
  }

  private flushLeadingWsAsText(out: ThinkSplitEvent[]): void {
    if (this.leadingWsBuffer.length > 0) {
      const ws = this.leadingWsBuffer;
      this.leadingWsBuffer = '';
      this.emitText(ws, out);
    }
  }

  private processChunk(initialChunk: string, out: ThinkSplitEvent[]): void {
    let chunk = initialChunk;
    let i = 0;
    while (i < chunk.length) {
      if (this.state === 'inside') {
        const closeTag = this.activeCloseTag;
        this.closeBuffer += chunk.slice(i);
        i = chunk.length;
        const match = findCloseTag(this.closeBuffer, closeTag, this.activeIsXml);
        if (match) {
          const reasoningPart = this.closeBuffer.slice(0, match.start);
          const afterClose = this.closeBuffer.slice(match.end);
          this.closeBuffer = '';
          this.seenClosedThinkBlock = true;
          this.state = 'post-close';
          this.emitReasoning(reasoningPart, out);
          if (afterClose.length > 0) {
            chunk = afterClose;
            i = 0;
            continue;
          }
          return;
        }
        // Hold back enough tail chars for split closing tags (allow modest whitespace before `>` for XML).
        const holdLen = Math.max(closeTag.length - 1, this.activeIsXml ? closeTag.length + 7 : closeTag.length - 1);
        if (this.closeBuffer.length > holdLen) {
          const emitLen = this.closeBuffer.length - holdLen;
          const emitPart = this.closeBuffer.slice(0, emitLen);
          this.closeBuffer = this.closeBuffer.slice(emitLen);
          this.emitReasoning(emitPart, out);
        }
        return;
      }

      const ch = chunk[i]!;
      i += 1;

      if (this.state === 'post-close') {
        if (!this.hasEmittedText) {
          if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            continue;
          }
          this.state = 'leading';
          this.atLineStart = true;
        } else {
          this.state = 'normal';
        }
      }

      // If buffering a candidate opening/closing think tag or delimiter
      if (this.tagBuffer.length > 0) {
        this.tagBuffer += ch;
        const res = classifyTagBuffer(this.tagBuffer);
        if (res.kind === 'open') {
          this.activeCloseTag = res.closeTag;
          this.activeIsXml = res.isXml;
          this.tagBuffer = '';
          if (!this.hasEmittedText) {
            this.leadingWsBuffer = '';
          }
          this.state = 'inside';
          continue;
        }
        if (res.kind === 'close') {
          this.tagBuffer = '';
          if (!this.seenClosedThinkBlock) {
            // Prefill-opened thinking block (e.g. prompt ended with `<think>`):
            // retroactively discard everything emitted before this closing tag as reasoning.
            this.seenClosedThinkBlock = true;
            this.hasEmittedText = false;
            this.leadingWsBuffer = '';
            this.fenceProbe = '';
            this.backtickRun = '';
            this.atLineStart = true;
            this.inFence = null;
            this.inlineBackticks = 0;
            this.state = 'post-close';
            out.push({ type: 'discard-prefix-as-reasoning' });
          } else {
            this.state = 'post-close';
          }
          continue;
        }
        if (res.kind === 'prefix') {
          continue;
        }
        // Not a think tag: emit ONLY the first char as normal text and re-scan the rest
        // so sequences like `<<think>` immediately start a fresh tag probe at index 1.
        const flushed = this.tagBuffer;
        this.tagBuffer = '';
        this.flushLeadingWsAsText(out);
        if (this.state === 'leading') this.state = 'normal';
        this.processNormalChar(flushed[0]!, out);
        if (flushed.length > 1) {
          chunk = flushed.slice(1) + chunk.slice(i);
          i = 0;
        }
        continue;
      }

      // Leading whitespace accumulation before first non-whitespace token
      if (this.state === 'leading') {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
          this.leadingWsBuffer += ch;
          if (this.leadingWsBuffer.length > MAX_LEADING_WS_BUFFER) {
            this.flushLeadingWsAsText(out);
            this.state = 'normal';
          }
          continue;
        }
        if (ch === '<') {
          this.tagBuffer = '<';
          continue;
        }
        this.flushLeadingWsAsText(out);
        this.state = 'normal';
      }

      // Normal state: check for potential tag start when outside code fences & inline backticks
      if (
        !this.inFence &&
        this.inlineBackticks === 0 &&
        this.backtickRun.length === 0 &&
        this.fenceProbe.length === 0 &&
        ch === '<'
      ) {
        this.tagBuffer = '<';
        continue;
      }

      this.processNormalChar(ch, out);
    }
  }

  private processNormalChar(ch: string, out: ThinkSplitEvent[]): void {
    // Handle pending inline backtick run (when not probing a line-start fence)
    if (this.backtickRun.length > 0) {
      if (ch === '`') {
        this.backtickRun += ch;
        return;
      }
      const run = this.backtickRun;
      this.backtickRun = '';
      if (!this.inFence) {
        if (this.inlineBackticks === 0) {
          this.inlineBackticks = run.length;
        } else if (this.inlineBackticks === run.length) {
          this.inlineBackticks = 0;
        }
      }
      this.emitText(run, out);
      if (ch === '<' && !this.inFence && this.inlineBackticks === 0) {
        this.tagBuffer = '<';
        return;
      }
    }

    // Track line-start fence probes (`   ```lang` or `   ~~~lang`)
    if (this.atLineStart) {
      if (this.fenceProbe.length === 0 && (ch === ' ' || ch === '\t')) {
        this.fenceProbe = ch;
        return;
      }
      if (
        this.fenceProbe.length > 0 &&
        (ch === ' ' || ch === '\t') &&
        !this.fenceProbe.includes('`') &&
        !this.fenceProbe.includes('~')
      ) {
        this.fenceProbe += ch;
        if (this.fenceProbe.length > 4) {
          const flushed = this.fenceProbe;
          this.fenceProbe = '';
          this.atLineStart = false;
          this.emitText(flushed, out);
        }
        return;
      }
      if (ch === '`' || ch === '~') {
        const trimmed = this.fenceProbe.trimStart();
        if (trimmed.length === 0 || (trimmed[0] === ch && !/[^\s`~]/.test(this.fenceProbe))) {
          this.fenceProbe += ch;
          return;
        }
      }
      if (this.fenceProbe.length > 0) {
        const trimmed = this.fenceProbe.trimStart();
        const fenceChar = trimmed[0];
        if (
          this.inFence &&
          fenceChar === this.inFence.char &&
          trimmed.length >= this.inFence.len &&
          (ch === ' ' || ch === '\t')
        ) {
          this.fenceProbe += ch;
          return;
        }
        const probe = this.fenceProbe;
        this.fenceProbe = '';
        this.atLineStart = false;
        if ((fenceChar === '`' || fenceChar === '~') && trimmed.length >= 3) {
          if (!this.inFence) {
            this.inFence = { char: fenceChar, len: trimmed.length };
            this.inlineBackticks = 0;
          } else if (
            this.inFence.char === fenceChar &&
            trimmed.length >= this.inFence.len &&
            (ch === '\n' || ch === '\r')
          ) {
            this.inFence = null;
          }
          this.emitText(probe, out);
          if (ch === '\n' || ch === '\r') {
            this.atLineStart = true;
          }
          this.emitText(ch, out);
          return;
        }
        // Not a fence; if it was backticks, count them as inline backticks
        if (fenceChar === '`' && !this.inFence) {
          if (this.inlineBackticks === 0) this.inlineBackticks = trimmed.length;
          else if (this.inlineBackticks === trimmed.length) this.inlineBackticks = 0;
        }
        this.emitText(probe, out);
        if (ch === '<' && !this.inFence && this.inlineBackticks === 0) {
          this.tagBuffer = '<';
          return;
        }
        if (ch === '\n' || ch === '\r') this.atLineStart = true;
        this.emitText(ch, out);
        return;
      }
    }

    if (!this.inFence && ch === '`') {
      this.backtickRun = '`';
      this.atLineStart = false;
      return;
    }

    if (ch === '\n' || ch === '\r') {
      this.atLineStart = true;
    } else {
      this.atLineStart = false;
    }
    this.emitText(ch, out);
  }
}

export class LeadingThinkTagSplitter extends ThinkTagSplitter {}

/**
 * Strip all supported thinking/reasoning blocks (including unclosed trailing blocks
 * and prefill-opened orphan leading closing tags) outside Markdown code fences and
 * inline code spans.
 */
export function stripThinkTagBlocks(raw: string): string {
  if (!raw || !raw.includes('<')) return raw;
  const splitter = new ThinkTagSplitter();
  const events = [...splitter.push(raw), ...splitter.finish()];
  let text = '';
  for (const ev of events) {
    if (ev.type === 'text') {
      text += ev.delta;
    } else if (ev.type === 'discard-prefix-as-reasoning') {
      text = '';
    }
  }
  return text.replace(/^(?:[ \t]*\r?\n)+/, '');
}
