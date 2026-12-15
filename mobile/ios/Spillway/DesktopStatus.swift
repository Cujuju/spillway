import Foundation

/// A request that got no usable reply, by cause. Kinds match `MobileFailureKind` in mobile/src/desktop.ts.
enum TransportFailure: Error, Equatable {
    case timeout, offline, unreachable, invalid
    case status(Int)

    /// Kinds the Tailcat transport reports (`Failure*` in mobile/transport/transport.go).
    init(tailcatKind: String) {
        switch tailcatKind {
        case "timeout": self = .timeout
        case "invalid": self = .invalid
        default: self = .unreachable
        }
    }

    init(_ error: URLError) {
        switch error.code {
        case .timedOut: self = .timeout
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff: self = .offline
        default: self = .unreachable
        }
    }
}

/// The Spillway instance that answered (`MobileDesktopInfo` in src/shared/mobileCompanion.ts).
struct DesktopAbout: Codable, Equatable {
    let app: String
    let dev: Bool
    let version: String
    let build: String?
    let modified: Bool
    let machine: String
    let pairedAt: Double?
}

/// What the phone last learned about a paired desktop, kept so Settings can explain a pairing while it is unreachable.
struct DesktopStatus: Codable, Equatable {
    struct Failure: Codable, Equatable {
        let kind: String
        let status: Int?
        /// Milliseconds since 1970, like JavaScript time.
        let at: Double
    }
    var reachedAt: Double?
    var failure: Failure?
    var about: DesktopAbout?
}

@MainActor
enum DesktopStatusStore {
    private static let file = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("desktop-status.json")
    private static var statuses: [UUID: DesktopStatus] = {
        guard let data = try? Data(contentsOf: file) else { return [:] }
        return (try? JSONDecoder().decode([UUID: DesktopStatus].self, from: data)) ?? [:]
    }()

    private static var now: Double { Date().timeIntervalSince1970 * 1000 }

    static func status(_ id: UUID) -> DesktopStatus? { statuses[id] }

    /// A success clears the last failure; `payload` is the overview, which names the desktop.
    static func reached(_ id: UUID, payload: String) {
        struct Overview: Decodable { let desktop: DesktopAbout? }
        var status = statuses[id] ?? DesktopStatus()
        status.reachedAt = now
        status.failure = nil
        if let about = (try? JSONDecoder().decode(Overview.self, from: Data(payload.utf8)))?.desktop { status.about = about }
        update(id, status)
    }

    /// Ignores errors that say nothing about the desktop: cancellation, or the pairing changing meanwhile.
    static func failed(_ id: UUID, _ error: Error) {
        let failure: DesktopStatus.Failure
        switch error {
        case CompanionError.rejected: failure = .init(kind: "revoked", status: nil, at: now)
        case let transport as TransportFailure: failure = transport.record(at: now)
        case let url as URLError where url.code != .cancelled: failure = TransportFailure(url).record(at: now)
        default: return
        }
        var status = statuses[id] ?? DesktopStatus()
        status.failure = failure
        update(id, status)
    }

    static func remove(_ id: UUID) {
        update(id, nil)
    }

    private static func update(_ id: UUID, _ status: DesktopStatus?) {
        statuses[id] = status
        guard let data = try? JSONEncoder().encode(statuses) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

private extension TransportFailure {
    func record(at: Double) -> DesktopStatus.Failure {
        switch self {
        case .timeout: .init(kind: "timeout", status: nil, at: at)
        case .offline: .init(kind: "offline", status: nil, at: at)
        case .unreachable: .init(kind: "unreachable", status: nil, at: at)
        case .invalid: .init(kind: "invalid", status: nil, at: at)
        case .status(let code): .init(kind: "status", status: code, at: at)
        }
    }
}
