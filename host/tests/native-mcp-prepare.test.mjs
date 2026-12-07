import test from 'node:test';
import assert from 'node:assert/strict';
import {decorateNativeMcp} from '../runtime/native-mcp.mjs';

test('a newly allocated browser provider is prepared before resolution and execution',async()=>{
  const events=[];
  class Executor{constructor(backend){this.backend=backend;}execute(ctx,args){return this.backend.executeTool(ctx,args);}}
  const original={resolveToolTransport:async()=>{events.push('resolve');return 'stdio';},
    createExecutor:()=>new Executor({executeTool:async()=>{events.push('execute');return 'ok';}})};
  const mcp=await decorateNativeMcp(original,{library:{},request:async()=>({computers:[]}),prepareProvider:async()=>{events.push('prepare');}});
  assert.equal(await mcp.resolveToolTransport('playwright-proxy-w2'),'stdio');
  assert.equal(await mcp.createExecutor().execute({}, {providerIdentifier:'playwright-proxy-w2'}),'ok');
  assert.deepEqual(events,['prepare','resolve','prepare','execute']);
});

test('local_mac_* executor works when original.createExecutor returns a plain wrapper object (host-7891cb0)', async () => {
  const wrapResult = json => ({ toJson: () => structuredClone(json) });
  const McpResult = { fromJson: wrapResult };
  const calls = [];
  const persisted = [];
  let spillNotesBytes = null;

  const original = {
    getTools: async () => [],
    resolveToolTransport: async () => 'stdio',
    createExecutor: () => ({ execute: async () => 'upstream-ok' }),
  };

  const request = async (method, body) => {
    calls.push([method, body]);
    if (method === 'tools') {
      return {
        computers: [{
          machineId: 'mac-dev-1',
          label: 'Test Mac',
          tools: [{
            name: 'coding_start',
            description: 'Start coding session',
            inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
          }],
        }],
      };
    }
    return {
      status: 'done',
      outputJson: JSON.stringify({
        content: [
          { type: 'text', text: '{"session":{"id":"sess-1","workbenchUrl":"https://rok.local/plugin-ui/coding-agents/?session=sess-1"}}' },
          { type: 'image', data: Buffer.from('pngbytes').toString('base64'), mimeType: 'image/png' },
        ],
      }),
    };
  };

  const permission = () => ({
    directionEpoch: () => 1,
    allowed: () => true,
    completeScope: () => {},
  });

  const mcp = await decorateNativeMcp(original, {
    library: { McpResult },
    permission,
    enabled: () => true,
    request,
    base: 'https://rok.local',
  });

  const tools = await mcp.getTools();
  assert.equal(tools.length, 1);
  const providerIdentifier = tools[0].providerIdentifier;
  assert.match(providerIdentifier, /^local_mac_/);

  const persistImage = async (bytes, mimeType) => {
    persisted.push({ bytesLen: bytes.length, mimeType });
    return { fileUrl: '/tmp/shot.png', width: 800, height: 600, storedOffBox: true };
  };
  const spillLargeText = async (_ctx, res, notesBytes) => {
    spillNotesBytes = notesBytes;
    return res;
  };

  const executor = mcp.createExecutor(persistImage, spillLargeText, { agentId: 'bot-1' });
  const result = await executor.execute(
    { signal: undefined, get: () => undefined },
    { providerIdentifier, toolName: 'coding_start', toolCallId: 'tc-1', args: { prompt: 'hi' } },
  );

  const outJson = result.toJson();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].mimeType, 'image/png');
  assert.ok(spillNotesBytes > 0);
  assert.equal(outJson.success.content.length, 3);
  assert.match(outJson.success.content[0].text.text, /workbenchUrl/);
  assert.match(outJson.success.content[2].text.text, /Saved this image to disk at \/tmp\/shot\.png \(800x600\)\./);

  // Non-local_mac_* provider still delegates cleanly to upstream plain executor
  assert.equal(await executor.execute({}, { providerIdentifier: 'other-mcp', args: {} }), 'upstream-ok');
});

test('local_mac_* works with host-7891cb0 minimal local-tool-permission ({ resolveAsk }) on done and ask', async () => {
  const wrapResult = json => ({ toJson: () => structuredClone(json) });
  const McpResult = { fromJson: wrapResult };
  let mode = 'done';

  const original = {
    getTools: async () => [],
    resolveToolTransport: async () => 'stdio',
    createExecutor: () => ({ execute: async () => 'upstream-ok' }),
  };

  const request = async method => {
    if (method === 'tools') {
      return {
        computers: [{
          machineId: 'mac-dev-2',
          label: 'Test Mac',
          tools: [{
            name: 'coding_start',
            description: 'Start coding session',
            inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
          }],
        }],
      };
    }
    if (mode === 'ask') {
      return { status: 'ask', app: { bundleId: 'com.google.antigravity', name: 'Antigravity' } };
    }
    return {
      status: 'done',
      outputJson: JSON.stringify({ content: [{ type: 'text', text: '{"session":{"id":"sess-2"}}' }] }),
    };
  };

  const mcp = await decorateNativeMcp(original, {
    library: { McpResult },
    permission: () => ({ resolveAsk: async () => {} }),
    enabled: () => true,
    request,
    base: 'https://rok.local',
  });

  const tools = await mcp.getTools();
  const providerIdentifier = tools[0].providerIdentifier;
  const executor = mcp.createExecutor(undefined, undefined, { agentId: 'bot-2' });

  const doneRes = await executor.execute(
    { signal: undefined, get: () => undefined },
    { providerIdentifier, toolName: 'coding_start', toolCallId: 'tc-done', args: { prompt: 'hi' } },
  );
  assert.equal(doneRes.toJson().success.isError, false);
  assert.match(doneRes.toJson().success.content[0].text.text, /sess-2/);

  mode = 'ask';
  const askRes = await executor.execute(
    { signal: undefined, get: () => undefined },
    { providerIdentifier, toolName: 'coding_start', toolCallId: 'tc-ask', args: { prompt: 'hi' } },
  );
  assert.equal(askRes.toJson().success.isError, true);
  assert.match(askRes.toJson().success.content[0].text.text, /Always allow/i);
});
