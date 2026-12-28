export const ADMIN_STYLES_PROVIDERS_OAUTH = `
/* ========================== Magpie-Style OAuth Quota & Multi-Modal Provider UI ========================== */
.mq-brand-svg svg {
  width: 100% !important;
  height: 100% !important;
  display: block;
}

.mq-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.mq-section-title-inline {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.mq-section-title-inline strong {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.mq-sub-hint {
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 400;
}

/* Compact Magpie Subscription & Common Provider Grid (matching reference screenshot) */
.mq-sub-panel {
  margin-bottom: 16px;
  padding: 14px 16px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
}

.mq-sub-grid,
.mq-catalog-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  gap: 6px 12px;
}

.mq-sub-tile {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  min-width: 0;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.mq-sub-tile:hover {
  background: var(--bg-surface-2);
  border-color: var(--border-subtle);
}

.mq-sub-tile-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-sub-tile.more {
  color: #4F46E5;
}

[data-theme="dark"] .mq-sub-tile.more {
  color: #818CF8;
}

.mq-dot-on {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #10B981;
  flex-shrink: 0;
}

.mq-dot-count {
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.mq-risk-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.mq-risk-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: #C2410C;
}

.mq-free-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--success-bg);
  color: var(--success);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

/* Compact Quota Cards (~300px wide, 3 side-by-side) */
.magpie-quota-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(276px, 316px));
  gap: 12px;
  margin-bottom: 14px;
}

.magpie-quota-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.03);
}

.mq-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mq-card-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}

.mq-icon-btn {
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 7px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  transition: background-color 120ms ease, color 120ms ease;
}

.mq-icon-btn:hover {
  background: var(--bg-surface-2);
  color: var(--text-primary);
}

.mq-acct-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.mq-plan-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.mq-win-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mq-win-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 12px;
}

.mq-win-used {
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.mq-bar-track {
  position: relative;
  height: 6px;
  width: 100%;
  border-radius: 999px;
  background: var(--bg-surface-2);
  overflow: visible;
}

.mq-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #4F46E5 0%, #3B82F6 100%);
  transition: width 260ms ease;
}

.mq-bar-fill.warn {
  background: linear-gradient(90deg, #D97706 0%, #F59E0B 100%);
}

.mq-bar-fill.crit {
  background: linear-gradient(90deg, #DC2626 0%, #EF4444 100%);
}

.mq-pace-tick {
  position: absolute;
  top: -2.5px;
  bottom: -2.5px;
  width: 1.5px;
  background: var(--text-primary);
  opacity: 0.72;
  border-radius: 1px;
  pointer-events: none;
}

.mq-win-sub {
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.35;
}

.mq-pace-ok {
  color: var(--success);
  font-weight: 500;
}

.mq-pace-fast {
  color: var(--warning);
  font-weight: 500;
}

.mq-chart-box {
  padding-top: 7px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mq-chart-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}

.mq-chart-forecast {
  color: var(--text-muted);
  font-size: 10.5px;
  text-align: center;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-chart-range {
  -webkit-appearance: none;
  appearance: none;
  border: 0;
  background: transparent url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='%238E8E93' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 2px center;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 15px 2px 4px;
  border-radius: 5px;
}

.mq-chart-range:hover {
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
}

.mq-chart-svg {
  width: 100%;
  height: 58px;
  display: block;
}

.mq-chart-axis {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.mq-chart-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-secondary);
}

.mq-legend-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #2563EB;
  margin-right: 4px;
  vertical-align: middle;
}

.mq-policy-section {
  padding-top: 7px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mq-policy-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-primary);
}

.mq-policy-row .rok-switch {
  transform: scale(0.74);
  transform-origin: right center;
  margin: -3px 0;
}

.mq-policy-toggle-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 0;
  background: transparent;
  padding: 3px 0;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.2;
  cursor: pointer;
  align-self: flex-start;
}

.mq-policy-toggle-btn:hover {
  color: var(--text-primary);
}

.mq-policy-extra {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
}

/* Magpie-style Multi-Modal Provider Detail Card */
.magpie-prov-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  margin-bottom: 12px;
  overflow: hidden;
}

.magpie-prov-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-header);
  flex-wrap: wrap;
}

.mq-ext-link {
  font-size: 11.5px;
  color: var(--blue-accent);
  font-weight: 500;
  text-decoration: none;
}

.mq-ext-link:hover {
  text-decoration: underline;
}

.magpie-prov-body {
  padding: 12px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.mq-section-row {
  display: grid;
  grid-template-columns: 68px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.mq-section-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  padding-top: 5px;
}

.mq-section-content {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.mq-accounts-box {
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--bg-paper);
}

.mq-acct-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-subtle);
}

.mq-acct-row:last-child {
  border-bottom: 0;
}

.mq-acct-check {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 1.5px solid var(--border);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 9.5px;
  flex-shrink: 0;
  margin-top: 2px;
  cursor: pointer;
  background: transparent;
  color: transparent;
}

.mq-acct-check.active {
  background: var(--text-primary);
  border-color: var(--text-primary);
  color: var(--bg-card);
}

.mq-inline-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

.mq-inline-bar .mq-bar-track {
  width: 96px;
  height: 5px;
  flex-shrink: 0;
}

.mq-acct-action {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 12px;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  transition: background-color 120ms ease, color 120ms ease;
}

.mq-acct-action:last-child {
  border-bottom: 0;
}

.mq-acct-action:hover {
  background: var(--bg-surface-2);
  color: var(--text-primary);
}

.mq-filter-bar {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.mq-filter-tab {
  height: 26px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.mq-filter-tab.active {
  background: var(--bg-surface-2);
  border-color: var(--text-muted);
  color: var(--text-primary);
  font-weight: 600;
}

.mq-model-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.mq-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 27px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px dashed var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}

.mq-model-chip:hover {
  border-color: var(--blue-accent);
  color: var(--text-primary);
}

.mq-model-chip.selected {
  border-style: solid;
  border-color: rgba(79, 70, 229, 0.35);
  background: rgba(79, 70, 229, 0.08);
  color: #4338CA;
}

[data-theme="dark"] .mq-model-chip.selected {
  border-color: rgba(129, 140, 248, 0.45);
  background: rgba(99, 102, 241, 0.18);
  color: #A5B4FC;
}

.mq-model-chip.is-default {
  border-style: solid;
  border-color: rgba(22, 163, 74, 0.45);
  background: var(--success-bg);
  color: var(--success);
  font-weight: 600;
}

.mq-chip-star {
  border: 0;
  background: transparent;
  padding: 0 1px;
  font-size: 11px;
  color: var(--text-muted);
  cursor: pointer;
  line-height: 1;
}

.mq-chip-star:hover {
  color: var(--warning);
}

.mq-media-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 27px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}

.mq-media-chip:hover {
  border-color: var(--blue-accent);
  color: var(--text-primary);
}

.mq-media-chip.active {
  border-color: rgba(79, 70, 229, 0.45);
  background: rgba(79, 70, 229, 0.10);
  color: #4338CA;
  font-weight: 600;
}

[data-theme="dark"] .mq-media-chip.active {
  border-color: rgba(129, 140, 248, 0.5);
  background: rgba(99, 102, 241, 0.22);
  color: #C7D2FE;
}

.mq-add-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.mq-add-bar .input {
  width: 190px;
  height: 27px;
  padding: 0 9px;
  font-size: 11.5px;
  border-radius: 7px;
}

.mq-sync-meta {
  font-size: 11px;
  color: var(--text-muted);
  margin-left: auto;
}

/* Magpie OpenRouter Panel Extensions */
.mq-identity-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}

.mq-identity-input {
  width: 100%;
  height: 34px;
  font-size: 13px;
  border-radius: 9px;
}

.mq-identity-hint {
  font-size: 11.5px;
  color: var(--text-muted);
  margin-top: 3px;
}

.mq-key-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.mq-key-row:last-child {
  border-bottom: 0;
}

.mq-key-proto-select {
  height: 26px;
  font-size: 11.5px;
  padding: 0 22px 0 8px;
  border-radius: 7px;
  width: auto;
  min-width: 92px;
}

.mq-key-meta-tag {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
}

.mq-key-inline-form {
  padding: 10px 12px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-card);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mq-vendor-group {
  margin-bottom: 8px;
  contain: layout style;
}

.mq-key-warn-row,
.mq-key-err-row {
  padding: 5px 12px 8px 42px;
  font-size: 11.5px;
  line-height: 1.4;
  border-bottom: 1px solid var(--border-subtle);
}

.mq-key-warn-row {
  color: var(--danger);
  background: var(--danger-bg);
}

.mq-key-err-row {
  color: var(--danger);
}

.mq-test-inline-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 7px 11px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}

.mq-test-inline-banner.is-ok {
  background: var(--success-bg);
  color: var(--text-primary);
}

.mq-test-inline-banner.is-err {
  background: var(--danger-bg);
  color: var(--danger);
}

.mq-vendor-group:last-child {
  margin-bottom: 0;
}

.mq-vendor-group-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  margin: 4px 0 5px;
}

.mq-chip-id {
  font-size: 10.5px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.mq-chip-free {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  background: rgba(22, 163, 74, 0.14);
  color: #15803d;
}

[data-theme="dark"] .mq-chip-free {
  background: rgba(34, 197, 94, 0.22);
  color: #86efac;
}

.mq-chip-ctx {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 4px;
  font-size: 10px;
  background: var(--bg-surface-2);
  color: var(--text-secondary);
}

.mq-expand-row {
  display: flex;
  justify-content: center;
  margin-top: 4px;
}

.mq-expand-btn {
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  padding: 3px 10px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.mq-expand-btn:hover {
  background: var(--bg-surface-2);
  color: var(--text-primary);
}

.mq-endpoint-grid {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 5px 10px;
  align-items: center;
  font-size: 12px;
}

.mq-endpoint-label {
  color: var(--text-secondary);
  font-size: 11.5px;
}

.mq-endpoint-url {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-credits-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: #15803d;
  background: rgba(22, 163, 74, 0.10);
  padding: 2px 8px;
  border-radius: 999px;
}

[data-theme="dark"] .mq-credits-pill {
  color: #86efac;
  background: rgba(34, 197, 94, 0.18);
}

.media-video-preview {
  width: 100%;
  max-height: 260px;
  border-radius: 10px;
  background: #000;
  margin-top: 6px;
}

.mq-ctx-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.mq-ctx-pill {
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.mq-ctx-pill.active {
  border-color: rgba(79, 70, 229, 0.45);
  background: rgba(79, 70, 229, 0.10);
  color: #4338CA;
  font-weight: 600;
}

.mq-adv-panel {
  padding-top: 8px;
  border-top: 1px dashed var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mq-profiles-collapse {
  margin-top: 4px;
  border-top: 1px solid var(--border-subtle);
}

.mq-prov-bound-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--success-bg);
  color: var(--success);
  font-size: 11px;
  font-weight: 500;
}

/* Provider Plugins Marketplace Cards */
.mq-plugin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 10px;
}

.mq-plugin-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* Wide Modal (Magpie Provider Detail Modal) */
.modal-card.modal-card-wide {
  max-width: 780px;
  width: 92vw;
  padding: 20px 22px;
}

/* Compact Connected Providers Grid */
.mq-connected-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 10px;
}

.mq-connected-card {
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.mq-connected-card:hover {
  border-color: #6366F1;
  box-shadow: 0 4px 16px rgba(99, 102, 241, 0.10);
}

.mq-connected-head {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.mq-connected-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-connected-url {
  font-size: 11px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-connected-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--text-secondary);
}

/* Magpie-style Searchable Model Picker */
.mp-trigger-wrap {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
}

.mp-trigger {
  height: 34px;
  width: 100%;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-card);
  color: var(--text-primary);
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}

.mp-trigger:hover {
  border-color: var(--text-muted);
}

.mp-trigger:focus-visible {
  outline: none;
  border-color: #6366F1;
  box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.16);
}

.mp-trigger-name {
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mp-trigger-id {
  font-size: 11px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}

.mp-trigger-caret {
  margin-left: auto;
  color: var(--text-muted);
  font-size: 11px;
  flex-shrink: 0;
}

.mp-trigger-chev {
  margin-left: auto;
  width: 14px;
  height: 14px;
  color: var(--text-muted);
  flex-shrink: 0;
  display: block;
}

.mq-magpie-install-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  margin-bottom: 16px;
  border-radius: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  flex-wrap: wrap;
}

.mq-plugin-pkg {
  font-size: 10.5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-plugin-badge-magpie {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  background: rgba(99, 102, 241, 0.11);
  color: #4F46E5;
  flex-shrink: 0;
}

[data-theme="dark"] .mq-plugin-badge-magpie {
  background: rgba(129, 140, 248, 0.18);
  color: #A5B4FC;
}

.mq-plugin-providers {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

`;
