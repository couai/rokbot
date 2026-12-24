import { useUiStore } from '@/stores/ui-store';

export const COMPOSER_FOCUS_EVENT = 'rokbot:focus-composer';

export function isDesktopFocusEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  if (Boolean((window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop)) {
    return true;
  }
  if (window.innerWidth < 600) return false;
  if (typeof window.matchMedia === 'function') {
    const coarse = Boolean(window.matchMedia('(pointer: coarse)')?.matches);
    const fine = Boolean(window.matchMedia('(pointer: fine)')?.matches);
    if (coarse && !fine) return false;
  }
  return true;
}

export function focusInputElement(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  opts?: { moveCaretToEnd?: boolean; select?: boolean },
): void {
  if (!el || el.disabled) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  if (opts?.select) {
    try {
      el.select();
    } catch {
      // ignore unsupported input types
    }
    return;
  }
  if (opts?.moveCaretToEnd) {
    try {
      const len = el.value.length;
      el.setSelectionRange(len, len);
    } catch {
      // ignore unsupported input types (e.g. email/number)
    }
  }
}

export function hasBlockingModalOpen(): boolean {
  if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) {
    return true;
  }
  const s = useUiStore.getState();
  return Boolean(
    s.newBotOpen ||
      s.newGroupOpen ||
      s.settingsOpen ||
      s.searchOpen ||
      s.connectorsOpen ||
      s.shortcutsOpen ||
      s.traysOpen ||
      s.tasksHubOpen ||
      s.templatesOpen ||
      s.accountSwitcherOpen ||
      s.onboardingOpen ||
      s.changelogOpen ||
      s.lightbox ||
      s.computerModal ||
      s.voiceCallAgentId,
  );
}

export function requestComposerFocus(): void {
  if (!isDesktopFocusEnvironment()) return;
  window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT));
}
