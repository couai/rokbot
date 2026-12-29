export const ADMIN_STYLES_BOXES_UPDATES = `
/* ==================== MULTI-BOX REGISTRY & INSTABOX ==================== */
.box-reg-list {
  display: flex;
  flex-direction: column;
}

.box-reg-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.box-reg-item:last-child {
  border-bottom: none;
}

.box-reg-main {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
  flex: 1;
}

.box-reg-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.box-reg-meta {
  font-size: 12px;
  color: var(--text-secondary);
  margin-top: 3px;
  word-break: break-all;
}

.box-reg-err {
  font-size: 11.5px;
  color: var(--danger);
  margin-top: 3px;
}

.box-reg-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.instabox-adv-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.instabox-adv-toggle:hover {
  color: var(--text-primary);
  border-color: var(--border);
}

.instabox-adv-panel {
  margin-top: 10px;
  padding: 14px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
}

.box-bind-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.box-bind-row:last-child {
  border-bottom: none;
}

.box-policy-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

@media (max-width: 720px) {
  .box-reg-item,
  .box-bind-row {
    flex-direction: column;
    align-items: stretch;
  }
  .box-reg-actions {
    justify-content: flex-start;
  }
  .magpie-quota-grid {
    grid-template-columns: 1fr;
  }
  .mq-sub-grid,
  .mq-catalog-grid,
  .mq-connected-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .mq-section-row {
    grid-template-columns: 1fr;
    gap: 5px;
  }
  .bot-route-controls {
    flex-wrap: wrap;
  }
}

.hero-meta-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.hero-meta-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.hero-meta-pill:hover,
.hero-meta-pill.active {
  border-color: rgba(99, 102, 241, 0.45);
  background: rgba(99, 102, 241, 0.1);
  color: var(--text-primary);
}

.hero-meta-pill.is-free {
  border-color: rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.1);
  color: #059669;
}

.hero-meta-pill .pill-src {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-card);
  color: var(--text-muted);
  border: 1px solid var(--border-subtle);
}

.hero-quick-editor {
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
}

.hero-quick-tabs {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 999px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
}

.hero-quick-tab {
  height: 24px;
  padding: 0 11px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.hero-quick-tab.active {
  background: var(--text-primary);
  color: var(--bg-card);
}

.mq-chip-price {
  font-size: 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 0 4px;
  border-radius: 5px;
  color: var(--text-muted);
  background: rgba(100, 116, 139, 0.08);
  white-space: nowrap;
}

.route-tune-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}

.route-tune-pill:hover {
  border-color: rgba(99, 102, 241, 0.45);
  color: var(--text-primary);
  background: rgba(99, 102, 241, 0.08);
}

.mq-billing-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}

.mq-billing-table th {
  text-align: left;
  padding: 6px 8px;
  font-weight: 600;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border-subtle);
}

.mq-billing-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: middle;
}

.mq-billing-table tr:last-child td {
  border-bottom: none;
}

.kpi-grid-5 {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

@media (max-width: 980px) {
  .kpi-grid-5 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

/* Per-Bot Fallback Chain */
.bot-route-block {
  padding: 12px 18px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bot-route-block:last-child {
  border-bottom: none;
}

.bot-route-primary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: nowrap;
}

.bot-fb-list {
  margin-left: 42px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.bot-fb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
}

.route-step-badge.is-bot-fb {
  min-width: 52px;
  text-align: center;
  font-size: 11px;
  padding: 3px 7px;
}

.bot-fb-move-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.bot-fb-move-btn {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.bot-fb-move-btn:hover:not(:disabled) {
  color: var(--text-primary);
  border-color: var(--border);
  background: var(--bg-paper);
}

.bot-fb-move-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

/* Top-Left Update Pill & Changelog Modal */
.sidebar-top-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sb-update-pill {
  margin: 0 14px 4px;
  padding: 7px 11px;
  border-radius: 11px;
  border: 1px solid rgba(37, 99, 235, 0.28);
  background: linear-gradient(135deg, rgba(37, 99, 235, 0.10), rgba(6, 182, 212, 0.10));
  color: var(--blue-accent);
  font-size: 12px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  text-align: left;
  transition: transform 120ms ease, background 140ms ease, border-color 140ms ease;
}

.sb-update-pill:hover {
  border-color: rgba(37, 99, 235, 0.5);
  background: linear-gradient(135deg, rgba(37, 99, 235, 0.16), rgba(6, 182, 212, 0.16));
  transform: translateY(-1px);
}

.sb-update-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--blue-accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.22);
  flex-shrink: 0;
  animation: sbUpdPulse 2s ease-in-out infinite;
}

@keyframes sbUpdPulse {
  0%, 100% { box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.22); }
  50% { box-shadow: 0 0 0 5px rgba(37, 99, 235, 0.06); }
}

.mobile-update-btn {
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(37, 99, 235, 0.35);
  background: var(--info-bg);
  color: var(--blue-accent);
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.upd-section-card {
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-surface-2);
  padding: 14px 16px;
  margin-bottom: 12px;
}

.upd-section-card:last-child {
  margin-bottom: 0;
}

.upd-changelog-box {
  margin-top: 10px;
  padding: 11px 13px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  max-height: 210px;
  overflow-y: auto;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-primary);
}

.upd-changelog-box h4 {
  margin: 8px 0 4px;
  font-size: 12.5px;
  font-weight: 700;
}

.upd-changelog-box h4:first-child {
  margin-top: 0;
}

.upd-changelog-box ul {
  margin: 4px 0 8px 18px;
  padding: 0;
}

.upd-changelog-box li {
  margin: 2px 0;
}

.upd-changelog-box code {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--bg-surface-2);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
}

.upd-steps-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 14px 0 6px;
}

.upd-step-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  font-size: 13px;
  color: var(--text-secondary);
}

.upd-step-row.is-active {
  color: var(--text-primary);
  border-color: rgba(37, 99, 235, 0.45);
  background: var(--info-bg);
  font-weight: 600;
}

.upd-step-row.is-done {
  color: var(--success);
  border-color: rgba(22, 163, 74, 0.25);
}

.upd-step-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  background: var(--border);
  flex-shrink: 0;
}

.upd-step-row.is-active .upd-step-dot {
  background: var(--blue-accent);
  animation: sbUpdPulse 1.4s ease-in-out infinite;
}

.upd-step-row.is-done .upd-step-dot {
  background: var(--success);
}

.upd-hero-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

@media (max-width: 820px) {
  .upd-hero-grid {
    grid-template-columns: 1fr;
  }
  .bot-route-primary {
    flex-wrap: wrap;
  }
  .bot-fb-list {
    margin-left: 0;
  }
  .bot-fb-row {
    flex-wrap: wrap;
  }
}

/* Overview Checklist & Mod Rows */
.ov-checklist-body {
  display: flex;
  flex-direction: column;
}

.ov-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-subtle);
}

.ov-check-row:last-child {
  border-bottom: 0;
  padding-bottom: 0;
}

.ov-step-dot {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 700;
}

.ov-step-dot.is-done {
  background-color: var(--success-bg);
  border-color: var(--success);
  color: var(--success);
}

.ov-step-dot.is-amber {
  background-color: var(--warning-bg);
  border-color: var(--warning);
}

.ov-step-dot.is-pending {
  border-color: var(--border);
}

/* Mobile Bottom Sheet Overlays for Model Picker & Custom Select */
.mp-sheet-backdrop,
.rok-select-backdrop {
  position: fixed;
  inset: 0;
  z-index: 160;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background-color: rgba(15, 23, 42, 0.48);
  backdrop-filter: blur(2px);
  overscroll-behavior: contain;
}

.mp-popover.is-mobile-sheet {
  position: relative;
  left: auto !important;
  top: auto !important;
  width: 100% !important;
  max-width: 100% !important;
  height: auto;
  max-height: 82dvh !important;
  border-radius: 20px 20px 0 0;
  border-left: 0;
  border-right: 0;
  border-bottom: 0;
  padding-bottom: env(safe-area-inset-bottom);
  box-shadow: 0 -16px 48px rgba(15, 23, 42, 0.24);
  z-index: 1;
}

.rok-select-menu.is-mobile-sheet {
  position: relative;
  left: auto !important;
  top: auto !important;
  bottom: auto !important;
  width: 100% !important;
  max-width: 100% !important;
  max-height: 70dvh !important;
  border-radius: 20px 20px 0 0;
  border-left: 0;
  border-right: 0;
  border-bottom: 0;
  padding: 8px 10px calc(10px + env(safe-area-inset-bottom));
  box-shadow: 0 -16px 48px rgba(15, 23, 42, 0.24);
  animation: none;
}

.mp-sheet-handle {
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: var(--border);
  margin: 8px auto 4px;
  flex-shrink: 0;
}

.mp-sheet-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 14px 8px;
  flex-shrink: 0;
}

.mp-sheet-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mp-sheet-close {
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 20px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}

.mp-sheet-close:hover {
  background: var(--bg-surface-2);
  color: var(--text-primary);
}

/* Comprehensive Mobile Adaptation (<= 900px / <= 720px / <= 640px) */
@media (max-width: 900px) {
  .sidebar {
    left: -280px;
    width: min(268px, 82vw);
    height: 100dvh;
    visibility: hidden;
    pointer-events: none;
    padding-bottom: env(safe-area-inset-bottom);
    transition: left 200ms ease, visibility 200ms ease;
  }
  .sidebar.open {
    left: 0;
    visibility: visible;
    pointer-events: auto;
  }
  .nav-item {
    padding: 10px 12px;
    min-height: 42px;
  }
  .mobile-header {
    padding: max(10px, env(safe-area-inset-top)) 14px 10px;
    min-height: 52px;
  }
  .mobile-header .btn {
    min-width: 38px;
    min-height: 38px;
  }
  .page-container {
    padding: 18px 14px calc(44px + env(safe-area-inset-bottom));
  }
  .kpi-grid-4,
  .grid-4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
}

@media (max-width: 720px) {
  .model-hero {
    padding: 14px;
  }
  .model-hero-main {
    flex-direction: column;
    align-items: stretch !important;
    gap: 12px !important;
  }
  .model-hero-actions {
    justify-content: flex-start !important;
    width: 100%;
  }
  .mp-hero-switch {
    max-width: 100%;
    flex-wrap: wrap;
    padding: 6px 8px;
    margin-left: 0;
    text-align: left;
  }
  .usage-filter-bar {
    flex-direction: column;
    align-items: stretch !important;
  }
  .usage-filter-controls {
    flex: none !important;
    width: 100%;
    display: grid !important;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px !important;
  }
  .usage-filter-controls .rok-select {
    max-width: none !important;
    width: 100% !important;
  }
  .usage-filter-controls #usageResetFiltersBtn {
    grid-column: span 2;
    justify-self: end;
  }
  .media-cap-sub {
    max-width: 100%;
  }
  .media-cap-main {
    min-width: 0;
  }
  .bot-route-controls .mp-trigger-wrap,
  .bot-route-block .mp-trigger-wrap,
  .bot-fb-row .mp-trigger-wrap {
    flex: 1 1 100% !important;
    width: 100% !important;
    max-width: 100% !important;
    min-width: 0 !important;
  }
}

@media (max-width: 640px) {
  .page-title {
    font-size: 22px;
  }
  .page-header {
    gap: 10px;
    margin-bottom: 18px;
  }
  .card {
    padding: 14px;
    border-radius: 16px;
  }
  .subtab-bar {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    width: 100%;
    border-radius: 14px;
  }
  .subtab-bar::-webkit-scrollbar {
    display: none;
  }
  .subtab-btn {
    flex-shrink: 0;
    height: 34px;
    padding: 0 12px;
  }
  .setup-topbar {
    padding: 12px 14px;
    flex-wrap: wrap;
    gap: 8px;
  }
  .setup-topbar-actions .rok-select {
    min-width: 96px;
  }
  .auth-topbar {
    top: 12px;
    right: 12px;
  }
  .input, .select, .textarea, .rok-number-input {
    font-size: 16px;
  }
  .rok-number {
    min-height: 40px;
  }
  .rok-number-btn {
    width: 36px;
  }
  .rok-check {
    min-height: 36px;
    padding: 3px 0;
  }
  .rok-switch-row {
    padding: 11px 12px;
    min-height: 46px;
  }
  .rok-file-picker {
    width: 100%;
  }
  .rok-file-btn {
    height: 38px;
  }
  .ops-inline-form .rok-number,
  .ops-inline-form .rok-file-picker {
    width: 100% !important;
    min-width: 0 !important;
    flex: 1 1 100% !important;
  }
  .table-wrap th,
  .table-wrap td {
    padding: 9px 10px;
    font-size: 12.5px;
  }
  .modal-card .row:last-child {
    flex-wrap: wrap;
  }
  .mp-search-wrap {
    height: 46px;
    padding: 0 14px;
  }
  .mp-search-wrap input,
  .rok-select-search {
    font-size: 16px;
  }
  .rok-select-search {
    height: 40px;
  }
  .rok-select-list {
    max-height: 52dvh !important;
  }
  .rok-select-option {
    min-height: 42px;
    padding: 9px 12px;
    font-size: 14px;
  }
  .mp-rail {
    width: 48px;
    padding: 8px 5px;
    gap: 6px;
  }
  .mp-rail-btn {
    width: 38px;
    height: 38px;
  }
  .mp-list {
    padding: 6px 8px 14px;
    -webkit-overflow-scrolling: touch;
  }
  .mp-item {
    min-height: 44px;
    padding: 8px 10px;
    flex-wrap: wrap;
    row-gap: 2px;
  }
  .mp-item-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mp-item-id {
    order: 10;
    flex-basis: 100%;
    padding-left: 24px;
    font-size: 11px;
  }
  .mp-star-btn {
    width: 32px;
    height: 32px;
    margin-left: auto;
  }
  .route-chain-row {
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px;
    border-radius: 12px;
    background: var(--bg-surface-2);
  }
  .route-chain-row .mp-trigger-wrap {
    flex: 1 1 100% !important;
    min-width: 0 !important;
  }
  .route-row-spacer {
    display: none;
  }
  .scenario-card .row {
    flex-wrap: wrap !important;
  }
  .scenario-card .mp-trigger-wrap {
    min-width: 0 !important;
    flex: 1 1 180px !important;
  }
  .hero-quick-field {
    flex: 1 1 130px !important;
    width: auto !important;
  }
  .mq-ctx-pills-indented {
    margin-left: 0 !important;
  }
  #systemPromptsCard .input,
  #dualBrainFrontdeskCard .input,
  #adaptiveRoutingCard .input,
  #adaptiveRoutingCard .rok-select {
    min-width: 0 !important;
    width: 100% !important;
  }
  .ops-inline-form .input,
  .ops-inline-form .rok-select {
    width: 100% !important;
    min-width: 0 !important;
    flex: 1 1 100% !important;
  }
  .media-editor-row,
  .media-voice-add-row,
  .media-voice-fetch-row {
    flex-wrap: wrap !important;
  }
  .media-voice-add-row .input,
  .media-voice-fetch-row .rok-select,
  .media-voice-fetch-row .input {
    min-width: 0 !important;
    flex: 1 1 140px !important;
  }
  .skill-diff-grid {
    grid-template-columns: 1fr !important;
  }
  .modal-backdrop {
    padding: 8px;
  }
  .modal-card,
  .modal-card.modal-card-wide {
    width: 100%;
    max-width: 100%;
    max-height: 90dvh;
    padding: 16px;
    border-radius: 18px;
  }
  .toast-host {
    left: 12px;
    right: 12px;
    bottom: max(14px, env(safe-area-inset-bottom));
    align-items: stretch;
  }
  .ov-check-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }
}
`;
