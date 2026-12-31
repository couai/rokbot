/**
 * Native Magpie / OpenCode 1.x Provider Plugin Host for @rokbot/host-native.
 *
 * Supports installing, loading, signing into, syncing models from, reading usage
 * quotas from, and routing inference requests through real @magpie-community/*
 * (and compatible OpenCode 1.x) npm plugins directly inside Host.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { OAuthAccountSummary, SyncedModelEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, notFound } from '../util/http.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import {
  authMethodsFor,
  cancelAuthSession,
  cancelAuthSessionsForPackage,
  completeAuth,
  completedAuthResult,
  getAuthSession,
  prunePendingSessions,
  startPendingAuth,
  upsertAuthAccount,
  type PendingAuthSession,
} from './magpie/auth.js';
import { listMarketplace, subscriptionProviders } from './magpie/catalog.js';
import { installFromTarballBuffer, installPackage } from './magpie/installer.js';
import { createPluginInputShim, loadPlugin } from './magpie/loader.js';
import { createRuntimeFetch, fetchModels, fetchUsage } from './magpie/runtime.js';
import type {
  InstalledMagpiePluginRecord,
  MagpieAuthMethodInfo,
  MagpieCuratedPluginMeta,
  MagpieMarketplaceItem,
  MagpiePluginHostOptions,
  MagpieSubscriptionEntry,
  MagpieUsageResult,
  RawPluginHookBundle,
} from './magpie/types.js';
import type { ModelOAuthManager } from './oauth-providers.js';
import type { FetchLike } from './providers/types.js';

export { CURATED_MAGPIE_PLUGINS, MAGPIE_MARKET_URL } from './magpie/catalog.js';
export { parseNpmPackageSpec } from './magpie/installer.js';
export type {
  InstalledMagpiePluginRecord,
  MagpieAuthMethodInfo,
  MagpieAuthPrompt,
  MagpieCuratedPluginMeta,
  MagpieMarketplaceItem,
  MagpiePluginHostOptions,
  MagpiePluginProviderSummary,
  MagpieSubscriptionEntry,
  MagpieUsageResult,
  MagpieUsageWindowResult,
} from './magpie/types.js';

const PLUGINS_SCOPE = 'magpie_provider_plugins';
const AUTH_BLOBS_SCOPE = 'magpie_plugin_auth_blobs';

export class MagpiePluginHost {
  private readonly dataDir: string;
  private readonly pluginsRoot: string;
  private readonly fetchImpl: FetchLike;
  private readonly npmRegistry: string;
  private readonly onAccountConnected?: MagpiePluginHostOptions['onAccountConnected'];
  private readonly authScope = new AsyncLocalStorage<{ providerId: string; accountId: string }>();
  private readonly loadedByPkg = new Map<string, RawPluginHookBundle[]>();
  private readonly providerIndex = new Map<string, RawPluginHookBundle>();
  private readonly pendingSessions = new Map<string, PendingAuthSession>();
  private marketCache: { items: MagpieCuratedPluginMeta[]; fetchedAtMs: number } | null = null;

  constructor(
    private readonly db: HostDatabase,
    private readonly oauthManager: ModelOAuthManager,
    opts: MagpiePluginHostOptions = {},
  ) {
    this.dataDir = opts.dataDir ?? db.dataDir;
    this.pluginsRoot = path.join(this.dataDir, 'magpie-plugins');
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.npmRegistry = (
      opts.npmRegistry ||
      process.env.ROKBOT_NPM_REGISTRY ||
      process.env.npm_config_registry ||
      'https://registry.npmjs.org'
    ).replace(/\/+$/, '');
    this.onAccountConnected = opts.onAccountConnected;
  }

  private getRecordsMap(): Record<string, InstalledMagpiePluginRecord> {
    return this.db.getJsonScope<Record<string, InstalledMagpiePluginRecord>>(PLUGINS_SCOPE, {});
  }

  private saveRecordsMap(map: Record<string, InstalledMagpiePluginRecord>): void {
    this.db.setJsonScope(PLUGINS_SCOPE, map);
  }

  readStoredAuth(accountId: string): Record<string, unknown> | null {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    const blob = blobs[accountId];
    if (!blob) return null;
    try {
      const plain = decryptVaultSecret(this.dataDir, blob);
      if (!plain) return null;
      const parsed = JSON.parse(plain) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  saveStoredAuth(accountId: string, authPayload: Record<string, unknown>): void {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    blobs[accountId] = encryptVaultSecret(this.dataDir, JSON.stringify(authPayload));
    this.db.setJsonScope(AUTH_BLOBS_SCOPE, blobs);
  }

  deleteStoredAuth(accountId: string): void {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    if (accountId in blobs) {
      delete blobs[accountId];
      this.db.setJsonScope(AUTH_BLOBS_SCOPE, blobs);
    }
  }

  listInstalled(): InstalledMagpiePluginRecord[] {
    const map = this.getRecordsMap();
    return Object.values(map).sort((a, b) => a.installedAtMs - b.installedAtMs);
  }

  listInstalledSubscriptionProviders(): MagpieSubscriptionEntry[] {
    return subscriptionProviders(this.listInstalled());
  }

  getProviderDisplayName(magpieProviderId: string): string | null {
    const loaded = this.providerIndex.get(magpieProviderId);
    if (loaded) return loaded.summary.name;
    for (const rec of this.listInstalled()) {
      const hit = rec.providers.find((p) => p.providerId === magpieProviderId);
      if (hit) return hit.name;
    }
    return null;
  }

  async listMarketplace(opts: { refresh?: boolean } = {}): Promise<MagpieMarketplaceItem[]> {
    return listMarketplace({
      fetchImpl: (url, init) => this.fetchImpl(url, init),
      marketCache: this.marketCache,
      saveMarketCache: (cache) => { this.marketCache = cache; },
      getRecordsMap: () => this.getRecordsMap(),
    }, opts);
  }

  async installPackage(pkgSpec: string): Promise<InstalledMagpiePluginRecord> {
    return installPackage({
      npmRegistry: this.npmRegistry,
      fetchImpl: (url, init) => this.fetchImpl(url, init),
      installFromTarballBuffer: (name, version, buf) => this.installFromTarballBuffer(name, version, buf),
    }, pkgSpec);
  }

  async installFromTarballBuffer(
    pkgName: string,
    version: string,
    tarballBuf: Buffer,
  ): Promise<InstalledMagpiePluginRecord> {
    return installFromTarballBuffer({
      pluginsRoot: this.pluginsRoot,
      getRecordsMap: () => this.getRecordsMap(),
      saveRecordsMap: (map) => this.saveRecordsMap(map),
      loadPlugin: (name, force) => this.loadPlugin(name, force),
    }, pkgName, version, tarballBuf);
  }

  private createPluginInputShim() {
    return createPluginInputShim(this.dataDir, this.authScope, (id, auth) => this.saveStoredAuth(id, auth));
  }

  private evictPackageFromCache(pkgName: string): void {
    const prev = this.loadedByPkg.get(pkgName);
    if (prev) {
      for (const b of prev) {
        if (this.providerIndex.get(b.providerId) === b) {
          this.providerIndex.delete(b.providerId);
        }
      }
      this.loadedByPkg.delete(pkgName);
    }
  }

  async loadPlugin(pkgName: string, forceReload = false): Promise<RawPluginHookBundle[]> {
    return loadPlugin({
      pluginsRoot: this.pluginsRoot,
      loadedByPkg: this.loadedByPkg,
      providerIndex: this.providerIndex,
      getRecordsMap: () => this.getRecordsMap(),
      evictPackageFromCache: (name) => this.evictPackageFromCache(name),
      createPluginInputShim: () => this.createPluginInputShim(),
    }, pkgName, forceReload);
  }

  private async ensureProviderLoaded(magpieProviderId: string): Promise<RawPluginHookBundle> {
    const cached = this.providerIndex.get(magpieProviderId);
    if (cached) return cached;

    for (const rec of this.listInstalled()) {
      if (!rec.enabled) continue;
      if (rec.providers.some((p) => p.providerId === magpieProviderId)) {
        await this.loadPlugin(rec.packageName);
        const found = this.providerIndex.get(magpieProviderId);
        if (found) return found;
      }
    }
    throw notFound(`Magpie provider plugin not found or disabled: ${magpieProviderId}`);
  }

  async getAuthMethods(magpieProviderId: string): Promise<MagpieAuthMethodInfo[]> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    return authMethodsFor(bundle);
  }

  private async finalizeAuthSuccess(
    bundle: RawPluginHookBundle,
    authObj: Record<string, unknown>,
  ): Promise<{ account: OAuthAccountSummary; linkedProviderId: string }> {
    const { account, linkedProviderId, storedPayload } = upsertAuthAccount(this.oauthManager, bundle, authObj);
    this.saveStoredAuth(account.id, storedPayload);

    if (this.onAccountConnected) {
      await this.onAccountConnected({
        accountId: account.id,
        providerId: linkedProviderId,
        oauthProviderId: `magpie:${bundle.providerId}`,
      });
    }

    return { account, linkedProviderId };
  }

  async startAuth(
    magpieProviderId: string,
    methodIndex = 0,
    inputs: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    prunePendingSessions(this.pendingSessions);
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const methods = Array.isArray(bundle.auth.methods) ? bundle.auth.methods : [];
    const m = (methods[methodIndex] ?? methods[0]) as Record<string, unknown> | undefined;
    if (!m) throw badRequest(`Plugin provider ${magpieProviderId} exposes no sign-in methods`);

    const authType = m.type === 'oauth' ? 'oauth' : 'api';
    if (authType === 'api') {
      let result: Record<string, unknown> | null = null;
      if (typeof m.authorize === 'function') {
        const out = (await m.authorize(inputs, { signal: new AbortController().signal })) as Record<string, unknown>;
        if (!out || out.type !== 'success') {
          throw badRequest(String(out?.error || 'API sign-in failed'));
        }
        result = out;
      } else {
        const key = String(inputs.key ?? inputs.apiKey ?? '').trim();
        if (!key) throw badRequest('API key is required');
        result = { type: 'api', key };
      }
      return completedAuthResult(await this.finalizeAuthSuccess(bundle, result));
    }

    if (typeof m.authorize !== 'function') {
      throw badRequest(`OAuth method for ${magpieProviderId} has no authorize() handler`);
    }

    const abortController = new AbortController();
    const prompts = Array.isArray(m.prompts) ? m.prompts : [];
    const authRes = (await m.authorize(
      prompts.length > 0 ? inputs : undefined,
      { signal: abortController.signal },
    )) as Record<string, unknown>;

    if (!authRes || typeof authRes !== 'object') {
      throw badRequest('Plugin authorize() returned empty response');
    }
    if (authRes.type === 'failed') {
      throw badRequest(String(authRes.error || 'Plugin authorization failed'));
    }
    if (authRes.type === 'success') {
      return completedAuthResult(await this.finalizeAuthSuccess(bundle, authRes));
    }

    return startPendingAuth({
      pendingSessions: this.pendingSessions,
      finalizeAuthSuccess: (provider, auth) => this.finalizeAuthSuccess(provider, auth),
    }, bundle, authRes, abortController);
  }

  getAuthSession(sessionId: string): Record<string, unknown> {
    return getAuthSession(this.pendingSessions, sessionId);
  }

  async completeAuth(sessionId: string, code: string): Promise<Record<string, unknown>> {
    return completeAuth({
      pendingSessions: this.pendingSessions,
      ensureProviderLoaded: (id) => this.ensureProviderLoaded(id),
      finalizeAuthSuccess: (bundle, auth) => this.finalizeAuthSuccess(bundle, auth),
    }, sessionId, code);
  }

  cancelAuthSession(sessionId: string): { ok: true } {
    return cancelAuthSession(this.pendingSessions, sessionId);
  }

  async createRuntimeFetch(
    magpieProviderId: string,
    accountId: string,
    ctx?: { sessionId?: string; modelId?: string; agentId?: string },
  ): Promise<{
    baseUrl: string;
    apiKey: string;
    headers: Record<string, string>;
    fetchImpl?: FetchLike;
  }> {
    return createRuntimeFetch({
      authScope: this.authScope,
      ensureProviderLoaded: (id) => this.ensureProviderLoaded(id),
      readStoredAuth: (id) => this.readStoredAuth(id),
    }, magpieProviderId, accountId, ctx);
  }

  async fetchModels(magpieProviderId: string, accountId: string): Promise<SyncedModelEntry[]> {
    return fetchModels({
      authScope: this.authScope,
      ensureProviderLoaded: (id) => this.ensureProviderLoaded(id),
      readStoredAuth: (id) => this.readStoredAuth(id),
    }, magpieProviderId, accountId);
  }

  async fetchUsage(magpieProviderId: string, accountId: string): Promise<MagpieUsageResult> {
    return fetchUsage({
      authScope: this.authScope,
      ensureProviderLoaded: (id) => this.ensureProviderLoaded(id),
      readStoredAuth: (id) => this.readStoredAuth(id),
    }, magpieProviderId, accountId);
  }

  togglePlugin(pkgName: string, enabled: boolean): InstalledMagpiePluginRecord {
    const map = this.getRecordsMap();
    const rec = map[pkgName];
    if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
    rec.enabled = enabled;
    rec.updatedAtMs = Date.now();
    map[pkgName] = rec;
    this.saveRecordsMap(map);
    if (!enabled) {
      this.evictPackageFromCache(pkgName);
      cancelAuthSessionsForPackage(this.pendingSessions, pkgName);
    }
    return rec;
  }

  uninstallPlugin(pkgName: string): { ok: true; packageName: string } {
    const map = this.getRecordsMap();
    const rec = map[pkgName];
    if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
    this.evictPackageFromCache(pkgName);
    cancelAuthSessionsForPackage(this.pendingSessions, pkgName);
    delete map[pkgName];
    this.saveRecordsMap(map);
    const targetDir = path.join(this.pluginsRoot, rec.dirName);
    if (targetDir.startsWith(path.resolve(this.pluginsRoot) + path.sep)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return { ok: true, packageName: pkgName };
  }
}
