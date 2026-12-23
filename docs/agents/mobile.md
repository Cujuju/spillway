# Mobile companion

## LAN discovery and pairing

- Mobile LAN route (`mobile/transport/lan.go`, `mdns.go`): while mobile access is on, the Go host's `lan` mode serves the companion API over TLS 1.3 on port 47330, with a self-signed certificate kept in `mobileLan`. Pairing codes and snapshots carry `lan: {pin, port, hosts}`. The Go host picks `hosts`, the same interfaces mDNS uses (`lanInterfaces`, `mobile/transport/lan_interfaces.go`): only those with an IPv4 default route through a gateway, so VPNs and virtual host networks (VirtualBox, WSL) stay out; it reports changes on stdout. Never pick them in Node. Phones pin the certificate's SHA-256, find it over mDNS (`_spillway._tcp`, `spillway-<pin[:16]>`), and try it before the pairing's transport. A POST that may have reached the desktop is never retried on another route.
- Windows Firewall (`src/main/windowsFirewall.ts`): Settings reports the LAN listener from Windows Firewall's verdict (COM `HNetCfg.FwPolicy2`, read unelevated) for the binary, port and each profile, never from the process state alone. **Allow** adds UAC-elevated rules in group `Spillway`: program-scoped, Private, LocalSubnet, TCP 47330 and UDP 5353. Group Policy-managed firewalls report unchecked.

## Snapshot deadlines

- Mobile snapshot (`mobileOverview`, `src/main/mobileData.ts`): every worker-bound input goes through `LastKnownReads.bounded` (`src/main/lastKnownRead.ts`), waiting at most `MOBILE_INPUT_DEADLINE_MS` (a third of the phone's `RequestTimeout`). A late input sends its last reading or none, flagged in `delayed`; never await a worker call there unbounded.
