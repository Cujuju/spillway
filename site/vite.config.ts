import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { renderContent } from './render.ts';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  root: path('./'),
  // Relative, so the site works from any folder or subpath.
  base: './',
  plugins: [renderContent()],
  resolve: { alias: { '@shared': path('../src/shared/') } },
  // Not out/: electron-builder packs that folder into the app.
  build: { outDir: path('../dist/site'), emptyOutDir: true },
});
