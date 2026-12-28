/**
 * Copy text to the clipboard across both secure contexts (HTTPS / localhost)
 * and plain HTTP origins (e.g. LAN / Tailscale IPs) where `navigator.clipboard`
 * is unavailable or rejects.
 *
 * Throws if neither the Async Clipboard API nor `document.execCommand('copy')`
 * succeeds so callers can surface explicit failure feedback.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  const isSecure = typeof window === 'undefined' ? true : window.isSecureContext !== false;
  if (isSecure && typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to legacy execCommand fallback
    }
  }

  if (typeof document !== 'undefined' && typeof document.execCommand === 'function' && document.body) {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    const savedRanges: Range[] = [];
    if (selection && selection.rangeCount > 0) {
      for (let i = 0; i < selection.rangeCount; i += 1) {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.setAttribute('aria-hidden', 'true');
    textarea.tabIndex = -1;
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.width = '1px';
    textarea.style.height = '1px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    textarea.style.fontSize = '16px';

    document.body.appendChild(textarea);
    let copied = false;
    try {
      textarea.focus({ preventScroll: true });
      textarea.select();
      textarea.setSelectionRange(0, textarea.value.length);
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      textarea.remove();
      if (selection) {
        try {
          selection.removeAllRanges();
          for (const range of savedRanges) {
            selection.addRange(range);
          }
        } catch {
          // ignore selection restoration errors
        }
      }
      if (activeEl && activeEl.isConnected && typeof activeEl.focus === 'function') {
        try {
          activeEl.focus({ preventScroll: true });
        } catch {
          // ignore focus restoration errors
        }
      }
    }

    if (copied) return;
  }

  throw new Error('Clipboard copy failed');
}
