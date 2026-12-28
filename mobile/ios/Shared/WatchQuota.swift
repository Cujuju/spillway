import Foundation

/// What the desktop sends for Apple Watch. Mirrors `WatchQuota` in src/shared/mobileCompanion.ts.
struct WatchQuota: Codable, Equatable, Sendable {
    struct Colors: Codable, Equatable, Sendable {
        let background, card, track, text, secondary, critical: String
    }

    struct Reading: Codable, Equatable, Sendable {
        let label: String
        /// Percent left; nil when the provider hasn't reported it.
        let left: Double?
        let exhausted: Bool
        var capped: Bool? = nil
        let color: String
        let resetsAt: Double?

        var isCapped: Bool { capped == true }
    }

    struct Account: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let label: String
        let readings: [Reading]
    }

    struct Pool: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let provider: String
        let name: String
        let color: String
        /// Shortest window first.
        let readings: [Reading]
        var accounts: [Account]
    }

    let quotaAt: Double?
    let colors: Colors
    var pools: [Pool]
}

/// An empty update clears quota. A problem with `clearsQuota == false` keeps the last reading.
struct WatchUpdate: Codable, Equatable, Sendable {
    enum Problem: String, Codable, Sendable {
        case notPaired, desktopOutdated, desktopUnreachable, phoneUnreachable

        /// The watch keeps its last reading only when that reading may still be right.
        var clearsQuota: Bool { self == .notPaired || self == .desktopOutdated }
    }

    var sentAt = Date()
    var quota: WatchQuota?
    var problem: Problem?
}

/// WatchConnectivity dictionaries: the watch sends `refresh`, the phone sends an encoded `WatchUpdate`.
enum WatchMessage {
    private static let updateKey = "update"
    private static let refreshKey = "refresh"
    static let refresh: [String: Any] = [refreshKey: true]

    static func isRefresh(_ message: [String: Any]) -> Bool { message[refreshKey] as? Bool == true }

    static func encode(_ update: WatchUpdate) -> [String: Any] {
        (try? JSONEncoder().encode(update)).map { [updateKey: $0] } ?? [:]
    }

    static func decode(_ message: [String: Any]) -> WatchUpdate? {
        (message[updateKey] as? Data).flatMap { try? JSONDecoder().decode(WatchUpdate.self, from: $0) }
    }
}
