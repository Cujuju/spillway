[← Spillway](../README.md)

# Security and terms

Read this before you use Spillway.

## Provider terms

Spillway lets you use several of your own subscription accounts without signing out and in. It does that by running their logins through a local proxy rather than the providers' own apps.

- Using a subscription login outside the provider's apps, or pooling several accounts, may break a provider's terms. Providers can limit or close accounts for it. Read each provider's current terms; Spillway doesn't check them.
- When an account runs out, routing sends requests to another account. A provider may treat that as getting around its usage limits, whatever the intent.
- The proxy disguises requests by default (upstream settings): Claude-account requests from clients other than Claude Code are made to look like Claude Code, system prompt included (`disable-claude-cloak-mode: false`), and Codex-account requests get Codex's User-Agent and Originator headers (`disable-codex-cloaking: false`).

## What each secret unlocks

| Secret | Stored in | Anyone holding it can |
|---|---|---|
| Account logins (OAuth tokens) | `proxy/auths/*.json`, unencrypted | act as that account at the provider until the login is revoked |
| Management key | `secrets.bin` (encrypted on the desktop; see [Headless](#exposure)); the proxy keeps only a hash | read every account login (auth-file download, `api-call` with any account's token) and change the proxy's config, from this machine only |
| Supervisor password | the proxy's environment, new each launch, never on disk | the same as the management key |
| Client key | `secrets.bin`, and in plain text in `~/.claude/settings.json` and anywhere you paste it | spend every pooled account's quota |
| Web access token | `secrets.bin` | control that Spillway over its web server, accounts included, until it is rotated; on headless, also every Spillway linked to it |
| Sign-in link | nowhere; only a hash of its code is kept | the same as the web access token, once, within 10 minutes |
| Linked Spillway credential | `secrets.bin` on the linking machine; only a hash on the linked one | control the linked Spillway, accounts included, until the link is removed; not the Spillways linked to it. From a desktop app it can also read the web access token, so rotate that too |
| Codex's own ChatGPT login | `~/.codex/auth.json`, written by Codex | its usual ChatGPT access, and, while that account is in the pool, the client key's access too |

The client key can't reach a ChatGPT account's data. Codex's account calls (usage, plan, plugins, cloud tasks) go to chatgpt.com with Codex's own login; the proxy serves only model, image and search calls, plus Codex's model list.

## Exposure

- **Network.** The proxy listens on 127.0.0.1. **Allow LAN connections** makes it listen on every interface over plain HTTP: the client key crosses the network unencrypted, and anyone who has it can use the pool. Management stays local-only either way.
- **Linked Spillways.** Headless always serves its web server; the desktop app only while **Link this computer with others** is on (off by default). The desktop answers this machine and Tailscale, plus the local network over TLS 1.3 on its own port. Sign-in links for the local network carry the certificate's fingerprint, and a linked Spillway sends its credential only after checking it. A browser can't check it, so its certificate warning is yours to judge. Headless serves plain HTTP on whatever address you bind it to, for browsers; a Spillway never links to an unencrypted address outside Tailscale. Linking joins a group: each machine in it gets its own credential for every other machine in it, so anyone who controls one can control them all. Removing an instance only forgets it on that computer. A paired iPhone can add a computer to its desktop's group; the app asks for Face ID, Touch ID or the passcode first. To cut a computer off, remove it from the list in **Settings → Instances** and remove its access under **Advanced** there, on every machine.
- **Headless page.** A browser signed in to a headless Spillway controls that machine and every Spillway linked to it, so treat its access token and sign-in links as keys to the whole group. Rotating the token signs every browser out and stops any linking it started. Spillways it already linked and iPhones it paired keep their access, so after a leak check those lists on every machine.
  - Requests go through the headless machine. The credentials it holds for other machines never reach the browser, nor do those machines' access tokens and sign-in links. Pages can still show other secrets a machine's own pages show, such as its client key.
  - Only a signed-in browser can use those links. A linked Spillway, or a program using the access token as a bearer token, reaches the headless machine alone, and a linked Spillway can't get the token or a code that signs in a browser. That stops one from hopping onward by itself, but isn't a sandbox: whoever controls a machine can install a proxy plugin, which runs as its user and can read `secrets.bin`.
  - A desktop app's web page never shows other machines.
- **Headless secrets.** Headless can't count on an OS keychain, so `secrets.bin` is unencrypted there, readable only by its user (mode 0600). It isn't encrypted with a key kept beside it, because whoever can read one can read the other, along with the account logins. Protect the user account, disk and backups. If the file leaks, rotate the access token, and on every other machine remove this one's access under **Settings → Instances → Advanced** and rotate that machine's token too.
- **Discovery.** Off by default on the desktop, where **Link this computer with others** turns it on. On by default on headless, along with its encrypted listener on every network interface (port 47332); `SPILLWAY_DISCOVERABLE=0` turns both off. While on, a computer announces its computer name, addresses, port and a shortened certificate fingerprint to everyone on that network, which also reveals that it runs Spillway. Anyone there can fake an announcement, so finding a computer never links it: linking takes a sign-in link or a code, and a linked computer is followed to a new address only if its full certificate matches.
- **Linking codes.** Anyone who can reach the local network listener can make a computer show an 8-digit code, with a name they choose. The code works once, for 2 minutes and 3 tries, and a computer shows one at a time, at most 5 in 10 minutes and 20 a day until one is used. Only private network addresses can ask. Someone on your network can use up those codes and keep the prompt appearing; turn off **Link this computer with others** to stop it. It is never sent: both computers prove they know it through a password-authenticated key exchange (CPace) tied to the TLS certificate, so watching or relaying the traffic allows no offline guessing. Typing it on someone else's computer gives them control of this one, so enter it only on a computer you are using. **Open web page** has no such proof: on an address found by discovery, a fake computer could collect the token you sign in with.
- **This machine.** Any program running as you can read the account logins and the client key. Spillway doesn't defend against malware on your machine.
- **Codex accounts.** Codex's model calls run on whichever pooled account routing picks, not necessarily the one Codex is signed in to. Pool only your own accounts.
- **Outside tools.** T3 Code's usage hub gets the management key, so it can read every account login.
- **Logs.** Failed requests are logged with their full request body (prompts and code) in `proxy/auths/logs/`. The Activity page's history stores only metadata (account, model, status, tokens, timing).
- **Custom proxy executable.** It runs with every account login. Point it only at a build you trust.
