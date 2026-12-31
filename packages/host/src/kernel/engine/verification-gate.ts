import { canonicalJsonStringify } from '../providers/canonical-json.js';

const EXECUTABLE_CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|rb|php|sh|bash|zsh|sql|css|scss|html|svelte|vue|gradle)$/i;
const BUILD_MANIFEST_BASENAME_RE =
  /^(?:config\.json|.*\.config\.(?:json|ya?ml)|package\.json|package-lock\.json|pnpm-lock\.yaml|tsconfig(?:\.[^.]+)?\.json|Cargo\.toml|pyproject\.toml|go\.mod|pom\.xml|Makefile|Dockerfile|Info\.plist|AndroidManifest\.xml)$/i;

const VERIFICATION_CMD_RE =
  /(?:^|[\s;&|])(?:pnpm|npm|yarn|bun|npx|vitest|jest|mocha|pytest|python3?\s+-m\s+(?:pytest|unittest)|go\s+(?:test|vet|build)|cargo\s+(?:test|check|build)|swift\s+(?:test|build)|\.\/gradlew|gradle|mvn|tsc|eslint|ruff|mypy|flake8|node\s+--test|make\s+(?:test|check|build))\b/i;

export function isCodeOrConfigFile(filePath: string): boolean {
  const p = String(filePath ?? '').trim();
  if (!p) return false;
  if (EXECUTABLE_CODE_EXT_RE.test(p)) return true;
  const base = p.split(/[\\/]/).pop() ?? '';
  return BUILD_MANIFEST_BASENAME_RE.test(base);
}

export function isVerificationCommand(cmd: string): boolean {
  const s = String(cmd ?? '').trim();
  if (!s) return false;
  return VERIFICATION_CMD_RE.test(s);
}

export class TurnVerificationTracker {
  private readonly editedFiles = new Set<string>();
  private ranVerification = false;
  private nudged = false;

  recordToolCall(toolName: string, args: Record<string, unknown>, isError: boolean): void {
    if (isError) return;
    if (toolName === 'box_write_file' || toolName === 'box_edit_file') {
      const p = typeof args.path === 'string' ? args.path.trim() : '';
      if (p && isCodeOrConfigFile(p)) {
        this.editedFiles.add(p);
      }
      return;
    }
    if ((toolName === 'box_apply_patch' || toolName === 'box_apply_edits') && Array.isArray(args.edits)) {
      for (const edit of args.edits) {
        const p =
          edit && typeof edit === 'object' && typeof (edit as { path?: unknown }).path === 'string'
            ? (edit as { path: string }).path.trim()
            : '';
        if (p && isCodeOrConfigFile(p)) {
          this.editedFiles.add(p);
        }
      }
      return;
    }
    if (toolName === 'box_exec' || toolName === 'await_shell') {
      const cmd = typeof args.command === 'string' ? args.command : '';
      if (cmd && isVerificationCommand(cmd)) {
        this.ranVerification = true;
      }
    }
  }

  shouldNudgeVerification(opts: {
    offeredToolNames: ReadonlySet<string>;
    remainingSteps: number;
    isDemoLlmMode?: boolean;
    skipForVoiceOrCompanion?: boolean;
  }): string | null {
    if (this.nudged) return null;
    if (process.env.ROKBOT_VERIFICATION_GATE === '0') return null;
    if (opts.isDemoLlmMode || opts.skipForVoiceOrCompanion) return null;
    if (this.editedFiles.size === 0 || this.ranVerification) return null;
    if (opts.remainingSteps < 2) return null;
    if (!opts.offeredToolNames.has('box_exec')) return null;

    this.nudged = true;
    const files = [...this.editedFiles].slice(0, 6).join(', ');
    return (
      `<system-reminder>Verification check: you edited code/config file(s) (${files}) in this turn ` +
      `without running a build, typecheck, or test command. Before claiming completion, run the relevant ` +
      `verification command via \`box_exec\` (or briefly note why verification cannot be run).</system-reminder>`
    );
  }
}

const READ_ONLY_DUPLICATE_NUDGE_TOOLS: ReadonlySet<string> = new Set([
  'box_read_file',
  'box_read_files',
  'box_glob',
  'box_grep',
  'box_list_files',
  'ReadNote',
  'SearchNotes',
  'ListNotes',
  'RecallMemory',
  'search_transcripts',
  'ListTrackedTasks',
  'ReadTrackedTask',
  'WebFetch',
]);

export class RepeatToolReminderTracker {
  private readonly counts = new Map<string, number>();
  private readonly remindedAt = new Set<string>();
  private lastFailure?: { key: string; exitCode: number; stdout: string; stderr: string; streak: number };

  observe(
    toolName: string,
    args: Record<string, unknown>,
    failedCommand?: Record<string, unknown>,
    opts?: { readOnly?: boolean },
  ): {
    count: number;
    reminder: string | null;
    shouldBreak: boolean;
  } {
    const key = `${toolName}:${canonicalJsonStringify(args)}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);

    // Ignore wall time, but never treat changed diagnostics, polling, timeouts
    // or a successful/interleaved action as the same failed command.
    const previous = this.lastFailure;
    this.lastFailure = undefined;
    if (failedCommand && (toolName === 'box_exec' || toolName === 'await_shell')) {
      const { exitCode, stdout, stderr, killed, timedOut } = failedCommand;
      if (typeof exitCode === 'number' && exitCode > 0 && !killed && !timedOut &&
          typeof stdout === 'string' && typeof stderr === 'string') {
        const same = previous?.key === key && previous.exitCode === exitCode &&
          previous.stdout === stdout && previous.stderr === stderr;
        const streak = same ? previous.streak + 1 : 1;
        this.lastFailure = { key, exitCode, stdout, stderr, streak };
        if (streak >= 4) return { count, reminder: null, shouldBreak: true };
      }
    }

    if (count >= 8) {
      return {
        count,
        reminder:
          `<system-reminder>Repeated identical call detected: \`${toolName}\` has now been called ${count} times ` +
          `with the exact same arguments. Stop repeating it and either change approach or report the blocker.</system-reminder>`,
        shouldBreak: true,
      };
    }

    if (
      count === 2 &&
      (opts?.readOnly || READ_ONLY_DUPLICATE_NUDGE_TOOLS.has(toolName)) &&
      !this.remindedAt.has(`${key}:2`)
    ) {
      this.remindedAt.add(`${key}:2`);
      return {
        count,
        reminder:
          `<system-reminder>Notice: you already called \`${toolName}\` 2 times with identical arguments in this turn. ` +
          `Reuse the previous output instead of repeating the same read-only call unless you expect new changes.</system-reminder>`,
        shouldBreak: false,
      };
    }

    if ((count === 3 || count === 5) && !this.remindedAt.has(`${key}:${count}`)) {
      this.remindedAt.add(`${key}:${count}`);
      return {
        count,
        reminder:
          `<system-reminder>Notice: you have called \`${toolName}\` ${count} times with identical arguments. ` +
          `Inspect the previous result carefully and change your approach, narrow the query, or finish with what you have.</system-reminder>`,
        shouldBreak: false,
      };
    }

    return { count, reminder: null, shouldBreak: false };
  }

  reset(): void {
    this.counts.clear();
    this.remindedAt.clear();
    this.lastFailure = undefined;
  }
}

const EXPLORATORY_TOOLS: ReadonlySet<string> = new Set([
  'box_exec',
  'await_shell',
  'box_read_file',
  'box_read_files',
  'box_glob',
  'box_grep',
  'box_list_files',
  'WebSearch',
  'WebFetch',
  'RecallMemory',
  'search_transcripts',
  'ListNotes',
  'ReadNote',
  'SearchNotes',
]);

const DELIVERABLE_PROGRESS_TOOLS: ReadonlySet<string> = new Set([
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
  'GenerateImage',
  'GenerateVideo',
  'render_pdf',
  'render_card',
  'send_file',
  'box_send_file',
  'canvas_create',
  'canvas_update',
  'WriteNote',
]);

/**
 * Tracks consecutive exploratory tool steps without any concrete deliverable/mutation,
 * nudging the agent to converge on a direct test/answer instead of endlessly spelunking.
 */
export class ExplorationBudgetTracker {
  private consecutiveExploratorySteps = 0;
  private remindedAt10 = false;
  private remindedAt18 = false;

  recordToolStep(toolNames: readonly string[]): void {
    if (toolNames.length === 0) return;
    if (toolNames.some((n) => DELIVERABLE_PROGRESS_TOOLS.has(n))) {
      this.consecutiveExploratorySteps = 0;
      this.remindedAt10 = false;
      this.remindedAt18 = false;
      return;
    }
    if (toolNames.some((n) => EXPLORATORY_TOOLS.has(n))) {
      this.consecutiveExploratorySteps += 1;
    }
  }

  getCount(): number {
    return this.consecutiveExploratorySteps;
  }

  reset(): void {
    this.consecutiveExploratorySteps = 0;
    this.remindedAt10 = false;
    this.remindedAt18 = false;
  }

  maybeGetConvergenceReminder(): string | null {
    if (this.consecutiveExploratorySteps >= 18 && !this.remindedAt18) {
      this.remindedAt18 = true;
      return (
        `<system-reminder>Convergence alert: you have spent ${this.consecutiveExploratorySteps} consecutive steps exploring ` +
        `without delivering output or making a change. Stop broad searching immediately. Either run the simplest direct ` +
        `end-to-end test using your built-in tools or reply concisely with what you found and what is blocking you.</system-reminder>`
      );
    }
    if (this.consecutiveExploratorySteps >= 10 && !this.remindedAt10) {
      this.remindedAt10 = true;
      return (
        `<system-reminder>Convergence notice: ${this.consecutiveExploratorySteps} consecutive exploratory steps completed ` +
        `without delivering a result. Avoid broad workspace scans or hunting for internal host endpoints/keys. ` +
        `Run the simplest direct check with available tools (for example, calling \`SendVoiceNote\` directly returns ` +
        `\`latencyMs\`) or report your current findings concisely.</system-reminder>`
      );
    }
    return null;
  }
}
