# Mobile companion

## LAN discovery and pairing

- Mobile LAN route (`mobile/transport/lan.go`, `mdns.go`): while mobile access is on, the Go host's `lan` mode serves the companion API over TLS 1.3 on port 47330, with a self-signed certificate kept in `mobileLan`. Pairing codes and snapshots carry `lan: {pin, port, hosts}`. The Go host picks `hosts`, the same interfaces mDNS uses (`lanInterfaces`, `mobile/transport/lan_interfaces.go`): only those with an IPv4 default route through a gateway, so VPNs and virtual host networks (VirtualBox, WSL) stay out; it reports changes on stdout. Never pick them in Node. Phones pin the certificate's SHA-256, find it over mDNS (`_spillway._tcp`, `spillway-<pin[:16]>`), and try it before the pairing's transport. A POST that may have reached the desktop is never retried on another route.
- Windows Firewall (`src/main/windowsFirewall.ts`): Settings reports the LAN listener from Windows Firewall's verdict (COM `HNetCfg.FwPolicy2`, read unelevated) for the binary, port and each profile, never from the process state alone. **Allow** adds UAC-elevated rules in group `Spillway`: program-scoped, Private, LocalSubnet, TCP 47330 and UDP 5353. Group Policy-managed firewalls report unchecked.

## Snapshot deadlines

- Mobile snapshot (`mobileOverview`, `src/main/mobileData.ts`): every worker-bound input goes through `LastKnownReads.bounded` (`src/main/lastKnownRead.ts`), waiting at most `MOBILE_INPUT_DEADLINE_MS` (a third of the phone's `RequestTimeout`). A late input sends its last reading or none, flagged in `delayed`; never await a worker call there unbounded.

## Apple Watch

- The desktop decides everything the Watch draws. `watchQuota` (`src/main/watchQuota.ts`) puts resolved account names, provider order and final hex colors from the dark theme in the snapshot's `watch`. Never name, rank or color a reading in Swift.
- `WatchQuota` exists twice: `src/shared/mobileCompanion.ts` and `mobile/ios/Shared/WatchQuota.swift`. Change both together, and add only optional fields: phones and desktops update separately. Times are Unix seconds.
- Provider colors come from `src/shared/providerColors.ts`, for CSS too (`themeTokens`). `src/shared/colorMix.ts` must match Chromium's `color-mix`; its test holds values read from Chromium.
- The Watch never contacts a desktop. `WatchLink.swift` on the phone applies the phone's saved order and sends by application context, by complication transfer (budgeted by watchOS, only when pools changed), or as the reply to the Watch's refresh message.
- A Watch message can launch the phone app in the background with no page loaded. Anything that assumes a page, or starts a Live Activity, must handle that.
- CI doesn't build iOS. After changing Swift or the project file, build the **Spillway** scheme, which embeds the Watch app and its widgets.
