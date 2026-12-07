import { getToolHints } from './tool-hints.mjs';

export const OMITTED_TOOL_RESULT_MARKER = '[Earlier tool output omitted';
export const OMITTED_PAGE_STATE_NOTE = '[Earlier page/screen snapshot omitted; later tool results supersede it.]';

const PAGE_STATE_TOOL_RE =
  /(?:^|[._:/-])(?:browser_(?:navigate|snapshot|act)|computer_(?:observe|act)|playwright_(?:navigate|snapshot|click|type)|cua_(?:get_window_state|get_desktop_state|list_windows|list_apps)|browsersnapshot|computeruse|screenshot)$/i;

function isPageStateTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false;
  const policy = getToolHints(toolName)?.pruningPolicy;
  if (policy === 'ephemeral-snapshot') return true;
  if (policy === 'keep') return false;
  return PAGE_STATE_TOOL_RE.test(toolName);
}

const DEFAULT_PAGE_STATE_KEEP = 3;
const DEFAULT_PAGE_STATE_BATCH = 2;
const STALE_PAGE_STATE_MIN_CHARS = 1_000;

const DEFAULT_MAX_CHARS = 8_000;
const DEFAULT_KEEP_MIN = 4;
const DEFAULT_PRUNE_BATCH = 4;
const DEFAULT_PREVIEW_CHARS = 600;

function envValue(suffix) {
  return process.env[`ROKBOT_${suffix}`] ?? process.env[`GROKBOT_${suffix}`];
}

function positiveInt(value, fallback, maximum = 10_000_000) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}

function serializeToolResult(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isAlreadyOmitted(text) {
  return text.includes(OMITTED_TOOL_RESULT_MARKER) || text.includes(OMITTED_PAGE_STATE_NOTE);
}

function isToolResultError(message, part) {
  if (part?.isError === true) return true;
  if (message?.providerOptions?.cursor?.highLevelToolCallResult?.isError === true) return true;
  if (part?.result !== undefined) {
    if (part.result && typeof part.result === 'object' && !Array.isArray(part.result)) {
      const err = part.result.error;
      if (err !== undefined && err !== null && err !== '' && err !== false) return true;
    } else if (typeof part.result === 'string' && part.result.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(part.result);
        const err = parsed?.error;
        if (parsed && typeof parsed === 'object' && err !== undefined && err !== null && err !== '' && err !== false) {
          return true;
        }
      } catch {
        // Ignore malformed JSON tool payloads.
      }
    }
  }
  return false;
}

function formatOmittedToolResult(text, previewChars) {
  const origKb = (text.length / 1024).toFixed(1);
  const headChars = Math.max(0, Math.round(previewChars * (2 / 3)));
  const tailChars = Math.max(0, previewChars - headChars);
  const head = headChars > 0 ? text.slice(0, headChars) : '';
  const tail = tailChars > 0 ? text.slice(-tailChars) : '';
  const marker = `${OMITTED_TOOL_RESULT_MARKER} (${origKb} KB -> ${previewChars} chars) to reduce context size; re-run the tool if needed.]`;
  return `${head}\n...\n${marker}\n...\n${tail}`;
}

function findProtectedBoundary(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') return i;
  }
  return -1;
}

function selectBatchEvictions(locations, protectedBoundary, minKeep, batchSize) {
  const total = locations.length;
  if (total <= minKeep + batchSize) return [];
  const rawEvict = Math.floor((total - minKeep) / batchSize) * batchSize;
  if (rawEvict <= 0) return [];

  let protectedCount = 0;
  for (const location of locations) {
    if (location.msgIndex > protectedBoundary) protectedCount++;
  }
  const evictCount = Math.min(rawEvict, total - protectedCount);
  if (evictCount <= 0) return [];
  return locations.slice(0, evictCount).filter(location => location.msgIndex <= protectedBoundary);
}

function cloneWithReplacedToolResults(messages, evictedLocations, formatReplacement) {
  const byMessage = new Map();
  for (const location of evictedLocations) {
    let entries = byMessage.get(location.msgIndex);
    if (!entries) {
      entries = [];
      byMessage.set(location.msgIndex, entries);
    }
    entries.push(location);
  }
  return messages.map((message, msgIndex) => {
    const entries = byMessage.get(msgIndex);
    if (!entries) return message;
    const content = [...message.content];
    const expByPart = new Map();
    for (const entry of entries) {
      if (entry.expIndex === -1) {
        content[entry.partIndex] = {
          ...content[entry.partIndex],
          result: formatReplacement(entry.text),
        };
      } else {
        let items = expByPart.get(entry.partIndex);
        if (!items) {
          items = [];
          expByPart.set(entry.partIndex, items);
        }
        items.push(entry);
      }
    }
    for (const [partIndex, expEntries] of expByPart) {
      const part = content[partIndex];
      const experimentalContent = [...part.experimental_content];
      for (const entry of expEntries) {
        experimentalContent[entry.expIndex] = {
          ...experimentalContent[entry.expIndex],
          text: formatReplacement(entry.text),
        };
      }
      content[partIndex] = { ...part, experimental_content: experimentalContent };
    }
    return { ...message, content };
  });
}

function collectToolTextLocations(messages, minChars, predicate) {
  const locations = [];
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const message = messages[msgIndex];
    if (!message || message.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const part = message.content[partIndex];
      if (!part || part.type !== 'tool-result') continue;
      if (isToolResultError(message, part)) continue;
      if (predicate && !predicate(part)) continue;

      if (part.result !== undefined) {
        const text = serializeToolResult(part.result);
        if (typeof text === 'string' && text.length >= minChars && !isAlreadyOmitted(text)) {
          locations.push({ msgIndex, partIndex, expIndex: -1, text });
        }
      }
      if (Array.isArray(part.experimental_content)) {
        for (let expIndex = 0; expIndex < part.experimental_content.length; expIndex++) {
          const item = part.experimental_content[expIndex];
          if (item?.type === 'text' && typeof item.text === 'string' &&
              item.text.length >= minChars && !isAlreadyOmitted(item.text)) {
            locations.push({ msgIndex, partIndex, expIndex, text: item.text });
          }
        }
      }
    }
  }
  return locations;
}

/**
 * Evict superseding page-state snapshots and oversized historical tool results in fixed batches
 * so prompt prefixes stay identical across turns, preserving KV prompt caching while bounding context size.
 */
export function pruneHistoricalToolResults(messages, options = {}) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const disabled = options.enabled === false || (options.enabled !== true && envValue('TOOL_RESULT_PRUNE') === '0');
  if (disabled) return messages;

  const protectedBoundary = findProtectedBoundary(messages);

  // Phase 1: Superseding page-state / snapshot results (Rakazo-style).
  const pageStateKeep = positiveInt(options.pageStateKeep ?? envValue('PAGE_STATE_KEEP'), DEFAULT_PAGE_STATE_KEEP);
  const pageStateBatch = positiveInt(options.pageStateBatch ?? envValue('PAGE_STATE_BATCH'), DEFAULT_PAGE_STATE_BATCH);
  const pageStateLocations = collectToolTextLocations(
    messages,
    STALE_PAGE_STATE_MIN_CHARS,
    part => isPageStateTool(part.toolName),
  );
  const evictedPageStates = selectBatchEvictions(pageStateLocations, protectedBoundary, pageStateKeep, pageStateBatch);
  const afterPageState = evictedPageStates.length
    ? cloneWithReplacedToolResults(messages, evictedPageStates, () => OMITTED_PAGE_STATE_NOTE)
    : messages;

  // Phase 2: General oversized tool outputs (> maxChars).
  const maxChars = positiveInt(options.maxChars ?? envValue('TOOL_RESULT_MAX_CHARS'), DEFAULT_MAX_CHARS);
  const minKeep = positiveInt(options.minKeep ?? envValue('TOOL_RESULT_KEEP_MIN'), DEFAULT_KEEP_MIN);
  const batchSize = positiveInt(options.batchSize ?? envValue('TOOL_RESULT_PRUNE_BATCH'), DEFAULT_PRUNE_BATCH);
  const previewChars = positiveInt(options.previewChars ?? envValue('TOOL_RESULT_PREVIEW_CHARS'), DEFAULT_PREVIEW_CHARS);

  const largeLocations = collectToolTextLocations(afterPageState, maxChars + 1);
  const evictedLarge = selectBatchEvictions(largeLocations, protectedBoundary, minKeep, batchSize);
  if (!evictedLarge.length) return afterPageState;

  return cloneWithReplacedToolResults(
    afterPageState,
    evictedLarge,
    text => formatOmittedToolResult(text, previewChars),
  );
}
