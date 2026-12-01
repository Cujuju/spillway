import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  root: path('./'),
  plugins: [solid()],
  resolve: {
    alias: { '@shared': path('../src/shared/'), '@': path('../src/renderer/src/') },
    conditions: ['cujuju-source', 'module', 'browser', 'development|production'],
    dedupe: ['solid-js'],
  },
  build: {
    target: 'safari26',
    copyPublicDir: false,
    license: { fileName: 'npm.LICENSE.md' },
    lib: { entry: path('./src/main.tsx'), name: 'Spillway', formats: ['iife'], fileName: () => 'app.js', cssFileName: 'app' },
  },
});
