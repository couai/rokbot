export const ADMIN_STYLES = `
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
  transition: border-color 140ms ease, background-color 140ms ease;
}

.input:focus, .select:focus, .textarea:focus {
  border-color: var(--accent);
  background-color: var(--bg-card);
}

.textarea {
  min-height: 84px;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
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
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--text-primary);
  cursor: pointer;
  user-select: none;
  line-height: 1.3;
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
  width: 16px;
  height: 16px;
  border-radius: 5px;
  border: 1.5px solid var(--border);
  background-color: var(--bg-card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--accent-text);
  transition: background-color 120ms ease, border-color 120ms ease;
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
  height: 32px;
  padding: 0 12px;
  border-radius: 9px;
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
.grid-5 { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }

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

.btn:hover { opacity: 0.9; }
.btn:active { transform: scale(0.98); }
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

.badge-success { background-color: var(--success-bg); color: var(--success); }
.badge-warning { background-color: var(--warning-bg); color: var(--warning); }
.badge-danger { background-color: var(--danger-bg); color: var(--danger); }
.badge-info { background-color: var(--bg-surface-2); color: var(--text-primary); border: 1px solid var(--border); }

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
`;
