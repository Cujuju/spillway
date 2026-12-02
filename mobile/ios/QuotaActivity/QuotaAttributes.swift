import ActivityKit

struct QuotaAttributes: ActivityAttributes {
    /// The phone's ID for the desktop that started the activity; nil from desktops older than push-start tagging.
    var origin: String? = nil

    struct Reading: Codable, Hashable {
        let label: String
        let remaining: Double?
    }

    struct Provider: Codable, Hashable {
        let name: String
        let readings: [Reading]
    }

    struct ContentState: Codable, Hashable {
        let providers: [Provider]
        let quotaTime: Double?
    }
}
