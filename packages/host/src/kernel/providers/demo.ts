import type { LlmProvider, StreamEvent, StreamRequest } from './types.js';
import { uuid } from '../../util/ids.js';

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function getLastUserPrompt(req: StreamRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'user') return m.content;
  }
  return '';
}

function hasToolResultsAfterLastUser(req: StreamRequest): boolean {
  let seenUser = false;
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'tool') return true;
    if (m.role === 'user') {
      seenUser = true;
      break;
    }
  }
  return !seenUser;
}

function getLatestToolSummary(req: StreamRequest): string {
  const results: string[] = [];
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'user') break;
    if (m.role === 'tool') {
      results.unshift(`${m.name}: ${m.content}`);
    }
  }
  return results.join('\n');
}

export class DemoLlmProvider implements LlmProvider {
  readonly id: string;
  readonly apiFormat = 'demo' as const;

  constructor(id = 'prov-demo', private readonly chunkDelayMs = 8) {
    this.id = id;
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const prompt = getLastUserPrompt(req);
    const lower = prompt.toLowerCase();
    const afterTools = hasToolResultsAfterLastUser(req);
    const delay = lower.includes('slow') ? 60 : this.chunkDelayMs;

    if (req.signal?.aborted) {
      yield { type: 'done', stopReason: 'cancelled' };
      return;
    }

    // 1. Reasoning / thinking block
    if (!afterTools && (lower.includes('think') || lower.includes('reasoning') || lower.includes('analyze'))) {
      const thought =
        'Breaking down the request step-by-step: checking context, validating parameters, and preparing a structured response.';
      for (const word of thought.split(/(?<=\s)/)) {
        if (!(await sleep(delay, req.signal))) {
          yield { type: 'done', stopReason: 'cancelled' };
          return;
        }
        yield { type: 'reasoning', delta: word };
      }
    }

    // 2. Tool call(s) on the first pass when keywords match
    if (!afterTools) {
      if (lower.includes('approve') || lower.includes('approval') || lower.includes('permission') || lower.includes('sudo')) {
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: 'request_approval',
            arguments: {
              approvalType: lower.includes('local-tool') ? 'local-tool-permission' : 'auto-review-approval',
              toolName: 'box_exec',
              title: 'Approve command execution',
              subtitle: 'Demo auto-review check',
              command: 'npm run deploy -- --dry-run',
              reason: 'Command modifies deployment state and requires explicit confirmation.',
            },
          },
        };
        yield { type: 'usage', usage: { input: 120, output: 35, reasoning: 20 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }

      if (lower.includes('form') || lower.includes('survey') || lower.includes('question') || lower.includes('widget')) {
        const isWidget = lower.includes('widget');
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: isWidget ? 'emit_widget' : 'emit_user_form',
            arguments: isWidget
              ? {
                  prompt: 'Which environment should we target?',
                  options: [
                    { label: 'Staging', value: 'staging' },
                    { label: 'Production', value: 'production' },
                  ],
                }
              : {
                  title: 'Deployment Configuration',
                  description: 'Please confirm your target settings.',
                  prompt: 'Fill out the deployment parameters',
                  fields: [
                    { id: 'env', label: 'Environment', type: 'select', required: true, options: [{ label: 'Staging', value: 'staging' }, { label: 'Production', value: 'production' }] },
                    { id: 'tag', label: 'Release Tag', type: 'text', required: true, placeholder: 'v1.0.0' },
                    { id: 'dryRun', label: 'Dry Run', type: 'boolean', defaultValue: true },
                  ],
                },
          },
        };
        yield { type: 'usage', usage: { input: 110, output: 40 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }

      if (
        lower.includes('cua') ||
        prompt.includes('截屏') ||
        lower.includes('computer use') ||
        prompt.includes('控制桌面')
      ) {
        const cuaTool = lower.includes('display')
          ? 'computer_displays'
          : lower.includes('window')
            ? 'computer_window'
            : lower.includes('click')
              ? 'computer_act'
              : 'computer_observe';
        const cuaArgs =
          cuaTool === 'computer_act'
            ? { action: 'click', x: 120, y: 240, button: 'left' }
            : cuaTool === 'computer_window'
              ? { operation: 'list' }
              : cuaTool === 'computer_displays'
                ? {}
                : { format: 'png' };
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: cuaTool,
            arguments: cuaArgs,
          },
        };
        yield { type: 'usage', usage: { input: 105, output: 32 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }

      if (
        lower.includes('mcp') ||
        lower.includes('filesystem') ||
        prompt.includes('列目录') ||
        lower.includes('list files') ||
        lower.includes('github')
      ) {
        const isGithub = lower.includes('github');
        const toolName = isGithub ? 'github_list_repos' : 'fs_list_dir';
        const toolArgs = isGithub ? {} : { path: '.' };
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: toolName,
            arguments: toolArgs,
          },
        };
        yield { type: 'usage', usage: { input: 105, output: 32 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }

      if (lower.includes('image') || lower.includes('picture') || lower.includes('photo') || lower.includes('chart') || lower.includes('screenshot')) {
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: 'generate_demo_image',
            arguments: {
              fileName: 'demo-preview.png',
              caption: 'Generated demo preview image',
            },
          },
        };
        yield { type: 'usage', usage: { input: 100, output: 30 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }

      if (lower.includes('tool') || lower.includes('calc') || lower.includes('search') || lower.includes('exec')) {
        yield {
          type: 'tool-call',
          call: {
            id: `tc-${uuid().slice(0, 8)}`,
            name: 'demo_calculator',
            arguments: { expression: '6 * 7', label: 'Answer check' },
          },
        };
        yield { type: 'usage', usage: { input: 95, output: 28 } };
        yield { type: 'done', stopReason: 'tool_calls' };
        return;
      }
    }

    // 3. Build text output (for normal prompts, table/code prompts, slow prompts, or post-tool follow-ups)
    const parts: string[] = [];
    if (afterTools) {
      const summary = getLatestToolSummary(req);
      parts.push(`Completed action. Tool output:\n${summary}`);
    } else if (lower.includes('table') || lower.includes('markdown') || lower.includes('code') || lower.includes('report')) {
      parts.push(
        [
          'Here is the Markdown summary table and TypeScript snippet:',
          '',
          '| Service | Status | Latency |',
          '|---|---|---|',
          '| host-native | healthy | 4 ms |',
          '| boxd | ready | 7 ms |',
          '| web-ui | built | 12 ms |',
          '',
          '```ts',
          'export function greet(name: string): string {',
          '  return `Hello, ${name}!`;',
          '}',
          '```',
        ].join('\n'),
      );
    } else if (lower.includes('slow')) {
      parts.push(
        'Streaming a deliberate multi-step response line by line so cancellation and streaming coalescing can be verified cleanly across connected clients.',
      );
    } else {
      const botName = typeof req.metadata?.botName === 'string' ? req.metadata.botName : 'RokBot';
      const isGroup = Boolean(req.metadata?.isGroup);
      parts.push(
        isGroup
          ? `[${botName}] Acknowledged: "${prompt.trim() || '(empty)'}". Coordinated with the group.`
          : `Demo response from ${botName}: "${prompt.trim() || '(empty)'}"`,
      );
    }

    const fullText = parts.join('\n\n');
    const chunks = fullText.match(/.{1,14}/gs) ?? [fullText];
    for (const chunk of chunks) {
      if (!(await sleep(delay, req.signal))) {
        yield { type: 'done', stopReason: 'cancelled' };
        return;
      }
      yield { type: 'text', delta: chunk };
    }

    yield {
      type: 'usage',
      usage: {
        input: Math.max(24, Math.ceil(prompt.length / 3)),
        output: Math.max(16, Math.ceil(fullText.length / 3)),
        reasoning: lower.includes('think') || lower.includes('reasoning') ? 24 : 0,
      },
    };
    yield { type: 'done', stopReason: 'stop' };
  }
}
