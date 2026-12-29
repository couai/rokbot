import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';

function collectAdminUiSourceFiles(): Array<{ rel: string; content: string }> {
  const serverDir = path.resolve(import.meta.dirname, '../src/server');
  const results: Array<{ rel: string; content: string }> = [];
  for (const name of fs.readdirSync(serverDir)) {
    if (name.startsWith('admin-ui') && name.endsWith('.ts')) {
      results.push({ rel: name, content: fs.readFileSync(path.join(serverDir, name), 'utf8') });
    }
  }
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'styles') walk(full);
      } else if (entry.name.endsWith('.ts')) {
        results.push({ rel: path.relative(serverDir, full), content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(path.join(serverDir, 'admin-ui'));
  return results;
}

describe('Admin UI unified custom controls & mobile adaptation', () => {
  it('eliminates bare native form controls, dialogs, details, datalist, and native audio controls across all Admin UI pages', () => {
    const files = collectAdminUiSourceFiles();
    expect(files.length).toBeGreaterThan(15);
    const checkboxHelperFiles = new Set(['admin-ui/core/shared.ts', 'admin-ui/core/controls.ts']);

    for (const { rel, content } of files) {
      const lines = content.split('\n');
      for (const [idx, line] of lines.entries()) {
        const ln = idx + 1;
        const inputs = line.match(/<input\b[^>]*>/gi) ?? [];
        for (const tag of inputs) {
          const typeMatch = /type=["']?([a-z0-9_-]+)/i.exec(tag);
          const type = typeMatch ? typeMatch[1]!.toLowerCase() : 'text';
          if (type === 'hidden') continue;
          if (type === 'checkbox') {
            // Only the 3 component helpers inside admin-ui/core/{shared,controls}.ts may emit <input type="checkbox">
            expect(checkboxHelperFiles.has(rel), `${rel}:${ln} bare checkbox: ${tag}`).toBe(true);
          }
          expect(['radio', 'date', 'time', 'datetime-local', 'month', 'week', 'range', 'color']).not.toContain(type);
          expect(tag, `${rel}:${ln} uses native datalist`).not.toMatch(/\blist=/i);
        }

        const selects = line.match(/<select\b[^>]*>/gi) ?? [];
        for (const tag of selects) {
          expect(tag, `${rel}:${ln} select missing .select`).toMatch(/class=["'][^"']*\bselect\b/);
        }

        const textareas = line.match(/<textarea\b[^>]*>/gi) ?? [];
        for (const tag of textareas) {
          expect(tag, `${rel}:${ln} textarea missing .textarea`).toMatch(/class=["'][^"']*\btextarea\b/);
        }

        expect(line, `${rel}:${ln} native <details>/<datalist>`).not.toMatch(/<details\b|<datalist\b/i);
        expect(line, `${rel}:${ln} native <audio controls>`).not.toMatch(/<audio[^>]+controls\b/i);
        if (!line.includes('confirmModal')) {
          expect(line, `${rel}:${ln} native browser dialog`).not.toMatch(/\b(window\.)?(confirm|alert|prompt)\s*\(/);
        }
      }
    }

    for (const token of [
      '.rok-number',
      '.rok-number-btn',
      '.rok-switch-row',
      '.rok-check-card',
      '.rok-combo',
      '.rok-collapse-btn',
      '.rok-audio',
      '.grid-4',
      '.btn-primary',
      '.badge-ok',
      'enhanceCustomNumberInputs',
      'enhanceCustomComboboxes',
      'enhanceCustomAudioPlayers',
      'enhanceCustomControls',
      'bindCollapsibleToggles',
      'switchRowHtml',
    ]) {
      expect(ADMIN_HTML).toContain(token);
    }

    expect(ADMIN_HTML).not.toContain('window.confirm(');
    expect(ADMIN_HTML).not.toContain('<datalist');
    expect(ADMIN_HTML).not.toContain('<details');
  });

  it('enhances number steppers, comboboxes (desktop + mobile sheet), switch rows, and collapsibles cleanly', () => {
    type ListenerMap = Record<string, Array<(ev?: unknown) => void>>;

    class MockElement {
      tagName: string;
      id = '';
      _className = '';
      attributes: Record<string, string> = {};
      style: Record<string, string> = {};
      children: MockElement[] = [];
      parentNode: MockElement | null = null;
      _innerHTML = '';
      textContent = '';
      value = '';
      type = '';
      disabled = false;
      readOnly = false;
      focused = false;
      listeners: ListenerMap = {};
      onclick: ((ev?: unknown) => void) | null = null;
      onmousedown: ((ev?: unknown) => void) | null = null;
      ontouchstart: ((ev?: unknown) => void) | null = null;
      oninput: ((ev?: unknown) => void) | null = null;
      onchange: ((ev?: unknown) => void) | null = null;

      constructor(tagName: string) {
        this.tagName = tagName.toUpperCase();
      }

      get className(): string {
        return this._className;
      }
      set className(v: string) {
        this._className = v;
        this.attributes.class = v;
      }

      get classList() {
        return {
          add: (...cls: string[]) => {
            const set = new Set(this._className.split(/\s+/).filter(Boolean));
            for (const c of cls) set.add(c);
            this.className = Array.from(set).join(' ');
          },
          remove: (...cls: string[]) => {
            const drop = new Set(cls);
            this.className = this._className.split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
          },
          toggle: (c: string, force?: boolean) => {
            const has = this._className.split(/\s+/).includes(c);
            const next = force !== undefined ? force : !has;
            if (next) this.classList.add(c);
            else this.classList.remove(c);
            return next;
          },
          contains: (c: string) => this._className.split(/\s+/).includes(c),
        };
      }

      setAttribute(name: string, val: string) {
        this.attributes[name] = String(val);
        if (name === 'id') this.id = String(val);
        if (name === 'class') this._className = String(val);
        if (name === 'type') this.type = String(val);
      }

      getAttribute(name: string): string | null {
        if (name === 'id' && this.id) return this.id;
        if (name === 'class') return this._className || null;
        if (name === 'type' && this.type) return this.type;
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name]! : null;
      }

      appendChild(child: MockElement): MockElement {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      }

      insertBefore(child: MockElement, ref: MockElement): MockElement {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.children.indexOf(ref);
        child.parentNode = this;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      }

      removeChild(child: MockElement): MockElement {
        const idx = this.children.indexOf(child);
        if (idx !== -1) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }

      get isConnected(): boolean {
        let cur: MockElement | null = this;
        while (cur) {
          if (cur.tagName === 'BODY') return true;
          cur = cur.parentNode;
        }
        return false;
      }

      focus() {
        this.focused = true;
        mockDocRef.activeElement = this;
      }

      click() {
        this.onclick?.({ stopPropagation() {} });
      }

      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      }

      getBoundingClientRect() {
        return { left: 20, top: 100, right: 260, bottom: 136, width: 240, height: 36 };
      }

      insertAdjacentHTML(_pos: string, html: string) {
        this._innerHTML += html;
      }

      addEventListener(type: string, fn: (ev?: unknown) => void) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type]!.push(fn);
      }

      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        const arr = this.listeners[type];
        if (!arr) return;
        this.listeners[type] = arr.filter((f) => f !== fn);
      }

      dispatchEvent(ev: { type: string }) {
        if (ev.type === 'input' && typeof this.oninput === 'function') this.oninput(ev);
        if (ev.type === 'change' && typeof this.onchange === 'function') this.onchange(ev);
        for (const fn of this.listeners[ev.type] ?? []) fn(ev);
        return true;
      }

      set innerHTML(html: string) {
        this._innerHTML = html;
        this.children = [];
      }
      get innerHTML(): string {
        return this._innerHTML;
      }

      get options(): MockElement[] {
        return this.children.filter((c) => c.tagName === 'OPTION');
      }

      get selectedIndex(): number {
        const idx = this.options.findIndex((o) => o.value === this.value);
        return idx === -1 ? (this.options.length > 0 ? 0 : -1) : idx;
      }

      private matches(sel: string): boolean {
        if (sel === 'input[type="number"]') return this.tagName === 'INPUT' && this.type === 'number';
        if (sel === 'input[data-rok-combo]') return this.tagName === 'INPUT' && this.getAttribute('data-rok-combo') !== null;
        if (sel === 'select.select:not([data-rok-enhanced])') {
          return this.tagName === 'SELECT' && this.classList.contains('select') && !this.getAttribute('data-rok-enhanced');
        }
        if (sel === '[data-rok-collapse-toggle]') return this.getAttribute('data-rok-collapse-toggle') !== null;
        if (sel.startsWith('#')) return this.id === sel.slice(1);
        if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
        return false;
      }

      querySelectorAll(sel: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (el: MockElement) => {
          for (const ch of el.children) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }

      querySelector(sel: string): MockElement | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
    }

    const body = new MockElement('body');
    const root = new MockElement('div');
    body.appendChild(root);

    const docListeners: ListenerMap = {};
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let deferTimers = false;

    const mockWindow = {
      innerWidth: 375,
      innerHeight: 812,
      location: { hash: '' },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
    };

    const mockDocRef: { activeElement: MockElement | null } = { activeElement: null };
    const mockDocument = {
      body,
      documentElement: new MockElement('html'),
      get activeElement() {
        return mockDocRef.activeElement;
      },
      createElement: (tag: string) => new MockElement(tag),
      getElementById: (id: string) => body.querySelector(`#${id}`),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      querySelector: (sel: string) => body.querySelector(sel),
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type]!.push(fn);
      },
      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        const arr = docListeners[type];
        if (!arr) return;
        docListeners[type] = arr.filter((f) => f !== fn);
      },
    };

    const dispatchDoc = (type: string, ev: Record<string, unknown>) => {
      for (const fn of [...(docListeners[type] ?? [])]) fn(ev);
    };

    const EventCtor = class {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
      }
    };

    const context = vm.createContext({
      window: mockWindow,
      document: mockDocument,
      Event: EventCtor,
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout: (fn: () => void) => {
        if (deferTimers) {
          const id = nextTimerId++;
          timers.set(id, fn);
          return id;
        }
        fn();
        return nextTimerId++;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      Intl,
      Date,
      Promise,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      encodeURIComponent,
      isFinite,
    });

    vm.runInContext(ADMIN_UI_CORE_JS, context);
    context.state.lang = 'zh-CN';

    // 1. switchRowHtml & checkboxHtml helpers
    const rowHtml = context.switchRowHtml('memWriteGuard', true, 'Write Guard');
    expect(rowHtml).toContain('class="rok-switch-row"');
    expect(rowHtml).toContain('id="memWriteGuard"');
    expect(rowHtml).toContain('checked');

    const cardChkHtml = context.checkboxHtml('', false, 'TTS', 'data-sc="tts" disabled', { card: true });
    expect(cardChkHtml).toContain('rok-check-card');
    expect(cardChkHtml).toContain('is-disabled');

    // 2. enhanceCustomNumberInputs: step precision, min/max clamping, and event dispatch
    const numInp = new MockElement('input');
    numInp.setAttribute('type', 'number');
    numInp.setAttribute('min', '0.5');
    numInp.setAttribute('max', '1.0');
    numInp.setAttribute('step', '0.1');
    numInp.value = '0.9';
    root.appendChild(numInp);
    let changeCount = 0;
    numInp.addEventListener('change', () => { changeCount++; });

    context.enhanceCustomNumberInputs(root);
    const numWrap = root.querySelector('.rok-number');
    expect(numWrap).not.toBeNull();
    const btns = numWrap!.querySelectorAll('.rok-number-btn');
    expect(btns.length).toBe(2);
    const [decBtn, incBtn] = btns;

    // 0.9 + 0.1 -> 1 (clamped at max -> incBtn becomes disabled)
    incBtn!.onclick?.();
    expect(numInp.value).toBe('1');
    expect(incBtn!.disabled).toBe(true);
    expect(changeCount).toBe(1);

    // 1 - 0.1 -> 0.9 (clean precision, incBtn re-enabled)
    decBtn!.onclick?.();
    expect(numInp.value).toBe('0.9');
    expect(incBtn!.disabled).toBe(false);
    expect(changeCount).toBe(2);

    // 2b. step="any" price stepper preserves full decimal precision (0.125 -> 0.225 -> 0.125)
    const priceInp = new MockElement('input');
    priceInp.setAttribute('type', 'number');
    priceInp.setAttribute('min', '0');
    priceInp.setAttribute('step', 'any');
    priceInp.value = '0.125';
    root.appendChild(priceInp);
    context.enhanceCustomNumberInputs(root);
    const priceBtns = priceInp.parentNode!.querySelectorAll('.rok-number-btn');
    priceBtns[1]!.onclick?.();
    expect(priceInp.value).toBe('0.225');
    priceBtns[0]!.onclick?.();
    expect(priceInp.value).toBe('0.125');

    // Small scientific-notation decimal precision preserved
    priceInp.value = '0.0005';
    priceBtns[1]!.onclick?.();
    expect(priceInp.value).toBe('0.1005');
    priceBtns[0]!.onclick?.();
    expect(priceInp.value).toBe('0.0005');

    // 3. enhanceCustomComboboxes: mobile sheet (375px) opens & selects value
    const comboInp = new MockElement('input');
    comboInp.setAttribute('type', 'text');
    comboInp.setAttribute('data-rok-combo', '1');
    comboInp.setAttribute(
      'data-rok-combo-options',
      JSON.stringify([{ value: 'prov/decision-1', label: 'Decision 1' }]),
    );
    root.appendChild(comboInp);

    context.enhanceCustomComboboxes(root);
    const comboBtn = root.querySelector('.rok-combo-btn');
    expect(comboBtn).not.toBeNull();
    comboBtn!.onclick?.({ stopPropagation() {} });
    const mobileMenu = body.querySelector('.rok-select-menu');
    expect(mobileMenu).not.toBeNull();
    expect(mobileMenu!.classList.contains('is-mobile-sheet')).toBe(true);
    const optBtn = mobileMenu!.querySelector('.rok-select-option');
    expect(optBtn).not.toBeNull();
    optBtn!.onclick?.({ stopPropagation() {} });
    expect(comboInp.value).toBe('prov/decision-1');
    expect(body.querySelector('.rok-select-menu')).toBeNull();

    // 3b. Combobox 0ms listener timer is cancelled on close & ignores detached menu
    deferTimers = true;
    const prevMouseListeners = (docListeners.mousedown ?? []).length;
    const prevTouchListeners = (docListeners.touchstart ?? []).length;
    comboBtn!.onclick?.({ stopPropagation() {} });
    expect(body.querySelector('.rok-select-menu')).not.toBeNull();
    expect(timers.size).toBe(1);
    context.closeAllCustomSelects();
    expect(timers.size).toBe(0);
    expect((docListeners.mousedown ?? []).length).toBe(prevMouseListeners);
    expect((docListeners.touchstart ?? []).length).toBe(prevTouchListeners);

    // Also guard if menu becomes detached before timer fires manually
    comboBtn!.onclick?.({ stopPropagation() {} });
    const comboMenuToDetach = body.querySelector('.rok-select-menu')!;
    const backdropParent = comboMenuToDetach.parentNode!;
    backdropParent.parentNode!.removeChild(backdropParent);
    expect(comboMenuToDetach.isConnected).toBe(false);
    for (const fn of [...timers.values()]) fn();
    timers.clear();
    expect((docListeners.mousedown ?? []).length).toBe(prevMouseListeners);
    expect((docListeners.touchstart ?? []).length).toBe(prevTouchListeners);
    context.closeAllCustomSelects();
    deferTimers = false;

    // 3c. Custom select keyboard nav: Tab closes dropdown; Enter while focus is outside does NOT commit
    const sel = new MockElement('select');
    sel.className = 'select';
    const optA = new MockElement('option');
    optA.value = 'adaptive';
    optA.textContent = 'Adaptive';
    const optB = new MockElement('option');
    optB.value = 'single';
    optB.textContent = 'Single';
    sel.appendChild(optA);
    sel.appendChild(optB);
    sel.value = 'adaptive';
    root.appendChild(sel);
    let selChanges = 0;
    sel.addEventListener('change', () => { selChanges++; });
    context.enhanceCustomSelects(root);

    const selBtn = root.querySelector('.rok-select-btn')!;
    const outsideBtn = new MockElement('button');
    root.appendChild(outsideBtn);

    // Open, ArrowDown, then Tab -> closes without committing
    selBtn.focus();
    selBtn.onclick?.({ stopPropagation() {} });
    expect(body.querySelector('.rok-select-menu')).not.toBeNull();
    dispatchDoc('keydown', { key: 'ArrowDown', preventDefault() {} });
    dispatchDoc('keydown', { key: 'Tab', preventDefault() {} });
    expect(body.querySelector('.rok-select-menu')).toBeNull();
    outsideBtn.focus();
    dispatchDoc('keydown', { key: 'Enter', preventDefault() {} });
    expect(sel.value).toBe('adaptive');
    expect(selChanges).toBe(0);

    // Open, ArrowDown, move focus outside directly (without Tab/focusin), Enter -> must NOT commit
    selBtn.focus();
    selBtn.onclick?.({ stopPropagation() {} });
    dispatchDoc('keydown', { key: 'ArrowDown', preventDefault() {} });
    outsideBtn.focus();
    dispatchDoc('keydown', { key: 'Enter', preventDefault() {} });
    expect(sel.value).toBe('adaptive');
    expect(selChanges).toBe(0);
    context.closeAllCustomSelects();

    // Open, ArrowDown while focused on trigger, Enter -> commits cleanly
    selBtn.focus();
    selBtn.onclick?.({ stopPropagation() {} });
    dispatchDoc('keydown', { key: 'ArrowDown', preventDefault() {} });
    dispatchDoc('keydown', { key: 'Enter', preventDefault() {} });
    expect(sel.value).toBe('single');
    expect(selChanges).toBe(1);

    // 3d. Escape on open custom select/combobox calls preventDefault + stopPropagation so enclosing modal stays open
    let modalEscCalls = 0;
    const modalEscHandler = (ev?: unknown) => {
      const e = ev as { key?: string };
      if (e?.key === 'Escape' && !context.activeCustomSelectCleanup) {
        modalEscCalls++;
      }
    };
    const origDispatch = (type: string, ev: Record<string, unknown>) => {
      let stopped = false;
      const wrapped = {
        ...ev,
        stopPropagation() {
          stopped = true;
          if (typeof ev.stopPropagation === 'function') (ev.stopPropagation as () => void)();
        },
      };
      for (const fn of [...(docListeners[type] ?? [])]) {
        if (fn === modalEscHandler && stopped) continue;
        fn(wrapped);
      }
    };
    mockDocument.addEventListener('keydown', modalEscHandler);

    // Custom select Escape
    let selEscPrevented = false;
    let selEscStopped = false;
    selBtn.focus();
    selBtn.onclick?.({ stopPropagation() {} });
    expect(body.querySelector('.rok-select-menu')).not.toBeNull();
    origDispatch('keydown', {
      key: 'Escape',
      preventDefault() { selEscPrevented = true; },
      stopPropagation() { selEscStopped = true; },
    });
    expect(body.querySelector('.rok-select-menu')).toBeNull();
    expect(selEscPrevented).toBe(true);
    expect(selEscStopped).toBe(true);
    expect(modalEscCalls).toBe(0);
    expect(mockDocRef.activeElement).toBe(selBtn);

    // Custom combobox Escape
    let comboEscPrevented = false;
    let comboEscStopped = false;
    comboBtn!.focus();
    comboBtn!.onclick?.({ stopPropagation() {} });
    expect(body.querySelector('.rok-select-menu')).not.toBeNull();
    origDispatch('keydown', {
      key: 'Escape',
      preventDefault() { comboEscPrevented = true; },
      stopPropagation() { comboEscStopped = true; },
    });
    expect(body.querySelector('.rok-select-menu')).toBeNull();
    expect(comboEscPrevented).toBe(true);
    expect(comboEscStopped).toBe(true);
    expect(modalEscCalls).toBe(0);
    expect(mockDocRef.activeElement).toBe(comboBtn);

    mockDocument.removeEventListener('keydown', modalEscHandler);

    // 4. bindCollapsibleToggles toggles aria-expanded and .hidden
    const colBtn = new MockElement('button');
    colBtn.setAttribute('data-rok-collapse-toggle', 'colBody1');
    colBtn.setAttribute('aria-expanded', 'false');
    const colBody = new MockElement('div');
    colBody.id = 'colBody1';
    colBody.className = 'hidden';
    root.appendChild(colBtn);
    root.appendChild(colBody);

    context.bindCollapsibleToggles(root);
    colBtn.onclick?.({});
    expect(colBtn.getAttribute('aria-expanded')).toBe('true');
    expect(colBody.classList.contains('hidden')).toBe(false);
    colBtn.onclick?.({});
    expect(colBtn.getAttribute('aria-expanded')).toBe('false');
    expect(colBody.classList.contains('hidden')).toBe(true);
  });
});
