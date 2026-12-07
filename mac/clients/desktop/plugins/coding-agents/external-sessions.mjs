import { spawn } from 'node:child_process';
import { open as openFile, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createNdjsonParser, enrichAdapterEnv, stopProcessTree } from './adapters/base.mjs';

const SAFE_EXTERNAL_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const MAX_CLAUDE_FILES = 60;
const HEADER_SCAN_BYTES = 96 * 1024;
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

function cleanPromptText(raw) {
  let text = String(raw ?? '').trim();
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (reqMatch) text = reqMatch[1].trim();
  return text.replace(/\s+/g, ' ').trim();
}

function summarizeTitle(raw, fallback = 'Untitled session') {
  const clean = cleanPromptText(raw);
  if (!clean) return fallback;
  return clean.length > 110 ? `${clean.slice(0, 107)}...` : clean;
}

async function readHeadText(filePath, maxBytes = HEADER_SCAN_BYTES) {
  const info = await stat(filePath);
  const fh = await openFile(filePath, 'r');
  try {
    const toRead = Math.min(info.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), mtimeMs: info.mtimeMs };
  } finally {
    await fh.close();
  }
}

async function readTailText(filePath, maxBytes = MAX_TRANSCRIPT_BYTES) {
  const info = await stat(filePath);
  const fh = await openFile(filePath, 'r');
  try {
    if (info.size <= maxBytes) {
      const buf = Buffer.alloc(info.size);
      const { bytesRead } = await fh.read(buf, 0, info.size, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    }
    const start = info.size - maxBytes;
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, start);
    const slice = buf.subarray(0, bytesRead).toString('utf8');
    const firstNl = slice.indexOf('\n');
    return firstNl >= 0 ? slice.slice(firstNl + 1) : slice;
  } finally {
    await fh.close();
  }
}

/**
 * Scan local Claude Code sessions under `~/.claude/projects/*.jsonl`.
 */
export async function listClaudeExternalSessions({ home = homedir(), limit = 40 } = {}) {
  const projectsDir = path.join(home, '.claude', 'projects');
  let projEntries;
  try {
    projEntries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const proj of projEntries) {
    if (!proj.isDirectory()) continue;
    const projPath = path.join(projectsDir, proj.name);
    let files;
    try {
      files = await readdir(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      if (file.name.startsWith('agent-')) continue;
      const fullPath = path.join(projPath, file.name);
      try {
        const info = await stat(fullPath);
        if (info.size === 0) continue;
        candidates.push({ filePath: fullPath, name: file.name, mtimeMs: info.mtimeMs });
      } catch {}
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const capped = candidates.slice(0, Math.min(MAX_CLAUDE_FILES, Math.max(limit * 2, limit)));
  const sessions = [];

  for (const item of capped) {
    if (sessions.length >= limit) break;
    try {
      const { text, mtimeMs } = await readHeadText(item.filePath);
      const lines = text.split('\n');
      let sessionId = path.basename(item.name, '.jsonl');
      let cwd = null;
      let branch = null;
      let title = '';
      let timestamp = new Date(mtimeMs).toISOString();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (obj.sessionId && typeof obj.sessionId === 'string') sessionId = obj.sessionId;
        if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) cwd = obj.cwd.trim();
        if (!branch && typeof obj.gitBranch === 'string' && obj.gitBranch.trim()) branch = obj.gitBranch.trim();
        if (obj.timestamp) timestamp = obj.timestamp;
        if (!title && obj.type === 'user' && obj.message) {
          const c = obj.message.content;
          if (typeof c === 'string' && c.trim()) {
            title = summarizeTitle(c);
          } else if (Array.isArray(c)) {
            const txtPart = c.find(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim());
            if (txtPart) title = summarizeTitle(txtPart.text);
          }
        }
        if (cwd && title) break;
      }

      if (!cwd) continue;
      sessions.push({
        engine: 'claude',
        externalSessionId: sessionId,
        cwd,
        branch,
        title: title || path.basename(cwd),
        updatedAt: new Date(mtimeMs).toISOString() || timestamp,
        filePath: item.filePath,
      });
    } catch {}
  }

  return sessions;
}

/**
 * Hydrate normalized timeline items from a Claude Code JSONL file.
 */
export async function readClaudeExternalTimeline(filePath, { home = homedir(), maxEvents = 120 } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return [];
  const projectsDir = path.resolve(path.join(home, '.claude', 'projects'));
  const resolved = path.resolve(filePath);
  const rel = path.relative(projectsDir, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Claude transcript path must reside under ~/.claude/projects');
  }

  const raw = await readTailText(resolved);
  const timeline = [];
  const toolIndex = new Map();

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ts = obj.timestamp || new Date().toISOString();

    if (obj.type === 'user' && obj.message) {
      const content = obj.message.content;
      if (typeof content === 'string' && content.trim()) {
        timeline.push({
          id: obj.uuid || `u-${timeline.length}`,
          type: 'user_message',
          text: content.trim(),
          timestamp: ts,
        });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            timeline.push({
              id: `${obj.uuid || 'u'}-${timeline.length}`,
              type: 'user_message',
              text: block.text.trim(),
              timestamp: ts,
            });
          } else if (block?.type === 'tool_result' && block.tool_use_id) {
            const idx = toolIndex.get(block.tool_use_id);
            if (idx !== undefined && timeline[idx]) {
              const out = typeof block.content === 'string'
                ? block.content
                : (Array.isArray(block.content)
                  ? block.content.filter(p => p?.type === 'text').map(p => p.text).join('\n')
                  : '');
              timeline[idx].output = out;
              timeline[idx].status = block.is_error ? 'failed' : 'completed';
            }
          }
        }
      }
      continue;
    }

    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          timeline.push({
            id: `${obj.uuid || 'a'}-th-${timeline.length}`,
            type: 'thought',
            text: block.thinking.trim(),
            timestamp: ts,
          });
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          timeline.push({
            id: `${obj.uuid || 'a'}-txt-${timeline.length}`,
            type: 'assistant_message',
            engine: 'claude',
            text: block.text.trim(),
            timestamp: ts,
          });
        } else if (block?.type === 'tool_use') {
          const entry = {
            id: block.id || `tc-${timeline.length}`,
            toolCallId: block.id,
            type: 'tool_call',
            name: block.name || 'tool',
            title: block.name || 'tool',
            status: 'completed',
            input: block.input,
            timestamp: ts,
          };
          if (block.id) toolIndex.set(block.id, timeline.length);
          timeline.push(entry);
        }
      }
    }
  }

  return timeline.slice(-Math.max(1, maxEvents));
}

/**
 * Query local Antigravity (`agy acp`) for its persisted conversation list via `session/list`.
 */
export async function listAntigravityExternalSessions({
  executable,
  env = process.env,
  limit = 40,
  timeoutMs = 6000,
  spawnImpl = spawn,
} = {}) {
  if (typeof executable !== 'string' || !executable.trim()) return [];

  return new Promise(resolve => {
    let settled = false;
    let child;
    const timer = setTimeout(() => finish([]), timeoutMs);
    timer.unref?.();

    const finish = list => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) stopProcessTree(child, false);
      resolve(list);
    };

    try {
      child = spawnImpl(executable, ['acp', '--stdio', '--disable-telemetry'], {
        env: enrichAdapterEnv(env, executable),
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      });
    } catch {
      finish([]);
      return;
    }

    const parser = createNdjsonParser({
      onMessage(msg) {
        if (msg?.id === 1) {
          if (msg.error) return finish([]);
          try {
            child.stdin?.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/list',
              params: {},
            })}\n`);
          } catch {
            finish([]);
          }
        } else if (msg?.id === 2) {
          if (msg.error) return finish([]);
          const rawList = Array.isArray(msg.result?.sessions) ? msg.result.sessions : [];
          const normalized = rawList
            .filter(s => s && typeof s.sessionId === 'string' && typeof s.cwd === 'string' && s.cwd.trim())
            .slice(0, limit)
            .map(s => ({
              engine: 'antigravity',
              externalSessionId: s.sessionId,
              cwd: s.cwd,
              branch: null,
              title: summarizeTitle(s.title, path.basename(s.cwd)),
              updatedAt: s.updatedAt || new Date().toISOString(),
            }));
          finish(normalized);
        }
      },
      onOverflow() {
        finish([]);
      },
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => parser.push(chunk));
    child.once('error', () => finish([]));
    child.once('exit', () => finish([]));

    try {
      child.stdin?.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'rokbot', version: '1.0.0' },
        },
      })}\n`);
    } catch {
      finish([]);
    }
  });
}

/**
 * Hydrate normalized timeline items from Antigravity brain transcript logs if present locally.
 */
export async function readAntigravityExternalTimeline(externalSessionId, { home = homedir(), maxEvents = 120 } = {}) {
  if (typeof externalSessionId !== 'string' || !SAFE_EXTERNAL_ID_RE.test(externalSessionId.trim())) {
    return [];
  }
  const transcriptPath = path.join(
    home,
    '.gemini',
    'antigravity',
    'brain',
    externalSessionId.trim(),
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  let raw;
  try {
    raw = await readTailText(transcriptPath);
  } catch {
    return [];
  }

  const timeline = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ts = obj.created_at || new Date().toISOString();
    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const clean = cleanPromptText(obj.content);
      if (clean) {
        timeline.push({
          id: `agy-u-${obj.step_index ?? timeline.length}`,
          type: 'user_message',
          text: clean,
          timestamp: ts,
        });
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
      timeline.push({
        id: `agy-a-${obj.step_index ?? timeline.length}`,
        type: 'assistant_message',
        engine: 'antigravity',
        text: obj.content.trim(),
        timestamp: ts,
      });
    }
  }
  return timeline.slice(-Math.max(1, maxEvents));
}
