import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Connectors } from '../server/connectors.mjs';
import { OAuthAppDirectory, OAUTH_APPS } from '../server/oauth-app-catalog.mjs';

const LOOPBACK = 'http://127.0.0.1:18080';
const DEPLOY = 'https://bot.example.com';

async function host(t, { deployOrigin = DEPLOY, fetcher } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-oauth-apps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const connectors = await new Connectors(dir, { deployOrigin: () => deployOrigin, ...(fetcher ? { fetcher } : {}) }).load();
  t.after(() => connectors.close());
  return { connectors, dir };
}
const admin = { kind: 'admin', hash: 'test-hash' };
const rpc = (connectors, method, args = {}, origin = LOOPBACK) => connectors.original(method, args, origin, admin);

test('the directory lists every official entry and never a credential', async t => {
  const { connectors } = await host(t);
  const list = await rpc(connectors, 'listOAuthApps');
  const entries = list.directory.flatMap(group => group.entries);
  assert.equal(entries.length, 10);
  assert.deepEqual(entries.map(entry => entry.id), [
    'oauth-gmail', 'oauth-google-calendar', 'oauth-google-drive', 'oauth-google-docs', 'oauth-google-sheets',
    'oauth-outlook-mail', 'oauth-outlook-calendar', 'oauth-notion', 'oauth-github', 'oauth-linear',
  ]);
  for (const entry of entries) {
    assert.equal(entry.added, false);
    assert.ok(entry.name.en && entry.name['zh-CN']);
    assert.ok(entry.tools.length > 0);
    assert.ok(entry.tools.every(tool => ['read', 'write'].includes(tool.tier)));
    const serialized = JSON.stringify(entry);
    assert.doesNotMatch(serialized, /client_?secret"|access_token|refresh_token/i);
  }
  // Categories follow the official grouping.
  assert.deepEqual(list.categories.map(category => category.id), ['office', 'comm', 'dev', 'data', 'sales', 'finance', 'design']);
  // Gmail and Google Calendar are separate entries: connecting mail does not connect calendar.
  const gmail = entries.find(entry => entry.id === 'oauth-gmail');
  assert.deepEqual(gmail.scopes.read, ['https://www.googleapis.com/auth/gmail.readonly']);
  assert.ok(!gmail.scopes.write.some(scope => scope.includes('gmail.readonly')));
  const outlook = entries.find(entry => entry.id === 'oauth-outlook-mail');
  assert.match(outlook.notice['zh-CN'], /Mail\.ReadWrite/);
});

test('adding an entry is not connecting it, and the clear flag appears in every listing', async t => {
  const { connectors } = await host(t);
  const added = await rpc(connectors, 'addOAuthApp', { appId: 'oauth-gmail' });
  assert.equal(added.created, true);
  assert.equal(added.app.added, true);
  assert.equal(added.app.authorizationStatus, 'needs_auth');
  assert.equal((await rpc(connectors, 'addOAuthApp', { appId: 'oauth-gmail' })).created, false);

  // Connected-apps list: added but unauthenticated is needs_auth, never connected.
  const state = await rpc(connectors, 'getMcpState');
  const server = state.servers.find(item => item.name === 'oauth-gmail');
  assert.equal(server.status, 'needsAuth');
  assert.deepEqual(server.statusDetail, { kind: 'authentication_required' });

  // Write tools start disabled; read tools stay available.
  assert.deepEqual(added.app.tools.filter(tool => tool.tier === 'read').map(tool => tool.name),
    ['gmail_search_threads', 'gmail_get_thread']);
  const tools = await connectors.internal('list-tools', { identifiers: ['oauth-gmail'], includeDisabled: false });
  assert.deepEqual(tools[0].tools.map(tool => tool.toolName), ['gmail_search_threads', 'gmail_get_thread']);
  assert.equal(tools[0].status, 'needsAuth');

  // Install through the shared connected-apps path is the same as add.
  const catalog = await rpc(connectors, 'getMcpCatalog');
  assert.equal(catalog.filter(card => card.category !== 'Host').length, 10);
});

test('the connect URL always returns to the deployment domain, never to loopback', async t => {
  const { connectors } = await host(t);
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-gmail' });
  await rpc(connectors, 'setOAuthAppClient', { appId: 'oauth-gmail', clientId: 'test-client.apps.googleusercontent.com', clientSecret: 'test-secret' });
  const started = await rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-gmail' });
  assert.equal(started.status, 'started');
  assert.equal(started.redirectUri, `${DEPLOY}/connectors/oauth/callback`);
  const url = new URL(started.authorizationUrl);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), `${DEPLOY}/connectors/oauth/callback`);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);

  // Once a write tool is enabled the next consent asks for the write scopes too.
  const toggled = await rpc(connectors, 'setOAuthAppTool', { appId: 'oauth-gmail', toolName: 'gmail_create_draft', enabled: true });
  assert.equal(toggled.changed, true);
  const again = await rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-gmail', forceReauth: true });
  const scope = new URL(again.authorizationUrl).searchParams.get('scope');
  assert.match(scope, /gmail\.readonly/);
  assert.match(scope, /gmail\.compose/);

  // A missing client is reported before a consent screen is opened.
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-google-docs' });
  await assert.rejects(rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-google-docs' }), /OAuth Client ID/);
});

test('without a deployment domain the UI is told which configuration is missing instead of failing silently', async t => {
  const { connectors } = await host(t, { deployOrigin: null });
  const list = await rpc(connectors, 'listOAuthApps');
  assert.equal(list.deploy.deployOrigin, null);
  assert.equal(list.deploy.ready, false);
  assert.equal(list.deploy.hint, 'deploy-domain-is-loopback');
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-gmail' });
  await rpc(connectors, 'setOAuthAppClient', { appId: 'oauth-gmail', clientId: 'test-client.apps.googleusercontent.com' });
  // Linear registers its own client, so it reaches the metadata step without one.
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-linear' });
  // A fixed-endpoint provider refuses before opening a browser.
  await assert.rejects(rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-gmail' }), /部署域名/);
  // A discovery provider cannot even learn its endpoints without a callback address.
  await assert.rejects(rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-linear' }), /部署域名/);


  // The admin connector listing still shows the callback it would use.
  const listing = await connectors.route('admin', 'GET', '/admin/api/connectors', {}, LOOPBACK, admin);
  assert.equal(listing.redirectUri, `${LOOPBACK}/connectors/oauth/callback`);
  assert.equal(listing.deploy.hint, 'deploy-domain-is-loopback');
});

test('the callback validates state, stores tokens per account and reports the account back', async t => {
  const tokenRequests = [];
  const fetcher = async (url, init = {}) => {
    tokenRequests.push({ url: String(url), body: init.body });
    return new Response(JSON.stringify({ access_token: 'ya29.test-access', refresh_token: 'refresh-test', token_type: 'Bearer', expires_in: 3600 }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { connectors, dir } = await host(t, { fetcher });
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-gmail' });
  await rpc(connectors, 'setOAuthAppClient', { appId: 'oauth-gmail', clientId: 'test-client.apps.googleusercontent.com', clientSecret: 'test-secret' });
  const started = await rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-gmail' });

  // A forged or reused state is rejected.
  await assert.rejects(connectors.oauth.complete(new URLSearchParams({ state: 'A'.repeat(43), code: 'abc' })), /授权状态不存在/);
  const result = await connectors.oauth.complete(new URLSearchParams({ state: started.stateId, code: 'auth-code' }));
  assert.equal(result.ok, true);
  assert.equal(tokenRequests.length, 1);
  assert.match(String(tokenRequests[0].url), /oauth2\.googleapis\.com\/token/);
  assert.equal(new URLSearchParams(tokenRequests[0].body).get('redirect_uri'), `${DEPLOY}/connectors/oauth/callback`);
  await assert.rejects(connectors.oauth.complete(new URLSearchParams({ state: started.stateId, code: 'auth-code' })), /授权状态不存在/);

  const view = await rpc(connectors, 'getOAuthApp', { appId: 'oauth-gmail' });
  assert.equal(view.authorizationStatus, 'connected');
  assert.equal(view.accounts.length, 1);
  assert.equal(view.accounts[0].connected, true);
  const state = await rpc(connectors, 'getMcpState');
  const server = state.servers.find(item => item.name === 'oauth-gmail');
  assert.equal(server.status, 'connected');
  assert.equal(server.activeAccountKey, view.accounts[0].key);

  // Neither the catalog on disk nor a client-facing payload carries the token.
  const stored = await readFile(join(dir, 'connectors', 'catalog.json'), 'utf8');
  assert.doesNotMatch(stored, /ya29\.test-access|refresh-test/);
  assert.doesNotMatch(JSON.stringify(await rpc(connectors, 'listOAuthApps')), /ya29\.test-access/);

  // Labels and the active account are per connection.
  const labelled = await rpc(connectors, 'renameOAuthAppAccount', { appId: 'oauth-gmail', accountKey: view.accounts[0].key, label: '工作 Gmail' });
  assert.equal(labelled.accounts[0].label, '工作 Gmail');
  await assert.rejects(rpc(connectors, 'renameOAuthAppAccount', { appId: 'oauth-gmail', accountKey: view.accounts[0].key, label: 'x'.repeat(41) }), /标签/);
  const removed = await rpc(connectors, 'removeOAuthAppAccount', { appId: 'oauth-gmail', accountKey: view.accounts[0].key });
  assert.equal(removed.accounts.length, 0);
  assert.equal(removed.authorizationStatus, 'needs_auth');
  const after = await rpc(connectors, 'getMcpState');
  assert.equal(after.servers.find(item => item.name === 'oauth-gmail').status, 'needsAuth');
});

test('tool switches persist and drive both the runtime list and the official permissions call', async t => {
  const { connectors } = await host(t);
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-google-drive' });
  const off = await rpc(connectors, 'setOAuthAppTool', { appId: 'oauth-google-drive', toolName: 'drive_upload_file', enabled: false });
  assert.equal(off.changed, false, 'write tools are already off');
  const on = await rpc(connectors, 'setOAuthAppTool', { appId: 'oauth-google-drive', toolName: 'drive_upload_file', enabled: true });
  assert.equal(on.changed, true);
  const list = await connectors.internal('list-tools', { identifiers: ['oauth-google-drive'], includeDisabled: false });
  assert.ok(list[0].tools.some(tool => tool.toolName === 'drive_upload_file'));

  const mobile = await connectors.mobile('GetGrokBotMcpToolPermissions', {}, LOOPBACK, admin);
  const server = mobile.servers.find(item => item.serverIdentifier === 'host-oauth-google-drive');
  assert.ok(!server.disabledTools.includes('drive_upload_file'));
  await connectors.mobile('SetGrokBotMcpToolPermissions', { serverId: 'oauth-google-drive', tools: { drive_upload_file: 'BLOCKED' } }, LOOPBACK, admin);
  const after = await connectors.mobile('GetGrokBotMcpToolPermissions', {}, LOOPBACK, admin);
  assert.ok(after.servers.find(item => item.serverIdentifier === 'host-oauth-google-drive').disabledTools.includes('drive_upload_file'));
});

test('built-in entries stay visible but never claim to be connected', async t => {
  const { connectors } = await host(t);
  // Simulate a first-party entry present in the store without a Host-side relay.
  await connectors.store.mutate(data => {
    data.oauthApps.push({ id: 'oauth-notion', addedAt: Date.now(), accounts: { next: 1, items: [] }, disabledTools: [], builtinPending: true });
  }, { configuration: false });
  const state = await rpc(connectors, 'getMcpState');
  const server = state.servers.find(item => item.name === 'oauth-notion');
  assert.equal(server.status, 'needsAuth');
  assert.deepEqual(server.statusDetail, { kind: 'product_managed' });
  await assert.rejects(rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-notion' }), /官方客户端/);
});

test('discovery-based entries register a client and use the metadata endpoints', async t => {
  const seen = [];
  const fetcher = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method ?? 'GET' });
    const text = String(url);
    if (text.startsWith('https://mcp.linear.app/.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://auth.linear.example'] }), { status: 200 });
    }
    if (text.includes('/.well-known/oauth-authorization-server')) {
      return new Response(JSON.stringify({ authorization_endpoint: 'https://auth.linear.example/authorize',
        token_endpoint: 'https://auth.linear.example/token', registration_endpoint: 'https://auth.linear.example/register' }), { status: 200 });
    }
    if (text.endsWith('/register')) {
      return new Response(JSON.stringify({ client_id: 'registered-client' }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  };
  const { connectors } = await host(t, { fetcher });
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-linear' });
  const started = await rpc(connectors, 'authenticateMcpServer', { serverId: 'oauth-linear' });
  const url = new URL(started.authorizationUrl);
  assert.equal(url.origin, 'https://auth.linear.example');
  assert.equal(url.searchParams.get('client_id'), 'registered-client');
  assert.equal(url.searchParams.get('redirect_uri'), `${DEPLOY}/connectors/oauth/callback`);
  const registration = seen.find(item => item.url.endsWith('/register'));
  assert.equal(registration.method, 'POST');
  // The registered client is local state, not part of the repository definition.
  const { connectors: other } = await host(t);
  assert.equal((await rpc(other, 'listOAuthApps')).directory.flatMap(group => group.entries).find(entry => entry.id === 'oauth-linear').provider, 'linear');
});

test('a pasted access token connects an account without a browser round-trip', async t => {
  const { connectors } = await host(t);
  await rpc(connectors, 'addOAuthApp', { appId: 'oauth-github' });
  const view = await rpc(connectors, 'setOAuthAppToken', { appId: 'oauth-github', token: 'ghu_test_token' });
  assert.equal(view.authorizationStatus, 'connected');
  assert.equal(view.accounts[0].connected, true);
  await assert.rejects(rpc(connectors, 'setOAuthAppToken', { appId: 'oauth-github', token: 'bad\ntoken' }), /访问令牌/);
});

test('deploy origin parsing only accepts bare HTTP(S) origins', () => {
  assert.equal(OAuthAppDirectory.normalizeDeployOrigin('https://bot.example.com/'), 'https://bot.example.com');
  assert.equal(OAuthAppDirectory.normalizeDeployOrigin('https://bot.example.com:8443/admin'), 'https://bot.example.com:8443');
  assert.equal(OAuthAppDirectory.normalizeDeployOrigin('ftp://bot.example.com'), null);
  assert.equal(OAuthAppDirectory.normalizeDeployOrigin('https://user:pass@bot.example.com'), null);
  assert.equal(OAuthAppDirectory.normalizeDeployOrigin(''), null);
  assert.equal(OAuthAppDirectory.redirectUri('', 'https://bot.example.com'), 'https://bot.example.com/connectors/oauth/callback');
  assert.throws(() => OAuthAppDirectory.redirectUri('http://localhost:18080', null), /部署域名/);
  assert.equal(OAUTH_APPS.length, 8);
});
