type UiNode = Record<string, unknown>;

// Compare roles across AXButton, ControlType.Button, and AT-SPI's "push button".
const CONTROL_ROLES = new Set([
  'calendar', 'cell', 'checkbox', 'colorwell', 'combobox', 'datefield', 'disclosuretriangle', 'edit',
  'entry', 'hyperlink', 'incrementor', 'input', 'link', 'listitem', 'menu', 'menubar', 'menubaritem',
  'menuitemcheckbox', 'menuitemradio', 'option', 'pagetab', 'passwordtext', 'radio', 'radiogroup',
  'row', 'scrollbar', 'searchbox', 'searchfield', 'slider', 'spinbox', 'spinner', 'splitter',
  'stepper', 'switch', 'tab', 'tabitem', 'tabgroup',
  'tablist', 'textarea', 'textbox', 'textfield', 'toggle', 'treeitem',
]);
const TEXT_ROLE = /^(?:statictext|label|text|heading|paragraph)$/;
const TEXT_FIELDS = ['title', 'label', 'name', 'value', 'text', 'description'] as const;

function boundedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  // Keep the ellipsis inside the limit and never cut a surrogate pair in half.
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end) + '…';
}

function isNode(value: unknown): value is UiNode {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Retain driver IDs, positions, actions and order. Bytes measure just the UTF-8
 * JSON node list, excluding screenshots, window metadata and the counters. */
export function compactUiTree<T extends { nodes: readonly UiNode[] }>(
  tree: T,
  opts: { maxTextLength?: number } = {},
) {
  const limit = Number.isFinite(opts.maxTextLength)
    ? Math.max(1, Math.min(4096, Math.floor(opts.maxTextLength!))) : 240;
  let rawNodeCount = 0;
  let prunedNodes = 0;
  function visit(nodes: readonly UiNode[]): UiNode[] {
    const kept: UiNode[] = [];
    for (const raw of nodes) {
      rawNodeCount++;
      const node = { ...raw };
      const role = String(node.role ?? '').toLowerCase().replace(/^(ax|controltype\.)|[\s_-]/g, '');
      const actionable = CONTROL_ROLES.has(role) || /(?:button|menuitem|textfield)$/.test(role) ||
        node.clickable === true || node.focusable === true || node.interactive === true || node.actionable === true ||
        node.editable === true || (Array.isArray(node.actions) && node.actions.length > 0) ||
        (typeof node.action === 'string' && !!node.action.trim());
      const texts = new Set<string>();
      for (const key of TEXT_FIELDS) {
        const value = node[key];
        if (typeof value !== 'string') continue;
        const text = boundedText(value.trim().replace(/\s+/g, ' '), limit);
        if (!text || texts.has(text)) delete node[key];
        else {
          texts.add(text);
          node[key] = text;
        }
      }
      const hasContent = texts.size > 0 || typeof node.value === 'number' || typeof node.value === 'boolean';
      const noArea = (typeof node.width === 'number' && node.width <= 0) ||
        (typeof node.height === 'number' && node.height <= 0);
      const children = Array.isArray(node.children) && node.children.every(isNode) ? visit(node.children) : undefined;
      if (!actionable && (!hasContent || (noArea && !TEXT_ROLE.test(role)))) {
        prunedNodes++;
        if (children) kept.push(...children);
        continue;
      }
      if (children) node.children = children;
      kept.push(node);
    }
    return kept;
  }

  const nodes = visit(tree.nodes);
  return {
    tree: { ...tree, nodes }, rawNodeCount, prunedNodes,
    rawNodeBytes: Buffer.byteLength(JSON.stringify(tree.nodes)),
    compactNodeBytes: Buffer.byteLength(JSON.stringify(nodes)),
  };
}

/** Direct UI tree or a nested observation. Leave opaque driver formats alone. */
export function compactUiTreePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const key = ['uiTree', 'ui_tree', 'ax_tree', 'accessibility_tree'].find((k) => k in payload);
  const source = key ? payload[key] : payload;
  const nodes = isNode(source) ? source.nodes : source;
  if (!Array.isArray(nodes) || !nodes.every(isNode)) return payload;
  if (nodes.length && !nodes.some((node) => typeof node.role === 'string')) return payload;
  try {
    const { tree, ...metrics } = compactUiTree({ nodes });
    if (!key) return { ...payload, nodes: tree.nodes, ...metrics };
    const nested = isNode(source) ? { ...source, nodes: tree.nodes } : tree.nodes;
    return { ...payload, [key]: nested, ...metrics };
  } catch {
    // Deep or non-serializable driver data must not strand a relay request.
    return payload;
  }
}
