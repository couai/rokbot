import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string;
};
const DEMO_OUT_DIR = path.resolve(__dirname, '../../site/demo');
const DEMO_STATIC_DIR = path.resolve(__dirname, 'src/demo/static');

function rokbotDemoPlugin(): Plugin {
  return {
    name: 'rokbot-website-demo',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/lib/i18n.ts') || id.endsWith('\\src\\lib\\i18n.ts')) {
        // Keep only the 5 README/site languages in the live website demo (saves ~2.8 MB & 35 files)
        return code.replace(
          "import.meta.glob('./locales/*.json')",
          "import.meta.glob('./locales/{zh-TW,ja,ko}.json')",
        );
      }
      return null;
    },
    closeBundle() {
      const demoHtml = path.join(DEMO_OUT_DIR, 'demo.html');
      const indexHtml = path.join(DEMO_OUT_DIR, 'index.html');
      if (fs.existsSync(demoHtml)) {
        fs.renameSync(demoHtml, indexHtml);
      }

      for (const file of ['vnc-demo.html', 'plugin-agy-demo.html']) {
        const src = path.join(DEMO_STATIC_DIR, file);
        const dest = path.join(DEMO_OUT_DIR, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dest);
        }
      }

      // Drop legacy duplicate KaTeX .ttf/.woff fonts (modern browsers use .woff2)
      const assetsDir = path.join(DEMO_OUT_DIR, 'assets');
      if (fs.existsSync(assetsDir)) {
        for (const entry of fs.readdirSync(assetsDir)) {
          if (/^KaTeX_.*\.(ttf|woff)$/i.test(entry)) {
            fs.unlinkSync(path.join(assetsDir, entry));
          }
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __ROKBOT_WEB_VERSION__: JSON.stringify(webPkg.version ?? '0.1.22'),
  },
  plugins: [rokbotDemoPlugin(), react(), tailwindcss()],
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, 'src') },
      { find: /^shiki$/, replacement: path.resolve(__dirname, 'src/demo/shiki-demo.ts') },
    ],
  },
  build: {
    outDir: DEMO_OUT_DIR,
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, 'demo.html'),
      output: {
        manualChunks: {
          markdown: ['react-markdown', 'remark-gfm', 'remark-math', 'rehype-katex', 'katex'],
          shiki: ['shiki/core', 'shiki/engine/javascript'],
          virtuoso: ['react-virtuoso'],
        },
      },
    },
  },
});
