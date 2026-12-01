import ActivityKit

struct QuotaAttributes: ActivityAttributes {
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
