import Foundation
import Network

/// The desktop's LAN TLS listener (`MobileLan` in src/shared/mobileCompanion.ts): its certificate pin, port and IPv4 addresses.
struct LanRoute: Codable, Sendable, Equatable {
    private static let hostsMax = 4
    private static let nameLength = 16
    let pin: String
    let port: Int
    let hosts: [String]

    /// The mDNS instance and host label, as `LanName` in mobile/transport/lan.go.
    var name: String { "spillway-" + pin.prefix(Self.nameLength) }

    var isValid: Bool {
        pin.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil && (1...Int(UInt16.max)).contains(port)
            && hosts.count <= Self.hostsMax && hosts.allSatisfy { IPv4Address($0) != nil && !$0.contains("%") }
    }
}

/// Reaches desktops over their LAN listener before Tailcat or Tailscale.
/// One LAN attempt per request: the advertised mDNS name, else one saved address.
@MainActor
final class LocalNetwork {
    /// The DNS-SD type the desktop advertises (`ServiceType` in mobile/transport/mdns.go; NSBonjourServices in Info.plist).
    static let serviceType = "_spillway._tcp"
    private let monitor = NWPathMonitor()
    private var browser: NWBrowser?
    /// Advertised desktop names (`LanRoute.name`).
    private var discovered: Set<String> = []
    /// Pin and endpoint pairs that failed since the network or the advertised desktops last changed; skipped until then.
    private var failed: Set<String> = []
    /// Bumped on each such change, so an attempt started before it records no failure.
    private var generation = 0

    init() {
        monitor.pathUpdateHandler = { [weak self] _ in
            MainActor.assumeIsolated { self?.reset() }
        }
        monitor.start(queue: .main)
    }

    /// Browsing starts with the first LAN route, so the Local Network prompt waits for a desktop that has one.
    private func browse() {
        guard browser == nil else { return }
        let browser = NWBrowser(for: .bonjour(type: Self.serviceType, domain: "local."), using: .tcp)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            let names = Set(results.compactMap { result -> String? in
                if case .service(let name, _, _, _) = result.endpoint { return name }
                return nil
            })
            MainActor.assumeIsolated {
                guard let self, names != self.discovered else { return }
                self.discovered = names
                self.reset()
            }
        }
        browser.stateUpdateHandler = { [weak self] state in
            guard case .failed = state else { return }
            MainActor.assumeIsolated {
                self?.browser?.cancel()
                self?.browser = nil
                self?.discovered.removeAll()
            }
        }
        browser.start(queue: .main)
        self.browser = browser
    }

    private func reset() {
        failed.removeAll()
        generation += 1
    }

    private func key(_ route: LanRoute, _ endpoint: String) -> String { route.pin + " " + endpoint }

    private func endpoint(for route: LanRoute) -> String? {
        browse()
        let path = monitor.currentPath
        guard path.status == .satisfied, path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet) else { return nil }
        // An advertised desktop resolves to its current addresses, so saved ones add nothing.
        if discovered.contains(route.name) {
            let advertised = "\(route.name).local:\(route.port)"
            return failed.contains(key(route, advertised)) ? nil : advertised
        }
        return route.hosts.map { "\($0):\(route.port)" }.first { !failed.contains(key(route, $0)) }
    }

    /// The desktop's reply, or nil when the LAN route didn't reach it, so the pairing's transport should.
    /// A POST that may have arrived throws instead, so it is never sent twice.
    func request(_ route: LanRoute, pairing: Pairing, operation: CompanionRequest) async throws -> String? {
        guard route.isValid, let endpoint = endpoint(for: route) else { return nil }
        let (kind, argument) = operation.lan(invitation: pairing.invitation)
        let token = pairing.token
        let started = generation
        let reply = try await Tailcat.call { handle in
            endpoint.withCString { endpoint in
                route.pin.withCString { pin in
                    token.withCString { token in
                        kind.withCString { kind in
                            argument.withCString { SpillwayLanRequest(handle, endpoint, pin, token, kind, $0) }
                        }
                    }
                }
            }
        }
        guard let reply, reply.unsent != true, reply.error == nil else {
            if generation == started { failed.insert(key(route, endpoint)) }
            if reply?.unsent == true || operation.method == "GET" { return nil }
            if let error = reply?.error { throw TransportFailure(tailcatKind: error) }
            throw CompanionError.unavailable
        }
        if reply.status == 401 { throw CompanionError.rejected }
        if reply.status == 200, let body = reply.body { return body }
        // The desktop answered; a GET may still succeed over the pairing's transport.
        if operation.method == "GET" { return nil }
        if reply.status != 200 { throw TransportFailure.status(reply.status) }
        throw CompanionError.unavailable
    }
}
