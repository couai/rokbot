import fs from 'node:fs';
import path from 'node:path';
import { safeJsonParse, writePrivateFile } from './util.mjs';

export class HostApiError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.name = 'HostApiError';
    this.status = status;
    this.body = body;
  }
}

export class HostAdminClient {
  constructor({ origin, home, passwordProvider } = {}) {
    this.origin = String(origin || 'http://127.0.0.1:18990').replace(/\/+$/, '');
    this.home = home;
    this.passwordProvider = passwordProvider;
    this.sessionFile = home ? path.join(home, '.admin-session.json') : null;
    this.cookie = this._loadCachedCookie();
  }

  _loadCachedCookie() {
    if (!this.sessionFile || !fs.existsSync(this.sessionFile)) return '';
    const parsed = safeJsonParse(fs.readFileSync(this.sessionFile, 'utf8'), null);
    if (!parsed || typeof parsed !== 'object') return '';
    return typeof parsed[this.origin] === 'string' ? parsed[this.origin] : '';
  }

  _saveCachedCookie(cookie) {
    this.cookie = cookie || '';
    if (!this.sessionFile) return;
    let map = {};
    if (fs.existsSync(this.sessionFile)) {
      map = safeJsonParse(fs.readFileSync(this.sessionFile, 'utf8'), {}) || {};
    }
    if (cookie) map[this.origin] = cookie;
    else delete map[this.origin];
    try {
      writePrivateFile(this.sessionFile, `${JSON.stringify(map, null, 2)}\n`);
    } catch {
      // ignore if home is read-only
    }
  }

  clearSession() {
    this._saveCachedCookie('');
  }

  async _fetchJson(urlPath, { method = 'GET', body, timeoutMs = 15_000, auth = true, retryOn401 = true } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && method !== 'HEAD') headers['x-rokbot-csrf'] = '1';
    if (auth && this.cookie) headers.Cookie = this.cookie;

    const res = await fetch(`${this.origin}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    const json = text ? safeJsonParse(text, {}) : {};

    if (res.status === 401 && auth && retryOn401 && this.passwordProvider) {
      this._saveCachedCookie('');
      await this.ensureAuthenticated();
      return this._fetchJson(urlPath, { method, body, timeoutMs, auth, retryOn401: false });
    }

    if (!res.ok) {
      throw new HostApiError(res.status, json?.error || json?.message || `HTTP ${res.status}`, json);
    }
    return { status: res.status, headers: res.headers, data: json };
  }

  async health(timeoutMs = 3_000) {
    try {
      const r = await this._fetchJson('/health', { auth: false, timeoutMs });
      return r.data;
    } catch {
      return null;
    }
  }

  async status() {
    const r = await this._fetchJson('/admin/api/status', { auth: false });
    return r.data;
  }

  async session() {
    const r = await this._fetchJson('/admin/api/session', { retryOn401: false });
    return r.data;
  }

  async login(password, username = 'admin') {
    const r = await this._fetchJson('/admin/api/login', {
      method: 'POST',
      auth: false,
      retryOn401: false,
      body: { username, password },
    });
    const setCookie = r.headers.get('set-cookie') || '';
    const pair = setCookie.split(';')[0]?.trim() || '';
    if (pair) this._saveCachedCookie(pair);
    return r.data;
  }

  async setupFirstRun({ username = 'admin', displayName = 'Admin', password, setupToken } = {}) {
    const r = await this._fetchJson('/admin/api/setup', {
      method: 'POST',
      auth: false,
      retryOn401: false,
      body: { username, displayName, password, ...(setupToken ? { setupToken } : {}) },
    });
    const setCookie = r.headers.get('set-cookie') || '';
    const pair = setCookie.split(';')[0]?.trim() || '';
    if (pair) this._saveCachedCookie(pair);
    return r.data;
  }

  async ensureAuthenticated() {
    const sess = await this.session().catch(() => null);
    if (sess?.authenticated) return sess;
    if (sess?.initialized === false) {
      throw new HostApiError(409, 'Host 尚未初始化管理员账号，请先执行初始化向导');
    }
    const envPw = process.env.ROKBOT_ADMIN_PASSWORD || '';
    const filePw =
      process.env.ROKBOT_ADMIN_PASSWORD_FILE && fs.existsSync(process.env.ROKBOT_ADMIN_PASSWORD_FILE)
        ? fs.readFileSync(process.env.ROKBOT_ADMIN_PASSWORD_FILE, 'utf8').trim()
        : '';
    const pw = envPw || filePw || (this.passwordProvider ? await this.passwordProvider() : '');
    if (!pw) {
      throw new HostApiError(401, '需要管理员密码（请设置 ROKBOT_ADMIN_PASSWORD 或交互输入）');
    }
    return this.login(pw, process.env.ROKBOT_ADMIN_USER || 'admin');
  }

  async getModelConfig() {
    return (await this._fetchJson('/admin/api/model')).data;
  }

  async saveModelConfig(config) {
    return (await this._fetchJson('/admin/api/model', { method: 'PUT', body: config })).data;
  }

  async testModelProfile(profileId) {
    return (await this._fetchJson('/admin/api/model/test', { method: 'POST', body: { profileId }, timeoutMs: 30_000 })).data;
  }

  async listAgents() {
    return (await this._fetchJson('/admin/api/agents')).data;
  }

  async getBoxConfig() {
    return (await this._fetchJson('/admin/api/box/config')).data;
  }

  async saveBoxConfig(patch) {
    return (await this._fetchJson('/admin/api/box/config', { method: 'PUT', body: patch })).data;
  }

  async runBoxDoctor() {
    return (await this._fetchJson('/admin/api/box/doctor', { method: 'POST', body: '{}' })).data;
  }

  async getBoxRegistry() {
    return (await this._fetchJson('/admin/api/boxes')).data;
  }

  async setBotBoxBinding(agentId, boxId) {
    return (await this._fetchJson(`/admin/api/boxes/bindings/${encodeURIComponent(agentId)}`, { method: 'PUT', body: { boxId } })).data;
  }

  async getMediaConfig() {
    return (await this._fetchJson('/admin/api/voice/config')).data;
  }

  async saveMediaConfig(patch) {
    return (await this._fetchJson('/admin/api/voice/config', { method: 'PUT', body: patch })).data;
  }

  async getNetwork() {
    return (await this._fetchJson('/admin/api/network')).data;
  }

  async saveNetwork(patch) {
    return (await this._fetchJson('/admin/api/network', { method: 'PUT', body: patch })).data;
  }

  async getNetworkLink() {
    return (await this._fetchJson('/admin/api/network/link', { method: 'POST', body: '{}' })).data;
  }

  async testNetwork() {
    return (await this._fetchJson('/admin/api/network/test', { method: 'POST', body: '{}', timeoutMs: 35_000 })).data;
  }

  async getUpdatesOverview(refresh = false) {
    return (await this._fetchJson(`/admin/api/updates/overview${refresh ? '?refresh=1' : ''}`, { timeoutMs: 30_000 })).data;
  }

  async applyHostUpdate() {
    return (await this._fetchJson('/admin/api/updates/apply-host', { method: 'POST', body: { refresh: true }, timeoutMs: 120_000 })).data;
  }

  async applyBoxUpdate(image) {
    return (await this._fetchJson('/admin/api/updates/apply-box', { method: 'POST', body: { image: image || undefined }, timeoutMs: 10 * 60_000 })).data;
  }

  async saveBoxUpdaterConfig(patch) {
    return (await this._fetchJson('/admin/api/updates/box/config', { method: 'PUT', body: patch })).data;
  }

  async listDevices() {
    return (await this._fetchJson('/admin/api/devices')).data;
  }

  async revokeDevice(deviceId) {
    return (await this._fetchJson(`/admin/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })).data;
  }

  async deduplicateDevices() {
    return (await this._fetchJson('/admin/api/devices/deduplicate', { method: 'POST', body: '{}' })).data;
  }

  async getUsage(range = 'today') {
    return (await this._fetchJson(`/admin/api/usage?range=${encodeURIComponent(range)}`)).data;
  }
}
