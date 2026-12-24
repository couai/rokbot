import React, { useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { Code2, Sparkles } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type PluginSlotName } from '@/transport';
import { Modal } from '@/components/common/Modal';

const SAMPLE_MANIFEST_JSON = JSON.stringify(
  {
    id: 'custom-team-banner',
    name: { zh: '团队公告插件', en: 'Team Notice Plugin' },
    description: { zh: '在聊天顶部展示自定义 Markdown 公告并自定义主题色。', en: 'Displays a custom notice banner and accent token.' },
    version: '1.0.0',
    author: 'Workspace Owner',
    category: 'ui',
    icon: 'sparkles',
    permissions: ['ui:slots', 'ui:theme'],
    ui: {
      themeTokens: {
        '--rok-blue-accent': '#10B981',
      },
      slots: [
        {
          id: 'team-notice-slot',
          slot: 'chat.banner',
          title: { zh: '团队公告', en: 'Team Notice' },
          kind: 'widget',
          widget: {
            type: 'markdown',
            content: 'Sprint goal: **Ship Round 16 cleanly**.',
          },
        },
      ],
    },
  },
  null,
  2,
);

export const PluginStudioModal: React.FC = () => {
  const open = useUiStore((s) => s.pluginStudioOpen);
  const setOpen = useUiStore((s) => s.setPluginStudioOpen);
  const bumpPluginRuntimeRevision = useUiStore((s) => s.bumpPluginRuntimeRevision);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);

  const [mode, setMode] = useState<'builder' | 'json'>('builder');
  const [pluginId, setPluginId] = useState('custom-helper');
  const [nameZh, setNameZh] = useState('我的自定义插件');
  const [nameEn, setNameEn] = useState('My Custom Plugin');
  const [descZh, setDescZh] = useState('扩展工作区 UI 插槽与快捷命令');
  const [category, setCategory] = useState<'ui' | 'productivity' | 'development' | 'automation' | 'ai'>('ui');
  const [slot, setSlot] = useState<PluginSlotName>('botDetail.sections');
  const [markdownContent, setMarkdownContent] = useState('### Custom Slot\nReady to assist.');
  const [accentHex, setAccentHex] = useState('');
  const [slashCmd, setSlashCmd] = useState('');
  const [slashInsert, setSlashInsert] = useState('');
  const [panelHtml, setPanelHtml] = useState('');
  const [jsonText, setJsonText] = useState(SAMPLE_MANIFEST_JSON);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClose = () => {
    setError(null);
    setOpen(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      let manifest: Record<string, unknown>;
      if (mode === 'json') {
        manifest = JSON.parse(jsonText) as Record<string, unknown>;
      } else {
        const cleanId = pluginId
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        if (!cleanId) throw new Error(bi('请输入合法插件 ID', 'Valid plugin ID required', lang));

        const permissions: string[] = ['ui:slots'];
        if (accentHex.trim()) permissions.push('ui:theme');
        if (slashCmd.trim()) permissions.push('commands:slash');

        manifest = {
          id: cleanId,
          name: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || nameZh.trim() || cleanId },
          description: { zh: descZh.trim() || 'Custom plugin', en: descZh.trim() || 'Custom plugin' },
          version: '1.0.0',
          author: 'Custom Studio',
          category,
          icon: 'sparkles',
          permissions,
          ui: {
            ...(accentHex.trim()
              ? { themeTokens: { '--rok-blue-accent': accentHex.trim() } }
              : {}),
            slots: [
              {
                id: `${cleanId}-slot`,
                slot,
                title: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || cleanId },
                kind: 'widget',
                widget: {
                  type: 'markdown',
                  content: markdownContent.trim() || 'Hello from custom plugin!',
                },
              },
            ],
            ...(panelHtml.trim() ? { panelHtml: panelHtml.trim() } : {}),
          },
          ...(slashCmd.trim()
            ? {
                slashCommands: [
                  {
                    command: slashCmd.trim().startsWith('/') ? slashCmd.trim() : `/${slashCmd.trim()}`,
                    title: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || cleanId },
                    description: { zh: descZh.trim() || 'Custom command', en: descZh.trim() || 'Custom command' },
                    insertText: slashInsert || slashCmd.trim(),
                  },
                ],
              }
            : {}),
        };
      }

      await api.createCustomPlugin({ manifest, enabled: true });
      bumpPluginRuntimeRevision();
      pushToast(bi('自定义插件已创建并启用', 'Custom plugin created & enabled', lang), 'success');
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('创建失败', 'Creation failed', lang));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={bi('Plugin Studio · 创建自定义插件', 'Plugin Studio · Custom Plugin', lang)}
      maxWidthClass="max-w-lg"
      testId="plugin-studio-modal"
    >
      <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="studio-mode-builder"
              onClick={() => setMode('builder')}
              className={`h-8 px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer ${
                mode === 'builder'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{bi('可视化向导', 'Builder', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="studio-mode-json"
              onClick={() => setMode('json')}
              className={`h-8 px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer ${
                mode === 'json'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>{bi('JSON 清单', 'Manifest JSON', lang)}</span>
            </button>
          </div>

          {mode === 'json' && (
            <button
              type="button"
              onClick={() => setJsonText(SAMPLE_MANIFEST_JSON)}
              className="text-xs text-[var(--rok-text-primary)] hover:underline cursor-pointer"
            >
              {bi('恢复示例模板', 'Reset sample', lang)}
            </button>
          )}
        </div>

        {mode === 'builder' ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('插件 ID', 'Plugin ID', lang)}
                </label>
                <input
                  type="text"
                  required
                  data-testid="studio-plugin-id-input"
                  value={pluginId}
                  onChange={(e) => setPluginId(e.target.value)}
                  placeholder="my-custom-plugin"
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                />
              </div>
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('分类', 'Category', lang)}
                </label>
                <RokBotSelect
                  size="sm"
                  value={category}
                  options={[
                    { value: 'ui', label: 'UI & Theme' },
                    { value: 'productivity', label: 'Productivity' },
                    { value: 'development', label: 'Development' },
                    { value: 'automation', label: 'Automation' },
                    { value: 'ai', label: 'AI' },
                  ]}
                  onChange={(val) => setCategory(val as typeof category)}
                  className="w-full h-9"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('中文名称', 'Name (ZH)', lang)}
                </label>
                <input
                  type="text"
                  data-testid="studio-name-zh-input"
                  value={nameZh}
                  onChange={(e) => setNameZh(e.target.value)}
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                />
              </div>
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('英文名称', 'Name (EN)', lang)}
                </label>
                <input
                  type="text"
                  value={nameEn}
                  onChange={(e) => setNameEn(e.target.value)}
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                {bi('描述', 'Description', lang)}
              </label>
              <input
                type="text"
                value={descZh}
                onChange={(e) => setDescZh(e.target.value)}
                className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('挂载 UI 插槽', 'Mount UI Slot', lang)}
                </label>
                <RokBotSelect
                  size="sm"
                  testId="studio-slot-select"
                  value={slot}
                  options={[
                    { value: 'botDetail.sections', label: 'botDetail.sections' },
                    { value: 'chat.banner', label: 'chat.banner' },
                    { value: 'home.banner', label: 'home.banner' },
                    { value: 'settings.panel', label: 'settings.panel' },
                  ]}
                  onChange={(val) => setSlot(val as PluginSlotName)}
                  className="w-full h-9"
                />
              </div>
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('覆盖强调色 (可选)', 'Accent Hex Override', lang)}
                </label>
                <input
                  type="text"
                  value={accentHex}
                  onChange={(e) => setAccentHex(e.target.value)}
                  placeholder="#10B981"
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                {bi('插槽展示内容 (Markdown)', 'Slot Markdown Content', lang)}
              </label>
              <textarea
                rows={3}
                value={markdownContent}
                onChange={(e) => setMarkdownContent(e.target.value)}
                className="w-full p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('斜杠命令 (可选)', 'Slash Command (optional)', lang)}
                </label>
                <input
                  type="text"
                  value={slashCmd}
                  onChange={(e) => setSlashCmd(e.target.value)}
                  placeholder="/standup"
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                />
              </div>
              <div>
                <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                  {bi('命令插入文本', 'Slash Insert Text', lang)}
                </label>
                <input
                  type="text"
                  value={slashInsert}
                  onChange={(e) => setSlashInsert(e.target.value)}
                  placeholder="Yesterday / Today / Blockers"
                  className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                {bi('沙箱 HTML 面板 (可选，自动过滤脚本)', 'Sandboxed HTML Panel (optional)', lang)}
              </label>
              <textarea
                rows={2}
                value={panelHtml}
                onChange={(e) => setPanelHtml(e.target.value)}
                placeholder="<section><h3>Hello</h3></section>"
                className="w-full p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
              />
            </div>
          </div>
        ) : (
          <div>
            <textarea
              data-testid="studio-json-textarea"
              rows={12}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              className="w-full p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
            />
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-xs text-[var(--rok-danger)] font-medium"
          >
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={handleClose}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="submit"
            data-testid="studio-submit-btn"
            disabled={submitting}
            className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            {submitting ? bi('创建中…', 'Creating…', lang) : bi('创建并安装', 'Create & Install', lang)}
          </button>
        </div>
      </form>
    </Modal>
  );
};
