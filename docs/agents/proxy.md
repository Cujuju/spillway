# Proxy management

## Identity and authentication

- The app authenticates with a per-launch supervisor password (`MANAGEMENT_SUPERVISOR_PASSWORD`), exempt from the loopback IP ban. Other wrong keys still lock 127.0.0.1 out (5 minutes after 5, then 30 minutes after 3); the Proxy page can reset it.
- Outside tools (T3 Code's CLIProxyAPI usage hub) use the stable `managementKey` in `secrets.bin`, written to `management.secret-key`; never rotate it per launch.
- The dev build's proxy uses production's client keys, management secret (bcrypt hash) and auth dir, read from production's `proxy/config.yaml` (`src/main/proxyIdentity.ts`), else its own. Only one proxy runs at a time. The app's client key stays first in `access.api-keys`.

## Web server on the local network

- The plain web listener (47331) never answers the local network on desktop (`reachesPrivately`). `openWebLan` (`src/main/webLan.ts`) adds a TLS 1.3 one on the next port, with the self-signed certificate in `secrets.bin` (`webLan`). Never replace that certificate: links are pinned to it.
- Links to it carry `pin` (the certificate's SHA-256), and every request goes through `pinnedFetch`. Never fall back from a pinned address to an unpinned one. `encryptedOnly` (`remoteClient.ts`) refuses `http://` outside loopback and Tailscale for every request to a linked instance; keep all of them behind it.
- Discovery (on the desktop `webAccess.enabled`, which also serves the web API and its local network listener; headless unless `SPILLWAY_DISCOVERABLE=0`) runs the Go host's `discover` mode: `_spillway-web._tcp`, `spillway-<pin[:16]>`, TXT `name`. `runWebDiscovery` starts the host again when it stops. Announcements are unauthenticated claims. They may move a linked instance only after its full pin matches, and never link or send credentials.
- Windows Firewall: `webService.firewall` checks Spillway's own exe for TCP and `spillway-tailcat.exe` for mDNS (`windowsFirewall.ts`, shared with [Mobile](mobile.md)). **Allow** replaces rules per program and protocol, so allowing one listener never removes the other's.
- Code linking (`webPairing.ts`) answers `/api/pair/*` without a login, only on the pinned TLS listener. Never send or log the code or anything derived from it alone, and count a guess when the exchange starts. A linked machine gets a link-only invite.
- `remoteHub.ts` holds the links to other Spillways; `createRemoteView` (`remoteSession.ts`) holds which one a page shows. The desktop has one view; headless opens one per signed-in browser session (`headlessLinks.ts`), so browsers never switch each other. Every call names its page and a stale one gets 409.
- On headless, only a signed-in browser gets a view. Bearer callers and linked Spillways use the plain handlers: never give them links, the access token or a sign-in code. Strip a shown machine's token and invites before they reach a browser.

## Configuration and plugins

- Proxy management API: `docs/desktop-api.md` in the fork.
- v8 `PUT /config/<path>` replaces the node with the raw JSON body, so send the value unwrapped (no `{value}`).
- Proxy settings reach the proxy by rewriting `config.yaml` (`proxy.applyConfig()`); the proxy hot-reloads it. Don't add management PUTs for settings the app owns.
- Plugins live under `plugins.*` in `config.user.yaml`. After management install, copy back `plugins.configs.<id>`. Windows loads plugins without cgo.
