/** Bundles the pure-Node headless daemon and its worker threads to out/headless/ with zero Electron imports. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import license from 'rollup-plugin-license';
import { build } from 'vite';
import { appVersion, gitBuild } from '../appVersion.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPDATE_PUBLIC_KEY_FILE = path.resolve(ROOT, 'resources/update-public-key.pem');
const updatePublicKey = existsSync(UPDATE_PUBLIC_KEY_FILE) ? readFileSync(UPDATE_PUBLIC_KEY_FILE, 'utf8').trim() : '';
const version = appVersion(ROOT);
const gitSha = gitBuild(ROOT);
const devBuild = process.env.SPILLWAY_DEV_BUILD === '1';

const MODULE_PATH_SUFFIX = '?modulePath';

function headlessPlugins() {
  return [
    {
      name: 'forbid-electron',
      enforce: 'pre',
      resolveId(source) {
        if (source === 'electron' || source.startsWith('electron/')) {
          throw new Error(`Forbidden Electron import in headless bundle: ${source}`);
        }
        return null;
      },
    },
    {
      name: 'headless-module-path',
      enforce: 'pre',
      resolveId(source) {
        if (!source.endsWith(MODULE_PATH_SUFFIX)) return null;
        const target = source.slice(0, -MODULE_PATH_SUFFIX.length);
        const name = path.basename(target, path.extname(target));
        return `\0modulePath:${name}`;
      },
      load(id) {
        if (!id.startsWith('\0modulePath:')) return null;
        const name = id.slice('\0modulePath:'.length);
        return `import { fileURLToPath } from 'node:url';\nexport default fileURLToPath(new URL('./${name}.js', import.meta.url));\n`;
      },
    },
  ];
}

await build({
  root: ROOT,
  configFile: false,
  logLevel: 'warn',
  plugins: [
    ...headlessPlugins(),
    license({ thirdParty: { output: { file: path.join(ROOT, 'out', 'licenses', 'npm-headless.txt') } } }),
  ],
  resolve: {
    alias: { '@shared': path.resolve(ROOT, 'src/shared') },
    conditions: ['cujuju-source', 'node'],
  },
  ssr: {
    target: 'node',
    noExternal: true,
    external: ['better-sqlite3-multiple-ciphers'],
    resolve: { conditions: ['cujuju-source', 'node'] },
  },
  define: {
    __DEV_BUILD__: JSON.stringify(devBuild),
    __UPDATE_PUBLIC_KEY__: JSON.stringify(devBuild ? '' : updatePublicKey),
    __APP_VERSION__: JSON.stringify(version),
    __APP_BUILD__: JSON.stringify(gitSha),
  },
  build: {
    outDir: path.resolve(ROOT, 'out/headless'),
    emptyOutDir: true,
    target: 'node24',
    ssr: true,
    rollupOptions: {
      input: {
        index: path.resolve(ROOT, 'src/main/headless.ts'),
        activityWorker: path.resolve(ROOT, 'src/main/activityWorker.ts'),
        activityReadWorker: path.resolve(ROOT, 'src/main/activityReadWorker.ts'),
        conversationNamesWorker: path.resolve(ROOT, 'src/main/conversationNamesWorker.ts'),
        activityRepriceWorker: path.resolve(ROOT, 'src/main/activityRepriceWorker.ts'),
      },
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: '[name]-[hash].js',
      },
    },
  },
});
