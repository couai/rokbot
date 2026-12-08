export default {
  setup(ctx) {
    let pingCount = 0;
    const defineTool = ctx?.sdk?.defineTool ?? (spec => spec);
    const tools = [
      defineTool({
        name: 'greet',
        description: 'Generate a friendly bilingual greeting from the Hello World third-party plugin.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Recipient name to greet.' },
          },
        },
      }),
    ];

    return {
      tools,
      async call(request) {
        if (request?.toolId === 'greet' || request?.namespacedToolId === 'plg_hello_world_greet') {
          const who = String(request?.arguments?.name || 'Developer').trim() || 'Developer';
          return {
            status: 'done',
            outputJson: JSON.stringify({
              content: [{ type: 'text', text: `Hello, ${who}! Greetings from RokBot third-party plugin SDK v1.` }],
            }),
          };
        }
        return { status: 'failed', error: `Unknown tool: ${request?.toolId}` };
      },
      async handleCommand(command, args) {
        if (command === 'ping') {
          pingCount += 1;
          return { ok: true, pong: true, count: pingCount, echo: args?.message ?? 'hello' };
        }
        throw new Error(`Unknown command: ${command}`);
      },
    };
  },
};
