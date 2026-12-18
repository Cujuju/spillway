# Proxy management

## Identity and authentication

- The app authenticates with a per-launch supervisor password (`MANAGEMENT_SUPERVISOR_PASSWORD`), exempt from the loopback IP ban. Other wrong keys still lock 127.0.0.1 out (5 minutes after 5, then 30 minutes after 3); the Proxy page can reset it.
- Outside tools (T3 Code's CLIProxyAPI usage hub) use the stable `managementKey` in `secrets.bin`, written to `management.secret-key`; never rotate it per launch.
- The dev build's proxy uses production's client keys, management secret (bcrypt hash) and auth dir, read from production's `proxy/config.yaml` (`src/main/proxyIdentity.ts`), else its own. Only one proxy runs at a time. The app's client key stays first in `access.api-keys`.

## Configuration and plugins

- Proxy management API: `docs/desktop-api.md` in the fork.
- v8 `PUT /config/<path>` replaces the node with the raw JSON body, so send the value unwrapped (no `{value}`).
- Proxy settings reach the proxy by rewriting `config.yaml` (`proxy.applyConfig()`); the proxy hot-reloads it. Don't add management PUTs for settings the app owns.
- Plugins live under `plugins.*` in `config.user.yaml`. After management install, copy back `plugins.configs.<id>`. Windows loads plugins without cgo.
