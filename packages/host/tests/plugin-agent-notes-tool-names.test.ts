import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KERNEL_TOOL_SPECS } from '../src/kernel/tools/specs.js';

describe('agent-notes example tools do not shadow built-in kernel tools', () => {
  it('uses namespaced tool names (kernel already owns `notes_list`)', () => {
    const manifestPath = path.resolve(__dirname, '../../../plugins/agent-notes/rokbot-plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      tools?: Array<{ name: string }>;
    };
    const kernelNames = new Set(KERNEL_TOOL_SPECS.map((s) => s.name));
    expect(kernelNames.has('notes_list')).toBe(true);
    for (const tool of manifest.tools ?? []) {
      expect(kernelNames.has(tool.name)).toBe(false);
      expect(tool.name.startsWith('agent_notes_')).toBe(true);
    }
  });
});
