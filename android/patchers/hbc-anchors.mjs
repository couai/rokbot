import * as deps from './hbc-bundle.mjs';

const { readAllStrings, stringEntry } = deps;
// Semantic anchor rules for the in-place HBC patches, resolved against the
// offline bundle index (hbc-bundle-index.mjs) or a live analysis.
//
// A rule names the function a patch lands in and the things that must be true
// of it, e.g.
//
//   { id: 'settings-sheet', fn: 'SettingsSheet', unique: true,
//     sizes: { 4376: '≈1.26.0', 4364: 'current' },
//     keys: [['label', 'value', 'onPress']],
//     stringWindow: { host: 'grokbot://mcp/oauth/callback', text: 'rokbot', limit: 1 << 23 } }
//
// `sizes` maps each accepted bytecode size to the version label used in
// messages; `keys` are object-literal shapes the body must build; `calls` are
// property names the body must read; `anchor` scopes a rule to functions created
// inside another one (SettingsSheet's own onPress, which reads `read`).
//
// and checkAnchors() reports, per rule, where the function is in this bundle
// (index, offset, size) and, when the expectation fails, WHY: which size moved
// (expected 4376, found 4364, offset 0x1d89f15 -> 0x2088641), which anchor
// string or literal is gone. Nothing here rewrites bytecode: the patchers stay
// fail-closed and use these reports only to explain a skip.
//
// The signature matching is the "function name + fixed bytecode size" pair the
// patchers already rely on (hermes-settings.mjs findUniqueFunction), made
// explicit and extended with the sites the patch then verifies by hand.

export const RULES_FORMAT = 'rokbot-hbc-anchor-rules/v1';

export const hex = n => (n === null || n === undefined ? null : `0x${Number(n).toString(16)}`);

// Version labels for the sizes the patchers profile. They are only used in
// messages; matching is by size, so an unlisted version still gets diagnosed.
export const SIZE_LABELS = { 4376: '1.26.0', 4364: '1.27.0', 4303: '1.31.0', 1840: '1.26.0', 1844: '1.27.0', 1856: '1.31.0' };

const bySize = (...pairs) => Object.fromEntries(pairs.map(([version, size]) => [String(size), version]));

/**
 * The anchors the shipped byte patches depend on (hermes-settings.mjs:
 * SETTINGS_PROFILES, BELL_PROFILES and listSortEdits). `keys` are object
 * literal shapes that must be constructed inside the function.
 */
export const PATCH_ANCHOR_RULES = [
  {
    id: 'settings-sheet', fn: 'SettingsSheet', unique: true,
    sizes: bySize(['≈1.26.0', 4376], ['1.27.0', 4364], ['current', 4303]),
    about: 'Settings sheet renderer: link group, feedback group and sheet child #12 are edited here',
    keys: [['label', 'value', 'onPress'], ['label', 'detail', 'onPress']],
    // applySettingsRebrand() rewrites AboutBlock's title and then repoints the
    // '6YgCQb' string at the "rokbot" bytes inside the OAuth callback URL; it is
    // skipped when the callback string starts at or past 2^23.
    stringWindow: { host: 'grokbot://mcp/oauth/callback', text: 'rokbot', limit: 1 << 23 },
  },
  {
    id: 'about-block', fn: 'AboutBlock', unique: true,
    sizes: bySize(['≈1.26.0', 1840], ['1.27.0', 1844], ['current', 1856]),
    about: 'About sheet: title literal children and the OTA note branch are rewritten',
    keys: [['size', 'weight', 'color', 'children'], ['id', 'values']],
  },
  {
    id: 'feedback-onPress', fn: 'onPress', sizes: bySize(['≈1.26.0', 25], ['current', 25]),
    about: 'The /settings/feedback tap handler SettingsSheet creates; applyConnectionEntry turns it into a no-op',
    // The 1.27-era body no longer reads the id, so on current builds it is found
    // only through SettingsSheet's CreateClosure sites (not its site manager).
    anchor: { in: 'SettingsSheet', read: ['/settings/feedback', '/settings/debug'] },
  },
  {
    id: 'recency-of', fn: 'recencyOf', sizes: bySize(['≈1.26.0', 174], ['current', 174]), unique: true,
    about: 'List sort: last-message vs official recency',
    calls: ['localActivityAt', 'lastActivityAt'],
  },
  {
    id: 'list-normalize', fn: 'normalize', sizes: bySize(['≈1.26.0', 451], ['current', 451]), unique: true,
    about: 'List sort: SidebarSectionsView.normalize builds {id, name, agentIds}',
    keys: [['id', 'name', 'agentIds']], sitesEnabled: true,
  },
  {
    id: 'list-resolve', fn: 'resolve', sizes: bySize(['≈1.26.0', 199], ['current', 205]), unique: true,
    about: 'List sort: SidebarSectionsView.resolve orders the sections',
    calls: ['map'], sitesEnabled: true,
  },
  {
    id: 'list-feedback-sheet', fn: 'FeedbackSheet', sizes: bySize(['≈1.26.0', 2698], ['1.27.0', 2706], ['current', 2948]), unique: true,
    about: 'List sort: group title sheet (cache-size header edit)',
  },
  {
    id: 'list-toggle-collapsed', fn: 'toggleSectionCollapsed', sizes: bySize(['≈1.26.0', 126], ['current', 130]), unique: true,
    about: 'List sort: folding a group',
    calls: ['sections'],
  },
  {
    id: 'bell-search-button', fn: 'SearchButton', sizes: bySize(['≈1.26.0', 263], ['current', 267]), unique: true,
    about: 'Header row: the arrangement bell is built into this body',
    calls: ['useLingui', 'jsx'],
  },
  {
    id: 'bell-home-screen', fn: 'HomeScreen', altFn: 'HomeScreenContent', sizes: bySize(['≈1.26.0', 11585], ['1.27.0', 12357], ['current', 14645]), unique: true,
    about: 'Bot list screen: the bell is inserted into its header',
    calls: ['SearchButton'],
  },
];

/** Normalises a rule from JSON (keys as objects) or code (arrays). */
export function normalizeRule(rule) {
  const keys = (rule.keys || []).map(k => (Array.isArray(k) ? k : Array.isArray(k.keys) ? k.keys : [k]));
  const sizes = rule.sizes ? { ...rule.sizes } : rule.size !== undefined && rule.size !== null ? { [String(rule.size)]: rule.version || 'default' } : {};
  return {
    id: String(rule.id || rule.fn),
    fn: String(rule.fn),
    altFn: rule.altFn ? String(rule.altFn) : null,
    unique: rule.unique !== false,
    about: rule.about || '',
    sizes,
    calls: rule.calls || null,
    strings: rule.strings || null,
    keys: keys.length ? keys : null,
    globals: rule.globals || null,
    stringWindow: rule.stringWindow || null,
    anchor: rule.anchor || null,
    sitesEnabled: Boolean(rule.sitesEnabled),
  };
}

/** Candidate records for rule.fn: [{ fn, size, offset, name }] (tier A = small header). */
function candidatesFor(rule, index) {
  const ids = [...(index.names.get(rule.fn) || []), ...(rule.altFn ? (index.names.get(rule.altFn) || []) : [])];
  const byIndex = new Map(index.functions.map(f => [f.index, f]));
  return ids.map(i => byIndex.get(i)).filter(Boolean);
}

const sizeList = rule => Object.keys(rule.sizes).map(Number);

/**
 * Resolves one rule against an index (see buildIndexView in hbc-bundle-index.mjs
 * for the shape; analyzeIndexView() in this file derives it from analyzeBundle).
 * Returns a plain object suitable for anchors.json:
 *   { id, fn, status: 'resolved' | 'size-mismatch' | 'missing' | 'ambiguous',
 *     index, offset, size, expectedSize, matchedSize, version, pc: {...}, diff }
 */
export function checkRule(rawRule, index) {
  const rule = normalizeRule(rawRule);
  const expected = sizeList(rule);
  const describe = f => ({ index: f.index, offset: f.offset, size: f.size, offsetHex: hex(f.offset) });
  const out = {
    id: rule.id, fn: rule.fn, unique: rule.unique, about: rule.about,
    expectedSize: expected, status: 'missing', index: null, offset: null, size: null,
    matchedSize: null, version: null, pc: null, candidates: [],
  };
  const resolve = (f, how) => {
    out.status = 'resolved';
    out.matchedBy = how;
    Object.assign(out, { index: f.index, offset: f.offset, size: f.size, matchedSize: f.size, version: how === 'size' ? (rule.sizes[String(f.size)] || null) : null });
    out.pc = matchSites(rule, f, index);
    out.missing = out.pc.missing;
    // A size match pins the function; sites ADDED to a rule are only reported.
    // sitesEnabled rules are what the patch itself verifies, so a miss fails.
    if (rule.sitesEnabled && out.pc.missing.length) out.status = 'sites-missing';
    return out;
  };

  // 1) "function name + fixed bytecode size", the patcher's own signature.
  const named = candidatesFor(rule, index);
  const bySize = named.filter(f => expected.includes(f.size));
  // An anchored rule is only about functions in its scope, so a plain size hit
  // outside the scope must not settle it (e.g. ten unrelated 25-byte onPresses).
  const scope = rule.anchor && rule.anchor.in ? scopeFunctions(rule, index) : null;
  if (expected.length) {
    if (bySize.length === 1 || (bySize.length > 1 && !rule.unique)) {
      if (!scope || scope.has(bySize[0].index)) return resolve(bySize[0], 'size');
    }
    if (bySize.length > 1 && !scope) { out.status = 'ambiguous'; out.candidates = bySize.map(describe); return out; }
  } else if (named.length === 1) {
    return resolve(named[0], 'name');
  }

  // 2) Scope fallback: the function the patch really means may be created inside
  // another one (SettingsSheet's /settings/feedback onPress), which is what
  // `anchor: { in: 'SettingsSheet', read: '/settings/feedback' }` describes.
  if (scope) {
    const read = rule.anchor.read || null;
    // Members are the functions created inside the scope (the scope's own body
    // is the 'in' function, already tried above). When `read` is an array of
    // candidate routes, try them in order and take the first route with hits.
    const scoped = [...scope].map(i => index.functions[i]).filter(Boolean).filter(f => (named.length ? named.includes(f) : true))
      .filter(f => !expected.length || expected.includes(f.size));
    const readCandidates = Array.isArray(read) ? read : [read];
    let hits = [];
    for (const candidate of readCandidates) {
      hits = scoped.filter(f => !candidate || (index.sitesByFn.get(f.index) || []).some(s => (s.kind === 'string' || s.kind === 'id') && s.key === candidate));
      if (hits.length > 0) break;
    }
    if (hits.length === 1) return resolve(hits[0], 'anchor');
    if (hits.length > 1) { out.status = 'ambiguous'; out.candidates = hits.map(describe); return out; }
  }

  if (expected.length) {
    // Nothing matched: report the near misses with their offsets.
    out.status = 'size-mismatch';
    out.diagnostics = named.map(f => {
      const nearest = expected.reduce((best, e) => (Math.abs(f.size - e) < Math.abs(f.size - best) ? e : best), expected[0]);
      const version = rule.sizes[String(nearest)] || null;
      return {
        index: f.index, offset: f.offset, offsetHex: hex(f.offset), actualSize: f.size, expectedSize: nearest,
        delta: f.size - nearest, version,
        message: `${rule.fn} ${version ? `(${version}) ` : ''}expected ${nearest} bytes, found ${f.size} (${f.size - nearest >= 0 ? '+' : ''}${f.size - nearest}) at ${hex(f.offset)}`,
      };
    });
    if (!named.length) out.diagnostics = [`${rule.fn} has no function with this name`];
    return out;
  }
  // 3) No pinned size: resolve by sites alone; unique only when one candidate has them.
  const scored = named.map(f => ({ f, pc: matchSites(rule, f, index) })).filter(x => x.pc.matched.length > 0);
  if (scored.length && (!rule.unique || scored.length === 1)) {
    const { f } = scored[0];
    const r = resolve(f, 'sites');
    if (scored.length > 1) { r.status = 'ambiguous'; r.candidates = scored.map(x => describe(x.f)); }
    return r;
  }
  if (!named.length) out.diagnostics = [`${rule.fn} has no function with this name`];
  else out.status = scored.length > 1 ? 'ambiguous' : 'sites-missing';
  if (out.status !== 'ambiguous') out.missing = scored.length ? [] : siteKeys(rule);
  if (scored.length) out.candidates = scored.map(x => describe(x.f));
  return out;
}

/**
 * Indices of the functions a rule's `anchor: { in: <name> }` scope allows: those
 * created inside the named function (its closures, transitively) and the named
 * function itself.
 */
export function scopeFunctions(rule, index) {
  const ids = index.names.get(rule.anchor.in) || [];
  const allowed = new Set(ids);
  if (index.nestedIn) {
    for (const id of ids) for (let i = 0; i < index.functions.length; i++) if (index.nestedIn(i, id)) allowed.add(i);
  }
  return allowed;
}

/** Which of the rule's sites are present in function `f` (by pc). */
function matchSites(rule, f, index) {
  const matched = [];
  const missing = [];
  const sites = index.sitesByFn.get(f.index) || [];
  const has = pred => sites.filter(pred).map(s => hex(s.pc));
  for (const c of rule.calls || []) {
    const pcs = has(s => s.kind === 'id' && s.key === c);
    if (pcs.length) matched.push({ site: `call:${c}`, pcs }); else missing.push(`call:${c}`);
  }
  for (const s of rule.strings || []) {
    const pcs = has(x => x.kind === 'string' && x.key === s);
    if (pcs.length) matched.push({ site: `string:${s}`, pcs }); else missing.push(`string:${s}`);
  }
  for (const k of rule.keys || []) {
    const pcs = has(x => x.kind === 'literal' && (x.key === k.join(',') || x.key === `#keys:${k.join(',')}`));
    if (pcs.length) matched.push({ site: `keys:${k.join(',')}`, pcs }); else missing.push(`keys:${k.join(',')}`);
  }
  for (const g of rule.globals || []) {
    const pcs = has(x => x.kind === 'global' && x.key === g);
    if (pcs.length) matched.push({ site: `global:${g}`, pcs }); else missing.push(`global:${g}`);
  }
  return { matched, missing };
}

/**
 * Checks a stringWindow site (see stringWindow in PATCH_ANCHOR_RULES) against
 * the bundle header/layout: whether the text still sits inside `host`, and where
 * `host` starts relative to `limit`. Needs the live header/layout (strings can
 * only be located through them); returns null when the index has no bundle info.
 */
export function checkStringWindow(win, { buffer, header, layout }) {
  if (!win || !buffer || !layout || !header) return null;
  const strings = readAllStrings(buffer, layout);
  const hostIds = strings.reduce((acc, s, id) => { if (s === win.host) acc.push(id); return acc; }, []);
  const out = { host: win.host, text: win.text, limit: win.limit, hostIds, status: 'missing', offset: null, textOffset: null };
  if (hostIds.length !== 1) { out.status = hostIds.length ? 'duplicate' : 'missing'; return out; }
  const e = stringEntry(buffer, layout, hostIds[0]);
  const at = e.offset + win.host.indexOf(win.text);
  out.offset = e.offset;
  out.textOffset = at;
  const inside = win.host.indexOf(win.text) >= 0 && e.offset + win.host.length <= header.stringStorageSize;
  if (!inside) out.status = 'text-missing';
  else if (at >= win.limit) out.status = 'out-of-range';
  else out.status = 'ok';
  return out;
}

/** A one-line human summary of one rule result. */
export function describeRule(r) {
  const where = r.index === null ? '' : ` #${r.index} @${hex(r.offset)} ${r.size} B`;
  const exp = r.expectedSize.length ? ` (expect ${r.expectedSize.join('/')})` : '';
  if (r.status === 'size-mismatch') {
    const diag = (r.diagnostics || []).slice(0, 4).map(d => (typeof d === 'string' ? d : d.message)).join('; ');
    return `${r.id}: size-mismatch${exp}: ${diag || 'no candidate'}`;
  }
  if (r.status === 'resolved') return `${r.id}: ok ${r.fn}${where}${r.version ? ` [${r.version}]` : ''}`;
  if (r.status === 'sites-missing') return `${r.id}: ${r.fn}${where} found but missing ${(r.missing || []).join(', ')}`;
  if (r.status === 'ambiguous') return `${r.id}: ${r.fn} matches ${r.candidates.length} candidates${exp}`;
  return `${r.id}: missing — ${(r.diagnostics || []).join('; ') || `${r.fn} not found`}`;
}

/**
 * An index view over analyzeBundle() output: same fields checkRule() reads
 * (names, functions, sitesByFn) without the JSON round trip.
 */
export function analyzeIndexView(analysis) {
  const names = new Map();
  for (const [name, ids] of analysis.byName) names.set(name, ids);
  const byName = names;
  const sitesByFn = new Map();
  for (const [key, list] of analysis.sites) {
    for (const s of list) {
      if (!sitesByFn.has(s.fn)) sitesByFn.set(s.fn, []);
      const kind = key.codePointAt(0) === 1 ? 'global' : s.kind;
      sitesByFn.get(s.fn).push({ kind, key, pc: s.pc });
    }
  }
  const functions = analysis.funcs.map(f => ({ index: f.index, name: f.name, offset: f.offset, size: f.size }));
  // "in: <function>" scoping (rule.anchor) resolves through the closure sites of
  // that function (CreateClosure <callee>) plus a stack filter (functions that
  // CreateClosure <child> -> child is defined inside the parent's body).
  const parentOf = new Map();
  const closuresOf = new Map();
  const emit = (parent, child) => {
    closuresOf.set(parent, [...(closuresOf.get(parent) || []), child]);
    if (!parentOf.has(child)) parentOf.set(child, []);
    parentOf.get(child).push(parent);
  };
  // analyzeBundle({closures: false}) drops closure sites from `sites`; recover
  // them from the bodies (CreateClosure <callee>) so "created inside X" works
  // for a plain analysis too.
  if (![...analysis.sites.keys()].some(k => k.startsWith('#closure:'))) {
    const { loadOpcodes, walkInstructions } = deps;
    const byId = loadOpcodes().byId;
    for (const fn of analysis.funcs) {
      if (!fn.size || !fn.decodes) continue;
      walkInstructions(analysis.buffer, fn.offset, fn.size, (pc, spec, operands) => {
        // CreateClosure reg,closure,env / CreateAsyncClosure reg,reg,closure,env: the
        // callee index sits right before the (last) environment slot.
        if (!/^Create(Async|Generator)?Closure(LongIndex)?$/.test(spec.name)) return;
        const callee = operands[operands.length - 1]; // closure id is the last operand
        if (Number.isInteger(callee) && callee >= 0 && callee < analysis.funcs.length) emit(fn.index, callee);
      });
    }
  }
  for (const [key, list] of analysis.sites) {
    if (!key.startsWith('#closure:')) continue;
    const child = Number(key.slice('#closure:'.length));
    for (const s of list) {
      closuresOf.set(s.fn, [...(closuresOf.get(s.fn) || []), child]);
      if (!parentOf.has(child)) parentOf.set(child, []);
      parentOf.get(child).push(s.fn);
    }
  }
  const nestedIn = (child, parent) => {
    if (child === parent) return false;
    const seen = new Set([child]);
    const queue = [...(parentOf.get(child) || [])];
    while (queue.length) {
      const p = queue.shift();
      if (p === parent) return true;
      if (seen.has(p)) continue;
      seen.add(p);
      queue.push(...(parentOf.get(p) || []));
    }
    return false;
  };
  return { format: RULES_FORMAT, names, byName, functions, sitesByFn, closuresOf, nestedIn };
}

/** Runs every rule; returns { rules: [...], summary }. */
export function checkAnchors(index, rules = PATCH_ANCHOR_RULES) {
  const results = rules.map(r => checkRule(r, index));
  const summary = { total: results.length, resolved: 0, sizeMismatch: 0, sitesMissing: 0, ambiguous: 0, missing: 0 };
  for (const r of results) {
    if (r.status === 'resolved') summary.resolved++;
    else if (r.status === 'size-mismatch') summary.sizeMismatch++;
    else if (r.status === 'sites-missing') summary.sitesMissing++;
    else if (r.status === 'ambiguous') summary.ambiguous++;
    else summary.missing++;
  }
  return { rules: results, summary };
}
