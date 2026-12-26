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
- With `--systemd`, installs `~/.config/systemd/user/spillway-headless.service`, reloads `systemd`, and enables/starts the user service, then prints a sign-in link
- Links the command as `~/.local/bin/spillway-headless` (an existing regular file there is kept)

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

`spillway-headless` commands read the same file, so they find the daemon's data directory without extra flags. Variables already set in your shell win.

## Signing In

Print a sign-in link and open it in a browser:

```bash
spillway-headless --login-url
```

The link works once, within 10 minutes. It carries a one-time code, not the access token. The code is in the URL fragment, which browsers don't send to servers, and the page removes it from the address bar. If only this machine can open the printed address, see [Connecting Remotely](#connecting-remotely).

## Web Access Token

The web UI and RPC API require a bearer token (or a session cookie obtained via `/api/auth/login`).

Print the current token (safe while the daemon is running):

```bash
spillway-headless --print-token
```

**Settings → Instances → Advanced** in the web UI also shows the token and the addresses other machines can use, and can rotate the token while the daemon runs. Rotating signs out other browsers.

To rotate it from a shell, stop the daemon first, then restart it:

```bash
systemctl --user stop spillway-headless.service
spillway-headless --rotate-token
systemctl --user start spillway-headless.service
```

If the daemon's custom data directory isn't set in `headless.env`, point the token command to the same directory with either `--user-data-dir` or `SPILLWAY_DATA_DIR`. For rotation, stop and restart the daemon as shown above.

```bash
spillway-headless --user-data-dir=/var/lib/spillway --print-token
SPILLWAY_DATA_DIR=/var/lib/spillway spillway-headless --rotate-token
```

## Linking from Another Spillway

Print a sign-in link here with `spillway-headless --login-url`, then select **Paste link…** in **Settings → Instances** in the desktop app and paste it. This machine is also linked to the desktop's other instances. To link by address and access token instead, use **Add…** under **Advanced**. Either way the desktop gets a credential of its own, so rotating the token doesn't unlink it. While the desktop shows this instance, its Instances page can rotate the token here too, but doesn't show it or a sign-in link.

- The Spillways that can control this machine are listed under **Settings → Instances → Advanced** here. Select **Remove access** to cut one off.
- A desktop that isn't listed is too old to have its own credential, and needs the new token after a rotation.
- A credential is only sent to the address it was saved for. If this machine's address changes, enter the new address and the access token. A Tailscale name avoids that, and so does linking over the [local network](#local-network) while the desktop has **Link this computer with others** on.

## Controlling Other Spillways

A browser signed in to this machine can show and control every Spillway linked to it.

On the same local network, select **Link** beside the other computer in this machine's **Settings → Instances**, and type the code it shows. Otherwise:

1. On the other computer, copy a sign-in link: **Settings → Instances → Show link…** in the desktop app, or `spillway-headless --login-url`.
2. In this machine's web page, open **Settings → Instances**, select **Paste link…** and paste it. Every machine in the group is then linked to the others. If one was off, select **Link all** under **Advanced** once it is back.
3. Pick the Spillway to show at the top of the sidebar.

- Linking from a desktop app adds this machine to the group too, with the same result.
- Each browser session picks its own, so two browsers can show different machines. Tabs of one browser switch together.
- Requests go through this machine. The other machines' credentials stay on it; [Security](security.md#exposure) covers how they are stored and who can use them.
- A machine linked before this version could control others is one-way. Update it, then select **Link all** on any computer in the group to link it back.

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
  Then open `http://127.0.0.1:47331` in your local browser, or a `--login-url` link.
- **Local network:** see [below](#local-network).
- **Direct LAN bind, unencrypted, for browsers only:** another Spillway won't link to it; use [Local network](#local-network) for that. Set `SPILLWAY_WEB_HOST=0.0.0.0` (or pass `--host 0.0.0.0 --port 47331`) only on a trusted private network or behind a TLS reverse proxy. A Spillway can link to the proxy's `https` address.

### Local network

Spillways on the local network can find this machine and link to it. This is on by default. To turn it off, for example on a server with a public address, set `SPILLWAY_DISCOVERABLE=0` in `~/.config/spillway/headless.env` (or pass `--no-discoverable`) and restart the daemon.

- It opens a second, encrypted listener on every interface, on the port after the web port (47332). The plain HTTP listener stays on `SPILLWAY_WEB_HOST`.
- It announces the machine's host name on the local network over mDNS. [Security](security.md#exposure) covers what that reveals. Being found grants nothing.
- To link it, select **Link** beside it in **Settings → Instances** on the other computer, and type the 8-digit code this machine shows. The code appears on this machine's web page, if you are signed in there, and in the terminal with `spillway-headless --link-code`. It works once, for 2 minutes and 3 tries.
- A firewall on this machine must allow TCP 47332 and UDP 5353.
- If it fails to start, the rest keeps running. If only being found stops, Spillway starts it again within a minute. **Settings → Instances** and the log say why.

## Provider Configs & Antigravity → ClickHouse

All data and configs live under `~/.config/spillway/` (or `SPILLWAY_DATA_DIR` / `--user-data-dir`):

- **Proxy user overlay:** `~/.config/spillway/proxy/config.user.yaml` (or edit providers directly in the web UI under **Providers**).
- **OAuth credentials:** managed in the web UI under **Accounts** (`~/.config/spillway/proxy/auths/`).
- **ClickHouse archive upload:** configure under **Settings → Data → ClickHouse** in the web UI. Antigravity and other captured proxy turns stream to ClickHouse automatically in the background once enabled.

## Self-Updating

Headless installs verify signed `update-headless-linux-<arch>.json` manifests using the built-in Ed25519 public key and check SHA-256 before extraction.

1. Open **Settings → Updates** in the web UI (choose `stable` or `nightly`).
2. Click **Check for updates**, then **Download**, then **Restart and install**.
3. Spillway extracts the verified tarball into `<installRoot>/releases/v<version>`, atomically swaps `<installRoot>/current`, hands off the running `cli-proxy-api` process, and exits cleanly so `systemd` (`Restart=always`) immediately launches the new version and adopts the live proxy without dropping active requests. Older `releases/v<version>` folders are deleted; the previous release stays for rollback.
4. The Updates page shows the install, the restart, and the new version once the daemon answers again. A restart ends browser sessions, so sign in again to see the result; a linked desktop app reconnects by itself.

Self-update requires the packaged `<installRoot>/releases/<version>` + `<installRoot>/current` layout created by `install.sh`.
