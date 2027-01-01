import React, { useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { Copy, Download, Loader2, Share2, Sparkles, Upload } from 'lucide-react';
import type { BotTemplate } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from '@/components/common/Modal';

const MAX_TEMPLATE_SHARE_URI_LENGTH = 2048;

export function buildTemplateShareUri(tmpl: BotTemplate): string {
  const idParam = tmpl.id ? `id=${encodeURIComponent(tmpl.id)}` : '';
  const sharePayload = JSON.stringify(tmpl);
  const dataParam = `data=${encodeURIComponent(sharePayload)}`;
  const fullUri = idParam
    ? `rokbot://template/import?${idParam}&${dataParam}`
    : `rokbot://template/import?${dataParam}`;
  if (fullUri.length <= MAX_TEMPLATE_SHARE_URI_LENGTH) {
    return fullUri;
  }
  if (idParam) {
    return `rokbot://template/import?${idParam}`;
  }
  const compact = {
    name: tmpl.name,
    title: tmpl.title,
    description: tmpl.description,
    instructions: tmpl.instructions,
    systemPrompt: tmpl.systemPrompt,
  };
  return `rokbot://template/import?data=${encodeURIComponent(JSON.stringify(compact))}`;
}

export const TemplatesModal: React.FC = () => {
  const open = useUiStore((s) => s.templatesOpen);
  const setOpen = useUiStore((s) => s.setTemplatesOpen);
  const pendingTemplateImport = useUiStore((s) => s.pendingTemplateImport);
  const setPendingTemplateImport = useUiStore((s) => s.setPendingTemplateImport);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const selectAgent = useRosterStore((s) => s.selectAgent);

  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [exportAgentId, setExportAgentId] = useState('');
  const [exportName, setExportName] = useState('');
  const [importJsonText, setImportJsonText] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [fetchingUrl, setFetchingUrl] = useState(false);
  const [pendingImportId, setPendingImportId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const importTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const urlFetchSeqRef = useRef(0);
  const listSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      urlFetchSeqRef.current += 1;
      listSeqRef.current += 1;
    };
  }, []);

  const loadList = async () => {
    const seq = ++listSeqRef.current;
    setLoading(true);
    try {
      const res = await api.listTemplates();
      if (listSeqRef.current !== seq) return;
      setTemplates(Array.isArray(res?.templates) ? res.templates : []);
    } catch {
      if (listSeqRef.current !== seq) return;
      setTemplates([]);
    } finally {
      if (listSeqRef.current === seq) {
        setLoading(false);
        setListLoaded(true);
      }
    }
  };

  const firstAgentId = agents[0]?.id ?? '';

  useEffect(() => {
    if (!open) return;
    const validSelectedAgentId =
      selectedAgentId && agents.some((a) => a.id === selectedAgentId) ? selectedAgentId : '';
    setExportAgentId((prev) =>
      prev && agents.some((a) => a.id === prev) ? prev : validSelectedAgentId || firstAgentId,
    );
  }, [open, agents, selectedAgentId, firstAgentId]);

  useEffect(() => {
    if (!open) {
      listSeqRef.current += 1;
      setLoading(false);
      setListLoaded(false);
      setPendingImportId(null);
      setImportUrl('');
      setFetchingUrl(false);
      urlFetchSeqRef.current += 1;
      return;
    }
    void loadList();
  }, [open, selectedAgentId]);

  useEffect(() => {
    if (!open || !pendingTemplateImport) return;
    const pending = pendingTemplateImport;

    if (pending.data && pending.data.trim()) {
      setImportJsonText(pending.data);
      setImportUrl('');
      setPendingImportId(pending.id ?? null);
      setPendingTemplateImport(null);
      importTextareaRef.current?.scrollIntoView?.({ block: 'nearest' });
      return;
    }

    if (pending.url) {
      setPendingTemplateImport(null);
      try {
        const parsedUrl = new URL(pending.url);
        if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
          setImportUrl(pending.url.trim());
        } else {
          pushToast(bi('无效的模板链接', 'Invalid template URL', lang), 'danger');
        }
      } catch {
        pushToast(bi('无效的模板链接', 'Invalid template URL', lang), 'danger');
      }
      return;
    }

    if (pending.id) {
      if (!listLoaded) return;
      const match = templates.find((t) => t.id === pending.id || t.shareId === pending.id);
      if (match) {
        setImportJsonText(JSON.stringify(match, null, 2));
        setPendingImportId(match.id);
      } else {
        setPendingImportId(pending.id);
        setImportJsonText(JSON.stringify({ templateId: pending.id }, null, 2));
      }
      setPendingTemplateImport(null);
      importTextareaRef.current?.scrollIntoView?.({ block: 'nearest' });
      return;
    }

    setPendingTemplateImport(null);
  }, [open, pendingTemplateImport, listLoaded, templates, setPendingTemplateImport, pushToast, lang]);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!exportAgentId || busy) return;
    setBusy(true);
    try {
      const res = await api.exportTemplate({
        agentId: exportAgentId,
        ...(exportName.trim() ? { name: exportName.trim() } : {}),
      });
      if (res?.template) {
        setTemplates((prev) => [res.template, ...prev.filter((t) => t.id !== res.template.id)]);
      }
      setExportName('');
      pushToast(bi('已导出 Bot 模板', 'Exported Bot template', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Export failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const handleImportTemplateId = async (templateId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.importTemplate({ templateId });
      await loadAgents();
      const createdId = (res as { agent?: { id?: string } })?.agent?.id;
      if (createdId) selectAgent(createdId);
      setPendingImportId(null);
      pushToast(bi('已从模板创建 Bot', 'Imported Bot from template', lang), 'success');
      setOpen(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const handleFetchImportUrl = async () => {
    const target = importUrl.trim();
    if (!target || busy || fetchingUrl) return;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(target);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
    } catch {
      pushToast(bi('无效的模板链接', 'Invalid template URL', lang), 'danger');
      return;
    }
    const seq = ++urlFetchSeqRef.current;
    setFetchingUrl(true);
    try {
      const res = await fetch(parsedUrl.toString());
      if (seq !== urlFetchSeqRef.current) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (seq !== urlFetchSeqRef.current) return;
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid template JSON');
      }
      setImportJsonText(JSON.stringify(parsed, null, 2));
      setImportUrl('');
      importTextareaRef.current?.scrollIntoView?.({ block: 'nearest' });
    } catch (err) {
      if (seq !== urlFetchSeqRef.current) return;
      pushToast(err instanceof Error ? err.message : 'Failed to load template URL', 'danger');
    } finally {
      if (seq === urlFetchSeqRef.current) {
        setFetchingUrl(false);
      }
    }
  };

  const handleImportJson = async () => {
    if (!importJsonText.trim() || busy) return;
    setBusy(true);
    try {
      const parsed = JSON.parse(importJsonText) as Record<string, unknown>;
      const hasInlineTemplateFields =
        typeof parsed.name === 'string' ||
        typeof parsed.instructions === 'string' ||
        typeof parsed.systemPrompt === 'string' ||
        Array.isArray(parsed.skills);
      const res =
        typeof parsed.templateId === 'string' && parsed.templateId.trim() && !hasInlineTemplateFields
          ? await api.importTemplate({ templateId: parsed.templateId.trim() })
          : await api.importTemplate({ template: parsed as BotTemplate });
      await loadAgents();
      const createdId = (res as { agent?: { id?: string } })?.agent?.id;
      if (createdId) selectAgent(createdId);
      setImportJsonText('');
      setPendingImportId(null);
      pushToast(bi('已导入模板 JSON', 'Imported template JSON', lang), 'success');
      setOpen(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Invalid template JSON', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const copyShareLink = (tmpl: BotTemplate) => {
    const shareUrl = buildTemplateShareUri(tmpl);
    void copyTextToClipboard(shareUrl)
      .then(() => pushToast(bi('已复制分享链接', 'Copied share link', lang), 'success'))
      .catch(() => pushToast(bi('复制失败', 'Copy failed', lang), 'danger'));
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title={bi('Bot 模板库 (导入 / 导出)', 'Bot Templates (Export / Import)', lang)}
      maxWidthClass="max-w-xl"
    >
      <div data-testid="templates-modal" className="p-4 space-y-4">
        <form
          onSubmit={handleExport}
          className="p-3.5 rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/50 space-y-2.5"
        >
          <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
            <Share2 className="w-3.5 h-3.5 text-[var(--rok-blue-accent)]" />
            <span>{bi('导出当前 Bot 为模板', 'Export Bot as Template', lang)}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <RokBotSelect
              size="sm"
              testId="template-export-agent-select"
              value={exportAgentId}
              options={agents.map((a) => ({ value: a.id, label: a.name }))}
              onChange={(val) => setExportAgentId(val)}
              className="h-9 bg-[var(--rok-bg-card)] border-[var(--rok-border)]"
            />
            <input
              type="text"
              data-testid="template-export-name-input"
              value={exportName}
              onChange={(e) => setExportName(e.target.value)}
              placeholder={bi('模板名称（可选）', 'Template name (optional)', lang)}
              className="flex-1 min-w-[140px] h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] outline-none"
            />
            <button
              type="submit"
              data-testid="template-export-submit-btn"
              disabled={!exportAgentId || busy}
              className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12.5px] font-semibold disabled:opacity-40 cursor-pointer flex items-center gap-1"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{bi('导出', 'Export', lang)}</span>
            </button>
          </div>
        </form>

        <div className="space-y-2">
          <div className="text-[12.5px] font-semibold text-[var(--rok-text-secondary)]">
            {bi('可用模板', 'Available Templates', lang)}
          </div>
          {loading ? (
            <div className="py-8 flex justify-center text-[var(--rok-text-muted)]">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : templates.length === 0 ? (
            <div className="py-6 text-center text-[13px] text-[var(--rok-text-muted)]">
              {bi('暂无已保存模板', 'No templates saved yet', lang)}
            </div>
          ) : (
            <div className="space-y-2 max-h-[240px] overflow-y-auto">
              {templates.map((t) => (
                <div
                  key={t.id}
                  data-testid={`template-item-${t.id}`}
                  className="p-3 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold truncate flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-[var(--rok-blue-accent)] shrink-0" />
                      <span className="truncate">{t.name}</span>
                    </div>
                    {t.description && (
                      <div className="text-[12px] text-[var(--rok-text-muted)] truncate mt-0.5">
                        {t.description}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid={`template-copy-link-${t.id}`}
                      onClick={() => copyShareLink(t)}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{bi('复制链接', 'Share Link', lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`template-import-${t.id}`}
                      disabled={busy}
                      onClick={() => void handleImportTemplateId(t.id)}
                      className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      <span>{bi('导入', 'Import', lang)}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 pt-2 border-t border-[var(--rok-border-subtle)]">
          {importUrl && (
            <div
              data-testid="template-import-url-banner"
              className="p-2.5 rounded-[10px] border border-[var(--rok-blue-accent)]/30 bg-[var(--rok-blue-accent)]/8 space-y-2 text-[12px]"
            >
              <div className="text-[var(--rok-text-primary)] font-medium">
                {bi(
                  '外部模板链接需确认后才会拉取内容，请核对来源：',
                  'External template URL requires confirmation before fetching:',
                  lang,
                )}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  data-testid="template-import-url-input"
                  value={importUrl}
                  onChange={(e) => setImportUrl(e.target.value)}
                  className="flex-1 min-w-0 h-7 px-2.5 rounded-[8px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] font-mono text-[11.5px] outline-none"
                />
                <button
                  type="button"
                  data-testid="template-import-url-fetch-btn"
                  disabled={busy || fetchingUrl || !importUrl.trim()}
                  onClick={() => void handleFetchImportUrl()}
                  className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold shrink-0 cursor-pointer disabled:opacity-40"
                >
                  {fetchingUrl
                    ? bi('拉取中…', 'Fetching…', lang)
                    : bi('确认拉取', 'Fetch & Preview', lang)}
                </button>
                <button
                  type="button"
                  data-testid="template-import-url-dismiss-btn"
                  disabled={fetchingUrl}
                  onClick={() => setImportUrl('')}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] shrink-0 cursor-pointer disabled:opacity-40"
                >
                  {bi('取消', 'Dismiss', lang)}
                </button>
              </div>
            </div>
          )}
          {pendingImportId && (
            <div
              data-testid="template-import-deeplink-banner"
              className="p-2.5 rounded-[10px] border border-[var(--rok-blue-accent)]/30 bg-[var(--rok-blue-accent)]/8 flex items-center justify-between gap-2 text-[12px]"
            >
              <span className="truncate text-[var(--rok-text-primary)]">
                {bi(`待导入模板 ID: ${pendingImportId}`, `Pending template ID: ${pendingImportId}`, lang)}
              </span>
              <button
                type="button"
                data-testid="template-import-pending-id-btn"
                disabled={busy}
                onClick={() => void handleImportTemplateId(pendingImportId)}
                className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold shrink-0 cursor-pointer disabled:opacity-40"
              >
                {bi('按 ID 导入', 'Import by ID', lang)}
              </button>
            </div>
          )}
          <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
            {bi('或粘贴模板 JSON 直接导入', 'Or paste template JSON to import', lang)}
          </div>
          <textarea
            ref={importTextareaRef}
            data-testid="template-import-json-input"
            value={importJsonText}
            onChange={(e) => setImportJsonText(e.target.value)}
            rows={3}
            placeholder='{"name":"My Bot", ...}'
            className="w-full p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] font-mono text-[12px] outline-none"
          />
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="template-import-json-btn"
              disabled={!importJsonText.trim() || busy}
              onClick={() => void handleImportJson()}
              className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold disabled:opacity-40 cursor-pointer"
            >
              {bi('导入 JSON', 'Import JSON', lang)}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
