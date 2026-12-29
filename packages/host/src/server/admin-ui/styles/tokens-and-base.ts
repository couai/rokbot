export const ADMIN_STYLES_TOKENS_BASE = `
:root {
  color-scheme: light;
  --bg-paper: #FCFCFC;
  --bg-sidebar: #F5F5F7;
  --bg-card: #FFFFFF;
  --bg-surface-2: #F2F2F7;
  --bg-header: #F8F9FB;
  --bg-glass: rgba(255, 255, 255, 0.82);
  --bg-code: #F6F7F9;
  --bg-code-header: #ECEEF2;
  --text-primary: #141414;
  --text-secondary: #6E6E73;
  --text-muted: #8E8E93;
  --border: #E5E5EA;
  --border-subtle: rgba(0, 0, 0, 0.06);
  --accent: #141414;
  --accent-text: #FFFFFF;
  --blue-accent: #2563EB;
  --cyan-accent: #06B6D4;
  --orange-accent: #EA580C;
  --success: #16A34A;
  --success-bg: rgba(22, 163, 74, 0.12);
  --warning: #D97706;
  --warning-bg: rgba(217, 119, 6, 0.12);
  --danger: #DC2626;
  --danger-bg: rgba(220, 38, 38, 0.12);
  --info-bg: rgba(37, 99, 235, 0.10);
  --shadow-ambient: rgba(0, 0, 0, 0.08);
  --switch-track-on: #141414;
  --switch-thumb-on: #FFFFFF;
  --switch-track-off: #E5E5EA;
  --switch-thumb-off: #FFFFFF;
  --radius-card: 18px;
  --radius-input: 12px;
  --radius-pill: 999px;
  --sidebar-width: 236px;
}

[data-theme="dark"] {
  color-scheme: dark;
  --bg-paper: #141414;
  --bg-sidebar: #16161A;
  --bg-card: #1E1E22;
  --bg-surface-2: #2C2C32;
  --bg-header: #1A1A1E;
  --bg-glass: rgba(30, 30, 36, 0.82);
  --bg-code: #181A20;
  --bg-code-header: #22252E;
  --text-primary: #F5F5F7;
  --text-secondary: #A1A1AA;
  --text-muted: #71717A;
  --border: #303038;
  --border-subtle: rgba(255, 255, 255, 0.08);
  --accent: #F5F5F7;
  --accent-text: #141414;
  --blue-accent: #60A5FA;
  --cyan-accent: #22D3EE;
  --orange-accent: #FB923C;
  --success: #4ADE80;
  --success-bg: rgba(74, 222, 128, 0.14);
  --warning: #FBBF24;
  --warning-bg: rgba(251, 191, 36, 0.14);
  --danger: #F87171;
  --danger-bg: rgba(248, 113, 113, 0.14);
  --info-bg: rgba(96, 165, 250, 0.14);
  --shadow-ambient: rgba(0, 0, 0, 0.36);
  --switch-track-on: #F5F5F7;
  --switch-thumb-on: #141414;
  --switch-track-off: #2C2C32;
  --switch-thumb-off: #A1A1AA;
}

*, *::before, *::after {
  box-sizing: border-box;
}

* {
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}

::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

::-webkit-scrollbar-thumb {
  background-color: var(--border);
  border-radius: 999px;
}

::-webkit-scrollbar-thumb:hover {
  background-color: var(--text-muted);
}

html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  overflow-x: clip;
  background-color: var(--bg-paper);
  color: var(--text-primary);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}

a {
  color: inherit;
  text-decoration: none;
}

button, input, select, textarea {
  font: inherit;
  color: inherit;
}

button, a, [role="button"], .rok-switch, .rok-switch-row, .rok-check, .rok-collapse-btn {
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}

input[type="number"] {
  -moz-appearance: textfield;
  appearance: textfield;
}

input[type="number"]::-webkit-inner-spin-button,
input[type="number"]::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.stack {
  display: flex;
  flex-direction: column;
}

.hidden {
  display: none !important;
}

/* Unified High-Contrast Capsule Toggle Switch */
.rok-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 44px;
  height: 24px;
  flex-shrink: 0;
  cursor: pointer;
  user-select: none;
}

.rok-switch input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
  margin: 0;
  pointer-events: none;
}

.rok-switch-track {
  position: relative;
  width: 44px;
  height: 24px;
  border-radius: 999px;
  background-color: var(--switch-track-off);
  border: 1px solid var(--border-subtle);
  transition: background-color 180ms ease, border-color 180ms ease;
}

.rok-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  background-color: var(--switch-thumb-off);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease;
}

.rok-switch input:checked + .rok-switch-track {
  background-color: var(--switch-track-on);
  border-color: transparent;
}

.rok-switch input:checked + .rok-switch-track .rok-switch-thumb {
  transform: translateX(20px);
  background-color: var(--switch-thumb-on);
}

.rok-switch input:focus-visible + .rok-switch-track {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.rok-switch input:disabled + .rok-switch-track {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Living Brand Animations */
@keyframes rok-breathe {
  0%, 100% { transform: scale(1); opacity: 0.94; }
  50% { transform: scale(1.035); opacity: 1; }
}

@keyframes rok-orbit-spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

@keyframes rok-beacon-pulse {
  0%, 100% { opacity: 0.85; transform: scale(1); }
  50% { opacity: 1; transform: scale(1.18); }
}

@keyframes rok-scan-x {
  0%, 100% { transform: translateX(-6px); opacity: 0.7; }
  50% { transform: translateX(6px); opacity: 1; }
}

.rok-living-logo {
  overflow: visible;
}

.rok-logo-breathe {
  transform-box: fill-box;
  transform-origin: center;
  animation: rok-breathe 3.2s ease-in-out infinite;
}

@keyframes rok-orb-core-drift {
  0%, 100% { transform: translate(-4px, -3px) scale(0.96); opacity: 0.78; }
  50% { transform: translate(5px, 4px) scale(1.06); opacity: 0.96; }
}

.rok-logo-orbit {
  transform-box: fill-box;
  transform-origin: center;
  animation: rok-orbit-spin 12s linear infinite;
}

.rok-orb-core {
  transform-box: view-box;
  transform-origin: 50px 50px;
  animation: rok-orb-core-drift 4.6s ease-in-out infinite;
}

.rok-orb-orbit {
  transform-box: view-box;
  transform-origin: 50px 50px;
  animation: rok-orbit-spin 7.2s linear infinite;
}

.rok-beacon {
  transform-box: fill-box;
  transform-origin: center;
  animation: rok-beacon-pulse 2.2s ease-in-out infinite;
}

.rok-scan-bar {
  animation: rok-scan-x 2s ease-in-out infinite;
}

/* Login / First-Run Setup View */
.auth-screen {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  background-color: var(--bg-paper);
  background-image:
    radial-gradient(circle at 50% 18%, rgba(6, 182, 212, 0.14), transparent 52%),
    radial-gradient(circle at 80% 82%, rgba(37, 99, 235, 0.08), transparent 48%);
  position: relative;
}

.auth-topbar {
  position: fixed;
  top: 18px;
  right: 20px;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 10;
}

.auth-topbar .rok-select {
  width: auto;
  min-width: 126px;
}

.auth-card {
  width: 100%;
  max-width: 420px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 24px;
  padding: 32px 28px 26px;
  box-shadow: 0 22px 60px var(--shadow-ambient);
}

.auth-brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  margin-bottom: 24px;
}

.auth-brand h1 {
  margin: 14px 0 4px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.auth-brand p {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.input, .select, .textarea {
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  outline: none;
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}

.input:hover:not(:disabled), .select:hover:not(:disabled), .textarea:hover:not(:disabled) {
  border-color: var(--text-muted);
}

.input:focus, .select:focus, .textarea:focus {
  border-color: var(--accent);
  background-color: var(--bg-card);
  box-shadow: 0 0 0 2px var(--border-subtle);
}

.input:disabled, .select:disabled, .textarea:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.input::placeholder, .textarea::placeholder {
  color: var(--text-muted);
}

.textarea {
  min-height: 84px;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.5;
}

.pw-toggle {
  position: absolute;
  right: 8px;
  background: transparent;
  border: 0;
  padding: 4px 6px;
  border-radius: 8px;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}

.pw-toggle:hover {
  color: var(--text-primary);
  background-color: var(--border-subtle);
}

.auth-footer {
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
}

/* App Shell Layout */
.app-shell {
  display: flex;
  min-height: 100vh;
  background-color: var(--bg-paper);
}

.sidebar {
  width: var(--sidebar-width);
  flex-shrink: 0;
  background-color: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  position: sticky;
  top: 0;
  height: 100vh;
  z-index: 30;
}

.sidebar-top {
  padding: 16px 16px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-title {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
  display: flex;
  align-items: center;
  gap: 5px;
}

.brand-subtitle {
  font-weight: 400;
  color: var(--text-secondary);
}

.sidebar-nav {
  flex: 1;
  overflow-y: auto;
  padding: 4px 10px 12px;
}

.nav-group {
  margin-bottom: 14px;
}

.nav-group-label {
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: var(--text-muted);
  text-transform: uppercase;
}

.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color 140ms ease, color 140ms ease;
}

.nav-item:hover {
  background-color: var(--border-subtle);
  color: var(--text-primary);
}

.nav-item.active {
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px var(--shadow-ambient);
}

.nav-item svg {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  opacity: 0.85;
}

.sidebar-bottom {
  padding: 12px 12px 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sidebar-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
}

.sidebar-controls #sbThemeBtn {
  flex: 0 0 auto;
}

.sidebar-controls .rok-select {
  flex: 1 1 0;
  min-width: 0;
}

.pill-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  line-height: 1;
  padding: 0 11px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.pill-btn:hover {
  background-color: var(--bg-surface-2);
}

.pill-btn.active {
  background-color: var(--accent);
  color: var(--accent-text);
  border-color: var(--accent);
}

`;
