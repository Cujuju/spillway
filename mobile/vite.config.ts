import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** Phones download this bundle again on every UI change; the desktop looks ZIPs up for them. */
const noZipTable: Plugin = {
  name: 'no-zip-table',
  generateBundle(_options, bundle) {
    for (const file of Object.values(bundle)) {
      if (file.type === 'chunk' && file.moduleIds.some((id) => id.endsWith('/zcta.json'))) this.error('The phone UI bundles the ZIP table (zcta.json)');
    }
  },
};

export default defineConfig({
  root: path('./'),
  plugins: [solid(), noZipTable],
  resolve: {
    alias: [
      { find: '@shared', replacement: path('../src/shared/') },
      { find: '@', replacement: path('../src/renderer/src/') },
      { find: /^lucide-solid\/icons\/(.+)$/, replacement: `${path('../node_modules/lucide-solid/dist/esm/icons/')}$1.mjs` },
    ],
    conditions: ['cujuju-source', 'module', 'browser', 'development|production'],
    // The toolkit's peers, resolved from this app rather than the toolkit's own install.
    dedupe: ['solid-js', '@cujuju/solidjs-hooks'],
  },
  build: {
    target: 'safari26',
    copyPublicDir: false,
    license: { fileName: 'npm.LICENSE.md' },
    lib: { entry: path('./src/main.tsx'), name: 'Spillway', formats: ['iife'], fileName: () => 'app.js', cssFileName: 'app' },
  },
});
