import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import license from 'rollup-plugin-license';
import solid from 'vite-plugin-solid';
import { appVersion, gitBuild } from './appVersion.ts';
import {
  devLaunchMainPlugin,
  devLaunchPreloadPlugin,
  devLaunchRendererPlugin,
  listenForDevSplashWindow,
} from './src/main/devLaunchVite.ts';

/** Created by `node scripts/release.mts keygen`; without it the build cannot verify, so it never updates. */
const UPDATE_PUBLIC_KEY_FILE = resolve('resources/update-public-key.pem');
const updatePublicKey = existsSync(UPDATE_PUBLIC_KEY_FILE) ? readFileSync(UPDATE_PUBLIC_KEY_FILE, 'utf8').trim() : '';
/** Read once when the build or dev server starts. */
const version = appVersion(import.meta.dirname);
const build = gitBuild(import.meta.dirname);
/** The @cujuju/solidjs-* packages are linked from a sibling checkout (package.json `link:`). */
const TOOLKIT_DIR = resolve('../solidjs-toolkit');
/** Licenses whose notice file covers redistribution; anything else, or a package with no license, fails the build. */
const SHIPPABLE_LICENSES = '(MIT OR ISC OR 0BSD OR BSD-2-Clause OR BSD-3-Clause OR Apache-2.0)';

/** Writes the license text of every npm package bundled into `bundle` to out/licenses/, which electron-builder.ts ships. */
const bundledLicenses = (bundle: 'main' | 'preload' | 'renderer') =>
  license({
    thirdParty: {
      allow: { test: SHIPPABLE_LICENSES, failOnUnlicensed: true, failOnViolation: true },
      output: { file: resolve(`out/licenses/npm-${bundle}.txt`) },
    },
  });

// The dev build (src/shared/app.ts): `pnpm dev`, and the build `pnpm data:merge` runs for it.
export default defineConfig(({ command }) => {
  const isServe = command === 'serve';
  if (isServe) listenForDevSplashWindow();
  const devBuild = isServe || process.env.SPILLWAY_DEV_BUILD === '1';
  const devDefine = { __DEV_BUILD__: JSON.stringify(devBuild) };
  return {
    main: {
      // Bundled: a linked package isn't in the packaged app's node_modules.
      plugins: [externalizeDepsPlugin({ exclude: ['@cujuju/electron-updates', '@cujuju/electron-notices'] }), bundledLicenses('main'), ...(isServe ? [devLaunchMainPlugin()] : [])],
      resolve: { alias: { '@shared': resolve('src/shared') } },
      define: {
        ...devDefine,
        // No key, no updates: the production feed would install production, not update the dev build.
        __UPDATE_PUBLIC_KEY__: JSON.stringify(devBuild ? '' : updatePublicKey),
        __APP_VERSION__: JSON.stringify(version),
        __APP_BUILD__: JSON.stringify(build),
      },
    },
    preload: {
      plugins: [externalizeDepsPlugin({ exclude: ['@cujuju/electron-notices'] }), bundledLicenses('preload'), ...(isServe ? [devLaunchPreloadPlugin()] : [])],
      resolve: { alias: { '@shared': resolve('src/shared') } },
      define: devDefine,
      build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
    },
    renderer: {
      plugins: [solid(), bundledLicenses('renderer'), ...(isServe ? [devLaunchRendererPlugin()] : [])],
      define: devDefine,
      resolve: {
        alias: [
          { find: '@shared', replacement: resolve('src/shared') },
          { find: '@', replacement: resolve('src/renderer/src') },
          // lucide-solid's "solid" export ships raw JSX excluded from optimizeDeps; use its precompiled Solid ESM instead.
          { find: /^lucide-solid\/icons\/(.+)$/, replacement: `${resolve('node_modules/lucide-solid/dist/esm/icons')}/$1.mjs` },
        ],
        // Linked toolkit packages' peers resolve from here, not the toolkit's install.
        // One Solid runtime, or their signals never update ours; one hooks copy for shared drag state.
        dedupe: ['solid-js', '@cujuju/solidjs-hooks'],
      },
      // Bind IPv4 loopback explicitly so Vite never collides with IPv4-only apps via ::1/localhost split-brain.
      server: {
        host: '127.0.0.1',
        fs: { allow: ['.', TOOLKIT_DIR] },
        warmup: { clientFiles: ['./src/main.tsx', './src/notice/main.tsx'] },
      },
      // The app window and the notification overlay window.
      build: { rollupOptions: { input: { index: resolve('src/renderer/index.html'), notice: resolve('src/renderer/notice.html') } } },
    },
  };
});
