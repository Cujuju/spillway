import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Arch, type Configuration } from 'electron-builder';
import { appVersion } from './appVersion.ts';
import { linuxAppImageName } from './scripts/releaseShared.mts';
import { appIdentity } from './src/shared/app.ts';

/** Installers are production only; the dev build runs from the repo (`pnpm dev`). */
const identity = appIdentity(false);

const config: Configuration = {
  appId: identity.id,
  productName: identity.name,
  // package.json carries no version; the packaged app, installer and update listings take appVersion.ts's.
  extraMetadata: { version: appVersion(import.meta.dirname) },
  directories: { output: 'dist', buildResources: 'resources' },
  // out/licenses ships beside the app as plain files (extraResources), not inside app.asar.
  files: ['out/**', '!out/licenses/**', 'package.json'],
  extraResources: [
    // Proxy binary for this platform and arch, built by `pnpm proxy:build`.
    // Folders match scripts/build-proxy.mjs and src/main/paths.ts.
    // Only the binary: backup copies left beside it during proxy swaps must not ship.
    { from: 'resources/bin/${platform}-${arch}', to: 'bin', filter: ['cli-proxy-api', 'cli-proxy-api.exe', 'spillway-tailcat', 'spillway-tailcat.exe'] },
    // Notification and macOS/Linux tray icon (.png); Windows window and tray icon (.ico). Main reads them from process.resourcesPath.
    { from: 'resources/icon.png', to: 'icon.png' },
    { from: 'resources/icon.ico', to: 'icon.ico' },
    // Self-contained boot splash assets; opened before the renderer bundle loads.
    { from: 'resources/splash', to: 'splash' },
    // License notices for Spillway and the third-party work it ships. The proxy's comes from its fork (scripts/build-proxy.mjs).
    { from: 'LICENSE', to: 'licenses/Spillway.txt' },
    { from: 'resources/bin/${platform}-${arch}/LICENSE', to: 'licenses/CLIProxyAPI.txt' },
    // The proxy's compiled-in Go modules (scripts/build-proxy.mjs) and the npm packages bundled into the app (electron.vite.config.ts).
    { from: 'resources/bin/${platform}-${arch}/licenses', to: 'licenses/CLIProxyAPI-dependencies' },
    { from: 'resources/bin/${platform}-${arch}/Tailcat.LICENSE.txt', to: 'licenses/Tailcat.LICENSE.txt' },
    { from: 'out/licenses', to: 'licenses', filter: ['npm-*.txt'] },
    { from: 'src/renderer/src/assets/providers/LICENSE', to: 'licenses/LobeHub-Icons.txt' },
  ],
  // electron-builder only warns on a missing extraResources source; nothing ships without its license notices.
  beforePack: (context) => {
    const target = `${context.electronPlatformName}-${Arch[context.arch]}`;
    execFileSync(process.execPath, [path.join(import.meta.dirname, 'scripts', 'build-mobile-transport.mjs'), target], { stdio: 'inherit' });
    const proxyDir = path.join(import.meta.dirname, 'resources', 'bin', target);
    const npmDir = path.join(import.meta.dirname, 'out', 'licenses');
    const required = [
      { file: path.join(proxyDir, 'LICENSE'), fix: 'pnpm proxy:build for this target' },
      { file: path.join(proxyDir, 'licenses'), fix: 'pnpm proxy:build for this target' },
      { file: path.join(import.meta.dirname, 'resources', 'splash', 'splash.html'), fix: 'restore resources/splash/' },
      ...['main', 'preload', 'renderer'].map((b) => ({ file: path.join(npmDir, `npm-${b}.txt`), fix: 'pnpm build' })),
      ...(context.electronPlatformName === 'darwin' ? [{ file: path.join(import.meta.dirname, 'resources', 'native', 'darwin', 'quit-reason.node'), fix: "pnpm build with Xcode's command-line tools" }] : []),
    ];
    for (const { file, fix } of required) if (!existsSync(file)) throw new Error(`${file} is missing. Run ${fix}.`);
  },
  // No publish feed: scripts/release.mts signs the update files and uploads them (src/shared/updateFeed.ts).
  win: {
    target: [{ target: 'nsis', arch: 'x64' }],
    icon: 'resources/icon.ico',
    // Beside Spillway.exe, where Start reads the large tile logo; scripts/dev-shortcut.ps1 points Spillway Dev at the same files.
    extraFiles: [
      { from: 'resources/Spillway.VisualElementsManifest.xml', to: 'Spillway.VisualElementsManifest.xml' },
      { from: 'resources/tiles', to: 'tiles' },
    ],
  },
  nsis: {
    // No spaces: GitHub renames spaced uploads, and the update manifest names the file as built.
    artifactName: '${productName}-Setup-${version}.${ext}',
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    runAfterFinish: true,
  },
  // macOS builds must run on a Mac (dmg and code signing need macOS tools).
  mac: {
    artifactName: '${productName}-${version}-${arch}-mac.${ext}',
    // DMG and ZIP files serve first installs; updates rebuild the unpacked app bundle.
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
    icon: 'resources/icon-1024.png',
    // Universal Dock Quit addon (scripts/build-native.mjs, src/main/quitReason.ts).
    extraResources: [{ from: 'resources/native/darwin', to: 'native', filter: ['quit-reason.node'] }],
    category: 'public.app-category.developer-tools',
    // macOS asks with this text when Spillway first uses the local network; NSBonjourServices matches mobile/transport/mdns.go.
    extendInfo: {
      NSLocalNetworkUsageDescription: 'Spillway connects to your iPhone and to other Spillways on your network.',
      NSBonjourServices: ['_spillway._tcp', '_spillway-web._tcp'],
    },
    darkModeSupport: true,
    // Sign nested code ad hoc first. Only the main process reads the login Keychain.
    identity: '-',
    hardenedRuntime: false,
  },
  afterSign: ({ electronPlatformName, appOutDir }) => {
    const keychain = process.env.SPILLWAY_MAC_KEYCHAIN;
    if (electronPlatformName !== 'darwin' || !keychain) return;
    const bundle = path.join(appOutDir, identity.name + '.app');
    // The release workflow verifies the pinned certificate after removing the signing key.
    execFileSync('/usr/bin/codesign', [
      '--force', '--sign', 'Cujuju Spillway', '--keychain', keychain,
      '--timestamp=none', '--preserve-metadata=entitlements', bundle,
    ], { stdio: 'inherit' });
  },
  dmg: { artifactName: '${productName}-${version}-${arch}.${ext}' },
  linux: {
    target: [{ target: 'AppImage', arch: 'x64' }],
    artifactName: linuxAppImageName('${version}'),
    icon: 'resources/icon-1024.png',
    category: 'Development',
    // The builder's default desktop entry passes --no-sandbox, disabling Chromium's sandbox for every process.
    // Its AppRun adds that flag only where unprivileged user namespaces are unavailable (docs/linux.md).
    executableArgs: [],
  },
};

export default config;
