/**
 * Human- and LLM-readable formatting for `emit_widget` / `emit_user_form`
 * cards and user selection / form submission follow-up prompts.
 */

export interface CardOptionLike {
  id?: string;
  label?: string;
  value?: unknown;
  description?: string;
}

export interface CardStepLike {
  id?: string;
  prompt?: string;
  helpText?: string;
  options?: unknown[];
}

export interface CardFieldLike {
  id?: string;
  name?: string;
  key?: string;
  label?: string;
  title?: string;
  options?: unknown[];
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

function stringifyValue(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return '';
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function normalizeOptions(raw: unknown): CardOptionLike[] {
  if (!Array.isArray(raw)) return [];
  const out: CardOptionLike[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push({ label: item, value: item });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    out.push({
      ...(rec.id !== undefined ? { id: String(rec.id) } : {}),
      ...(rec.label !== undefined ? { label: String(rec.label) } : {}),
      ...(rec.value !== undefined ? { value: rec.value } : {}),
      ...(rec.description !== undefined ? { description: String(rec.description) } : {}),
    });
  }
  return out;
}

function formatOptionPair(label: string, rawStr: string): string {
  const cleanLabel = label.trim();
  const cleanRaw = rawStr.trim();
  if (!cleanLabel) return cleanRaw;
  if (!cleanRaw || cleanLabel === cleanRaw) return cleanLabel;
  return `${cleanLabel}（${cleanRaw}）`;
}

function formatOptionLine(opt: CardOptionLike): string {
  const label = (opt.label ?? '').trim();
  const hasDistinctVal = opt.value !== undefined && stringifyValue(opt.value).trim() !== '';
  const valStr = hasDistinctVal ? stringifyValue(opt.value).trim() : '';
  const head = label
    ? hasDistinctVal && valStr !== label
      ? `${label}（${valStr}）`
      : label
    : valStr || '(option)';
  const desc = opt.description?.trim();
  return desc ? `- ${head}：${desc}` : `- ${head}`;
}

export function resolveOptionDisplay(options: CardOptionLike[], rawValue: unknown): string {
  const rawStr = stringifyValue(rawValue).trim();
  if (!rawStr && rawValue === '') {
    const emptyMatch = options.find((o) => o.value === '');
    if (emptyMatch?.label?.trim()) return emptyMatch.label.trim();
    return '';
  }

  for (const opt of options) {
    const matchesValue =
      opt.value !== undefined && (opt.value === rawValue || stringifyValue(opt.value).trim() === rawStr);
    const matchesId = opt.id !== undefined && String(opt.id).trim() === rawStr;
    const matchesLabel = opt.label !== undefined && String(opt.label).trim() === rawStr;
    if (matchesValue || matchesId || matchesLabel) {
      const label = opt.label?.trim();
      if (label) {
        return formatOptionPair(label, rawStr);
      }
    }
  }
  return rawStr;
}

function formatSelectionItems(options: CardOptionLike[], items: unknown[]): string {
  return items
    .map((item) => {
      const rec = asRecord(item);
      if (rec && typeof rec.label === 'string' && rec.label.trim()) {
        const val = rec.value !== undefined ? stringifyValue(rec.value) : '';
        return formatOptionPair(rec.label, val);
      }
      return resolveOptionDisplay(options, item);
    })
    .filter((s) => s.length > 0)
    .join('、');
}

function tryFormatMultiStepString(stepsRaw: unknown, rawStr: string): string | null {
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0 || !rawStr.includes('\n')) return null;
  const steps = stepsRaw
    .map((s) => asRecord(s))
    .filter((s): s is Record<string, unknown> => Boolean(s));
  if (steps.length === 0) return null;

  const blocks = rawStr.split(/\n\n+/).filter((b) => b.trim().length > 0);
  if (blocks.length === 0) return null;

  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i]!.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    const header = lines[0]!;
    const matchedStep =
      steps.find((s) => typeof s.prompt === 'string' && s.prompt.trim() === header) ?? steps[i];
    if (!matchedStep) return null;
    const stepOpts = normalizeOptions(matchedStep.options);
    const chosen = formatSelectionItems(stepOpts, lines.slice(1));
    const stepLabel = typeof matchedStep.prompt === 'string' && matchedStep.prompt.trim()
      ? matchedStep.prompt.trim()
      : header;
    parts.push(`步骤 ${i + 1}（${stepLabel}）：${chosen}`);
  }
  return parts.length > 0 ? parts.join('；') : null;
}

/**
 * Formats the assistant-side transcript representation of a widget/form card so the
 * model sees both the prompt and all options/steps/fields it presented.
 */
export function formatCardAssistantPrompt(card: Record<string, unknown> | undefined): string {
  const cardPrompt =
    typeof card?.prompt === 'string' && card.prompt.trim()
      ? card.prompt.trim()
      : typeof card?.title === 'string' && card.title.trim()
        ? card.title.trim()
        : 'Interactive selection';

  const lines: string[] = [`[Choice prompt] ${cardPrompt}`];

  const options = normalizeOptions(card?.options);
  if (options.length > 0) {
    lines.push('可选项：');
    for (const opt of options) {
      lines.push(formatOptionLine(opt));
    }
  }

  if (Array.isArray(card?.steps) && card.steps.length > 0) {
    lines.push('步骤：');
    card.steps.forEach((rawStep, idx) => {
      const step = asRecord(rawStep);
      if (!step) return;
      const stepPrompt = typeof step.prompt === 'string' && step.prompt.trim() ? step.prompt.trim() : `Step ${idx + 1}`;
      lines.push(`${idx + 1}. ${stepPrompt}`);
      for (const opt of normalizeOptions(step.options)) {
        lines.push(`  ${formatOptionLine(opt)}`);
      }
    });
  }

  if (Array.isArray(card?.fields) && card.fields.length > 0) {
    lines.push('表单字段：');
    for (const rawField of card.fields) {
      const field = asRecord(rawField);
      if (!field) continue;
      const key = String(field.id ?? field.name ?? field.key ?? '').trim();
      const label = String(field.label ?? field.title ?? key).trim();
      const fieldDesc = key && label !== key ? `${label}（${key}）` : label || key;
      const fieldOpts = normalizeOptions(field.options);
      if (fieldOpts.length > 0) {
        const optSummary = fieldOpts
          .map((o) => {
            const ol = (o.label ?? '').trim();
            const ov = o.value !== undefined ? stringifyValue(o.value).trim() : '';
            return ol && ov && ol !== ov ? `${ol}（${ov}）` : ol || ov;
          })
          .filter(Boolean)
          .join(' / ');
        lines.push(`- ${fieldDesc}：[${optSummary}]`);
      } else if (fieldDesc) {
        lines.push(`- ${fieldDesc}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * Formats a `respondToWidget` user selection into a clear Chinese follow-up prompt
 * including both the human-readable option label and raw value.
 */
export function formatWidgetSelectionPrompt(
  card: Record<string, unknown> | undefined,
  respondedValue: unknown,
): string {
  const options = normalizeOptions(card?.options);

  let selectionSummary: string;
  if (typeof respondedValue === 'string') {
    const stepSummary = tryFormatMultiStepString(card?.steps, respondedValue);
    if (stepSummary) {
      selectionSummary = stepSummary;
    } else {
      const exactMatch = resolveOptionDisplay(options, respondedValue);
      const exactMatchedOption = options.some(
        (o) =>
          (o.value !== undefined && stringifyValue(o.value).trim() === respondedValue.trim()) ||
          (o.id !== undefined && String(o.id).trim() === respondedValue.trim()) ||
          (o.label !== undefined && String(o.label).trim() === respondedValue.trim()),
      );
      if (!exactMatchedOption && card?.multiSelect === true && respondedValue.includes('\n')) {
        const parts = respondedValue
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        selectionSummary = formatSelectionItems(options, parts) || respondedValue;
      } else {
        selectionSummary = exactMatch || respondedValue;
      }
    }
  } else if (Array.isArray(respondedValue)) {
    selectionSummary = formatSelectionItems(options, respondedValue) || JSON.stringify(respondedValue);
  } else {
    const rec = asRecord(respondedValue);
    if (rec) {
      if (Array.isArray(rec.selected)) {
        const items: unknown[] = [...rec.selected];
        const custom =
          typeof rec.customText === 'string' && rec.customText.trim()
            ? rec.customText.trim()
            : typeof rec.custom === 'string' && rec.custom.trim()
              ? rec.custom.trim()
              : undefined;
        if (custom) items.push(custom);
        selectionSummary = formatSelectionItems(options, items) || JSON.stringify(respondedValue);
      } else if (typeof rec.label === 'string' && rec.label.trim()) {
        const val = rec.value !== undefined ? stringifyValue(rec.value) : '';
        selectionSummary = formatOptionPair(rec.label, val);
      } else if (Array.isArray(card?.steps) && card.steps.length > 0) {
        const stepEntries: string[] = [];
        for (const [k, v] of Object.entries(rec)) {
          const matchedStep = (card.steps as unknown[])
            .map((s) => asRecord(s))
            .find((s) => s && (String(s.id ?? '') === k || String(s.prompt ?? '') === k));
          const stepOpts = matchedStep ? normalizeOptions(matchedStep.options) : options;
          const stepTitle =
            typeof matchedStep?.prompt === 'string' && matchedStep.prompt.trim() ? matchedStep.prompt.trim() : k;
          const resolvedVal = Array.isArray(v) ? formatSelectionItems(stepOpts, v) : resolveOptionDisplay(stepOpts, v);
          stepEntries.push(`${stepTitle}：${resolvedVal}`);
        }
        selectionSummary = stepEntries.length > 0 ? stepEntries.join('；') : JSON.stringify(respondedValue);
      } else {
        selectionSummary = JSON.stringify(respondedValue);
      }
    } else {
      selectionSummary = resolveOptionDisplay(options, respondedValue);
    }
  }

  return `用户在卡片上选择了：${selectionSummary}`;
}

/**
 * Formats a `submitUserForm` submission into a clear Chinese follow-up prompt
 * resolving field labels and option labels where available.
 */
export function formatFormSubmissionPrompt(
  card: Record<string, unknown> | undefined,
  values: Record<string, unknown>,
): string {
  const fields = Array.isArray(card?.fields)
    ? card.fields.map((f) => asRecord(f)).filter((f): f is Record<string, unknown> => Boolean(f))
    : [];
  const cardOptions = normalizeOptions(card?.options);
  const entries = Object.entries(values);
  if (entries.length === 0) {
    return '用户在表单卡片上提交了表单（未填写字段）。';
  }

  const parts: string[] = [];
  for (const [key, val] of entries) {
    const field = fields.find(
      (f) => String(f.id ?? '') === key || String(f.name ?? '') === key || String(f.key ?? '') === key,
    );
    const rawFieldLabel = String(field?.label ?? field?.title ?? '').trim();
    const fieldDisplay = rawFieldLabel && rawFieldLabel !== key ? `${rawFieldLabel}（${key}）` : rawFieldLabel || key;
    const fieldOptions = field?.options ? normalizeOptions(field.options) : cardOptions;
    const valDisplay = Array.isArray(val)
      ? formatSelectionItems(fieldOptions, val) || JSON.stringify(val)
      : resolveOptionDisplay(fieldOptions, val);
    parts.push(`${fieldDisplay}：${valDisplay}`);
  }

  return `用户在表单卡片上提交了：${parts.join('；')}`;
}
