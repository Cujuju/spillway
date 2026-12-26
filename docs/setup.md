[← Spillway](../README.md)

# Build and run

| Task | Command |
|---|---|
| Install deps | `pnpm install` |
| Build the proxy into `resources/bin/<platform>-<arch>` | `pnpm proxy:build` for this machine, or `pnpm proxy:build darwin-arm64 darwin-x64`, or `all` (source: `CLIPROXY_SRC` or `../CLIProxyAPI`) |
| Dev, with hot reload | `pnpm dev` (rebuilds the proxy first; if that fails, it keeps the last good binary and logs why) |
| Installer | `pnpm package` → Windows: `dist/Spillway-Setup-<ver>.exe` (per-user install with Start Menu and desktop shortcuts); macOS: `dist/Spillway-<ver>-<arch>.dmg` and `dist/Spillway-<ver>-<arch>-mac.zip`; Linux x64: `dist/Spillway-<ver>-x86_64.AppImage` |
| Dev launcher (Windows and macOS) | `pnpm dev:shortcut` → **Spillway Dev**, which runs `pnpm dev` from this repo (Windows: Start Menu shortcut, log in `%TEMP%\spillway-dev-shortcut.log`; macOS: `~/Applications/Spillway Dev.app`, log in `$TMPDIR/spillway-dev.log`). A second click focuses the running app. On Windows it also hides `Electron.lnk`, the shortcut Electron writes for notifications, which would otherwise take Spillway Dev's place in Start. Re-run `pnpm dev:shortcut` once on macOS to refresh older `Spillway Dev.app` bundles that embedded `REMOTE_DEBUGGING_PORT=9333`. |
| Linux applications menu | Run `pnpm dev:shortcut`, then open **Spillway Dev**. The launcher runs `pnpm dev` from this checkout using a login shell (`/bin/sh -l`). Make sure that shell can find Node and pnpm. Re-run after moving the checkout. To uninstall, remove `$XDG_DATA_HOME/applications/dev.cujuju.spillway.dev.desktop` (default `~/.local/share/applications/dev.cujuju.spillway.dev.desktop`). |
| Checks | `pnpm typecheck`, `pnpm test` |

CI's **releases** workflow (`.github/workflows/build.yml`) checks `main` every 3 hours and supports manual dispatch. It publishes signed nightly updates for Windows x64, macOS arm64/x64 and Linux x64, then attaches extra macOS dmg/zip installers on stable releases. The fork and toolkit are public; Go comes from the fork's `go.mod`, Node from `engines.node`, pnpm from `packageManager`.

Spillway Dev (`pnpm dev`, or the `pnpm dev:shortcut` launcher) runs from the repo, so every launch uses the current code. It has its own app id, name and data folder (`%APPDATA%\Spillway Dev`, `~/Library/Application Support/Spillway Dev`, or Linux's `$XDG_CONFIG_HOME/Spillway Dev`, default `~/.config/Spillway Dev`), so it never touches the production install, and it never updates itself. Installers are production only. It uses the same default proxy port, so run one copy at a time.

Quit Spillway and Spillway Dev, then run `pnpm data:merge` to union their activity and account usage history in both directions. It builds Spillway Dev from the repo into `out-dev/` and uses the installed production app, which must support data transfer; `--prod=<path>` overrides its location (on Linux, select the AppImage). Each app opens only its own encrypted database; temporary exchange files use a one-off encryption key and are deleted afterward. The command prints counts and `.pre-merge-<timestamp>` backup paths beside the original files. Settings, keys and accounts are unchanged; legacy whole-day totals without usage identities remain local because they cannot be deduplicated.

When production Spillway is installed, Spillway Dev's proxy uses production's client key, management key and accounts, read from production's `proxy/config.yaml`. Claude Code, Codex and T3 Code's usage hub then keep working whichever copy runs, with nothing to re-apply. Regenerate the client key in production. Without production, Spillway Dev uses its own keys and starts with no accounts.

`pnpm dev` breaks if the environment has `ELECTRON_RUN_AS_NODE` set: Electron then runs as plain Node. Unset it first.

Launch at login only applies to installed builds.

## Activity storage

Open **Settings → Data → Storage** to move local activity, saved request captures, usage history and proxy console logs to another drive. Choose a drive or parent folder. Spillway creates a `Spillway Data` folder there and reopens when the move finishes. **Restore default** moves the files into `Spillway Data` inside the app profile.

The app installation, settings, encryption keys and account logins stay in their original locations. Keep the selected drive connected when using Spillway. The proxy writes its optional diagnostic request logs separately from saved request captures.

## Demo and screenshots

`pnpm demo` opens the built app on fake data: a throwaway profile and home folder, and a fake proxy (`scripts/demo/`) that serves generated accounts, 2 weeks of usage history and 4 weeks of requests. Nothing from your own profile, logins or client logs loads. The data is seeded, so every run draws the same numbers relative to the current time.

The demo uses the maintainer's UI settings (`scripts/demo/launch.mts`): theme, window size (1842×1179), Dashboard options and Activity board. Screenshots grow to a page's full height. `pnpm demo --screenshots` captures the Dashboard, Activity and Providers pages from it in a dark and a light theme into `docs/images/`, then quits. `pnpm release promote` runs it and opens an auto-merge PR with the changed images. 5-hour windows follow the local clock, so run it during the day to show live ones.

`pnpm smoke` builds the app, boots it the same way, opens every page and view tab and quits. It exits non-zero if Electron is missing, the app exits or the window never draws, or a page crashes or throws an uncaught error. It runs the built app, not the `pnpm dev` server.

The app's `--proxy-endpoint=<url>` switch makes it use a proxy already running at that address instead of starting the bundled one; the demo uses it.

## macOS

Build on a Mac (electron-builder can't make macOS apps on Windows): `pnpm install`, `pnpm proxy:build darwin-arm64 darwin-x64`, `pnpm package`.

- The proxy builds with cgo so it can load plugins, which needs Xcode's command-line tools (`xcode-select --install`). Linux builds need a C compiler (gcc) for the same reason.

- `pnpm build` also compiles a small universal Node-API addon (`native/darwin/quitReason.m`, Xcode's command-line tools) that lets "Confirm before quitting" catch the Dock's Quit. Logout, restart and shutdown still quit without asking. Without the tools, the build warns and the Dock's Quit doesn't ask.
- `node scripts/packagedCheck.mts dist/mac-arm64/Spillway.app` (or `dist/mac/Spillway.app --rosetta` on Apple silicon) launches a packaged app on a throwaway profile and checks its window, encrypted SQLite and bundled proxy. CI runs it for both architectures.

- Local builds use ad hoc signing. Releases use the same self-signed Cujuju identity across updates. The first switch may prompt for “Spillway Safe Storage”. Choose **Always Allow** to authorize future builds with that identity. Gatekeeper can still block downloaded copies because releases lack Apple notarization.
- The window uses the native traffic lights. While the window is hidden in the menu bar, the app leaves the Dock.
- "Start minimized" applies to login launches via `wasOpenedAtLogin`. macOS may ask you to approve the login item in System Settings → General → Login Items.
- Keys are encrypted with the macOS Keychain; the first launch may ask for access.
- Data lives in `~/Library/Application Support/Spillway`.

## Control several computers

Any Spillway can show and control any other: accounts, proxy, settings and activity.

1. On each computer with the desktop app, open **Settings → Instances** and turn on **Link this computer with others**. Other computers can then reach it over Tailscale and the local network, and it finds others. A firewall may ask to allow Spillway incoming connections. Headless installs need no setting; see [Linking from Another Spillway](headless-linux.md#linking-from-another-spillway).
2. If the computers share a local network, link them with a code: see [On the local network](#on-the-local-network). Otherwise, on the computer to add, select **Show link…** and copy the sign-in link. It works once, within 10 minutes.
3. For a sign-in link: on any computer already in the group, select **Paste link…** and paste it. The new computer and the others there are then linked to each other.

With the iPhone app you can do step 3 by scanning: in **Settings**, tap a paired desktop that is already in the group, then **Link another Spillway**, and scan the QR code from step 2. The iPhone asks for Face ID or your passcode first.

Pick the Spillway to show at the top of the sidebar. If a computer was off or unreachable, select **Link all** under **Advanced** once it is back. A headless install does the same from its web page, where each signed-in browser picks its own. A desktop app's web page shows only that computer. [Security](security.md) covers what a linked computer can do.

### On the local network

Computers without Tailscale can link over the local network. **Link this computer with others** serves this computer there on port 47332, encrypted. The sign-in link carries the fingerprint of the computer's certificate, so a linked Spillway connects to that computer and no other. A browser can't check the fingerprint and shows a certificate warning.

To link two computers on the same network:

1. On each desktop app, open **Settings → Instances** and turn on **Link this computer with others**. Headless installs need nothing.
2. On one of them, select **Link** beside the other. The other one opens its Spillway window and shows an 8-digit code.
3. Type the code on the first one within 2 minutes. After 3 wrong codes, or once it expires, select **New code**.

If the other computer has no screen, run `spillway-headless --link-code` on it over SSH, or sign in to its web page, which shows the code too. **Open web page** opens the found address, but a browser can't tell whether it is really that computer: use the Tailscale address if there is one, and otherwise sign in only on a network you trust.

About finding computers:

- It lists the Spillways it finds on the same network under their computer names. Being listed grants nothing: **Link** needs the code from that computer.
- A computer you have linked shows as linked instead, however it was linked.
- A computer is found only while **Link this computer with others** is on there too. A headless install is listed unless started with `SPILLWAY_DISCOVERABLE=0`; see [Local network](headless-linux.md#local-network).
- While linking is on, a linked computer is found again when its local address changes.
- Networks that block Bonjour (mDNS), such as many guest networks, list nothing. Linking with a sign-in link still works there.
- On Windows, Settings says when Windows Firewall keeps other computers out; what it does on each kind of network is under **Advanced**. **Allow in Windows Firewall** asks for administrator approval, then lets the local subnet reach Spillway on TCP port 47332 and `spillway-tailcat` on UDP port 5353, on Private networks only. A network Windows treats as Public stays blocked; set it to Private in Windows Settings. The rules are in the `Spillway` group. macOS asks to let Spillway find devices on the local network.

Spillway links only to encrypted addresses: `https://`, or `http://` over Tailscale or on this computer (such as an SSH tunnel). A Spillway linked over the local network by a version that used plain HTTP there shows as offline and asks to be linked again with a new sign-in link. If you linked one by a short Tailscale name, such as `http://server:47331`, use its full `.ts.net` name or `100.x` address.

## iPhone companion

The [iPhone app](../mobile/ios/Spillway.xcodeproj) requires iOS 26 or later and shows quota windows, estimated API costs, tokens, and the Rhythm and heat map from Activity Overview. On iPhone, Quota starts with a table of remaining quota by provider. Pull down on Quota or Activity to refresh. Spillway desktop supplies the data while it runs. Building the companion or the desktop Tailcat host requires Go 1.27.1 or newer.


The paired desktop serves the iPhone UI on launch. Desktop releases can update the UI without reinstalling the iPhone app. The iPhone bundles a copy for pairing and for when the desktop is unreachable. Changes to the native iOS shell or Tailcat still require a new signed iPhone build.

### Apple Watch

The Watch app requires watchOS 26 or later and installs with the iPhone app. Swipe sideways between providers. Each page shows a gauge of the quota left, with the longest window outside and shorter ones inside; turn the Digital Crown to see each account. Names, order and colors match the desktop app and the iPhone's saved order.

- To add quota to a watch face, touch and hold the face, tap **Edit**, choose a slot, then **Spillway** and a provider. Tapping it opens that provider's page. A reading older than two hours is dimmed.
- The Watch gets its data from the iPhone, which must be able to reach a paired desktop. Opening the app refreshes a reading older than a minute; tap **Updated** at the bottom of a page to refresh at any time.
- With a complication on the active face, the iPhone also refreshes in the background, at most every 30 minutes and when iOS allows it.
- If the Watch asks you to update Spillway on your desktop, that desktop predates the Watch app.
- For a build from Xcode, also select your signing team in the SpillwayWatch and SpillwayWatchWidgets targets.

### Several desktops

The iPhone can pair with more than one desktop. **Settings** lists them in priority order: the iPhone tries each desktop in that order and uses the first that responds. It keeps using that desktop while it answers, and switches back when a desktop higher in the list responds again. Use the arrows to reorder desktops, **Add desktop** to pair another, and the remove button to forget one. Pairing a desktop that is already listed replaces its credential and keeps its place. Desktops show their computer name, and a **Dev** badge for the dev build. Tap a desktop to see its app and version, connection and address, when the iPhone last reached it, its last error (timed out, couldn’t connect, access revoked and so on), and when it was paired. The iPhone keeps these details, so they stay visible while the desktop is unreachable; app, version and pairing date appear once the iPhone reaches the desktop after updating. Tailcat addresses are not shown because they contain the tunnel key. A desktop paired from an older release shows its Tailscale host name, or "Spillway desktop" over Tailcat, until you pair it again. Managing the list needs a desktop release that includes it; an older desktop serves a UI that shows only one pairing.

### Same network first

When the iPhone and a paired desktop share a network, the iPhone connects to the desktop directly, and uses Tailcat or Tailscale only when that fails. If Tailcat can't connect, an iPhone on the same Wi-Fi still reaches the desktop. **Settings** on iPhone shows "Local network" beside a desktop reached this way. With several desktops, the iPhone tries each one in priority order, the same network first.

- While mobile access is on, desktop Spillway listens on port 47330 on every network interface. It serves only the iPhone API, over TLS 1.3, and every request needs a paired iPhone's key, so revoking a phone also blocks it on the local network. Disabling mobile access stops the listener and replaces its certificate.
- Pairing codes carry the SHA-256 fingerprint of the desktop's self-signed certificate. The iPhone accepts no other certificate, so its key and usage data are never sent in clear or to another computer.
- The desktop advertises itself over Bonjour (`_spillway._tcp`) under a name derived from that fingerprint. The iPhone finds the desktop when its address changes, and also tries the desktop's last known addresses on networks that block Bonjour. Desktop **Settings → System → Mobile** shows the listener under **Local network**.
- On the first local connection, iOS asks to allow Spillway on the local network. If you decline, the iPhone keeps using Tailcat or Tailscale.
- On Windows, Windows Firewall blocks incoming connections unless a rule allows them, and its "allow access" prompt can be turned off. Desktop Spillway checks the firewall and shows **Local network: Blocked** when no connected network admits the listener. **Allow in Windows Firewall** asks for administrator approval, then adds two rules in the `Spillway` group for this build's `spillway-tailcat.exe`, limited to Private networks and the local subnet: TCP 47330 (the listener) and UDP 5353 (Bonjour). A network Windows treats as Public stays blocked; set it to Private in Windows Settings. To remove the rules, run `Remove-NetFirewallRule -Group Spillway` in an administrator PowerShell. Spillway can't check a firewall that Group Policy manages. On macOS and Linux, a firewall may ask to allow `spillway-tailcat` incoming connections.
- Existing pairings need no new code. After both apps are updated, the first connection through Tailcat or Tailscale gives the iPhone the desktop's local route.
- Away from the desktop's network, the iPhone skips the local route when Bonjour doesn't see the desktop. After a network change, at most one saved address is tried, for up to 1.5 seconds, before Tailcat or Tailscale.

### Simulator demo

1. Set up the desktop checkout and run `pnpm demo --mobile`. This starts the fake proxy and opens desktop Spillway with a throwaway profile.
2. Open `mobile/ios/Spillway.xcodeproj` in Xcode. Run the **Spillway** scheme on an iPhone simulator. The build bundles the Solid UI from this repo.
3. In desktop Spillway, open **Settings → System → Mobile** and copy the simulator code. In the simulator, paste it into **Settings** and tap **Connect**.

The simulator code includes the demo desktop's local route, so the simulator connects over the local network and shows "Local network" in **Settings**. It shows "Simulator" when it falls back to the demo desktop's loopback address.

### Pair over Tailcat

1. Open **Settings → System → Mobile** in desktop Spillway. Enable mobile access and start Tailcat.
2. Select **Show Tailcat QR code**, then point your iPhone Camera at the QR code (or open **Settings → Scan QR code** in Spillway on iPhone). Tailcat works without a separate Tailscale app or account.
3. For an iPhone build from Xcode, select your signing team in the Spillway target.

Desktop Spillway restores its Tailcat connection after restart. Disabling mobile access revokes the pairing, so generate a new code when you enable access again.

### Pair over Tailscale

1. Connect iPhone and desktop to the same tailnet and open **Settings → System → Mobile** in desktop Spillway. Enable mobile access.
2. Copy and run the **Tailscale Serve** command from Spillway. Enter the HTTPS origin it prints, including the port if present.
3. Select the QR icon beside the HTTPS address, then scan the code with your iPhone Camera or in Spillway on iPhone.

If you cannot scan, select **Copy code** in the QR dialog and paste it into **Settings** on iPhone. Disabling mobile access revokes previously shared codes. To remove the Serve forwarding rule, run `tailscale serve --https=8443 off`. The iPhone stores its code in Keychain.
