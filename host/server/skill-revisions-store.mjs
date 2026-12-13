// Local per-agent skill revision history and Bot references storage for Android 1.31.0+.
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writePrivate } from './storage.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_REVISIONS_PER_SKILL = 50;

function safeSkillKey(name) {
  return Buffer.from(String(name ?? ''), 'utf8').toString('base64url') || 'empty';
}

export class SkillRevisionsStore {
  constructor(dataDir) {
    this.root = join(dataDir, 'skill-revisions');
    this.refRoot = join(dataDir, 'bot-references');
    this.tail = Promise.resolve();
  }

  #enqueue(fn) {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }

  #skillFile(agentId, name) {
    if (!AGENT_ID_RE.test(String(agentId ?? ''))) throw new Error('Invalid agentId');
    return join(this.root, agentId, `${safeSkillKey(name)}.json`);
  }

  #refFile(agentId) {
    if (!AGENT_ID_RE.test(String(agentId ?? ''))) throw new Error('Invalid agentId');
    return join(this.refRoot, `${agentId}.json`);
  }

  async listRevisions(agentId, name) {
    const file = this.#skillFile(agentId, name);
    const data = await readJson(file, { version: 1, revisions: [] });
    const revisions = Array.isArray(data?.revisions) ? data.revisions : [];
    const latest = revisions.at(-1);
    return {
      revisions: [...revisions].reverse(),
      skillVersion: latest?.resultVersion ?? '',
    };
  }

  async recordRevision({ agentId, name, author = 'user', before = null, after = null, created = false, rolledBack = false }) {
    return this.#enqueue(async () => {
      const file = this.#skillFile(agentId, name);
      await mkdir(join(this.root, agentId), { recursive: true, mode: 0o700 });
      const data = await readJson(file, { version: 1, revisions: [] });
      const revisions = Array.isArray(data?.revisions) ? data.revisions : [];
      const prevVer = revisions.at(-1)?.resultVersion ?? (before ? 'v0' : '');
      const nextNum = revisions.length + 1;
      const resultVersion = after === null ? 'removed' : `v${nextNum}`;
      const entry = {
        id: `rev_${Date.now()}_${randomBytes(4).toString('hex')}`,
        atMs: Date.now(),
        author: { kind: author === 'agent' ? 'bot' : 'user', label: author === 'agent' ? 'Bot' : 'You' },
        writtenBy: author === 'agent' ? 'bot' : 'user',
        resultVersion,
        replacedVersion: prevVer,
        created: Boolean(created),
        rolledBack: Boolean(rolledBack),
        content: after?.content ?? '',
        description: after?.description ?? '',
        ...(before ? { replaced: { content: before.content ?? '', description: before.description ?? '' } } : {}),
      };
      revisions.push(entry);
      if (revisions.length > MAX_REVISIONS_PER_SKILL) {
        revisions.splice(0, revisions.length - MAX_REVISIONS_PER_SKILL);
      }
      await writePrivate(file, JSON.stringify({ version: 1, revisions }, null, 2) + '\n');
      return { entry, skillVersion: resultVersion };
    });
  }

  async getRevision(agentId, name, revisionId) {
    const file = this.#skillFile(agentId, name);
    const data = await readJson(file, { version: 1, revisions: [] });
    const revisions = Array.isArray(data?.revisions) ? data.revisions : [];
    return revisions.find(r => r.id === revisionId) ?? null;
  }

  async listReferences(agentId) {
    const data = await readJson(this.#refFile(agentId), { version: 1, items: [] });
    return Array.isArray(data?.items) ? data.items : [];
  }

  async setReferences(agentId, items) {
    return this.#enqueue(async () => {
      await mkdir(this.refRoot, { recursive: true, mode: 0o700 });
      const clean = Array.isArray(items) ? items : [];
      await writePrivate(this.#refFile(agentId), JSON.stringify({ version: 1, items: clean }, null, 2) + '\n');
      return clean;
    });
  }

  async removeReferenceItem(agentId, itemId) {
    return this.#enqueue(async () => {
      await mkdir(this.refRoot, { recursive: true, mode: 0o700 });
      const data = await readJson(this.#refFile(agentId), { version: 1, items: [] });
      const items = Array.isArray(data?.items) ? data.items : [];
      const next = items.filter(it => it?.id !== itemId);
      await writePrivate(this.#refFile(agentId), JSON.stringify({ version: 1, items: next }, null, 2) + '\n');
      return { items: next, removed: next.length !== items.length };
    });
  }

  async removeAgents(agentIds) {
    const doomed = (agentIds ?? []).filter(id => AGENT_ID_RE.test(String(id ?? '')));
    if (!doomed.length) return;
    await this.#enqueue(async () => {
      for (const id of doomed) {
        await rm(join(this.root, id), { recursive: true, force: true }).catch(() => {});
        await rm(join(this.refRoot, `${id}.json`), { force: true }).catch(() => {});
      }
    });
  }
}
