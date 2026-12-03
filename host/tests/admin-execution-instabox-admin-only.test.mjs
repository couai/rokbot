import assert from 'node:assert/strict';
import test from 'node:test';

import { adminExtensions } from '../server/admin-extensions.mjs';

/** A response stand-in that records what the handler wrote. */
function fakeResponse() {
  const headers = new Map();
  return {
    status: null,
    body: null,
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    writeHead(status) { this.status = status; return this; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); return this; },
  };
}

const deps = (executionNode) => ({
  harness: {}, skills: {}, executionNode, plugins: {}, webhooks: {}, verifyAgent: () => null,
  sharing: {}, federation: {}, mediaSettings: {}, webSettings: {}, webServices: {}, prompts: {},
});

test('POST /admin/api/execution/instabox is administrator-only even when the console session already passed', async () => {
  let onboarded = 0;
  const executionNode = {
    onboardInstabox: async () => { onboarded += 1; return { ok: true }; },
  };
  const request = () => ({
    method: 'POST', url: '/admin/api/execution/instabox',
    headers: { 'content-type': 'application/json', 'content-length': '2' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); },
  });
  const response = fakeResponse();
  await assert.rejects(
    () => adminExtensions(request(), response, '/admin/api/execution/instabox', {
      ...deps(executionNode), isAdmin: false, userId: 'u_member',
    }),
    (error) => error.status === 403 && /仅管理员/.test(error.message),
  );
  assert.equal(onboarded, 0, 'a member never reaches the provider');

  const okResponse = fakeResponse();
  const handled = await adminExtensions(request(), okResponse, '/admin/api/execution/instabox', {
    ...deps(executionNode), isAdmin: true,
  });
  assert.equal(handled, true);
  assert.equal(okResponse.status, 200);
  assert.equal(onboarded, 1, 'the administrator still onboards');
});
