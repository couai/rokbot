// sand-eval-runner.cjs -> sand-eval-library.cjs (and release-reliability/sand-eval-library-reliable.cjs).
// Same AST-anchored discipline as host-library.mjs: every edit lives in original coordinates only.
import { topLevel, topLevelNames, textOf } from './ast.mjs';
import { insert, remove, replace } from './edits.mjs';
import { fixture } from './fixtures.mjs';
import { locateOptionalRequires, locateSandEvalSymbols } from './locators.mjs';

const OPTIONAL_MODULES = new Set(['piscina', 'tree-sitter', 'tree-sitter-bash']);

export function createSandEvalLibraryRule({
  target = 'sand-eval-library.cjs',
  tailText,
  exportedNames = null,
  extraEdits = null,
  extraCheck = null,
} = {}) {
  return {
    source: 'sand-eval-runner.cjs',
    target,

    edits(s) {
      const edits = [];
      const add = (edit, verify) => { edit.verify = verify; edits.push(edit); return edit; };

      const loc = locateSandEvalSymbols(s);

      // 1. Optional native module requires -> __rokbotOptionalRequire.
      for (const req of loc.optionalRequires) {
        if (!OPTIONAL_MODULES.has(req.module)) {
          throw new Error(`${s.name}: unexpected optional require("${req.module}")`);
        }
        add(replace(req.calleeStart, req.calleeEnd, '__rokbotOptionalRequire', `optional-require:${req.module}`, { module: req.module }),
          (text, _edit, producedAt) => text.startsWith(`__rokbotOptionalRequire("${req.module}")`, producedAt));
      }

      // 2. Drop "use strict"; so installRecovered* rebindings at script scope can reassign var/function declarations.
      const isStrict = node => node.type === 'ExpressionStatement' && node.expression?.type === 'StringLiteral' && node.expression.value === 'use strict';
      const strict = topLevel(s).filter(isStrict);
      if (strict.length !== 1) throw new Error(`${s.name}: expected one "use strict" statement, found ${strict.length}`);
      const strictEnd = s.text[strict[0].end] === '\n' ? strict[0].end + 1 : strict[0].end;
      add(remove(strict[0].start, strictEnd, 'drop-use-strict'), text => !/^["']use strict["'];?$/m.test(text));

      // 3. Drop the final main().catch(...) invocation (keep `async function ehS()`).
      const last = loc.lastStatement;
      const dropLastEnd = s.text[last.end] === '\n' ? last.end + 1 : last.end;
      const mainCallText = `${loc.mainFn.name}().catch(`;
      add(remove(last.start, dropLastEnd, 'drop-main-entry'), text => !text.includes(mainCallText));

      // 4. Drop trailing license comment after main().catch(...) if present.
      const trailers = s.ast.comments.filter(comment => comment.start >= last.end);
      for (const comment of trailers) {
        const dropEnd = s.text[comment.end] === '\n' ? comment.end + 1 : comment.end;
        add(remove(comment.start, dropEnd, 'drop-license-trailer'),
          text => !text.includes(textOf(s, comment).slice(0, 40)));
      }

      // 5. Prepend __rokbotOptionalRequire helper at offset 0.
      const optHelper = fixture('host-main-library-optional-require.cjs');
      add(insert(0, optHelper, 'insert-optional-require'),
        (text, _edit, producedAt) => text.startsWith(optHelper, producedAt));

      if (extraEdits) {
        for (const e of extraEdits(s, loc)) edits.push(e);
      }
      return { edits, pure: 0, requires: loc.optionalRequires.length };
    },

    tail() {
      return tailText;
    },

    check(targetAst) {
      const problems = [];
      let remainingOptional = [];
      try { remainingOptional = locateOptionalRequires(targetAst); } catch { remainingOptional = []; }
      if (remainingOptional.length > 0) {
        problems.push(`${remainingOptional.length} unpatched optional require() call(s) survived`);
      }
      if (topLevel(targetAst).some(node => node.type === 'ExpressionStatement' && node.expression?.type === 'StringLiteral' && node.expression.value === 'use strict')) {
        problems.push('a "use strict" statement survived');
      }
      const names = topLevelNames(targetAst);
      for (const name of ['setSharedCoreBindings', 'getTurnSettleRecoveryBindings', 'getComputerRunnerRecoveryBindings', '__rokbotOptionalRequire']) {
        if (!names.has(name)) problems.push(`${name} is missing`);
      }
      const tailSlice = targetAst.text.slice(targetAst.text.lastIndexOf('\nmodule.exports = {'));
      const exported = /^module\.exports = \{([^}]*)\};$/m.exec(tailSlice);
      if (!exported) problems.push('the exports block is missing');
      else {
        const list = exported[1].split(',').map(part => part.trim()).filter(Boolean);
        for (const name of list) if (!names.has(name)) problems.push(`exports ${name}, which the bundle does not bind`);
        const getterBlock = /Object\.defineProperties\(module\.exports,\s*\{([\s\S]*?)\n\}\);/m.exec(tailSlice);
        const getterNames = getterBlock
          ? [...getterBlock[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:\s*\{/gm)].map(m => m[1])
          : [];
        const allExported = new Set([...list, ...getterNames]);
        if (exportedNames) {
          for (const name of exportedNames) if (!allExported.has(name)) problems.push(`missing expected export ${name}`);
        }
      }
      if (extraCheck) extraCheck(targetAst, problems);
      if (problems.length) throw new Error(`${target}: ${problems.join('; ')}`);
    },
  };
}
