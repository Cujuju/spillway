import ActivityKit
import AppIntents
import Foundation

struct QuotaAttributes: ActivityAttributes {
    /// The phone's ID for the desktop that started the activity; nil from desktops older than push-start tagging.
    var origin: String? = nil
    /// Unix seconds when the activity started; iOS's 8-hour limit counts from it. Nil on activities started before this field.
    var startedAt: Double? = nil

    struct Reading: Codable, Hashable {
        let label: String
        let remaining: Double?
        var capped: Bool? = nil

        var isCapped: Bool { capped == true }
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

    struct EarlyResetItem: Codable, Hashable {
        let provider: String
        let accountKey: String
        let windowKey: String
        let resetAt: Double
    }

    struct EarlyResetAlert: Codable, Hashable {
        let title: String
        let body: String
        let detectedAt: Double
        let items: [EarlyResetItem]
    }

    struct ContentState: Codable, Hashable {
        let providers: [Provider]
        let quotaTime: Double?
        var style: String? = nil
        var earlyReset: EarlyResetAlert? = nil
    }
}

/// Main-app hook invoked by `AcknowledgeEarlyResetIntent` when the user taps Acknowledge on the Live Activity.
@MainActor
enum EarlyResetAcknowledgeRouter {
    static var handler: (([QuotaAttributes.EarlyResetItem]) async -> Void)?
}

/// Interactive Live Activity button intent; executes in the main app process to clear the alert and sync dismissal.
struct AcknowledgeEarlyResetIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Acknowledge Early Reset"
    static var description = IntentDescription("Clears the early reset notification and returns to the live quota view.")

    @Parameter(title: "Items")
    var payload: String

    init() {
        self.payload = "[]"
    }

    init(items: [QuotaAttributes.EarlyResetItem]) {
        if let data = try? JSONEncoder().encode(items), let text = String(data: data, encoding: .utf8) {
            self.payload = text
        } else {
            self.payload = "[]"
        }
    }

    func perform() async throws -> some IntentResult {
        let items = (try? JSONDecoder().decode([QuotaAttributes.EarlyResetItem].self, from: Data(payload.utf8))) ?? []
        await MainActor.run {
            // Clear the Live Activity banner immediately even before the network call completes.
            Task {
                for activity in Activity<QuotaAttributes>.activities {
                    var state = activity.content.state
                    if state.earlyReset != nil {
                        state.earlyReset = nil
                        await activity.update(ActivityContent(state: state, staleDate: nil))
                    }
                }
            }
        }
        if let handler = await MainActor.run(body: { EarlyResetAcknowledgeRouter.handler }) {
            await handler(items)
        }
        return .result()
    }
}
