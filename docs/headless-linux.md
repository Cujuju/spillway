# Headless Linux Setup

Spillway ships a standalone headless Linux tarball (`spillway-headless-linux-x64.tar.gz`) that runs on pure Node.js 24 with zero Electron or X11 dependencies. It supervises `cli-proxy-api`, serves the full Spillway web UI over authenticated HTTP/SSE, and supports signed tarball self-updates with zero-downtime proxy handoff.

## Prerequisites

- Linux (`x64`) with **Node.js 24+** on `PATH`
- `tar` (standard GNU/BSD `tar`)
- Optional: `systemd` for background service supervision

## Install from Release Tarball

Download `spillway-headless-linux-x64.tar.gz` from [GitHub Releases](https://github.com/Cujuju/spillway/releases), extract it, and run `install.sh`:

```bash
tar -xzf spillway-headless-linux-x64.tar.gz
cd spillway-headless-linux-x64
./install.sh --systemd
```

`install.sh` is idempotent:
- Installs the release into `~/.local/share/spillway-headless/releases/v<version>`
- Atomically flips `~/.local/share/spillway-headless/current` to the new release
- With `--systemd`, installs `~/.config/systemd/user/spillway-headless.service`, reloads `systemd`, and enables/starts the user service

Override the install root with `--install-dir=/opt/spillway-headless` or `SPILLWAY_INSTALL_DIR`.
For `--systemd`, choose a path without quotes, backslashes, glob characters, or control characters.

### Systemd User vs System Service

For a user service that survives logout:

```bash
loginctl enable-linger "$USER"
systemctl --user status spillway-headless.service
journalctl --user -u spillway-headless.service -f
```

For a dedicated system service, copy `systemd/spillway-headless.service` to `/etc/systemd/system/spillway-headless.service`, set `User=spillway`, replace `%h` with the service user's home directory, and enable it with `systemctl enable --now spillway-headless.service`.

Optional environment overrides go in `~/.config/spillway/headless.env`:

```env
SPILLWAY_WEB_HOST=127.0.0.1
SPILLWAY_WEB_PORT=47331
SPILLWAY_DATA_DIR=/var/lib/spillway
```

## Web Access Token

The web UI and RPC API require a bearer token (or a session cookie obtained via `/api/auth/login`).

Print the current token (safe while the daemon is running):

```bash
~/.local/share/spillway-headless/current/bin/spillway-headless --print-token
```

Rotate the token (stop the daemon first, then restart it):

```bash
systemctl --user stop spillway-headless.service
~/.local/share/spillway-headless/current/bin/spillway-headless --rotate-token
systemctl --user start spillway-headless.service
```

If the daemon uses a custom data directory, point the token command to the same directory with either `--user-data-dir` or `SPILLWAY_DATA_DIR`. For rotation, stop and restart the daemon as shown above.

```bash
~/.local/share/spillway-headless/current/bin/spillway-headless --user-data-dir=/var/lib/spillway --print-token
SPILLWAY_DATA_DIR=/var/lib/spillway ~/.local/share/spillway-headless/current/bin/spillway-headless --rotate-token
```

## Connecting Remotely

By default Spillway listens on `http://127.0.0.1:47331`.

- **Tailscale Serve (recommended):**
  ```bash
  tailscale serve --bg 47331
  ```
- **SSH tunnel:**
  ```bash
  ssh -L 47331:127.0.0.1:47331 user@your-linux-host
  ```
  Then open `http://127.0.0.1:47331` in your local browser and paste the access token.
- **Direct LAN bind:** set `SPILLWAY_WEB_HOST=0.0.0.0` (or pass `--host 0.0.0.0 --port 47331`) only on a trusted private network or behind a TLS reverse proxy.

## Provider Configs & Antigravity → ClickHouse

All data and configs live under `~/.config/spillway/` (or `SPILLWAY_DATA_DIR` / `--user-data-dir`):

- **Proxy user overlay:** `~/.config/spillway/proxy/config.user.yaml` (or edit providers directly in the web UI under **Providers**).
- **OAuth credentials:** managed in the web UI under **Accounts** (`~/.config/spillway/proxy/auths/`).
- **ClickHouse archive upload:** configure under **Settings → Data → ClickHouse** in the web UI. Antigravity and other captured proxy turns stream to ClickHouse automatically in the background once enabled.

## Self-Updating

Headless installs verify signed `update-headless-linux-<arch>.json` manifests using the built-in Ed25519 public key and check SHA-256 before extraction.

1. Open **Settings → Updates** in the web UI (choose `stable` or `nightly`).
2. Click **Check for updates**, then **Download**, then **Restart and install**.
3. Spillway extracts the verified tarball into `<installRoot>/releases/v<version>`, atomically swaps `<installRoot>/current`, hands off the running `cli-proxy-api` process, and exits cleanly so `systemd` (`Restart=always`) immediately launches the new version and adopts the live proxy without dropping active requests.
4. The Updates page shows the install, the restart, and the new version once the daemon answers again. A restart ends browser sessions, so sign in again to see the result; a linked desktop app reconnects by itself.

Self-update requires the packaged `<installRoot>/releases/<version>` + `<installRoot>/current` layout created by `install.sh`.
