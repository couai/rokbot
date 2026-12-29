export const ADMIN_STYLES_CONTROLS_LAYOUT = `
/* Custom Select Dropdown (Zero Native Controls) */
.rok-select {
  position: relative;
  display: inline-flex;
  width: 100%;
  min-width: 0;
  vertical-align: middle;
}

.rok-select-native {
  position: absolute !important;
  opacity: 0 !important;
  width: 1px !important;
  height: 1px !important;
  pointer-events: none !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  clip: rect(0 0 0 0) !important;
}

.rok-select-btn {
  width: 100%;
  min-width: 0;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px 0 12px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}

.rok-select-btn:hover {
  border-color: var(--text-muted);
}

.rok-select-btn:focus-visible,
.rok-select-btn[aria-expanded="true"] {
  outline: none;
  border-color: var(--accent);
  background-color: var(--bg-card);
}

.rok-select-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.rok-select.rok-select-pill .rok-select-btn {
  height: 32px;
  border-radius: 999px;
  padding: 0 9px 0 12px;
  font-size: 12px;
  background-color: var(--bg-card);
}

.rok-select.rok-select-compact .rok-select-btn {
  height: 34px;
  border-radius: 10px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  padding: 0 9px 0 11px;
  font-size: 12.5px;
  font-weight: 500;
}

.rok-select.is-inherit-muted .rok-select-btn {
  opacity: 0.62;
  color: var(--text-muted);
}

.rok-select.is-inherit-muted .rok-select-btn:hover {
  opacity: 0.9;
}

.rok-select-label {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rok-select-chev {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.rok-select-btn[aria-expanded="true"] .rok-select-chev {
  transform: rotate(180deg);
  color: var(--text-primary);
}

@keyframes rok-pop-in {
  from { opacity: 0; transform: translateY(4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.rok-select-menu {
  position: fixed;
  z-index: 120;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 14px 40px var(--shadow-ambient);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  animation: rok-pop-in 120ms cubic-bezier(0.22, 1, 0.36, 1);
}

.rok-select-search {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  font-size: 12.5px;
  outline: none;
}

.rok-select-search:focus {
  border-color: var(--accent);
  background-color: var(--bg-card);
}

.rok-select-list {
  max-height: 260px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.rok-select-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease;
}

.rok-select-option:hover,
.rok-select-option.is-active {
  background-color: var(--bg-surface-2);
}

.rok-select-option.is-selected {
  font-weight: 600;
}

.rok-select-option-label {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rok-select-check {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--accent);
}

.rok-select-empty {
  padding: 10px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

/* Custom Checkbox */
.rok-check {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-primary);
  cursor: pointer;
  user-select: none;
  line-height: 1.4;
  min-height: 24px;
}

.rok-check input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}

.rok-check-box {
  width: 17px;
  height: 17px;
  border-radius: 5px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--accent-text);
  transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
}

.rok-check:hover .rok-check-box {
  border-color: var(--text-muted);
}

.rok-check input:checked + .rok-check-box {
  background-color: var(--accent);
  border-color: var(--accent);
}

.rok-check input:focus-visible + .rok-check-box {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.rok-check input:disabled + .rok-check-box {
  opacity: 0.45;
  background-color: var(--bg-surface-2);
}

.rok-check.is-disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.rok-check-card {
  display: flex;
  width: 100%;
  padding: 9px 12px;
  border-radius: 11px;
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface-2);
  transition: border-color 140ms ease, background-color 140ms ease;
}

.rok-check-card:hover {
  border-color: var(--border);
  background-color: var(--bg-card);
}

.rok-check-box svg {
  width: 11px;
  height: 11px;
  opacity: 0;
  transform: scale(0.8);
  transition: opacity 100ms ease, transform 120ms ease;
}

.rok-check input:checked + .rok-check-box svg {
  opacity: 1;
  transform: scale(1);
}

/* Custom Switch Row */
.rok-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface-2);
  cursor: pointer;
  user-select: none;
  min-height: 42px;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.rok-switch-row:hover {
  border-color: var(--border);
  background-color: var(--bg-card);
}

.rok-switch-row-text {
  font-size: 13px;
  line-height: 1.4;
  color: var(--text-primary);
  min-width: 0;
  flex: 1;
}

.rok-switch-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-primary);
  cursor: pointer;
  user-select: none;
}

/* Custom Number Stepper */
.rok-number {
  display: inline-flex;
  align-items: stretch;
  width: 100%;
  min-width: 116px;
  height: 36px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  overflow: hidden;
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}

.rok-number:hover:not(.is-disabled) {
  border-color: var(--text-muted);
}

.rok-number:focus-within:not(.is-disabled) {
  border-color: var(--accent);
  background-color: var(--bg-card);
  box-shadow: 0 0 0 2px var(--border-subtle);
}

.rok-number.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.rok-number-compact {
  height: 32px;
  border-radius: 10px;
  min-width: 108px;
}

.rok-number-xs {
  height: 28px;
  border-radius: 8px;
  min-width: 106px;
}

.rok-number-btn {
  width: 30px;
  flex-shrink: 0;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color 120ms ease, color 120ms ease;
}

.rok-number-compact .rok-number-btn,
.rok-number-xs .rok-number-btn {
  width: 26px;
}

.rok-number-btn:hover:not(:disabled) {
  background-color: var(--border-subtle);
  color: var(--text-primary);
}

.rok-number-btn:active:not(:disabled) {
  background-color: var(--border);
}

.rok-number-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.rok-number-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.rok-number-btn svg {
  width: 13px;
  height: 13px;
}

.rok-number-input {
  flex: 1 1 0;
  width: 100%;
  min-width: 36px;
  border: 0 !important;
  border-radius: 0 !important;
  background: transparent !important;
  box-shadow: none !important;
  padding: 0 4px !important;
  height: 100% !important;
  text-align: center;
  font-variant-numeric: tabular-nums;
  outline: none;
}

/* Custom Combobox (replaces native datalist) */
.rok-combo {
  position: relative;
  display: flex;
  align-items: stretch;
  flex: 1 1 auto;
  min-width: 0;
}

.rok-combo .input {
  padding-right: 34px;
}

.rok-combo-btn {
  position: absolute;
  top: 2px;
  right: 2px;
  bottom: 2px;
  width: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.rok-combo-btn:hover {
  background-color: var(--border-subtle);
  color: var(--text-primary);
}

.rok-combo-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -1px;
}

/* Custom Collapsible Card/Panel */
.rok-collapse-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border: 0;
  background: transparent;
  padding: 0;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.rok-collapse-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: transform 160ms ease, color 140ms ease;
}

.rok-collapse-btn[aria-expanded="true"] .rok-collapse-chev {
  transform: rotate(180deg);
  color: var(--text-primary);
}

/* Custom Audio Player (replaces native <audio controls>) */
.rok-audio {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  width: 100%;
}

.rok-audio-play {
  width: 30px;
  height: 30px;
  border-radius: 999px;
  border: 0;
  background-color: var(--accent);
  color: var(--accent-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  transition: opacity 120ms ease, transform 100ms ease;
}

.rok-audio-play:hover {
  opacity: 0.88;
}

.rok-audio-play:active {
  transform: scale(0.95);
}

.rok-audio-track {
  position: relative;
  flex: 1 1 0;
  min-width: 60px;
  height: 6px;
  border-radius: 999px;
  background-color: var(--bg-surface-2);
  cursor: pointer;
  overflow: hidden;
}

.rok-audio-fill {
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background-color: var(--accent);
  transition: width 80ms linear;
}

.rok-audio-time {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

/* Custom File Picker */
.rok-file-picker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: nowrap;
}

.rok-file-native {
  position: absolute !important;
  opacity: 0 !important;
  width: 1px !important;
  height: 1px !important;
  pointer-events: none !important;
}

.rok-file-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.rok-file-btn:hover {
  background-color: var(--bg-surface-2);
  border-color: var(--text-muted);
}

.rok-file-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.rok-file-name {
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* OAuth Wizard Cards */
.oauth-step-card {
  padding: 12px 14px;
  border-radius: 14px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  margin-bottom: 10px;
}

.oauth-code-box {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 22px;
  font-weight: 800;
  letter-spacing: 0.14em;
  padding: 10px 16px;
  border-radius: 12px;
  background-color: var(--bg-card);
  border: 1px dashed var(--border);
  user-select: all;
}

.oauth-hint-bar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 10px;
  font-size: 12px;
  line-height: 1.45;
  margin-bottom: 10px;
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface-2);
  color: var(--text-secondary);
}

.oauth-hint-bar.ok {
  background-color: var(--success-bg);
  border-color: rgba(22, 163, 74, 0.25);
  color: var(--success);
}

.oauth-adv-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  background: transparent;
  border: 0;
  padding: 4px 0;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}

.oauth-adv-toggle:hover {
  color: var(--text-primary);
}

.user-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.user-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.user-avatar-dot {
  width: 30px;
  height: 30px;
  border-radius: 999px;
  background-color: var(--accent);
  color: var(--accent-text);
  font-size: 12px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.main-area {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.mobile-header {
  display: none;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  background-color: var(--bg-glass);
  backdrop-filter: blur(12px);
  position: sticky;
  top: 0;
  z-index: 20;
}

.page-container {
  width: 100%;
  max-width: 1140px;
  margin: 0 auto;
  padding: 32px 44px 56px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
  flex-wrap: wrap;
}

.page-title {
  margin: 0;
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.page-sub {
  margin: 4px 0 0;
  font-size: 13.5px;
  color: var(--text-secondary);
}

/* Cards & Grids */
.card {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 18px 20px;
}

.card-flush {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  overflow: hidden;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 22px 0 10px;
}

.section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
}

.list-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle);
}

.list-row:last-child {
  border-bottom: 0;
}

.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.grid-5 { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }

.card-title {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 4px;
}

.provider-card-icon {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* Buttons & Badges */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 15px;
  border-radius: 10px;
  border: 1px solid transparent;
  background-color: var(--accent);
  color: var(--accent-text);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: opacity 120ms ease, transform 100ms ease, background-color 120ms ease;
}

.btn-primary {
  background-color: var(--accent);
  color: var(--accent-text);
}

.btn:hover { opacity: 0.9; }
.btn:active { transform: scale(0.98); }
.btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }

.btn-secondary {
  background-color: var(--bg-card);
  color: var(--text-primary);
  border-color: var(--border);
}

.btn-secondary:hover {
  background-color: var(--bg-surface-2);
  opacity: 1;
}

.btn-ghost {
  background: transparent;
  color: var(--text-secondary);
  padding: 6px 10px;
}

.btn-ghost:hover {
  background-color: var(--border-subtle);
  color: var(--text-primary);
  opacity: 1;
}

.btn-danger {
  background-color: var(--danger-bg);
  color: var(--danger);
  border-color: transparent;
}

.btn-sm {
  height: 30px;
  padding: 0 12px;
  font-size: 12px;
  border-radius: 8px;
}

.btn-xs {
  height: 26px;
  padding: 0 10px;
  font-size: 11.5px;
  border-radius: 999px;
  font-weight: 500;
  gap: 4px;
}

.btn-pill {
  border-radius: var(--radius-pill);
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  background-color: var(--bg-surface-2);
  color: var(--text-secondary);
}

.badge-success, .badge-ok { background-color: var(--success-bg); color: var(--success); }
.badge-warning { background-color: var(--warning-bg); color: var(--warning); }
.badge-danger { background-color: var(--danger-bg); color: var(--danger); }
.badge-info { background-color: var(--bg-surface-2); color: var(--text-primary); border: 1px solid var(--border); }
.badge-muted { background-color: var(--bg-surface-2); color: var(--text-muted); }

/* Hero Overview Banner */
.hero-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 10px 4px 22px;
}

.hero-headline {
  margin: 0;
  font-size: 40px;
  line-height: 1.14;
  font-weight: 800;
  letter-spacing: -0.03em;
}

.hero-sub {
  margin: 10px 0 18px;
  font-size: 14.5px;
  color: var(--text-secondary);
}

.bot-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin: 14px 0 18px;
}

.bot-chip {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 64px;
}

.bot-chip-name {
  font-size: 12px;
  color: var(--text-secondary);
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kpi-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 13px 15px;
}

.kpi-label {
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 6px;
}

.kpi-value {
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.kpi-sub {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
}

/* Charts & Bars */
.chart-wrap {
  width: 100%;
  overflow-x: auto;
}

.share-row {
  display: grid;
  grid-template-columns: 160px 1fr 120px;
  align-items: center;
  gap: 14px;
  padding: 6px 0;
  font-size: 13px;
}

.share-track {
  height: 8px;
  border-radius: 999px;
  background-color: var(--bg-surface-2);
  overflow: hidden;
}

.share-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 300ms ease;
}

/* Connectors & CUA */
.cua-featured {
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.09), rgba(37, 99, 235, 0.06));
  border: 1px solid rgba(6, 182, 212, 0.35);
  border-radius: var(--radius-card);
  padding: 20px;
  margin-bottom: 18px;
}

.connector-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(265px, 1fr));
  gap: 10px;
}

.connector-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 13px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tool-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
}

.tool-chip.disabled {
  opacity: 0.45;
  text-decoration: line-through;
}

/* Pairing OTP & QR */
.otp-display {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 32px;
  font-weight: 800;
  letter-spacing: 0.24em;
  padding: 14px 22px;
  border-radius: 16px;
  background-color: var(--bg-surface-2);
  border: 1px dashed var(--border);
  display: inline-flex;
  align-items: center;
  gap: 12px;
}

.qr-box {
  padding: 12px;
  background-color: #FFFFFF;
  border-radius: 14px;
  border: 1px solid var(--border);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

/* Tables */
.table-wrap {
  width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.table-wrap th {
  white-space: nowrap;
}

table {
  width: 100%;
  border-collapse: collapse;
}

th, td {
  text-align: left;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 13px;
}

th {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  background-color: var(--bg-header);
}

tr:last-child td {
  border-bottom: 0;
}

/* Modal / Drawer */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background-color: rgba(15, 23, 42, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 60;
}

.modal-card {
  width: 100%;
  max-width: 540px;
  max-height: 88vh;
  overflow-y: auto;
  overscroll-behavior: contain;
  contain: layout style;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 20px;
  padding: 22px;
  box-shadow: 0 24px 64px var(--shadow-ambient);
}

/* Toast */
.toast-host {
  position: fixed;
  bottom: 20px;
  right: 20px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 80;
}

.toast {
  padding: 10px 16px;
  border-radius: 12px;
  background-color: var(--accent);
  color: var(--accent-text);
  font-size: 13px;
  font-weight: 500;
  box-shadow: 0 10px 28px var(--shadow-ambient);
}

.toast.danger { background-color: var(--danger); color: #FFFFFF; }
.toast.success { background-color: var(--success); color: #FFFFFF; }

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.spacer { flex: 1; }

.icon-tile {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 14px;
  font-weight: 700;
}

`;
