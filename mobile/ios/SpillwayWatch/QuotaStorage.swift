import Foundation

/// The last quota received, shared by the watch app and its complications.
enum QuotaStorage {
    private static let key = "update"
    private static var defaults: UserDefaults? { UserDefaults(suiteName: "group.com.cujuju.spillway") }

    static func load() -> WatchUpdate? {
        defaults?.data(forKey: key).flatMap { try? JSONDecoder().decode(WatchUpdate.self, from: $0) }
    }

    static func save(_ update: WatchUpdate) {
        defaults?.set(try? JSONEncoder().encode(update), forKey: key)
    }
}

/// The link a complication opens: `spillway-watch://pool?id=<pool>`.
enum PoolLink {
    static func url(_ id: String) -> URL? {
        var link = URLComponents()
        link.scheme = "spillway-watch"
        link.host = "pool"
        link.queryItems = [URLQueryItem(name: "id", value: id)]
        return link.url
    }

    static func id(_ url: URL) -> String? {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "id" }?.value
    }
}
