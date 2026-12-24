import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { AlertCircle, Check, CheckCircle2, ChevronLeft, ChevronRight, Loader2, RotateCcw, Shield, X } from 'lucide-react';
import type { FormTranscriptEntry } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { normaliseWidgetResponseValue } from '@/transport';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';

export function resolveWidgetOptionLabel(opt: unknown): string {
  if (typeof opt === 'string') return opt;
  if (opt && typeof opt === 'object') {
    const rec = opt as Record<string, unknown>;
    for (const key of ['label', 'text', 'title', 'value', 'id'] as const) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim().length > 0) return v;
    }
  }
  return normaliseWidgetResponseValue(opt) || JSON.stringify(opt);
}

export function resolveWidgetOptionValue(opt: unknown): string {
  return normaliseWidgetResponseValue(opt);
}

function optionLetterBadge(index: number): string {
  if (index >= 0 && index < 26) {
    return String.fromCharCode(65 + index);
  }
  return String(index + 1);
}

interface WidgetDraftState {
  stepIndex: number;
  picks: Record<number, string[]>;
  typed: Record<number, string>;
}

function widgetDraftStorageKey(agentId: string, entryId: string): string {
  return `rokbot:widget-draft:${agentId}:${entryId}`;
}

function readWidgetDraft(agentId: string, entryId: string): WidgetDraftState | null {
  try {
    const raw = localStorage.getItem(widgetDraftStorageKey(agentId, entryId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WidgetDraftState>;
    return {
      stepIndex: typeof parsed.stepIndex === 'number' && parsed.stepIndex >= 0 ? parsed.stepIndex : 0,
      picks: parsed.picks && typeof parsed.picks === 'object' ? parsed.picks : {},
      typed: parsed.typed && typeof parsed.typed === 'object' ? parsed.typed : {},
    };
  } catch {
    return null;
  }
}

function writeWidgetDraft(agentId: string, entryId: string, draft: WidgetDraftState): void {
  try {
    localStorage.setItem(widgetDraftStorageKey(agentId, entryId), JSON.stringify(draft));
  } catch {
    // ignore storage errors
  }
}

function clearWidgetDraft(agentId: string, entryId: string): void {
  try {
    localStorage.removeItem(widgetDraftStorageKey(agentId, entryId));
  } catch {
    // ignore
  }
}

function findMatchedBadgeLetters(answerText: string, options: readonly unknown[]): Array<{ badge: string | null; text: string }> {
  const lines = answerText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  return lines.map((line) => {
    const idx = options.findIndex((opt) => {
      const val = resolveWidgetOptionValue(opt).trim();
      const lbl = resolveWidgetOptionLabel(opt).trim();
      return (val && val === line) || (lbl && lbl === line);
    });
    return {
      badge: idx >= 0 ? optionLetterBadge(idx) : null,
      text: line,
    };
  });
}

export interface InteractiveFormCardProps {
  agentId: string;
  entry: FormTranscriptEntry;
}

export const InteractiveFormCard: React.FC<InteractiveFormCardProps> = ({ agentId, entry }) => {
  const lang = useSessionStore((s) => s.lang);
  const respondToWidget = useChatStore((s) => s.respondToWidget);
  const dismissWidget = useChatStore((s) => s.dismissWidget);
  const submitUserForm = useChatStore((s) => s.submitUserForm);
  const dismissUserForm = useChatStore((s) => s.dismissUserForm);
  const pushToast = useUiStore((s) => s.pushToast);

  const initialDraft = useMemo(
    () => (entry.resolved ? null : readWidgetDraft(agentId, entry.id)),
    [agentId, entry.id, entry.resolved],
  );

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const f of entry.fields ?? []) {
      if (f.defaultValue !== undefined) init[f.id] = f.defaultValue;
    }
    return init;
  });
  const [stepIdx, setStepIdx] = useState(() => initialDraft?.stepIndex ?? 0);
  const [stepSelections, setStepSelections] = useState<Record<number, string[]>>(
    () => initialDraft?.picks ?? {},
  );
  const [stepCustomInputs, setStepCustomInputs] = useState<Record<number, string>>(
    () => initialDraft?.typed ?? {},
  );
  const [skippedSteps, setSkippedSteps] = useState<Record<number, boolean>>({});
  const [settledStepIdx, setSettledStepIdx] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickedSingleIdx, setPickedSingleIdx] = useState<number | null>(null);

  const cardRef = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const lastFailedActionRef = useRef<(() => Promise<void>) | null>(null);

  const prevStepAndPicksRef = useRef<{ stepIdx: number; picks: Record<number, string[]> }>({
    stepIdx,
    picks: stepSelections,
  });
  // Persist step/selection transitions immediately; debounce free-text typing 300ms; skip empty initial defaults.
  useEffect(() => {
    if (entry.resolved) {
      clearWidgetDraft(agentId, entry.id);
      return;
    }
    const isEmpty =
      stepIdx === 0 &&
      Object.keys(stepSelections).length === 0 &&
      Object.values(stepCustomInputs).every((v) => !v);
    if (isEmpty) return;

    const prev = prevStepAndPicksRef.current;
    const stepOrPicksChanged = prev.stepIdx !== stepIdx || prev.picks !== stepSelections;
    prevStepAndPicksRef.current = { stepIdx, picks: stepSelections };

    if (stepOrPicksChanged) {
      writeWidgetDraft(agentId, entry.id, {
        stepIndex: stepIdx,
        picks: stepSelections,
        typed: stepCustomInputs,
      });
      return;
    }
    const t = setTimeout(() => {
      writeWidgetDraft(agentId, entry.id, {
        stepIndex: stepIdx,
        picks: stepSelections,
        typed: stepCustomInputs,
      });
    }, 300);
    return () => clearTimeout(t);
  }, [agentId, entry.id, entry.resolved, stepIdx, stepSelections, stepCustomInputs]);

  const rawOptions = Array.isArray(entry.options) ? entry.options : [];
  const rawSteps = Array.isArray(entry.steps) && entry.steps.length > 0 ? entry.steps : null;
  const steps = rawSteps && rawSteps.length >= 2 ? rawSteps : null;
  const singleStepFromSteps = rawSteps && rawSteps.length === 1 && rawOptions.length === 0 ? rawSteps[0]! : null;
  const options = singleStepFromSteps
    ? (Array.isArray(singleStepFromSteps.options) ? singleStepFromSteps.options : [])
    : rawOptions;

  const fieldsCount = entry.fields?.length ?? 0;
  const isWidgetCard =
    fieldsCount === 0 &&
    (entry.formType === 'widget' || options.length > 0 || Boolean(steps) || Boolean(singleStepFromSteps));
  const activeStepIndex = steps ? Math.min(stepIdx, steps.length - 1) : 0;
  const currentStep = steps
    ? steps[activeStepIndex]!
    : {
        prompt: singleStepFromSteps?.prompt ?? entry.prompt ?? '',
        helpText: (singleStepFromSteps as { helpText?: string } | null)?.helpText,
        options,
        multiSelect: singleStepFromSteps?.multiSelect ?? entry.multiSelect,
        allowCustom: singleStepFromSteps?.allowCustom ?? entry.allowCustom,
      };
  const stepOptions = Array.isArray(currentStep.options) ? currentStep.options : [];
  const isMultiSelect = (currentStep.multiSelect ?? entry.multiSelect) === true;
  const allowsCustom =
    (currentStep.allowCustom ?? entry.allowCustom) === true ||
    (isWidgetCard && stepOptions.length === 0);
  const currentSelected = stepSelections[activeStepIndex] ?? [];
  const currentCustom = stepCustomInputs[activeStepIndex] ?? '';
  const helpText =
    (currentStep as { helpText?: string }).helpText ||
    (entry as { helpText?: string }).helpText ||
    entry.description;

  const showSendError = useCallback(
    (err: unknown, retryFn?: () => Promise<void>) => {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message
          : bi('发送失败', 'Failed to send', lang);
      setSubmitError(msg);
      if (retryFn) lastFailedActionRef.current = retryFn;
      pushToast(msg, 'danger');
    },
    [lang, pushToast],
  );

  const sendWidgetValue = useCallback(
    async (val: string) => {
      const trimmed = val.trim();
      if (!trimmed) return;
      const run = async () => {
        setSubmitError(null);
        setBusy(true);
        try {
          await respondToWidget(agentId, entry.id, trimmed);
          clearWidgetDraft(agentId, entry.id);
        } catch (err) {
          showSendError(err, run);
        } finally {
          setBusy(false);
        }
      };
      await run();
    },
    [agentId, entry.id, respondToWidget, showSendError],
  );

  const commitStepAnswer = useCallback(
    async (answerLines: string[]) => {
      const cleaned = answerLines.map((l) => l.trim()).filter((l) => l.length > 0);
      if (cleaned.length === 0) return;
      const nextSelections = { ...stepSelections, [activeStepIndex]: cleaned };
      setStepSelections(nextSelections);
      setSkippedSteps((prev) => ({ ...prev, [activeStepIndex]: false }));
      if (!steps) {
        await sendWidgetValue(cleaned.join('\n'));
        return;
      }
      if (activeStepIndex < steps.length - 1) {
        setStepIdx(activeStepIndex + 1);
        return;
      }
      const merged = steps
        .map((s, idx) => {
          const promptLine = s.prompt.replace(/\s+/g, ' ').trim();
          const ans = skippedSteps[idx]
            ? bi('已跳过', 'Skipped', lang)
            : (nextSelections[idx] ?? []).join('\n');
          return `${promptLine}\n${ans}`;
        })
        .join('\n\n');
      await sendWidgetValue(merged);
    },
    [activeStepIndex, lang, sendWidgetValue, skippedSteps, stepSelections, steps],
  );

  const handleWidgetOption = useCallback(
    async (opt: unknown, optIdx?: number) => {
      const val = resolveWidgetOptionValue(opt).trim();
      if (!val) return;
      setValidationError(null);
      if (isMultiSelect) {
        setStepSelections((prev) => {
          const existing = prev[activeStepIndex] ?? [];
          const next = existing.includes(val)
            ? existing.filter((x) => x !== val)
            : [...existing, val];
          return { ...prev, [activeStepIndex]: next };
        });
        return;
      }
      if (typeof optIdx === 'number') setPickedSingleIdx(optIdx);
      try {
        await commitStepAnswer([val]);
      } finally {
        setPickedSingleIdx(null);
      }
    },
    [activeStepIndex, commitStepAnswer, isMultiSelect],
  );

  const submitCurrentStep = useCallback(async () => {
    const parts: string[] = isMultiSelect ? [...currentSelected] : [];
    const customTrimmed = currentCustom.trim();
    if (customTrimmed) parts.push(customTrimmed);
    if (parts.length === 0) {
      setValidationError(
        bi('请先选择一个选项或输入内容', 'Please select an option or enter a response', lang),
      );
      return;
    }
    setValidationError(null);
    await commitStepAnswer(parts);
  }, [commitStepAnswer, currentCustom, currentSelected, isMultiSelect, lang]);

  const handleDismiss = useCallback(async () => {
    const run = async () => {
      setSubmitError(null);
      setBusy(true);
      try {
        if (entry.formType === 'widget') {
          await dismissWidget(agentId, entry.id);
        } else {
          await dismissUserForm(agentId, entry.id);
        }
        clearWidgetDraft(agentId, entry.id);
      } catch (err) {
        showSendError(err, run);
      } finally {
        setBusy(false);
      }
    };
    await run();
  }, [agentId, dismissUserForm, dismissWidget, entry.formType, entry.id, showSendError]);

  const handleSkipStep = useCallback(async () => {
    if (!steps) {
      await handleDismiss();
      return;
    }
    const nextSkipped = { ...skippedSteps, [activeStepIndex]: true };
    const nextSelections = { ...stepSelections, [activeStepIndex]: [] };
    setSkippedSteps(nextSkipped);
    setStepSelections(nextSelections);
    if (activeStepIndex < steps.length - 1) {
      setStepIdx(activeStepIndex + 1);
      return;
    }
    const hasAnyAnswer = steps.some(
      (_, idx) => !nextSkipped[idx] && (nextSelections[idx]?.length ?? 0) > 0,
    );
    if (!hasAnyAnswer) {
      await handleDismiss();
      return;
    }
    const merged = steps
      .map((s, idx) => {
        const promptLine = s.prompt.replace(/\s+/g, ' ').trim();
        const ans = nextSkipped[idx]
          ? bi('已跳过', 'Skipped', lang)
          : (nextSelections[idx] ?? []).join('\n');
        return `${promptLine}\n${ans}`;
      })
      .join('\n\n');
    await sendWidgetValue(merged);
  }, [activeStepIndex, handleDismiss, lang, sendWidgetValue, skippedSteps, stepSelections, steps]);

  // Desktop single-key A-Z shortcuts + next letter to focus custom input + Enter submit when not in an input
  useEffect(() => {
    if (entry.resolved || !isWidgetCard || busy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }

      // Only the focused card or the last active widget card handles global shortcuts
      const allActive = document.querySelectorAll('[data-widget-active="true"]');
      const lastActive = allActive.length > 0 ? allActive[allActive.length - 1] : null;
      const isFocusedWithin = cardRef.current && active && cardRef.current.contains(active);
      if (!isFocusedWithin && lastActive && lastActive !== cardRef.current) {
        return;
      }

      if (/^[a-zA-Z]$/.test(e.key)) {
        const idx = e.key.toUpperCase().charCodeAt(0) - 65;
        if (idx >= 0 && idx < stepOptions.length) {
          e.preventDefault();
          void handleWidgetOption(stepOptions[idx]);
          return;
        }
        if (allowsCustom && idx === stepOptions.length) {
          e.preventDefault();
          customInputRef.current?.focus();
          return;
        }
      }

      if (e.key === 'Enter' && !(active instanceof HTMLButtonElement)) {
        const hasPending =
          (isMultiSelect && currentSelected.length > 0) || currentCustom.trim().length > 0;
        if (hasPending) {
          e.preventDefault();
          void submitCurrentStep();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    allowsCustom,
    busy,
    currentCustom,
    currentSelected.length,
    entry.resolved,
    handleWidgetOption,
    isMultiSelect,
    isWidgetCard,
    stepOptions,
    submitCurrentStep,
  ]);

  if (entry.resolved) {
    const isDismissed = entry.status === 'dismissed';
    const rawValue = typeof entry.value === 'string' ? entry.value.trim() : '';

    // Parse multi-step settled receipt so user can browse Back/Next with preserved [A]/[B] badges
    if (!isDismissed && steps && steps.length >= 2 && rawValue) {
      const blocks = rawValue.split('\n\n');
      const parsedSteps = steps.map((s, idx) => {
        const block = blocks[idx] ?? '';
        const promptNorm = s.prompt.replace(/\s+/g, ' ').trim();
        let ansText = block;
        if (block.startsWith(promptNorm)) {
          ansText = block.slice(promptNorm.length).trim();
        } else {
          const lines = block.split('\n');
          ansText = lines.length > 1 ? lines.slice(1).join('\n').trim() : block.trim();
        }
        const matched = findMatchedBadgeLetters(ansText, Array.isArray(s.options) ? s.options : []);
        return { prompt: s.prompt, ansText, matched };
      });
      const safeIdx = Math.min(settledStepIdx, parsedSteps.length - 1);
      const curSettled = parsedSteps[safeIdx]!;

      return (
        <div
          data-testid={`form-card-${entry.id}`}
          data-resolved="true"
          data-status="submitted"
          className="my-2 max-w-md px-3.5 py-2.5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xs space-y-2 text-[13px] text-[var(--rok-text-secondary)] transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-[var(--rok-success)]" />
              <span className="font-semibold text-[var(--rok-text-primary)] truncate">
                {entry.title || entry.prompt || bi('已回答', 'Answered', lang)}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="settled-step-back"
                disabled={safeIdx === 0}
                onClick={() => setSettledStepIdx((i) => Math.max(0, i - 1))}
                aria-label={bi('上一步', 'Back', lang)}
                className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-35 cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="text-[11px] font-mono tabular-nums text-[var(--rok-text-muted)]">
                {safeIdx + 1} / {parsedSteps.length}
              </span>
              <button
                type="button"
                data-testid="settled-step-next"
                disabled={safeIdx >= parsedSteps.length - 1}
                onClick={() => setSettledStepIdx((i) => Math.min(parsedSteps.length - 1, i + 1))}
                aria-label={bi('下一步', 'Next', lang)}
                className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-35 cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="pl-6 space-y-1">
            <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
              {curSettled.prompt}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {curSettled.matched.length > 0 ? (
                curSettled.matched.map((m, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[8px] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] text-[12.5px] font-medium"
                  >
                    {m.badge && (
                      <span
                        data-testid={`settled-choice-badge-${safeIdx}-${m.badge}`}
                        className="px-1 py-0 rounded bg-[var(--rok-bg-card)] border border-[var(--rok-border)] font-mono text-[10.5px] font-bold"
                      >
                        {m.badge}
                      </span>
                    )}
                    <span>{m.text}</span>
                  </span>
                ))
              ) : (
                <span className="text-[12px] text-[var(--rok-text-muted)]">
                  {curSettled.ansText || '—'}
                </span>
              )}
            </div>
          </div>
        </div>
      );
    }

    const singleMatched =
      !isDismissed && rawValue ? findMatchedBadgeLetters(rawValue, options) : [];
    const summaryText = isDismissed
      ? bi('已跳过', 'Skipped', lang)
      : rawValue
        ? rawValue
        : entry.resolution && Object.keys(entry.resolution).length > 0
          ? Object.values(entry.resolution)
              .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
              .join(', ')
          : null;

    return (
      <div
        data-testid={`form-card-${entry.id}`}
        data-resolved="true"
        data-status={isDismissed ? 'dismissed' : 'submitted'}
        className={`my-2 max-w-md px-3.5 py-2.5 rounded-[16px] border flex items-center justify-between gap-2.5 text-[13px] transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
          isDismissed
            ? 'bg-[var(--rok-bg-surface-2)]/55 border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)]'
            : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] shadow-xs text-[var(--rok-text-secondary)]'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <CheckCircle2
            className={`w-4 h-4 shrink-0 ${
              isDismissed ? 'text-[var(--rok-text-muted)] opacity-60' : 'text-[var(--rok-success)]'
            }`}
          />
          <div className="min-w-0 space-y-0.5">
            <div
              className={`font-semibold truncate ${
                isDismissed ? 'text-[var(--rok-text-secondary)]' : 'text-[var(--rok-text-primary)]'
              }`}
            >
              {entry.title || entry.prompt || bi('已回答', 'Answered', lang)}
            </div>
            {!isDismissed && singleMatched.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {singleMatched.map((m, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center gap-1 text-[12px] text-[var(--rok-text-secondary)]"
                  >
                    {m.badge && (
                      <span
                        data-testid={`settled-choice-badge-${m.badge}`}
                        className="px-1.5 py-0 rounded bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] font-mono text-[10.5px] font-bold text-[var(--rok-text-primary)]"
                      >
                        {m.badge}
                      </span>
                    )}
                    <span className="truncate">{m.text}</span>
                  </span>
                ))}
              </div>
            ) : (
              summaryText && (
                <div className="text-[12px] text-[var(--rok-text-muted)] truncate">
                  {summaryText}
                </div>
              )
            )}
          </div>
        </div>
        <span
          className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium ${
            isDismissed
              ? 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
              : 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
          }`}
        >
          {isDismissed ? bi('已跳过', 'Skipped', lang) : bi('已提交', 'Submitted', lang)}
        </span>
      </div>
    );
  }

  const handleStepSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitCurrentStep();
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    for (const field of entry.fields ?? []) {
      if (!field.required) continue;
      const v = values[field.id];
      const missing =
        v === undefined ||
        v === null ||
        (typeof v === 'string' && v.trim().length === 0) ||
        (Array.isArray(v) && v.length === 0);
      if (missing) {
        setValidationError(
          bi(`请填写必填项：${field.label}`, `Please complete required field: ${field.label}`, lang),
        );
        return;
      }
    }
    const run = async () => {
      setSubmitError(null);
      setBusy(true);
      try {
        await submitUserForm(agentId, entry.id, values);
        clearWidgetDraft(agentId, entry.id);
      } catch (err) {
        showSendError(err, run);
      } finally {
        setBusy(false);
      }
    };
    await run();
  };

  const customLetter = optionLetterBadge(stepOptions.length);

  return (
    <div
      ref={cardRef}
      data-testid={`form-card-${entry.id}`}
      data-widget-active={isWidgetCard ? 'true' : undefined}
      className="my-2 w-full max-w-[340px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[20px] px-4 py-3.5 shadow-[0_4px_20px_rgba(0,0,0,0.045)] dark:shadow-none space-y-2.5 transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
    >
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0 space-y-1">
          {entry.title && <div className="text-[16px] font-semibold leading-[23px] text-[var(--rok-text-primary)]">{entry.title}</div>}
          {currentStep.prompt && !steps && (
            <div className="text-[15.5px] font-semibold leading-[22px] text-[var(--rok-text-primary)]">{currentStep.prompt}</div>
          )}
          {entry.prompt && steps && entry.prompt !== currentStep.prompt && (
            <div className="text-[15px] font-medium leading-[21px] text-[var(--rok-text-primary)]">{entry.prompt}</div>
          )}
          {helpText && (
            <p className="text-[13px] text-[var(--rok-text-secondary)] m-0">{helpText}</p>
          )}
        </div>
        <button
          type="button"
          data-testid={`form-step-skip-${entry.id}`}
          aria-label={bi('跳过', 'Skip', lang)}
          title={bi('跳过', 'Skip', lang)}
          disabled={busy}
          onClick={() => void (isWidgetCard ? handleSkipStep() : handleDismiss())}
          className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-[var(--rok-text-muted)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)] transition cursor-pointer disabled:opacity-50"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {isWidgetCard && (
        <div className="space-y-2.5">
          {steps && (
            <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--rok-text-muted)]">
              <span className="font-medium text-[var(--rok-text-primary)] text-[14px]">
                {currentStep.prompt}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <div data-testid="widget-step-dots" className="flex items-center gap-1">
                  {steps.map((_, dIdx) => (
                    <span
                      key={dIdx}
                      className={`h-1.5 rounded-full transition-all duration-200 ${
                        dIdx === activeStepIndex
                          ? 'w-3.5 bg-[var(--rok-blue-accent)]'
                          : dIdx < activeStepIndex
                            ? 'w-1.5 bg-[var(--rok-blue-accent)]/45'
                            : 'w-1.5 bg-[var(--rok-border)]'
                      }`}
                    />
                  ))}
                </div>
                <span className="font-mono tabular-nums px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]">
                  {activeStepIndex + 1} / {steps.length}
                </span>
              </div>
            </div>
          )}

          {stepOptions.length > 0 && (
            <div className="space-y-0.5">
              {stepOptions.map((opt, idx) => {
                const label = resolveWidgetOptionLabel(opt);
                const val = resolveWidgetOptionValue(opt).trim();
                const optObj = opt && typeof opt === 'object' ? (opt as Record<string, unknown>) : null;
                const desc = typeof optObj?.description === 'string' ? optObj.description : undefined;
                const style = typeof optObj?.style === 'string' ? optObj.style : 'default';
                const selectedOpt = isMultiSelect && val.length > 0 && currentSelected.includes(val);
                const isPickedBusy = !isMultiSelect && busy && pickedSingleIdx === idx;
                const variantClass = selectedOpt || isPickedBusy
                  ? 'bg-[var(--rok-accent)]/10 text-[var(--rok-text-primary)]'
                  : style === 'danger'
                    ? 'hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)]'
                    : 'hover:bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-primary)]';

                return (
                  <button
                    key={idx}
                    type="button"
                    disabled={busy}
                    data-picked={isPickedBusy ? 'true' : undefined}
                    aria-pressed={isMultiSelect ? selectedOpt : undefined}
                    onClick={() => void handleWidgetOption(opt, idx)}
                    className={`w-full py-1.5 px-1 rounded-[12px] text-[15px] leading-[22px] text-left transition active:scale-[0.99] cursor-pointer disabled:opacity-65 ${variantClass}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <span
                          aria-hidden="true"
                          data-testid={`choice-badge-${idx}`}
                          className={`mt-[1px] w-[26px] h-[26px] rounded-full text-[12.5px] font-medium flex items-center justify-center shrink-0 transition-colors border ${
                            selectedOpt || isPickedBusy
                              ? 'bg-[var(--rok-accent)] border-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                              : 'bg-[var(--rok-bg-surface-2)]/75 border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)]'
                          }`}
                        >
                          {optionLetterBadge(idx)}
                        </span>
                        <span className={selectedOpt ? 'font-medium' : 'font-normal'}>{label}</span>
                      </div>
                      {isPickedBusy ? (
                        <Loader2 className="w-4 h-4 shrink-0 animate-spin mt-1" />
                      ) : (
                        selectedOpt && <Check className="w-4 h-4 shrink-0 mt-1" />
                      )}
                    </div>
                    {desc && (
                      <div className="text-[12.5px] text-[var(--rok-text-secondary)] font-normal mt-0.5 pl-[38px]">{desc}</div>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {(allowsCustom || isMultiSelect) && (
            <form onSubmit={handleStepSubmit} className="space-y-2 pt-0.5">
              {allowsCustom && (
                <div className="flex items-center gap-2">
                  {stepOptions.length > 0 && (
                    <span
                      aria-hidden="true"
                      data-testid="choice-custom-badge"
                      className="w-6 h-6 rounded-[8px] font-mono text-[12px] font-bold flex items-center justify-center shrink-0 bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] text-[var(--rok-text-secondary)]"
                    >
                      {customLetter}
                    </span>
                  )}
                  <input
                    ref={customInputRef}
                    type="text"
                    data-testid={`form-custom-input-${entry.id}`}
                    disabled={busy}
                    value={currentCustom}
                    onChange={(e) => {
                      setValidationError(null);
                      setStepCustomInputs((prev) => ({ ...prev, [activeStepIndex]: e.target.value }));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        void submitCurrentStep();
                      }
                    }}
                    placeholder={
                      stepOptions.length > 0
                        ? bi('其他回答（可选）…', 'Something else…', lang)
                        : bi('输入回答…', 'Type your reply…', lang)
                    }
                    className="flex-1 min-w-0 h-10 px-3.5 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14px] outline-none focus:border-[var(--rok-blue-accent)] transition"
                  />
                </div>
              )}
              {validationError && (
                <div
                  data-testid="form-validation-hint"
                  className="text-[12px] text-[var(--rok-danger)] font-medium"
                >
                  {validationError}
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                {steps && activeStepIndex > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setValidationError(null);
                      setStepIdx((i) => Math.max(0, i - 1));
                    }}
                    className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[13px] font-medium cursor-pointer"
                  >
                    {bi('上一步', 'Back', lang)}
                  </button>
                )}
                <button
                  type="submit"
                  data-testid={`form-step-submit-${entry.id}`}
                  disabled={busy}
                  className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold cursor-pointer disabled:opacity-40"
                >
                  {steps && activeStepIndex < steps.length - 1
                    ? bi('下一步', 'Next', lang)
                    : bi('提交', 'Submit', lang)}
                </button>
              </div>
            </form>
          )}

          {submitError && (
            <div
              data-testid={`form-error-${entry.id}`}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[12px]"
            >
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{submitError}</span>
              </span>
              <button
                type="button"
                data-testid={`form-retry-${entry.id}`}
                disabled={busy}
                onClick={() => {
                  const fn = lastFailedActionRef.current;
                  if (fn) void fn();
                }}
                className="shrink-0 inline-flex items-center gap-1 font-semibold underline cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{bi('重试', 'Try again', lang)}</span>
              </button>
            </div>
          )}

          {steps && activeStepIndex > 0 && !allowsCustom && !isMultiSelect && (
            <div className="flex items-center justify-start pt-0.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
                className="text-[12.5px] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
              >
                {bi('上一步', 'Back', lang)}
              </button>
            </div>
          )}
        </div>
      )}

      {fieldsCount > 0 && (
        <form onSubmit={handleFormSubmit} className="space-y-3" noValidate>
          {entry.fields.map((field) => {
            const extra = field as typeof field & { min?: number; max?: number; step?: number };
            const hasSliderRange =
              field.type === 'number' &&
              typeof extra.min === 'number' &&
              typeof extra.max === 'number' &&
              extra.max > extra.min;

            return (
              <div key={field.id}>
                <label className="block text-[12.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {field.label}
                  {field.required ? ' *' : ''}
                </label>

                {field.type === 'textarea' ? (
                  <textarea
                    rows={3}
                    required={field.required}
                    placeholder={field.placeholder}
                    value={String(values[field.id] ?? '')}
                    onChange={(e) => setValues((v) => ({ ...v, [field.id]: e.target.value }))}
                    className="w-full p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14px] outline-none focus:border-[var(--rok-blue-accent)]"
                  />
                ) : field.type === 'select' ? (
                  <RokBotSelect
                    value={String(values[field.id] ?? '')}
                    placeholder={bi('请选择', 'Select…', lang)}
                    options={[
                      { value: '', label: bi('请选择', 'Select…', lang) },
                      ...(field.options ?? []).map((o) => ({ value: o.value, label: o.label })),
                    ]}
                    onChange={(val) => setValues((v) => ({ ...v, [field.id]: val }))}
                  />
                ) : field.type === 'multi-select' ? (
                  <div className="flex flex-wrap gap-1.5">
                    {(field.options ?? []).map((o) => {
                      const arr = Array.isArray(values[field.id]) ? (values[field.id] as string[]) : [];
                      const checked = arr.includes(o.value);
                      return (
                        <button
                          key={o.value}
                          type="button"
                          aria-pressed={checked}
                          onClick={() => {
                            const next = checked
                              ? arr.filter((x) => x !== o.value)
                              : [...arr, o.value];
                            setValues((v) => ({ ...v, [field.id]: next }));
                          }}
                          className={`h-8 px-3 rounded-full text-[13px] font-medium border inline-flex items-center gap-1.5 cursor-pointer transition ${
                            checked
                              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] border-[var(--rok-accent)]'
                              : 'bg-[var(--rok-bg-surface-2)] border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)]'
                          }`}
                        >
                          {checked && <Check className="w-3.5 h-3.5" />}
                          <span>{o.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : field.type === 'boolean' ? (
                  <div className="flex items-center justify-between gap-3 py-1 px-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70">
                    <span className="text-[13.5px] text-[var(--rok-text-primary)]">
                      {field.placeholder || bi('启用', 'Enabled', lang)}
                    </span>
                    <RokBotSwitch
                      checked={Boolean(values[field.id])}
                      onChange={(next) => setValues((v) => ({ ...v, [field.id]: next }))}
                      ariaLabel={field.label}
                      testId={`form-switch-${field.id}`}
                      size="sm"
                    />
                  </div>
                ) : hasSliderRange ? (
                  <div className="flex items-center gap-2.5 px-3 py-2 rounded-[12px] bg-[var(--rok-bg-surface-2)]">
                    <input
                      type="range"
                      min={extra.min}
                      max={extra.max}
                      step={extra.step ?? 1}
                      value={Number(values[field.id] ?? extra.min)}
                      onChange={(e) => setValues((v) => ({ ...v, [field.id]: Number(e.target.value) }))}
                      className="flex-1 accent-[var(--rok-blue-accent)] cursor-pointer"
                    />
                    <input
                      type="number"
                      min={extra.min}
                      max={extra.max}
                      step={extra.step ?? 1}
                      value={String(values[field.id] ?? extra.min ?? '')}
                      onChange={(e) => setValues((v) => ({ ...v, [field.id]: Number(e.target.value) }))}
                      className="w-16 h-7 px-2 rounded-[8px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] font-mono tabular-nums text-right outline-none"
                    />
                  </div>
                ) : (
                  <input
                    type={
                      field.type === 'secret'
                        ? 'password'
                        : field.type === 'number'
                          ? 'number'
                          : 'text'
                    }
                    required={field.required}
                    placeholder={field.placeholder}
                    value={String(values[field.id] ?? '')}
                    onChange={(e) => {
                      setValidationError(null);
                      setValues((v) => ({
                        ...v,
                        [field.id]: field.type === 'number' ? Number(e.target.value) : e.target.value,
                      }));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        void handleFormSubmit(e);
                      }
                    }}
                    className="w-full h-10 px-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14px] outline-none focus:border-[var(--rok-blue-accent)]"
                  />
                )}
              </div>
            );
          })}

          {validationError && (
            <div
              data-testid={`form-validation-error-${entry.id}`}
              className="text-[12px] text-[var(--rok-danger)] font-medium"
            >
              <span data-testid="form-validation-hint">{validationError}</span>
            </div>
          )}

          {submitError && (
            <div
              data-testid={`form-error-${entry.id}`}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[12px]"
            >
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{submitError}</span>
              </span>
              <button
                type="button"
                data-testid={`form-retry-${entry.id}`}
                disabled={busy}
                onClick={() => {
                  const fn = lastFailedActionRef.current;
                  if (fn) void fn();
                }}
                className="shrink-0 inline-flex items-center gap-1 font-semibold underline cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{bi('重试', 'Try again', lang)}</span>
              </button>
            </div>
          )}

          {entry.fields.some((f) => f.type === 'secret') && (
            <div
              data-testid="form-privacy-note"
              className="flex items-center gap-1.5 text-[11.5px] text-[var(--rok-text-muted)] pt-0.5"
            >
              <Shield className="w-3.5 h-3.5 text-[var(--rok-success)] shrink-0" />
              <span>
                {bi('输入内容仅加密保存在你的 Host 本地', 'Encrypted & stored locally on your Host', lang)}
              </span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDismiss()}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[13.5px] font-medium cursor-pointer"
            >
              {bi('忽略', 'Dismiss', lang)}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13.5px] font-semibold cursor-pointer"
            >
              {bi('提交', 'Submit', lang)}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
