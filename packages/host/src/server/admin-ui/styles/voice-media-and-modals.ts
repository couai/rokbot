export const ADMIN_STYLES_VOICE_MEDIA = `
/* Unified Voice & Media Selector UI */
.media-unified-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  margin-bottom: 16px;
  border-radius: 14px;
  background: radial-gradient(360px 100px at 0% 0%, rgba(14, 165, 233, 0.08), transparent 75%), var(--bg-card);
  border: 1px solid var(--border);
  flex-wrap: wrap;
}

.media-linked-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 11px;
  margin-bottom: 10px;
  border-radius: 10px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 0;
}

.media-linked-strip-url {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}

.media-adv-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}

.media-adv-toggle:hover {
  color: var(--text-primary);
}

.media-model-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 6px;
}

.media-model-chip {
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  cursor: pointer;
  transition: all 120ms ease;
}

.media-model-chip:hover {
  border-color: var(--text-muted);
  color: var(--text-primary);
}

.media-model-chip.active {
  border-color: rgba(99, 102, 241, 0.45);
  background: rgba(99, 102, 241, 0.10);
  color: #4F46E5;
  font-weight: 600;
}

[data-theme="dark"] .media-model-chip.active {
  color: #A5B4FC;
  background: rgba(129, 140, 248, 0.18);
}

.media-voice-panel {
  margin-top: 8px;
  padding: 10px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
}

.media-voice-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
  max-height: 210px;
  overflow-y: auto;
  margin-top: 8px;
}

.media-voice-chip {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
  transition: border-color 120ms ease, background-color 120ms ease;
  min-width: 0;
}

.media-voice-chip:hover {
  border-color: rgba(14, 165, 233, 0.55);
}

.media-voice-chip.active {
  border-color: #0EA5E9;
  background: rgba(14, 165, 233, 0.08);
  box-shadow: 0 0 0 1px rgba(14, 165, 233, 0.25);
}

.media-voice-chip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
  min-width: 0;
}

.media-voice-chip-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.media-voice-play-btn,
.media-voice-del-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0;
  line-height: 1;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.media-voice-play-btn {
  width: 26px;
  height: 26px;
  font-size: 10px;
}

.media-voice-play-btn:hover {
  background: rgba(14, 165, 233, 0.14);
  border-color: rgba(14, 165, 233, 0.45);
  color: #0284C7;
}

.media-voice-play-btn.playing {
  background: rgba(14, 165, 233, 0.18);
  color: #0284C7;
  border-color: rgba(14, 165, 233, 0.55);
}

.media-voice-play-btn.loading {
  opacity: 0.7;
  cursor: wait;
  border-color: rgba(14, 165, 233, 0.35);
  color: #0284C7;
}

.media-voice-del-btn {
  width: 24px;
  height: 24px;
  margin-left: 4px;
  font-size: 14px;
  background: var(--danger-bg);
  border-color: rgba(220, 38, 38, 0.25);
  color: var(--danger);
}

.media-voice-del-btn:hover {
  background: rgba(220, 38, 38, 0.18);
  border-color: rgba(220, 38, 38, 0.45);
}

.media-voice-panel.media-voice-manage-active {
  border-color: rgba(220, 38, 38, 0.35);
  background: rgba(220, 38, 38, 0.03);
}

.media-voice-active-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  margin-left: 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: #0284C7;
  background: rgba(14, 165, 233, 0.12);
}

.media-fetch-preview {
  margin-top: 8px;
  padding: 10px;
  border-radius: 12px;
  background: rgba(14, 165, 233, 0.05);
  border: 1px dashed rgba(14, 165, 233, 0.45);
}

.media-fetch-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  min-width: 0;
}

.media-fetch-item label {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.media-fetch-item-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.media-fetch-item-name {
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.media-fetch-item-meta {
  font-size: 10.5px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.media-test-box {
  margin-top: 10px;
  padding: 10px 11px;
  border-radius: 11px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.media-test-box-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.media-rec-btn.recording {
  background: var(--danger-bg) !important;
  border-color: rgba(220, 38, 38, 0.45) !important;
  color: var(--danger) !important;
  animation: media-rec-pulse 1.2s ease-in-out infinite;
}

@keyframes media-rec-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(220, 38, 38, 0.25); }
  50% { box-shadow: 0 0 0 4px rgba(220, 38, 38, 0.08); }
}

.media-audio-bar {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 9px;
  border-radius: 9px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
}

.media-audio-bar audio {
  width: 100%;
  height: 32px;
}

.media-test-output {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-primary);
  word-break: break-word;
}

.media-test-output.err {
  background: var(--danger-bg);
  border-color: rgba(220, 38, 38, 0.25);
  color: var(--danger);
}

.media-test-img-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}

.media-test-img-preview {
  max-width: 100%;
  max-height: 240px;
  border-radius: 10px;
  border: 1px solid var(--border);
  object-fit: contain;
  background: var(--bg-card);
  cursor: zoom-in;
}

.media-search-results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
}

.media-search-item {
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  line-height: 1.45;
}

.media-search-item a {
  color: var(--accent-text, #0284C7);
  font-weight: 600;
  text-decoration: none;
}

.media-search-item a:hover {
  text-decoration: underline;
}

.media-info-strip {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.5;
}

/* Collapsible Multi-Connection Voice & Media UI */
.media-cap-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.media-cap-card {
  border-radius: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
}

.media-cap-card:hover {
  border-color: var(--border-strong, rgba(148, 163, 184, 0.55));
}

.media-cap-card.expanded {
  border-color: rgba(99, 102, 241, 0.45);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
}

[data-theme="dark"] .media-cap-card.expanded {
  border-color: rgba(129, 140, 248, 0.42);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
}

.media-cap-card.is-off .media-cap-main {
  opacity: 0.6;
}

.media-cap-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 16px;
  cursor: pointer;
  user-select: none;
  flex-wrap: wrap;
}

.media-cap-header:hover {
  background: rgba(148, 163, 184, 0.045);
}

.media-cap-main {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 220px;
  flex: 1;
}

.media-cap-icon {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.media-cap-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.media-cap-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
}

.media-cap-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.media-cap-count {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-surface-2);
  color: var(--text-secondary);
}

.media-cap-sub {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 360px;
}

.media-cap-model {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--text-muted);
}

.media-cap-voice-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 0 6px;
  height: 18px;
  line-height: 18px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}

[data-theme="dark"] .media-cap-voice-pill {
  color: #6EE7B7;
  background: rgba(16, 185, 129, 0.2);
}

.media-quick-bar {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.media-quick-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px 0 4px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}

.media-quick-pill:hover {
  border-color: rgba(99, 102, 241, 0.45);
  color: var(--text-primary);
}

.media-quick-pill.is-primary {
  border-color: rgba(99, 102, 241, 0.35);
  background: rgba(99, 102, 241, 0.1);
  color: #4338CA;
  font-weight: 600;
}

[data-theme="dark"] .media-quick-pill.is-primary {
  border-color: rgba(129, 140, 248, 0.45);
  background: rgba(99, 102, 241, 0.22);
  color: #C7D2FE;
}

.media-quick-pill.is-disabled {
  opacity: 0.45;
  text-decoration: line-through;
}

.media-quick-pill-rank {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  font-size: 9.5px;
  font-weight: 700;
  background: rgba(148, 163, 184, 0.2);
  color: var(--text-secondary);
}

.media-quick-pill.is-primary .media-quick-pill-rank {
  background: #4F46E5;
  color: #fff;
}

.media-quick-more {
  font-size: 11px;
  color: var(--text-muted);
}

.media-cap-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.media-cap-chev {
  display: inline-flex;
  align-items: center;
  color: var(--text-muted);
}

.media-cap-body {
  padding: 14px 16px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-paper, var(--bg-card));
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.media-conn-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.media-conn-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
}

.media-conn-hint {
  margin-left: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
  font-weight: 400;
}

.media-conn-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.media-conn-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 11px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  cursor: pointer;
  flex-wrap: wrap;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.media-conn-row:hover {
  border-color: rgba(99, 102, 241, 0.35);
}

.media-conn-row.selected {
  border-color: #6366F1;
  background: rgba(99, 102, 241, 0.055);
}

[data-theme="dark"] .media-conn-row.selected {
  border-color: rgba(129, 140, 248, 0.6);
  background: rgba(99, 102, 241, 0.14);
}

.media-conn-row.is-disabled {
  opacity: 0.58;
}

.media-conn-rank {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
}

.media-conn-rank.is-primary {
  background: rgba(79, 70, 229, 0.14);
  color: #4338CA;
}

.media-conn-rank.is-secondary {
  background: rgba(14, 165, 233, 0.14);
  color: #0369A1;
}

.media-conn-rank.is-backup {
  background: var(--bg-surface-2);
  color: var(--text-secondary);
}

[data-theme="dark"] .media-conn-rank.is-primary {
  background: rgba(129, 140, 248, 0.24);
  color: #C7D2FE;
}

[data-theme="dark"] .media-conn-rank.is-secondary {
  background: rgba(56, 189, 248, 0.2);
  color: #7DD3FC;
}

.media-conn-info {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 160px;
  overflow: hidden;
}

.media-conn-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.media-conn-model {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.media-conn-ops {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.media-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
  line-height: 1;
}

.media-icon-btn:hover:not(:disabled) {
  border-color: var(--text-muted);
  color: var(--text-primary);
}

.media-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.media-icon-btn.is-danger:hover:not(:disabled) {
  border-color: rgba(220, 38, 38, 0.45);
  background: var(--danger-bg);
  color: var(--danger);
}

.media-conn-editor {
  padding: 14px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.media-conn-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.media-conn-label-input {
  width: 210px;
  height: 28px;
  font-size: 12px;
  border-radius: 8px;
  padding: 0 9px;
}

.media-conn-editor-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
}

@media (max-width: 720px) {
  .media-cap-header {
    padding: 12px;
  }
  .media-quick-bar {
    order: 3;
    width: 100%;
  }
  .media-conn-label-input {
    width: 100%;
  }
}

/* Magpie-style custom provider modal & advanced config */
.mq-form-grid {
  display: flex;
  flex-direction: column;
  gap: 13px;
}

.mq-form-row {
  display: grid;
  grid-template-columns: 86px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.mq-form-row-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  padding-top: 8px;
  white-space: nowrap;
}

.mq-form-row-body {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.mq-seg-group {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border-radius: 10px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  width: fit-content;
  max-width: 100%;
}

.mq-seg-btn {
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}

.mq-seg-btn:hover {
  color: var(--text-primary);
}

.mq-seg-btn.active {
  background: var(--bg-card);
  color: var(--text-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.mq-icon-preview-box {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-surface-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
}

.mq-builtin-icon-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
  gap: 5px;
  padding: 8px;
  border-radius: 10px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  max-height: 150px;
  overflow-y: auto;
}

.mq-builtin-icon-btn {
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.mq-builtin-icon-btn:hover,
.mq-builtin-icon-btn.active {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.08);
}

.mq-collapse-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 600;
  padding: 4px 2px;
  cursor: pointer;
  width: fit-content;
}

.mq-collapse-trigger:hover {
  color: var(--text-primary);
}

.mq-collapse-body {
  padding: 12px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.mq-probe-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.mq-probe-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
}

.mq-probe-chip.ok {
  background: var(--success-bg);
  border-color: rgba(22, 163, 74, 0.3);
  color: var(--success);
}

.mq-probe-chip.err {
  background: var(--danger-bg);
  border-color: rgba(220, 38, 38, 0.25);
  color: var(--danger);
}

.mq-model-pick-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px 8px;
  border-radius: 7px;
  font-size: 11.5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  cursor: pointer;
}

.mq-model-pick-chip.active {
  border-color: #0EA5E9;
  background: rgba(14, 165, 233, 0.1);
  color: var(--text-primary);
}

@media (max-width: 640px) {
  .mq-form-row {
    grid-template-columns: 1fr;
    gap: 5px;
  }
  .mq-form-row-label {
    padding-top: 0;
  }
}

.media-voice-chip-name {
  font-size: 12px;
  font-weight: 600;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 4px;
}

.media-voice-chip-meta {
  font-size: 10.5px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mp-popover {
  position: fixed;
  width: min(510px, 94vw);
  max-height: 430px;
  border-radius: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.18);
  z-index: 140;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

[data-theme="dark"] .mp-popover {
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.48);
}

.mp-search-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.mp-search-wrap input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
}

.mp-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.mp-rail {
  width: 46px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-subtle);
  padding: 6px 5px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  overflow-y: auto;
}

.mp-rail-btn {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 120ms ease, color 120ms ease;
}

.mp-rail-btn:hover {
  background: var(--bg-surface-2);
  color: var(--text-primary);
}

.mp-rail-btn.active {
  background: rgba(79, 70, 229, 0.11);
  color: #4F46E5;
}

[data-theme="dark"] .mp-rail-btn.active {
  background: rgba(129, 140, 248, 0.20);
  color: #A5B4FC;
}

.mp-rail-sep {
  width: 20px;
  height: 1px;
  background: var(--border-subtle);
  margin: 3px 0;
  flex-shrink: 0;
}

.mp-list {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 6px 8px;
}

.mp-group-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  padding: 6px 8px 4px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.mp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 5px 9px;
  border-radius: 9px;
  cursor: pointer;
  transition: background-color 100ms ease;
}

.mp-item:hover,
.mp-item.selected {
  background: rgba(79, 70, 229, 0.09);
}

[data-theme="dark"] .mp-item:hover,
[data-theme="dark"] .mp-item.selected {
  background: rgba(129, 140, 248, 0.16);
}

.mp-item-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
}

.mp-item-badge {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(79, 70, 229, 0.10);
  color: #4F46E5;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

[data-theme="dark"] .mp-item-badge {
  background: rgba(129, 140, 248, 0.22);
  color: #C7D2FE;
}

.mp-item-id {
  font-size: 11.5px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}

.mp-star-btn {
  width: 24px;
  height: 24px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  opacity: 0.35;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  flex-shrink: 0;
  border-radius: 6px;
}

.mp-item:hover .mp-star-btn,
.mp-star-btn.starred {
  opacity: 1;
}

.mp-star-btn.starred {
  color: #F59E0B;
}

.mp-hero-switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 3px 8px 3px 6px;
  margin-left: -6px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  color: var(--text-primary);
  transition: background-color 140ms ease, border-color 140ms ease;
}

.mp-hero-switch:hover {
  background: var(--bg-surface-2);
  border-color: var(--border-subtle);
}

.bot-route-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
  flex-shrink: 0;
  min-width: 0;
}

`;
