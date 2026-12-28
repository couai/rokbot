export const ADMIN_STYLES_MODELS_WAVE1 = `
/* Models & Routing Studio */
.ui-chev-svg,
.ui-icon-svg {
  display: block;
  flex-shrink: 0;
  transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.ui-chev-svg.is-up {
  transform: rotate(180deg);
}

.ui-chev-svg.is-right {
  transform: rotate(-90deg);
}

.model-hero {
  background: radial-gradient(420px 140px at 0% 0%, rgba(99, 102, 241, 0.06), transparent 72%), var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 18px;
  padding: 18px 20px;
  margin-bottom: 16px;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
}

[data-theme="dark"] .model-hero {
  background: radial-gradient(420px 140px at 0% 0%, rgba(129, 140, 248, 0.12), transparent 72%), var(--bg-card);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
}

.model-brand-tile {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: #FFFFFF;
  font-weight: 700;
  font-size: 14px;
  letter-spacing: -0.02em;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
}

.model-brand-tile.sm {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  font-size: 12px;
}

.subtab-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 999px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.subtab-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border-radius: 999px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.subtab-btn.active {
  background-color: var(--bg-card);
  color: var(--text-primary);
  box-shadow: 0 1px 4px var(--shadow-ambient);
}

.subtab-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background-color: var(--bg-surface-2);
  color: var(--text-muted);
  font-weight: 600;
}

.subtab-btn.active .subtab-count {
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
}

.effort-pills {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
}

.effort-pill {
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 130ms ease, color 130ms ease;
}

.effort-pill.active {
  background-color: var(--accent);
  color: var(--accent-text);
}

.provider-group-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 18px;
  overflow: hidden;
  margin-bottom: 14px;
}

.provider-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  background-color: var(--bg-header);
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.model-profile-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background-color 120ms ease;
  flex-wrap: wrap;
}

.model-profile-row:last-child {
  border-bottom: 0;
}

.model-profile-row:hover {
  background-color: var(--bg-surface-2);
}

.model-profile-row.is-default {
  background-color: var(--bg-surface-2);
}

.model-radio {
  width: 18px;
  height: 18px;
  border-radius: 999px;
  border: 2px solid var(--border);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  background: var(--bg-card);
}

.model-radio.checked {
  border-color: var(--accent);
  background-color: var(--accent);
}

.model-radio.checked::after {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background-color: var(--accent-text);
}

.route-chain-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 16px;
  overflow: hidden;
  margin-bottom: 18px;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.03);
}

.route-chain-head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.route-chain-body {
  padding: 14px 18px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.route-chain-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: nowrap;
}

.route-step-badge {
  min-width: 66px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.route-step-badge.is-primary {
  background: rgba(99, 102, 241, 0.10);
  color: #4F46E5;
  border-color: rgba(99, 102, 241, 0.22);
}

[data-theme="dark"] .route-step-badge.is-primary {
  background: rgba(129, 140, 248, 0.16);
  color: #A5B4FC;
  border-color: rgba(129, 140, 248, 0.30);
}

.route-row-spacer {
  width: 30px;
  height: 30px;
  flex-shrink: 0;
}

.route-del-btn {
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 130ms ease, color 130ms ease, border-color 130ms ease;
}

.route-del-btn:hover {
  background: var(--danger-bg);
  color: var(--danger);
  border-color: rgba(239, 68, 68, 0.22);
}

.scenario-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.scenario-card {
  padding: 14px 16px;
  border-radius: 14px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.025);
  display: flex;
  flex-direction: column;
  gap: 11px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.scenario-card:hover {
  border-color: rgba(99, 102, 241, 0.35);
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.045);
}

.scenario-card.is-custom {
  border-color: rgba(99, 102, 241, 0.30);
}

.scenario-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.scenario-card-title-wrap {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.scenario-icon-box {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}

.scenario-card.is-custom .scenario-icon-box {
  background: rgba(99, 102, 241, 0.10);
  border-color: rgba(99, 102, 241, 0.22);
  color: #4F46E5;
}

[data-theme="dark"] .scenario-card.is-custom .scenario-icon-box {
  background: rgba(129, 140, 248, 0.16);
  border-color: rgba(129, 140, 248, 0.28);
  color: #A5B4FC;
}

.scenario-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  margin-top: 1px;
  line-height: 1.35;
}

.scenario-pill-inherit {
  font-size: 11px;
  color: var(--text-muted);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-surface-2);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.route-log-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 11px 16px;
  border-radius: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  margin-top: 4px;
}

@media (max-width: 900px) {
  .scenario-grid {
    grid-template-columns: 1fr;
  }
  .sidebar {
    position: fixed;
    left: -260px;
    transition: left 200ms ease;
  }
  .sidebar.open {
    left: 0;
  }
  .mobile-header {
    display: flex;
  }
  .page-container {
    padding: 20px 16px 44px;
  }
  .hero-banner {
    flex-direction: column-reverse;
    align-items: flex-start;
  }
  .hero-headline {
    font-size: 30px;
  }
  .grid-2, .grid-3, .grid-5 {
    grid-template-columns: 1fr;
  }
  .share-row {
    grid-template-columns: 120px 1fr 90px;
  }
}

/* ==================== WAVE 1: DESIGN REFINEMENTS ==================== */
:root {
  --ceramic: #ECE9E0;
  --ceramic-border: #DDD8CB;
  --ceramic-text: #3A352D;
}

[data-theme="dark"] {
  --ceramic: #2A2722;
  --ceramic-border: #3D3830;
  --ceramic-text: #EAE4D8;
}

/* Setup Wizard */
.setup-screen {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background-color: var(--bg-paper);
  background-image:
    radial-gradient(circle at 12% 16%, rgba(236, 233, 224, 0.7), transparent 40%),
    radial-gradient(circle at 88% 12%, rgba(6, 182, 212, 0.08), transparent 42%),
    radial-gradient(circle at 84% 88%, rgba(236, 233, 224, 0.55), transparent 44%);
  position: relative;
  overflow-x: hidden;
}

[data-theme="dark"] .setup-screen {
  background-image:
    radial-gradient(circle at 12% 16%, rgba(236, 233, 224, 0.05), transparent 40%),
    radial-gradient(circle at 88% 12%, rgba(34, 211, 238, 0.08), transparent 42%),
    radial-gradient(circle at 84% 88%, rgba(96, 165, 250, 0.05), transparent 44%);
}

.setup-topbar {
  position: relative;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 28px;
}

.setup-topbar-brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--text-primary);
}

.setup-topbar-brand .badge {
  background-color: var(--ceramic);
  border: 1px solid var(--ceramic-border);
  color: var(--ceramic-text);
}

.setup-topbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.setup-topbar-actions .rok-select {
  width: auto;
  min-width: 124px;
}

.setup-body {
  position: relative;
  z-index: 5;
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 8px 20px 44px;
}

.setup-mascot-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 1;
  overflow: hidden;
}

@keyframes rok-mascot-float {
  0%, 100% { transform: translateY(0px) rotate(0deg); }
  50% { transform: translateY(-10px) rotate(2deg); }
}

.setup-mascot {
  position: absolute;
  opacity: 0.28;
  filter: saturate(0.78);
  animation: rok-mascot-float 7.5s ease-in-out infinite;
}

[data-theme="dark"] .setup-mascot {
  opacity: 0.16;
  filter: saturate(0.65);
}

.setup-mascot-tl { top: 14%; left: 6%; animation-delay: 0s; }
.setup-mascot-tr { top: 20%; right: 7%; animation-delay: -2.2s; }
.setup-mascot-bl { bottom: 12%; left: 9%; animation-delay: -4.1s; }
.setup-mascot-br { bottom: 10%; right: 6%; animation-delay: -1.4s; }

.setup-stepper {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  max-width: 680px;
  margin-bottom: 24px;
  gap: 0;
}

.setup-step {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.setup-step.active {
  color: var(--text-primary);
  font-weight: 700;
}

.setup-step.done {
  color: var(--text-secondary);
  font-weight: 600;
}

.setup-step-num {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 180ms ease, border-color 180ms ease, color 180ms ease;
}

.setup-step.active .setup-step-num {
  background-color: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
  box-shadow: 0 2px 10px var(--shadow-ambient);
}

.setup-step.done .setup-step-num {
  background-color: var(--success-bg);
  border-color: var(--success);
  color: var(--success);
}

.setup-step-line {
  flex: 1;
  min-width: 18px;
  max-width: 56px;
  height: 1.5px;
  margin: 0 10px;
  background-color: var(--border);
  transition: background-color 180ms ease;
}

.setup-step-line.done {
  background-color: var(--success);
}

.setup-card {
  width: 100%;
  max-width: 560px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 24px;
  padding: 30px 30px 26px;
  box-shadow: 0 20px 56px var(--shadow-ambient);
}

.setup-card.wide {
  max-width: 780px;
}

.setup-card-head {
  margin-bottom: 20px;
}

.setup-card-head h1 {
  margin: 0 0 6px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.setup-card-head p {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.setup-token-ok {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  border-radius: 999px;
  background-color: var(--success-bg);
  border: 1px solid rgba(22, 163, 74, 0.25);
  color: var(--success);
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 14px;
}

[data-theme="dark"] .setup-token-ok {
  border-color: rgba(74, 222, 128, 0.28);
}

.pw-strength {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
}

.pw-strength-bar {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 5px;
}

.pw-strength-seg {
  height: 4px;
  border-radius: 999px;
  background-color: var(--border);
  transition: background-color 180ms ease;
}

.pw-strength-seg.weak {
  background-color: var(--danger);
}

.pw-strength-seg.medium {
  background-color: var(--warning);
}

.pw-strength-seg.strong {
  background-color: var(--success);
}

.pw-strength-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  white-space: nowrap;
  min-width: 36px;
  text-align: right;
}

.pw-strength-label.weak { color: var(--danger); }
.pw-strength-label.medium { color: var(--warning); }
.pw-strength-label.strong { color: var(--success); }

.cli-hint-bar {
  width: 100%;
  max-width: 560px;
  margin-top: 16px;
  padding: 11px 16px;
  border-radius: 14px;
  background-color: var(--bg-sidebar);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-secondary);
  flex-wrap: wrap;
  text-align: center;
}

.cli-hint-bar svg {
  color: var(--text-muted);
  flex-shrink: 0;
}

.setup-inline-code {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 6px;
  background-color: var(--ceramic);
  border: 1px solid var(--ceramic-border);
  color: var(--text-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 600;
}

.setup-preset-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 14px;
}

.setup-finish-grid {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 18px;
  align-items: center;
  padding: 16px;
  border-radius: 16px;
  background-color: var(--bg-sidebar);
  border: 1px solid var(--border);
  margin-bottom: 18px;
}

/* Overview Redesign */
.overview-hero {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 22px;
  padding: 24px 26px;
  margin-bottom: 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  background-image: linear-gradient(125deg, var(--bg-card) 60%, var(--ceramic) 140%);
}

[data-theme="dark"] .overview-hero {
  background-image: linear-gradient(125deg, var(--bg-card) 62%, rgba(236, 233, 224, 0.05) 140%);
}

.overview-hero-bots {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.checklist-card {
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  overflow: hidden;
  margin-bottom: 16px;
}

.checklist-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background-color 120ms ease;
}

.checklist-row:last-child {
  border-bottom: 0;
}

.checklist-row:hover {
  background-color: var(--bg-surface-2);
}

.checklist-dot {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: transparent;
}

.checklist-dot.done {
  background-color: var(--success-bg);
  border-color: var(--success);
  color: var(--success);
}

.checklist-dot.warn {
  background-color: var(--warning-bg);
  border-color: var(--warning);
  color: var(--warning);
}

.status-matrix-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 16px;
}

.status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.status-row:last-child {
  border-bottom: 0;
}

.status-row-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.kpi-grid-4 {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

/* Execution Env Redesign */
.mode-cards-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

.mode-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px 16px 15px;
  border-radius: 16px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, box-shadow 140ms ease, transform 120ms ease, background-color 140ms ease;
}

.mode-card:hover {
  border-color: var(--text-muted);
  background-color: var(--bg-paper);
}

.mode-card.selected {
  border: 2px solid var(--accent);
  background-color: var(--bg-card);
  box-shadow: 0 8px 24px var(--shadow-ambient);
  padding: 15.5px 15.5px 14.5px;
}

.mode-card-badge {
  position: absolute;
  top: 12px;
  right: 12px;
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  background-color: var(--ceramic);
  border: 1px solid var(--ceramic-border);
  color: var(--ceramic-text);
}

.mode-card.selected .mode-card-badge {
  background-color: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.danger-callout {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 14px;
  background-color: var(--warning-bg);
  border: 1px solid rgba(217, 119, 6, 0.34);
  color: var(--warning);
  font-size: 12.5px;
  line-height: 1.5;
  margin: 12px 0;
}

.danger-callout.is-danger {
  background-color: var(--danger-bg);
  border-color: rgba(220, 38, 38, 0.34);
  color: var(--danger);
}

.danger-callout svg {
  flex-shrink: 0;
  margin-top: 2px;
}

.doctor-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 14px;
  background-color: var(--bg-card);
  overflow: hidden;
}

.doctor-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 13px;
}

.doctor-row:last-child {
  border-bottom: 0;
}

.doctor-icon {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background-color: var(--bg-surface-2);
  color: var(--text-muted);
}

.doctor-icon.ok {
  background-color: var(--success-bg);
  color: var(--success);
}

.doctor-icon.warn {
  background-color: var(--warning-bg);
  color: var(--warning);
}

.doctor-icon.fail {
  background-color: var(--danger-bg);
  color: var(--danger);
}

/* Privacy Mode */
[data-privacy="1"] [data-private] {
  filter: blur(5px);
  transition: filter 160ms ease;
  user-select: none;
}

[data-privacy="1"] [data-private]:hover,
[data-privacy="1"] [data-private]:focus-within {
  filter: none;
  user-select: auto;
}

/* Mobile Drawer Backdrop */
.mobile-backdrop {
  position: fixed;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(2px);
  z-index: 25;
}

/* Confirm Modal, Empty/Loading States, Filters & Action Cells */
.confirm-modal-body {
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  margin-bottom: 20px;
}

.confirm-modal-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.btn-danger-solid {
  background-color: var(--danger);
  color: #FFFFFF;
  border-color: var(--danger);
}

.btn-danger-solid:hover {
  opacity: 0.92;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 36px 20px;
  color: var(--text-muted);
  gap: 8px;
}

.empty-state strong {
  color: var(--text-primary);
  font-size: 14px;
}

.empty-state p {
  margin: 0;
  font-size: 12.5px;
  max-width: 360px;
}

@keyframes rok-spin {
  to { transform: rotate(360deg); }
}

.loading-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 32px 16px;
  color: var(--text-secondary);
  font-size: 13px;
}

.loading-state::before {
  content: '';
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  animation: rok-spin 0.7s linear infinite;
}

.inline-test-result {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  margin-top: 10px;
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface-2);
  color: var(--text-secondary);
}

.inline-test-result:empty {
  display: none;
}

.inline-test-result.ok {
  background-color: var(--success-bg);
  border-color: rgba(22, 163, 74, 0.25);
  color: var(--success);
}

.inline-test-result.err {
  background-color: var(--danger-bg);
  border-color: rgba(220, 38, 38, 0.25);
  color: var(--danger);
}

.usage-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.usage-filters .rok-select {
  width: auto;
  min-width: 136px;
}

.action-cell {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  white-space: nowrap;
}

/* Responsive additions for <= 900px */
@media (max-width: 900px) {
  .setup-topbar {
    padding: 14px 16px;
  }
  .setup-mascot-layer {
    display: none;
  }
  .setup-stepper {
    overflow-x: auto;
    justify-content: flex-start;
    padding-bottom: 4px;
  }
  .setup-step span:not(.setup-step-num) {
    display: none;
  }
  .setup-step.active span:not(.setup-step-num) {
    display: inline;
  }
  .setup-card {
    padding: 22px 18px 20px;
    border-radius: 20px;
  }
  .setup-finish-grid {
    grid-template-columns: 1fr;
    justify-items: center;
    text-align: center;
  }
  .overview-hero {
    flex-direction: column;
    align-items: flex-start;
    padding: 20px 18px;
  }
  .status-matrix-grid,
  .kpi-grid-4,
  .mode-cards-grid {
    grid-template-columns: 1fr;
  }
  .usage-filters .rok-select {
    flex: 1 1 140px;
    min-width: 0;
  }
}

`;
