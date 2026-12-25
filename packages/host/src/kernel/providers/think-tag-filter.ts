/**
 * Stateful streaming splitter that extracts a leading `<think>...</think>` or
 * `<thought>...</thought>` block emitted inside a text stream and redirects it to
 * `reasoning` events so internal reasoning drafts never leak into chat replies.
 */

export type ThinkSplitEvent = { type: 'reasoning' | 'text'; delta: string };

const OPEN_TAGS = ['<think>', '<thought>'] as const;
const MAX_LEADING_WS_BUFFER = 64;

export class LeadingThinkTagSplitter {
  private state: 'leading' | 'inside' | 'post-close' | 'done' = 'leading';
  private leadingBuffer = '';
  private closeBuffer = '';
  private activeTag: 'think' | 'thought' | null = null;

  push(delta: string): ThinkSplitEvent[] {
    if (!delta) return [];
    const out: ThinkSplitEvent[] = [];
    this.process(delta, out);
    return out;
  }

  finish(): ThinkSplitEvent[] {
    const out: ThinkSplitEvent[] = [];
    if (this.state === 'leading' && this.leadingBuffer.length > 0) {
      out.push({ type: 'text', delta: this.leadingBuffer });
      this.leadingBuffer = '';
    } else if (this.state === 'inside' && this.closeBuffer.length > 0) {
      out.push({ type: 'reasoning', delta: this.closeBuffer });
      this.closeBuffer = '';
    }
    this.state = 'done';
    this.activeTag = null;
    return out;
  }

  private process(chunk: string, out: ThinkSplitEvent[]): void {
    if (!chunk) return;

    if (this.state === 'done') {
      out.push({ type: 'text', delta: chunk });
      return;
    }

    if (this.state === 'post-close') {
      const trimmed = chunk.replace(/^[ \t\r\n]+/, '');
      if (trimmed.length === 0) return;
      this.state = 'done';
      out.push({ type: 'text', delta: trimmed });
      return;
    }

    if (this.state === 'leading') {
      this.leadingBuffer += chunk;
      const wsMatch = /^\s*/.exec(this.leadingBuffer);
      const wsLen = wsMatch ? wsMatch[0].length : 0;
      const afterWs = this.leadingBuffer.slice(wsLen);

      if (afterWs.length === 0) {
        if (this.leadingBuffer.length > MAX_LEADING_WS_BUFFER) {
          const flush = this.leadingBuffer;
          this.leadingBuffer = '';
          this.state = 'done';
          out.push({ type: 'text', delta: flush });
        }
        return;
      }

      const lower = afterWs.toLowerCase();
      for (const tag of OPEN_TAGS) {
        if (lower.startsWith(tag)) {
          this.activeTag = tag === '<think>' ? 'think' : 'thought';
          const rest = afterWs.slice(tag.length);
          this.leadingBuffer = '';
          this.state = 'inside';
          if (rest.length > 0) {
            this.process(rest, out);
          }
          return;
        }
      }

      if (OPEN_TAGS.some((tag) => tag.startsWith(lower))) {
        return;
      }

      const flush = this.leadingBuffer;
      this.leadingBuffer = '';
      this.state = 'done';
      out.push({ type: 'text', delta: flush });
      return;
    }

    // this.state === 'inside'
    this.closeBuffer += chunk;
    const closeTag = this.activeTag === 'thought' ? '</thought>' : '</think>';
    const closeIdx = this.closeBuffer.toLowerCase().indexOf(closeTag);
    if (closeIdx >= 0) {
      const reasoningPart = this.closeBuffer.slice(0, closeIdx);
      const afterClose = this.closeBuffer.slice(closeIdx + closeTag.length);
      this.closeBuffer = '';
      this.activeTag = null;
      this.state = 'post-close';
      if (reasoningPart.length > 0) {
        out.push({ type: 'reasoning', delta: reasoningPart });
      }
      if (afterClose.length > 0) {
        this.process(afterClose, out);
      }
      return;
    }

    const holdLen = closeTag.length - 1;
    if (this.closeBuffer.length > holdLen) {
      const emitLen = this.closeBuffer.length - holdLen;
      const emitPart = this.closeBuffer.slice(0, emitLen);
      this.closeBuffer = this.closeBuffer.slice(emitLen);
      if (emitPart.length > 0) {
        out.push({ type: 'reasoning', delta: emitPart });
      }
    }
  }
}
