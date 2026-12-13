// host-main.cjs -> host-library.cjs. Every rule below is anchored on an AST node of the pinned
// original; no offset is ever adjusted by hand. Each edit carries its own check (`verify`), which
// reads the PRODUCED text at the edit's own offset (all other edits before it are same-length or
// whole-line removals, so line-relative offsets do not move). `check` re-derives every anchor from
// the produced AST.
import { topLevel, topLevelNames, textOf } from './ast.mjs';
import { insert, remove, replace } from './edits.mjs';
import { fixture } from './fixtures.mjs';
import { locateHostSymbols } from './locators.mjs';

const OPTIONAL_MODULES = new Set(['piscina', 'tree-sitter', 'tree-sitter-bash']);
const BRIDGE_NAMES = ['__sandEvalLib', '__libraryPath', '__libraryFs', '__sharedCanonicalOverlay'];

export function createHostLibraryRule({
  target = 'host-library.cjs',
  tailText = null,
  extraEdits = null,
  extraCheck = null,
} = {}) {
  return {
    source: 'host-main.cjs',
    target,
    provenance: 'host-library-provenance.json',

    edits(s) {
      const edits = [];
      const add = (edit, verify) => { edit.verify = verify; edits.push(edit); return edit; };

      const loc = locateHostSymbols(s);

      // 1. Six bundled requires of optional native modules -> __rokbotOptionalRequire.
      for (const req of loc.optionalRequires) {
        if (!OPTIONAL_MODULES.has(req.module)) {
          throw new Error(`${s.name}: unexpected optional require("${req.module}")`);
        }
        add(replace(req.calleeStart, req.calleeEnd, '__rokbotOptionalRequire', `optional-require:${req.module}`, { module: req.module }),
          (text, _edit, producedAt) => text.startsWith(`__rokbotOptionalRequire("${req.module}")`, producedAt));
      }

      // 2. No "use strict": it would make the whole library (and the appended tail) strict code.
      const isStrict = node => node.type === 'ExpressionStatement' && node.expression?.type === 'StringLiteral' && node.expression.value === 'use strict';
      const strict = topLevel(s).filter(isStrict);
      if (strict.length !== 1) throw new Error(`${s.name}: expected one "use strict" statement, found ${strict.length}`);
      const strictEnd = s.text[strict[0].end] === '\n' ? strict[0].end + 1 : strict[0].end;
      add(remove(strict[0].start, strictEnd, 'drop-use-strict'), text => !/^["']use strict["'];?$/m.test(text));

      // 3. runHostMain and the trailing bootSandHost(runHostMain).catch(...) call: a library must not boot.
      const runHostStmt = loc.runHostMain.node;
      const runHostEnd = s.text[runHostStmt.end] === '\n' ? runHostStmt.end + 1 : runHostStmt.end;
      const runHostName = loc.runHostMain.name;
      const bootName = loc.bootSandHost.name;
      add(remove(runHostStmt.start, runHostEnd, 'drop-runHostMain'),
        text => !new RegExp(`\\bfunction\\s+${runHostName}\\(`).test(text));
      const last = loc.lastStatement;
      const dropLastEnd = s.text[last.end] === '\n' ? last.end + 1 : last.end;
      add(remove(last.start, dropLastEnd, 'drop-boot-call'),
        text => !text.includes(`${bootName}(${runHostName})`));

      // 4. Any trailing license comments after the last statement.
      const trailers = s.ast.comments.filter(comment => comment.start >= last.end);
      for (const comment of trailers) {
        const dropEnd = s.text[comment.end] === '\n' ? comment.end + 1 : comment.end;
        add(remove(comment.start, dropEnd, 'drop-license-trailer'), text => !text.includes(textOf(s, comment).slice(0, 40)));
      }

      // 5. Neutralise any `/* @__PURE__ */` annotations if present (esbuild minified bundles may have 0).
      const pure = s.ast.comments.filter(comment => comment.type === 'CommentBlock' && textOf(s, comment) === '/* @__PURE__ */');
      for (const comment of pure) {
        const at = comment.start + 3;
        add(replace(at, at + 8, 'rokbot00', 'neutralize-pure', { at }), (text, _edit, producedAt) => text.slice(producedAt, producedAt + 8) === 'rokbot00');
      }

      // 5b. Make top-level `const __import_meta_url=` mutable (`let`) so worker-pool recovery can rebind it.
      const importMetaDecl = topLevel(s).find(
        node => node.type === 'VariableDeclaration' && node.kind === 'const'
          && node.declarations.some(d => d.id?.name === '__import_meta_url'),
      );
      if (!importMetaDecl) throw new Error(`${s.name}: missing top-level const __import_meta_url`);
      add(replace(importMetaDecl.start, importMetaDecl.start + 5, 'let', 'mutable-import-meta-url'),
        (text, _edit, producedAt) => text.startsWith('let __import_meta_url', producedAt));

      // 6. The optional helper and the dependency bridge go first, before the preamble's own requires.
      add(insert(0, fixture('host-main-library-optional-require.cjs'), 'insert-optional-require'),
        (text, _edit, producedAt) => text.startsWith(fixture('host-main-library-optional-require.cjs'), producedAt));
      const clashes = BRIDGE_NAMES.filter(name => topLevelNames(s).has(name));
      if (clashes.length) throw new Error(`${s.name}: the dependency bridge would shadow ${clashes.join(', ')}`);
      add(insert(0, fixture('host-library-dependency-bridge.cjs'), 'insert-dependency-bridge'),
        (text, _edit, producedAt) => text.startsWith(fixture('host-library-dependency-bridge.cjs'), producedAt));

      if (extraEdits) {
        for (const e of extraEdits(s, loc)) edits.push(e);
      }
      return { edits, pure: pure.length, requires: loc.optionalRequires.length };
    },

    /** The generated tail after the original's end: the boot module's exports and the recovery getters. */
    tail() {
      return tailText ?? fixture('host-library-tail.cjs');
    },

    /** Plan C on the produced AST. */
    check(targetAst) {
      const problems = [];
      let remainingOptional = [];
      try { remainingOptional = locateOptionalRequires(targetAst); } catch { remainingOptional = []; }
      if (remainingOptional.length > 0) {
        problems.push(`${remainingOptional.length} unpatched optional require() call(s) survived`);
      }
      if (topLevel(targetAst).some(node => node.type === 'ExpressionStatement' && node.expression?.type === 'StringLiteral' && node.expression.value === 'use strict')) problems.push('a "use strict" statement survived');
      if (targetAst.ast.comments.some(comment => textOf(targetAst, comment) === '/* @__PURE__ */')) problems.push('a @__PURE__ annotation survived');
      const names = topLevelNames(targetAst);
      for (const name of ['getSandEvalLib', 'getSharedCanonicalOverlay', '__rokbotOptionalRequire']) if (!names.has(name)) problems.push(`${name} is missing`);
      if (!/^module\.exports = \{/m.test(targetAst.text)) problems.push('the exports block is missing');
      if (extraCheck) extraCheck(targetAst, problems);
      if (problems.length) throw new Error(`${target} target: ${problems.join('; ')}`);
    },
  };
}

export const HOST_LIBRARY = createHostLibraryRule();
