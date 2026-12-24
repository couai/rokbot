import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubLight from 'shiki/themes/github-light.mjs';
import githubDark from 'shiki/themes/github-dark.mjs';
import langTypeScript from 'shiki/langs/typescript.mjs';
import langJavaScript from 'shiki/langs/javascript.mjs';
import langBash from 'shiki/langs/bash.mjs';
import langJson from 'shiki/langs/json.mjs';
import langPython from 'shiki/langs/python.mjs';
import langYaml from 'shiki/langs/yaml.mjs';

const DEMO_LANG_LOADERS = [
  langTypeScript,
  langJavaScript,
  langBash,
  langJson,
  langPython,
  langYaml,
];

const DEMO_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  py: 'python',
  jsonc: 'json',
};

let cachedPromise: Promise<HighlighterCore> | null = null;

export async function createHighlighter(_opts?: {
  themes?: string[];
  langs?: string[];
}): Promise<{
  getLoadedLanguages: () => string[];
  loadLanguage: (lang: string) => Promise<void>;
  codeToHtml: (code: string, options: { lang: string; theme: string }) => string;
}> {
  if (!cachedPromise) {
    cachedPromise = createHighlighterCore({
      themes: [githubLight, githubDark],
      langs: DEMO_LANG_LOADERS,
      engine: createJavaScriptRegexEngine(),
    });
  }
  const core = await cachedPromise;
  return {
    getLoadedLanguages: () => {
      const base = core.getLoadedLanguages();
      return Array.from(new Set([...base, ...Object.keys(DEMO_ALIASES)]));
    },
    loadLanguage: async () => undefined,
    codeToHtml: (code: string, options: { lang: string; theme: string }) => {
      const mapped = DEMO_ALIASES[options.lang] ?? options.lang;
      const loaded = core.getLoadedLanguages();
      const safeLang = loaded.includes(mapped) ? mapped : 'text';
      const safeTheme = options.theme === 'github-dark' ? 'github-dark' : 'github-light';
      return core.codeToHtml(code, { lang: safeLang, theme: safeTheme });
    },
  };
}
