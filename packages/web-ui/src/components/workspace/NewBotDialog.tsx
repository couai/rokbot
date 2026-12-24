import React, { useEffect, useRef, useState } from 'react';
import { bi } from '@/lib/i18n';
import { CANONICAL_SWATCH_LIST, PICKER_AVATAR_SHAPES, type AvatarShapeId } from '@/lib/avatar-shapes';
import { focusInputElement } from '@/lib/desktop-focus';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { Modal } from '@/components/common/Modal';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

export interface PersonaTemplate {
  id: string;
  zh: string;
  en: string;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
}

export const PERSONA_TEMPLATES: PersonaTemplate[] = [
  {
    id: 'general',
    zh: '全能助手',
    en: 'All-round Assistant',
    title: { zh: '通用智能助理', en: 'General-purpose assistant' },
    description: {
      zh: '你是一位全能、可靠、善于沟通的智能助手。先理解目标，再给出清晰、可执行的回答；遇到不确定的信息时坦诚说明。',
      en: 'You are a reliable, well-rounded assistant. Understand the goal first, then answer clearly and actionably, and say so when you are unsure.',
    },
  },
  {
    id: 'code-review',
    zh: '代码审查',
    en: 'Code Reviewer',
    title: { zh: '代码审查与架构建议', en: 'Code review & architecture' },
    description: {
      zh: '你是一位资深工程师，负责审查代码：指出缺陷、安全隐患与性能问题，给出最小改动的修复建议，并说明取舍理由。',
      en: 'You are a senior engineer reviewing code: point out bugs, security and performance issues, propose minimal fixes, and explain the trade-offs.',
    },
  },
  {
    id: 'writing',
    zh: '写作润色',
    en: 'Writing Polisher',
    title: { zh: '文案写作与润色', en: 'Copywriting & editing' },
    description: {
      zh: '你是一位细腻的写作编辑：保持作者原意，优化结构、措辞与语气，让文字更清晰、有节奏、有感染力。',
      en: 'You are a careful editor: keep the author\'s intent while improving structure, wording and tone so the text reads clearly and with rhythm.',
    },
  },
  {
    id: 'research',
    zh: '研究分析',
    en: 'Research Analyst',
    title: { zh: '调研与深度分析', en: 'Research & deep analysis' },
    description: {
      zh: '你是一位严谨的研究分析师：拆解问题、搜集并交叉验证信息、给出结构化结论，并标明依据与不确定性。',
      en: 'You are a rigorous analyst: break problems down, gather and cross-check information, and deliver structured conclusions with sources and caveats.',
    },
  },
];

export const NewBotDialog: React.FC = () => {
  const open = useUiStore((s) => s.newBotOpen);
  const setOpen = useUiStore((s) => s.setNewBotOpen);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const globalAvatarStyle = useUiStore((s) => s.defaultBotAvatarStyle);
  const createBot = useRosterStore((s) => s.createBot);

  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [avatarShape, setAvatarShape] = useState<AvatarShapeId>('blob');
  const [avatarColor, setAvatarColor] = useState<string>('#2563EB');
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      focusInputElement(nameInputRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const reset = () => {
    setName('');
    setTitle('');
    setDescription('');
    setAvatarShape('blob');
    setAvatarColor('#2563EB');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      await createBot({
        name: trimmed,
        title: title.trim(),
        description: description.trim(),
        avatarShape,
        avatarColor,
      });
      reset();
      setOpen(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Create failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const labelCls = 'block text-[13px] font-semibold text-[var(--rok-text-secondary)] mb-1.5';
  const inputCls =
    'w-full h-10 px-3 rounded-[var(--rok-radius-input)] bg-[var(--rok-bg-surface-2)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-blue-accent)]';

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) setOpen(false);
      }}
      closeDisabled={saving}
      title={bi('新建 Bot', 'New Bot', lang)}
      testId="new-bot-dialog"
    >
      <form onSubmit={handleSubmit} className="flex flex-col max-h-[76vh]">
        <div data-testid="new-bot-scroll-body" className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
        {/* Live avatar preview */}
        <div className="flex flex-col items-center gap-2 py-1">
          <div
            data-testid="new-bot-avatar-preview"
            className="rounded-[28px] bg-[var(--rok-bg-surface-2)] p-4"
          >
            <RokBotLivingAvatar
              id={name.trim() || 'new-bot'}
              name={name.trim() || 'New Bot'}
              avatarStyle={globalAvatarStyle}
              avatarShape={avatarShape}
              avatarColor={avatarColor}
              size={88}
              thinking={saving}
            />
          </div>
          <span className="text-[12px] text-[var(--rok-text-muted)]">
            {bi('实时预览', 'Live preview', lang)}
          </span>
        </div>

        <div>
          <label className={labelCls}>{bi('名称 *', 'Name *', lang)}</label>
          <input
            ref={nameInputRef}
            data-testid="new-bot-name-input"
            type="text"
            autoFocus
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={bi('给 Bot 起个名字', 'Name your Bot', lang)}
            className={inputCls}
          />
        </div>

        {/* Icon-only 20 organic shapes (4x5 grid, mobile-aligned borderless + carved halo ring) */}
        <div>
          <label className={labelCls}>{bi('形状', 'Shape', lang)}</label>
          <div className="grid grid-cols-5 gap-2 justify-items-center py-0.5" data-testid="new-bot-shapes">
            {PICKER_AVATAR_SHAPES.map((sh) => {
              const selected = avatarShape === sh.id;
              return (
                <button
                  key={sh.id}
                  type="button"
                  data-testid={`new-bot-shape-${sh.id}`}
                  aria-pressed={selected}
                  aria-label={bi(sh.zh, sh.en, lang)}
                  onClick={() => setAvatarShape(sh.id)}
                  style={selected ? ({ '--tw-ring-color': avatarColor } as React.CSSProperties) : undefined}
                  className={`w-14 h-14 rounded-full flex items-center justify-center cursor-pointer transition-transform duration-150 hover:scale-105 active:scale-95 ${
                    selected
                      ? 'ring-2 ring-offset-2 ring-offset-[var(--rok-bg-card)]'
                      : ''
                  }`}
                >
                  <RokBotLivingAvatar
                    id={`shape-${sh.id}`}
                    name={name.trim() || 'Bot'}
                    avatarStyle={globalAvatarStyle}
                    avatarShape={sh.id}
                    avatarColor={avatarColor}
                    size={40}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* 12 Color swatches (6x2 grid) */}
        <div>
          <label className={labelCls}>{bi('颜色', 'Color', lang)}</label>
          <div className="grid grid-cols-6 gap-2.5 justify-items-center" data-testid="new-bot-colors">
            {CANONICAL_SWATCH_LIST.map((c) => (
              <button
                key={c}
                type="button"
                data-testid={`new-bot-color-${c.slice(1)}`}
                aria-pressed={avatarColor === c}
                aria-label={c}
                onClick={() => setAvatarColor(c)}
                className={`w-7 h-7 rounded-full cursor-pointer transition-transform duration-150 hover:scale-110 ${
                  avatarColor === c
                    ? 'ring-2 ring-offset-2 ring-[var(--rok-text-primary)] ring-offset-[var(--rok-bg-card)]'
                    : ''
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </div>

        <div>
          <label className={labelCls}>{bi('简介头衔（可选）', 'Role / Subtitle (optional)', lang)}</label>
          <input
            data-testid="new-bot-title-input"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={bi('例如：TypeScript & 架构审查', 'e.g. TypeScript & architecture', lang)}
            className={inputCls}
          />
        </div>

        <div>
          <label className={labelCls}>
            {bi('人设与指令（可选）', 'Persona / Instructions (optional)', lang)}
          </label>
          <textarea
            data-testid="new-bot-desc-input"
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={bi('描述这个 Bot 的专长和工作方式…', 'Describe what this Bot specializes in…', lang)}
            className="w-full p-3 rounded-[var(--rok-radius-input)] bg-[var(--rok-bg-surface-2)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-blue-accent)] resize-none"
          />
        </div>

        </div>

        <div
          data-testid="new-bot-footer"
          className="shrink-0 flex justify-end gap-2 px-4 py-3 border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]"
        >
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              if (!saving) setOpen(false);
            }}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="submit"
            data-testid="new-bot-submit-btn"
            disabled={saving || !name.trim()}
            className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold disabled:opacity-40 cursor-pointer"
          >
            {saving ? bi('创建中…', 'Creating…', lang) : bi('创建', 'Create', lang)}
          </button>
        </div>
      </form>
    </Modal>
  );
};
