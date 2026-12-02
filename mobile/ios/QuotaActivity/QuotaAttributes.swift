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
        let provider: String?
        let readings: [Reading]

        init(name: String, provider: String? = nil, readings: [Reading]) {
            self.name = name
            self.provider = provider
            self.readings = readings
        }
    }

    struct ContentState: Codable, Hashable {
        let providers: [Provider]
        let quotaTime: Double?
        var style: String? = nil
    }
}
