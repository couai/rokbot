import test from 'node:test';
import assert from 'node:assert/strict';

import {
  rewriteBoxDesktopForReply,
  rewriteBoxDesktopForReplyWithBotWindow,
} from '../server/index.mjs';
import { VncTickets } from '../server/vnc.mjs';

test('available bound box rewrites vncUrl/forkVncUrl and attaches running boxState', () => {
  const seen = [];
  const boxRouter = {
    inspectBot(botId) {
      seen.push(['inspectBot', botId]);
      return {
        mode: 'box',
        available: true,
        box: { id: 'box-remote-1', name: 'Remote Box 1', status: 'running', enabled: true },
      };
    },
    desktopUrlForBot(botId) {
      seen.push(['desktopUrlForBot', botId]);
      return 'http://box-remote-1:6081/vnc.html';
    },
  };

  const original = {
    agentId: 'bot-1',
    state: 'running',
    vncUrl: 'http://global-box:6081/vnc.html?token=abc',
    forkVncUrl: 'http://global-box:6082/vnc.html?token=abc',
  };
  const out = rewriteBoxDesktopForReply(original, 'bot-from-request', boxRouter);

  assert.deepEqual(seen, [
    ['inspectBot', 'bot-1'],
    ['desktopUrlForBot', 'bot-1'],
  ]);
  assert.equal(out.vncUrl, 'http://box-remote-1:6081/vnc.html');
  assert.equal(out.forkVncUrl, 'http://box-remote-1:6081/vnc.html');
  assert.deepEqual(out.boxState, {
    state: 'running',
    resolved: true,
    boxId: 'box-remote-1',
    boxName: 'Remote Box 1',
    source: 'registry',
  });
  // Input object is not mutated.
  assert.equal(original.vncUrl, 'http://global-box:6081/vnc.html?token=abc');
  assert.equal(original.boxState, undefined);
});

test('falls back to requestedAgentId when reply lacks agentId', () => {
  const seen = [];
  const boxRouter = {
    inspectBot(botId) {
      seen.push(['inspectBot', botId]);
      return {
        mode: 'box',
        available: true,
        box: { id: 'box-remote-2', name: 'Remote Box 2', status: 'running', enabled: true },
      };
    },
    desktopUrlForBot(botId) {
      seen.push(['desktopUrlForBot', botId]);
      return 'https://box-remote-2.example/vnc/desktop/vnc.html';
    },
  };

  const out = rewriteBoxDesktopForReply(
    {
      state: 'absent',
      vncUrl: 'http://global-box:6081/vnc.html',
    },
    'bot-from-request',
    boxRouter,
  );

  assert.deepEqual(seen, [
    ['inspectBot', 'bot-from-request'],
    ['desktopUrlForBot', 'bot-from-request'],
  ]);
  assert.equal(out.vncUrl, 'https://box-remote-2.example/vnc/desktop/vnc.html');
  assert.equal(out.boxState.resolved, true);
  assert.equal(out.boxState.state, 'running');
  assert.equal(out.boxState.boxId, 'box-remote-2');
});

test('unavailable box clears vncUrl/forkVncUrl and sets absent boxState with reason and code', () => {
  const boxRouter = {
    inspectBot() {
      return {
        mode: 'unavailable',
        available: false,
        code: 'E_BOX_UNAVAILABLE',
        reason: 'Bound box "Remote Box 1" (box-remote-1) is unavailable (status: stopped).',
        box: { id: 'box-remote-1', name: 'Remote Box 1', status: 'stopped', enabled: true },
      };
    },
    desktopUrlForBot() {
      throw new Error('desktopUrlForBot should not be called when unavailable');
    },
  };

  const out = rewriteBoxDesktopForReply(
    {
      agentId: 'bot-1',
      vncUrl: 'http://global-box:6081/vnc.html',
      forkVncUrl: 'http://global-box:6082/vnc.html',
    },
    null,
    boxRouter,
  );

  assert.equal(out.vncUrl, null);
  assert.equal(out.forkVncUrl, null);
  assert.deepEqual(out.boxState, {
    state: 'absent',
    resolved: true,
    boxId: 'box-remote-1',
    boxName: 'Remote Box 1',
    reason: 'Bound box "Remote Box 1" (box-remote-1) is unavailable (status: stopped).',
    code: 'E_BOX_UNAVAILABLE',
  });
});

test('mode none clears vncUrl/forkVncUrl and sets absent boxState with reason', () => {
  const boxRouter = {
    inspectBot() {
      return {
        mode: 'none',
        available: false,
        code: 'E_NO_BOX',
        reason: 'Bot "bot-1" is in no-box mode (executionBoxId="none").',
        box: null,
      };
    },
    desktopUrlForBot() {
      return null;
    },
  };

  const out = rewriteBoxDesktopForReply(
    {
      agentId: 'bot-1',
      vncUrl: 'http://global-box:6081/vnc.html',
      forkVncUrl: 'http://global-box:6082/vnc.html',
    },
    null,
    boxRouter,
  );

  assert.equal(out.vncUrl, null);
  assert.equal(out.forkVncUrl, null);
  assert.deepEqual(out.boxState, {
    state: 'absent',
    resolved: true,
    boxId: null,
    boxName: null,
    reason: 'Bot "bot-1" is in no-box mode (executionBoxId="none").',
    code: 'E_NO_BOX',
  });
});

test('mode box with disabled or stopped box is treated as absent and clears vncUrl/forkVncUrl', () => {
  for (const box of [
    { id: 'box-disabled', name: 'Disabled', status: 'running', enabled: false },
    { id: 'box-stopped', name: 'Stopped', status: 'stopped', enabled: true },
  ]) {
    const boxRouter = {
      inspectBot() {
        return {
          mode: 'box',
          available: true,
          reason: 'Box is not runnable',
          code: 'E_BOX_UNAVAILABLE',
          box,
        };
      },
      desktopUrlForBot() {
        return 'http://should-not-use:6081/vnc.html';
      },
    };

    const out = rewriteBoxDesktopForReply(
      {
        agentId: 'bot-1',
        vncUrl: 'http://global-box:6081/vnc.html',
        forkVncUrl: 'http://global-box:6082/vnc.html',
      },
      null,
      boxRouter,
    );

    assert.equal(out.vncUrl, null);
    assert.equal(out.forkVncUrl, null);
    assert.equal(out.boxState.state, 'absent');
    assert.equal(out.boxState.resolved, true);
    assert.equal(out.boxState.boxId, box.id);
  }
});

test('missing agentId preserves original vncUrl and marks boxState no-agent-id', () => {
  let called = false;
  const boxRouter = {
    inspectBot() {
      called = true;
      return {};
    },
    desktopUrlForBot() {
      called = true;
      return null;
    },
  };

  const out = rewriteBoxDesktopForReply(
    {
      state: 'absent',
      vncUrl: 'http://global-box:6081/vnc.html',
      forkVncUrl: 'http://global-box:6082/vnc.html',
    },
    '',
    boxRouter,
  );

  assert.equal(called, false);
  assert.equal(out.vncUrl, 'http://global-box:6081/vnc.html');
  assert.equal(out.forkVncUrl, 'http://global-box:6082/vnc.html');
  assert.deepEqual(out.boxState, {
    state: 'absent',
    resolved: false,
    reason: 'no-agent-id',
  });
});

test('inspectBot throwing preserves original value and sets resolve-failed boxState', () => {
  const boxRouter = {
    inspectBot() {
      throw new Error('registry corrupted');
    },
    desktopUrlForBot() {
      return null;
    },
  };

  const out = rewriteBoxDesktopForReply(
    {
      agentId: 'bot-1',
      state: 'running',
      vncUrl: 'http://global-box:6081/vnc.html',
      forkVncUrl: 'http://global-box:6082/vnc.html',
    },
    null,
    boxRouter,
  );

  assert.equal(out.agentId, 'bot-1');
  assert.equal(out.state, 'running');
  assert.equal(out.vncUrl, 'http://global-box:6081/vnc.html');
  assert.equal(out.forkVncUrl, 'http://global-box:6082/vnc.html');
  assert.deepEqual(out.boxState, {
    resolved: false,
    reason: 'resolve-failed',
  });
});

test('desktopUrlForBot throwing warns, preserves original value, and sets resolve-failed boxState', () => {
  const originalWarn = globalThis.console.warn;
  const warnings = [];
  globalThis.console.warn = (...args) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };

  try {
    const boxRouter = {
      inspectBot() {
        return {
          mode: 'box',
          available: true,
          box: { id: 'box-remote-1', name: 'Remote Box 1', status: 'running', enabled: true },
          connection: { host: '127.0.0.1', executionUrl: 'http://127.0.0.1:4201' },
        };
      },
      desktopUrlForBot() {
        throw new TypeError('invalid desktop endpoint');
      },
    };

    const out = rewriteBoxDesktopForReply(
      {
        agentId: 'bot-1',
        state: 'running',
        vncUrl: 'http://global-box:6081/vnc.html',
        forkVncUrl: 'http://global-box:6082/vnc.html',
      },
      null,
      boxRouter,
    );

    assert.equal(out.agentId, 'bot-1');
    assert.equal(out.state, 'running');
    assert.equal(out.vncUrl, 'http://global-box:6081/vnc.html');
    assert.equal(out.forkVncUrl, 'http://global-box:6082/vnc.html');
    assert.deepEqual(out.boxState, {
      resolved: false,
      reason: 'resolve-failed',
    });
    assert.ok(warnings.length >= 1);
    assert.equal(
      warnings[0],
      '[vnc] box desktop rewrite failed for bot-1: TypeError: invalid desktop endpoint',
    );
  } finally {
    globalThis.console.warn = originalWarn;
  }
});

test('desktopUrlForBot returning null warns with connection diagnostics, clears the viewer, and marks desktop-unresolved', () => {
  const originalWarn = globalThis.console.warn;
  const warnings = [];
  globalThis.console.warn = (...args) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };

  try {
    const boxRouterPresent = {
      inspectBot() {
        return {
          mode: 'box',
          available: true,
          box: { id: 'box-remote-1', name: 'Remote Box 1', status: 'running', enabled: true },
          connection: { host: '127.0.0.1', executionUrl: 'http://127.0.0.1:4201' },
        };
      },
      desktopUrlForBot() {
        return null;
      },
    };

    const outA = rewriteBoxDesktopForReply(
      {
        agentId: 'bot-1',
        state: 'running',
        vncUrl: 'http://global-box:6081/vnc.html',
        forkVncUrl: 'http://global-box:6082/vnc.html',
      },
      null,
      boxRouterPresent,
    );

    // The box runs but has no address: the deployment-wide viewer is cleared so the client cannot show
    // another computer as if it were this Bot's desktop.
    assert.equal(outA.vncUrl, null);
    assert.equal(outA.forkVncUrl, null);
    assert.deepEqual(outA.boxState, {
      state: 'starting',
      resolved: false,
      boxId: 'box-remote-1',
      boxName: 'Remote Box 1',
      source: 'registry',
      reason: 'desktop-unresolved',
    });
    assert.equal(warnings.length, 1);
    assert.equal(
      warnings[0],
      '[vnc] box desktop unresolved for bot-1: mode=box available=true status=running host=127.0.0.1 executionUrl=present',
    );

    const boxRouterNullConn = {
      inspectBot() {
        return {
          mode: 'box',
          available: true,
          box: { id: 'box-remote-1', name: 'Remote Box 1', status: 'running', enabled: true },
          connection: null,
        };
      },
      desktopUrlForBot() {
        return null;
      },
    };

    const outB = rewriteBoxDesktopForReply(
      {
        agentId: 'bot-2',
        state: 'running',
        vncUrl: 'http://global-box:6081/vnc.html',
        forkVncUrl: 'http://global-box:6082/vnc.html',
      },
      null,
      boxRouterNullConn,
    );

    assert.equal(outB.vncUrl, null);
    assert.equal(outB.boxState.resolved, false);
    assert.equal(outB.boxState.state, 'starting');
    assert.equal(outB.boxState.reason, 'desktop-unresolved');
    assert.equal(warnings.length, 2);
    assert.equal(
      warnings[1],
      '[vnc] box desktop unresolved for bot-2: mode=box available=true status=running host=none executionUrl=absent',
    );
  } finally {
    globalThis.console.warn = originalWarn;
  }
});

test('remote HTTPS execution gateway desktop URL survives rewriteBoxDesktopForReply + VncTickets.rewrite and preserves display token', () => {
  const boxRouter = {
    inspectBot() {
      return {
        mode: 'box',
        available: true,
        box: { id: 'instabox-demo', name: 'Demo Box', status: 'running', enabled: true },
      };
    },
    desktopUrlForBot() {
      return 'https://18443-demo.instabox.tech/vnc/desktop/vnc.html';
    },
  };

  const scoped = rewriteBoxDesktopForReply(
    {
      agentId: 'bot-instabox',
      state: 'running',
      vncUrl: 'http://18443-demo.instabox.tech:6081/vnc.html?path=websockify%3Ftoken%3D2',
      forkVncUrl: 'http://18443-demo.instabox.tech:6081/vnc.html?path=websockify%3Ftoken%3D3',
    },
    'bot-instabox',
    boxRouter,
  );

  assert.equal(
    scoped.vncUrl,
    'https://18443-demo.instabox.tech/vnc/desktop/vnc.html?path=websockify%3Ftoken%3D2',
  );
  assert.equal(
    scoped.forkVncUrl,
    'https://18443-demo.instabox.tech/vnc/desktop/vnc.html?path=websockify%3Ftoken%3D3',
  );

  const tickets = new VncTickets({ device: (id) => (id === 'dev-1' ? { id } : null) });
  const rewritten = tickets.rewrite(scoped, 'dev-1', 'https://host.example');
  assert.equal(typeof rewritten.vncUrl, 'string');
  const parsed = new URL(rewritten.vncUrl);
  assert.equal(parsed.origin, 'https://host.example');
  assert.equal(parsed.pathname, '/vnc/desktop/vnc.html');
  assert.equal(parsed.searchParams.get('encrypt'), '1');
  const socketPath = parsed.searchParams.get('path');
  assert.ok(socketPath?.startsWith('/vnc/desktop/websockify?'));
  const socketParams = new URL(socketPath, 'https://host.example').searchParams;
  assert.equal(socketParams.get('token'), '2');
  const ticket = parsed.searchParams.get('ticket');
  assert.equal(socketParams.get('ticket'), ticket);
  const validated = tickets.validate(ticket, 'desktop');
  assert.equal(validated?.deviceId, 'dev-1');
  assert.equal(validated?.display, '2');
});

test('VncTickets.rewrite accepts custom-port gateway /vnc/ URLs and still rejects non-VNC paths and non-HTTP schemes', () => {
  const tickets = new VncTickets({ device: (id) => (id === 'dev-1' ? { id } : null) });

  const customPort = tickets.rewrite(
    { vncUrl: 'https://box.example:8443/vnc/fork/vnc.html' },
    'dev-1',
    'https://host.example',
  );
  assert.ok(customPort.vncUrl?.startsWith('https://host.example/vnc/fork/vnc.html?'));

  for (const badUrl of [
    'https://evil.example/secret',
    'https://evil.example/vnc.html',
    'https://evil.example/vnc/desktop/../../etc/passwd',
    'file:///vnc/desktop/vnc.html',
    'javascript:alert(1)',
    'https://box.example/vnc/desktop/vnc.html?path=//evil.example/websockify',
  ]) {
    const out = tickets.rewrite({ vncUrl: badUrl }, 'dev-1', 'https://host.example');
    assert.equal(out.vncUrl, null, `must reject ${badUrl}`);
  }
});

test('refreshes a parked desktop token from that Bot’s own Box window index', () => {
  const boxRouter = {
    inspectBot() {
      return {
        mode: 'box',
        available: true,
        box: { id: 'instabox-demo', name: 'Demo Box', status: 'running', enabled: true },
      };
    },
    desktopUrlForBot() {
      return 'https://18443-demo.instabox.tech/vnc/desktop/vnc.html';
    },
    createBotSandBoxProxy(agentId) {
      return { getAgentWindowIndex: id => ({ 'bot-instabox': 3, 'bot-other': 10 })[id] };
    },
  };
  const value = {
    agentId: 'bot-instabox',
    state: 'running',
    vncUrl: 'http://18443-demo.instabox.tech:6081/vnc.html?path=websockify%3Ftoken%3D2',
    forkVncUrl: 'http://18443-demo.instabox.tech:6081/vnc.html?path=websockify%3Ftoken%3D2',
  };

  const refreshed = rewriteBoxDesktopForReplyWithBotWindow(value, 'bot-instabox', boxRouter);
  const otherBot = rewriteBoxDesktopForReplyWithBotWindow(value, 'bot-other', boxRouter);

  assert.equal(new URL(refreshed.vncUrl).searchParams.get('path'), 'websockify?token=3');
  assert.equal(new URL(refreshed.forkVncUrl).searchParams.get('path'), 'websockify?token=2', 'the fork selector is untouched');
  assert.equal(new URL(otherBot.vncUrl).searchParams.get('path'), 'websockify?token=10');
});

test('keeps the reported token when a Bot-specific window index is unavailable', () => {
  const boxRouter = {
    inspectBot: () => ({ mode: 'box', available: true, box: { status: 'running' } }),
    desktopUrlForBot: () => 'https://box.example/vnc/desktop/vnc.html',
    createBotSandBoxProxy: () => ({}),
  };
  const value = {
    agentId: 'bot-1',
    vncUrl: 'https://box.example/vnc/desktop/vnc.html?path=websockify%3Ftoken%3D2',
  };

  const refreshed = rewriteBoxDesktopForReplyWithBotWindow(value, 'bot-1', boxRouter);
  assert.equal(new URL(refreshed.vncUrl).searchParams.get('path'), 'websockify?token=2');
});
