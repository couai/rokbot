import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { Eye, EyeOff, KeyRound, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import type { SecretMetadata, SecretScope } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from '@/components/common/Modal';

export const VaultSecretsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const pushToast = useUiStore((s) => s.pushToast);

  const selectableBots = agents.filter((a) => !a.isGroup);
  const resolveAgentName = (id?: string | null) =>
    id ? (agents.find((a) => a.id === id)?.name || id) : '';

  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);
  const [loading, setLoading] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<'all' | SecretScope>('all');

  const [formOpen, setFormOpen] = useState(false);
  const [editingSecret, setEditingSecret] = useState<SecretMetadata | null>(null);
  const [name, setName] = useState('');
  const [envVarName, setEnvVarName] = useState('');
  const [scope, setScope] = useState<SecretScope>('global');
  const [agentId, setAgentId] = useState('');
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [loadingCurrentValue, setLoadingCurrentValue] = useState(false);
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const mountedRef = useRef(true);
  const loadCurrentValueSeqRef = useRef(0);
  const activeEditRef = useRef<{ formOpen: boolean; editingSecretId: string | null }>({
    formOpen: false,
    editingSecretId: null,
  });
  activeEditRef.current = {
    formOpen,
    editingSecretId: editingSecret?.id ?? null,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadCurrentValueSeqRef.current += 1;
    };
  }, []);

  const [revealedModal, setRevealedModal] = useState<{
    secret: SecretMetadata;
    plaintext: string;
  } | null>(null);
  const [revealingId, setRevealingId] = useState<string | null>(null);

  const loadSecrets = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listSecrets(
        scopeFilter === 'all' ? {} : { scope: scopeFilter },
      );
      setSecrets(Array.isArray(res?.secrets) ? res.secrets : []);
    } catch {
      setSecrets([]);
    } finally {
      setLoading(false);
    }
  }, [scopeFilter]);

  useEffect(() => {
    void loadSecrets();
  }, [loadSecrets]);

  const resetForm = () => {
    loadCurrentValueSeqRef.current += 1;
    activeEditRef.current = {
      ...activeEditRef.current,
      editingSecretId: null,
    };
    setEditingSecret(null);
    setName('');
    setEnvVarName('');
    setScope('global');
    setAgentId('');
    setValue('');
    setShowValue(false);
    setLoadingCurrentValue(false);
    setDescription('');
  };

  const closeForm = () => {
    activeEditRef.current = {
      formOpen: false,
      editingSecretId: null,
    };
    setFormOpen(false);
    resetForm();
  };

  const handleToggleCreateForm = () => {
    if (formOpen && !editingSecret) {
      closeForm();
      return;
    }
    resetForm();
    activeEditRef.current = {
      formOpen: true,
      editingSecretId: null,
    };
    setFormOpen(true);
  };

  const startEdit = (secret: SecretMetadata) => {
    loadCurrentValueSeqRef.current += 1;
    activeEditRef.current = {
      formOpen: true,
      editingSecretId: secret.id,
    };
    setEditingSecret(secret);
    setName(secret.name);
    setEnvVarName(secret.envVarName ?? '');
    setScope(secret.scope);
    setAgentId(secret.agentId ?? (secret.scope === 'agent' ? (selectableBots[0]?.id ?? '') : ''));
    setValue('');
    setShowValue(false);
    setLoadingCurrentValue(false);
    setDescription(secret.description ?? '');
    setFormOpen(true);
  };

  const handleLoadCurrentValue = async () => {
    const targetSecretId = editingSecret?.id;
    if (!formOpen || !targetSecretId || loadingCurrentValue) return;
    const seq = ++loadCurrentValueSeqRef.current;
    const isCurrentEditSession = () =>
      mountedRef.current &&
      loadCurrentValueSeqRef.current === seq &&
      activeEditRef.current.formOpen &&
      activeEditRef.current.editingSecretId === targetSecretId;

    setLoadingCurrentValue(true);
    try {
      const res = await api.revealSecret(targetSecretId);
      if (!isCurrentEditSession()) return;
      setValue(res.value);
      setShowValue(true);
    } catch (err) {
      if (!isCurrentEditSession()) return;
      pushToast(err instanceof Error ? err.message : 'Reveal failed', 'danger');
    } finally {
      if (isCurrentEditSession()) {
        setLoadingCurrentValue(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    if (!editingSecret && !value.trim()) return;
    if (scope === 'agent' && !agentId.trim()) {
      pushToast(bi('请选择指定 Bot', 'Please select a Bot', lang), 'danger');
      return;
    }
    setSaving(true);
    try {
      if (editingSecret) {
        await api.updateSecret(editingSecret.id, {
          name: name.trim(),
          scope,
          agentId: scope === 'agent' ? agentId.trim() : null,
          envVarName: envVarName.trim() ? envVarName.trim() : null,
          description: description.trim(),
          ...(value.trim() ? { value: value.trim() } : {}),
        });
        if (revealedModal?.secret.id === editingSecret.id) {
          setRevealedModal(null);
        }
        closeForm();
        await loadSecrets();
        pushToast(bi('已更新保险库密钥', 'Updated vault secret', lang), 'success');
      } else {
        await api.createSecret({
          name: name.trim(),
          value: value.trim(),
          scope,
          ...(scope === 'agent' && agentId ? { agentId } : {}),
          ...(envVarName.trim() ? { envVarName: envVarName.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
        });
        closeForm();
        await loadSecrets();
        pushToast(bi('已保存保险库密钥', 'Saved vault secret', lang), 'success');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleReveal = async (secret: SecretMetadata) => {
    setRevealingId(secret.id);
    try {
      const res = await api.revealSecret(secret.id);
      setRevealedModal({ secret, plaintext: res.value });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Reveal failed', 'danger');
    } finally {
      setRevealingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteSecret(id);
      setSecrets((prev) => prev.filter((s) => s.id !== id));
      if (editingSecret?.id === id) {
        closeForm();
      }
      if (revealedModal?.secret.id === id) {
        setRevealedModal(null);
      }
      pushToast(bi('已删除密钥', 'Secret deleted', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
    }
  };

  const agentSelectOptions = [
    ...selectableBots.map((a) => ({ value: a.id, label: a.name })),
    ...(agentId && !selectableBots.some((a) => a.id === agentId)
      ? [{ value: agentId, label: resolveAgentName(agentId) }]
      : []),
  ];

  return (
    <div data-testid="vault-secrets-panel" className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[var(--rok-text-primary)]" />
          <span className="text-[14px] font-semibold">
            {bi('保险库密钥 (Vault Secrets)', 'Vault Secrets', lang)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {(['all', 'global', 'agent'] as const).map((sc) => (
            <button
              key={sc}
              type="button"
              data-testid={`vault-filter-${sc}`}
              onClick={() => setScopeFilter(sc)}
              className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer ${
                scopeFilter === sc
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              {sc === 'all'
                ? bi('全部', 'All', lang)
                : sc === 'global'
                  ? bi('全局', 'Global', lang)
                  : bi('指定 Bot', 'Agent', lang)}
            </button>
          ))}
          <button
            type="button"
            data-testid="vault-new-btn"
            onClick={handleToggleCreateForm}
            className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{bi('新增密钥', 'Add Secret', lang)}</span>
          </button>
        </div>
      </div>

      {formOpen && (
        <form
          data-testid={editingSecret ? 'vault-edit-form' : 'vault-create-form'}
          onSubmit={handleSubmit}
          className="p-3.5 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/50 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
              {editingSecret
                ? bi(`编辑密钥 · ${editingSecret.name}`, `Edit Secret · ${editingSecret.name}`, lang)
                : bi('新增密钥', 'Add Secret', lang)}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              type="text"
              required
              autoFocus
              data-testid="vault-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={bi('密钥名称（如 GitHub Token）', 'Secret name', lang)}
              className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] outline-none"
            />
            <input
              type="text"
              data-testid="vault-env-input"
              value={envVarName}
              onChange={(e) => setEnvVarName(e.target.value)}
              placeholder={bi('环境变量名（可选，如 GITHUB_TOKEN）', 'Env var name (optional)', lang)}
              className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] font-mono outline-none"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <RokBotSelect
              size="sm"
              testId="vault-scope-select"
              value={scope}
              options={[
                { value: 'global', label: bi('全局作用域 (global)', 'Global scope', lang) },
                { value: 'agent', label: bi('指定 Bot 作用域 (agent)', 'Agent scope', lang) },
              ]}
              onChange={(val) => {
                const next = val as SecretScope;
                setScope(next);
                if (next === 'agent' && !agentId && selectableBots[0]?.id) {
                  setAgentId(selectableBots[0].id);
                }
              }}
              className="w-full h-9 bg-[var(--rok-bg-card)] border-[var(--rok-border)]"
            />
            {scope === 'agent' && (
              <RokBotSelect
                size="sm"
                testId="vault-agent-select"
                value={agentId}
                options={agentSelectOptions}
                onChange={(val) => setAgentId(val)}
                className="w-full h-9 bg-[var(--rok-bg-card)] border-[var(--rok-border)]"
              />
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                type={showValue ? 'text' : 'password'}
                required={!editingSecret}
                data-testid="vault-value-input"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={
                  editingSecret
                    ? bi('新密钥值（留空则保持原值不变）', 'New secret value (leave blank to keep current)', lang)
                    : bi('密钥值（服务端加密存储）', 'Secret value (encrypted at rest)', lang)
                }
                className="w-full h-9 pl-3 pr-9 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] font-mono outline-none"
              />
              <button
                type="button"
                data-testid="vault-value-visibility-btn"
                onClick={() => setShowValue((prev) => !prev)}
                aria-label={showValue ? bi('隐藏密钥值', 'Hide value', lang) : bi('显示密钥值', 'Show value', lang)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
              >
                {showValue ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
            </div>
            {editingSecret && (
              <button
                type="button"
                data-testid="vault-load-current-value-btn"
                disabled={loadingCurrentValue}
                onClick={() => void handleLoadCurrentValue()}
                className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                {loadingCurrentValue
                  ? bi('载入中…', 'Loading…', lang)
                  : bi('载入当前值', 'Load current value', lang)}
              </button>
            )}
          </div>
          <input
            type="text"
            data-testid="vault-desc-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={bi('备注（可选）', 'Description (optional)', lang)}
            className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[13px] outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="vault-cancel-btn"
              onClick={closeForm}
              className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] text-[12px] cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid="vault-submit-btn"
              disabled={saving}
              className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer"
            >
              {editingSecret
                ? saving
                  ? bi('更新中…', 'Updating…', lang)
                  : bi('保存修改', 'Save Changes', lang)
                : saving
                  ? bi('保存中…', 'Saving…', lang)
                  : bi('保存', 'Save', lang)}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="py-6 flex justify-center text-[var(--rok-text-muted)]">
          <Loader2 className="w-4 h-4 animate-spin" />
        </div>
      ) : secrets.length === 0 ? (
        <div className="py-4 text-[12.5px] text-[var(--rok-text-muted)] text-center rounded-[12px] border border-dashed border-[var(--rok-border)]">
          {bi('暂无已保存的保险库密钥', 'No vault secrets stored yet', lang)}
        </div>
      ) : (
        <div className="space-y-2">
          {secrets.map((sec) => {
            const isEditing = editingSecret?.id === sec.id;
            const scopeLabel =
              sec.scope === 'agent' && sec.agentId
                ? resolveAgentName(sec.agentId)
                : sec.scope === 'global'
                  ? bi('全局', 'Global', lang)
                  : sec.scope;
            return (
              <div
                key={sec.id}
                data-testid={`vault-secret-row-${sec.id}`}
                className={`p-3 rounded-[12px] border bg-[var(--rok-bg-card)] flex items-center justify-between gap-2 ${
                  isEditing
                    ? 'border-[var(--rok-accent)] ring-1 ring-[var(--rok-accent)]/25'
                    : 'border-[var(--rok-border-subtle)]'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[13px] font-semibold truncate">{sec.name}</span>
                    <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] font-mono">
                      {scopeLabel}
                    </span>
                    {sec.envVarName && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-mono">
                        ${sec.envVarName}
                      </span>
                    )}
                  </div>
                  {sec.description && (
                    <div className="text-[11.5px] text-[var(--rok-text-secondary)] mt-0.5 truncate">
                      {sec.description}
                    </div>
                  )}
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] font-mono mt-0.5">
                    {typeof sec.maskedPreview === 'string' && sec.maskedPreview ? sec.maskedPreview : '••••••••'}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    data-testid={`vault-reveal-${sec.id}`}
                    disabled={revealingId === sec.id}
                    onClick={() => void handleReveal(sec)}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <Eye className="w-3 h-3" />
                    <span>{bi('查看', 'Reveal', lang)}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`vault-edit-${sec.id}`}
                    onClick={() => startEdit(sec)}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" />
                    <span>{bi('编辑', 'Edit', lang)}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`vault-delete-${sec.id}`}
                    onClick={() => void handleDelete(sec.id)}
                    className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Modal
        open={Boolean(revealedModal)}
        onClose={() => setRevealedModal(null)}
        title={revealedModal ? revealedModal.secret.name : ''}
        maxWidthClass="max-w-sm"
      >
        {revealedModal && (
          <div data-testid="vault-reveal-modal" className="p-4 space-y-3">
            <div className="text-[12px] text-[var(--rok-text-secondary)]">
              {bi('解密后的明文密钥值（请勿公开泄露）：', 'Decrypted secret value:', lang)}
            </div>
            <div className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] font-mono text-[12.5px] break-all select-all">
              {revealedModal.plaintext}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                data-testid="vault-reveal-edit-btn"
                onClick={() => {
                  const target = revealedModal.secret;
                  setRevealedModal(null);
                  startEdit(target);
                }}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] text-[12px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
                <span>{bi('编辑', 'Edit', lang)}</span>
              </button>
              <button
                type="button"
                onClick={() => setRevealedModal(null)}
                className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold flex items-center gap-1 cursor-pointer"
              >
                <EyeOff className="w-3.5 h-3.5" />
                <span>{bi('隐藏并关闭', 'Hide & Close', lang)}</span>
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
