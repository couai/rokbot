import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export default {
  setup(ctx) {
    const storeFile = ctx?.profile
      ? path.join(ctx.profile, 'plugins-data', 'workspace-notes.json')
      : null;

    async function readNotes() {
      if (!storeFile) return [];
      try {
        const raw = await readFile(storeFile, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed?.notes) ? parsed.notes : [];
      } catch {
        return [];
      }
    }

    async function writeNotes(notes) {
      if (!storeFile) return;
      await mkdir(path.dirname(storeFile), { recursive: true, mode: 0o700 });
      await writeFile(storeFile, JSON.stringify({ notes }, null, 2), { mode: 0o600 });
    }

    const tools = [
      {
        name: 'list',
        description: 'List saved workspace notes from the Workspace Notes plugin.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'add',
        description: 'Save a concise engineering note in the Workspace Notes plugin.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Note content.' },
          },
          required: ['text'],
        },
      },
    ];

    return {
      tools,
      async call(request) {
        const toolId = request?.toolId;
        if (toolId === 'list' || request?.namespacedToolId === 'plg_workspace_notes_list') {
          const notes = await readNotes();
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ notes }) }] }),
          };
        }
        if (toolId === 'add' || request?.namespacedToolId === 'plg_workspace_notes_add') {
          const body = String(request?.arguments?.text || '').trim();
          if (!body) return { status: 'failed', error: 'Note text is required' };
          const notes = await readNotes();
          const item = { id: `note-${Date.now()}`, text: body, createdAt: new Date().toISOString() };
          notes.unshift(item);
          await writeNotes(notes.slice(0, 100));
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ added: item }) }] }),
          };
        }
        return { status: 'failed', error: `Unknown tool: ${toolId}` };
      },
      async handleCommand(command, args) {
        if (command === 'notes.list') {
          return { notes: await readNotes() };
        }
        if (command === 'notes.add') {
          const body = String(args?.text || '').trim();
          if (!body) throw new Error('Note text is required');
          const notes = await readNotes();
          const item = { id: `note-${Date.now()}`, text: body, createdAt: new Date().toISOString() };
          notes.unshift(item);
          await writeNotes(notes.slice(0, 100));
          return { added: item, total: notes.length };
        }
        throw new Error(`Unknown command: ${command}`);
      },
    };
  },
};
