export const INVITE_STYLES: string = `
:root {
  color-scheme: light;
  --bg-paper: #FCFCFC;
  --bg-card: #FFFFFF;
  --bg-surface-2: #F2F2F7;
  --text-primary: #141414;
  --text-secondary: #6E6E73;
  --text-muted: #8E8E93;
  --border: #E5E5EA;
  --accent: #141414;
  --accent-text: #FFFFFF;
  --success: #16A34A;
  --success-bg: rgba(22, 163, 74, 0.12);
  --warning: #D97706;
  --warning-bg: rgba(217, 119, 6, 0.12);
  --danger: #DC2626;
  --danger-bg: rgba(220, 38, 38, 0.10);
  --info: #2563EB;
  --info-bg: rgba(37, 99, 235, 0.10);
  --shadow-ambient: rgba(0, 0, 0, 0.08);
  --radius-card: 24px;
  --radius-input: 12px;
  --radius-pill: 999px;
}

[data-theme="dark"] {
  color-scheme: dark;
  --bg-paper: #141414;
  --bg-card: #1E1E22;
  --bg-surface-2: #2C2C32;
  --text-primary: #F5F5F7;
  --text-secondary: #A1A1AA;
  --text-muted: #71717A;
  --border: #303038;
  --accent: #F5F5F7;
  --accent-text: #141414;
  --success: #4ADE80;
  --success-bg: rgba(74, 222, 128, 0.14);
  --warning: #FBBF24;
  --warning-bg: rgba(251, 191, 36, 0.14);
  --danger: #F87171;
  --danger-bg: rgba(248, 113, 113, 0.14);
  --info: #60A5FA;
  --info-bg: rgba(96, 165, 250, 0.14);
  --shadow-ambient: rgba(0, 0, 0, 0.36);
}

*, *::before, *::after {
  box-sizing: border-box;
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

button, input, select {
  font: inherit;
  color: inherit;
}

.hidden {
  display: none !important;
}

.auth-screen {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 72px 16px 32px;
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

.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.pill-btn:hover {
  background-color: var(--bg-surface-2);
}

.lang-select {
  appearance: none;
  padding: 6px 26px 6px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  outline: none;
  background-image: linear-gradient(45deg, transparent 50%, var(--text-secondary) 50%), linear-gradient(135deg, var(--text-secondary) 50%, transparent 50%);
  background-position: calc(100% - 14px) 52%, calc(100% - 9px) 52%;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}

.auth-card {
  width: 100%;
  max-width: 440px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 32px 28px 26px;
  box-shadow: 0 22px 60px var(--shadow-ambient);
}

.auth-brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  margin-bottom: 20px;
}

.auth-brand h1 {
  margin: 14px 0 6px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  word-break: break-word;
}

.auth-brand p {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.meta-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  margin-top: 12px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: 11.5px;
  font-weight: 600;
  background-color: var(--bg-surface-2);
  color: var(--text-secondary);
  max-width: 100%;
  overflow-wrap: anywhere;
}

.badge-info {
  background-color: var(--info-bg);
  color: var(--info);
}

.badge-success {
  background-color: var(--success-bg);
  color: var(--success);
}

.badge-warning {
  background-color: var(--warning-bg);
  color: var(--warning);
}

.badge-danger {
  background-color: var(--danger-bg);
  color: var(--danger);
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

.input {
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  outline: none;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.input:focus {
  border-color: var(--accent);
  background-color: var(--bg-card);
}

.input.mono {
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
}

.pw-strength {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  min-height: 16px;
}

.pw-strength-bar {
  flex: 1;
  display: flex;
  gap: 4px;
}

.pw-strength-seg {
  height: 4px;
  flex: 1;
  border-radius: 999px;
  background-color: var(--border);
  transition: background-color 160ms ease;
}

.pw-strength-seg.weak { background-color: var(--danger); }
.pw-strength-seg.medium { background-color: var(--warning); }
.pw-strength-seg.strong { background-color: var(--success); }

.pw-strength-label {
  font-size: 11px;
  font-weight: 600;
  min-width: 34px;
  text-align: right;
  color: var(--text-muted);
}

.pw-strength-label.weak { color: var(--danger); }
.pw-strength-label.medium { color: var(--warning); }
.pw-strength-label.strong { color: var(--success); }

.alert-box {
  border-radius: var(--radius-input);
  padding: 10px 12px;
  font-size: 12.5px;
  margin-bottom: 14px;
  background-color: var(--danger-bg);
  color: var(--danger);
  border: 1px solid rgba(220, 38, 38, 0.22);
  word-break: break-word;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  border-radius: var(--radius-pill);
  background-color: var(--accent);
  color: var(--accent-text);
  padding: 10px 18px;
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 140ms ease, transform 80ms ease;
}

.btn:hover:not(:disabled) {
  opacity: 0.92;
}

.btn:active:not(:disabled) {
  transform: scale(0.99);
}

.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-full {
  width: 100%;
  height: 42px;
}

.btn-secondary {
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  border: 1px solid var(--border);
}

.btn-sm {
  padding: 7px 14px;
  font-size: 12.5px;
}

.connect-box {
  margin-top: 18px;
  padding: 14px;
  border-radius: 16px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border);
}

.connect-box-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 8px;
}

.copy-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.copy-row .input {
  flex: 1;
  background-color: var(--bg-card);
  padding: 7px 10px;
}

.connect-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}

.auth-footer {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  color: var(--text-secondary);
  flex-wrap: wrap;
}

.auth-footer a {
  color: var(--text-primary);
  font-weight: 600;
  text-decoration: underline;
}

.subtle-link {
  display: block;
  text-align: center;
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.subtle-link:hover {
  color: var(--text-primary);
  text-decoration: underline;
}

.error-state {
  text-align: center;
  padding: 6px 0 4px;
}

.error-state p {
  color: var(--text-secondary);
  font-size: 13.5px;
  margin: 0 0 20px;
  line-height: 1.6;
}

.rok-living-logo {
  display: block;
}

@keyframes rok-breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.03); }
}

.rok-logo-breathe {
  transform-origin: 512px 512px;
  animation: rok-breathe 4.2s ease-in-out infinite;
}

@keyframes rok-orbit {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.rok-logo-orbit {
  transform-origin: 512px 512px;
  animation: rok-orbit 18s linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .rok-logo-breathe,
  .rok-logo-orbit {
    animation: none;
  }
}
`;
