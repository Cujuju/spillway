# Build and release

## Platforms and proxy builds

- Platforms: Windows x64, macOS arm64/x64 and Linux x64 (AppImage). Proxy binaries live in `resources/bin/<platform>-<arch>/` (Node names); `scripts/build-proxy.mjs`, `electron-builder.ts` (`${platform}-${arch}`) and `src/main/paths.ts` must agree. UI wording for tray/taskbar comes from `src/renderer/src/lib/platform.ts`. Linux uses XDG autostart and pkexec for Claude Code's managed policy under `/etc/claude-code/`.
`pnpm proxy:build all` builds the proxy for every shipped target. macOS and Linux binaries load plugins only when built on their own OS (cgo is off in cross-OS builds). macOS packaging only runs on a Mac.
- Versions (sidebar card): `scripts/build-proxy.mjs` stamps the proxy with the newest upstream `v*` tag in the fork and the fork's build ID (`gitBuild` in `appVersion.ts`, `-dirty` when built from uncommitted changes); the app reads them from the `X-CPA-*` management headers. Never add `v*` tags to the fork.

## Packaging and updates

- License notices ship in `licenses/` (`electron-builder.ts`; `beforePack` fails without them): npm packages per bundle from `rollup-plugin-license` (`electron.vite.config.ts`), Go modules from `go-licenses` (`scripts/build-proxy.mjs`). A Go module released without a LICENSE gets one in `scripts/go-license-overrides/<module>/`.
- Updates: `@cujuju/electron-updates` (toolkit), signed chunk updates on every OS; macOS rebuilds the app bundle, Linux replaces the AppImage. GitHub Actions (`.github/workflows/build.yml`) checks main every 3 hours, retries missing platforms while main matches the newest prerelease, and publishes `v<version>` from one source commit with the public toolkit and fork at their latest default branches. `scripts/releaseShared.mts` shares release metadata with the local CLI. `promote` refreshes demo screenshots into an auto-merge PR (`release/screenshots-v<version>`; main takes only PRs), then makes the nightly stable without waiting for it, triggering CI for extra macOS DMG/ZIP installers; manual workflows can publish nightlies or missing stable installers. Feed and signature context: `src/shared/updateFeed.ts`.

## Demo and screenshots

- Demo and screenshots (`docs/setup.md`): `pnpm demo` runs the app on fake data from `scripts/demo/` (fake proxy, attached with `--proxy-endpoint`); `pnpm demo --screenshots` writes `docs/images/`; `pnpm smoke` is the boot check (see Checks); and `release promote` refreshes them and opens an auto-merge PR. New management calls the app makes need a fake answer in `scripts/demo/server.mts`.
