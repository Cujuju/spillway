import Foundation
import Observation
import WatchConnectivity
import WidgetKit

@MainActor
@Observable
final class WatchModel: NSObject, WCSessionDelegate {
    /// How long a background launch waits for the phone's data to be handed over.
    private static let deliveryPolls = 20
    private static let deliveryPoll = Duration.milliseconds(250)

    /// Raising the wrist refreshes only a reading older than this; the desktop polls providers no faster.
    private static let freshFor: TimeInterval = 60

    /// Time for the phone to try two desktops, at 15 seconds each. A later reply still applies.
    private static let replyDeadline = Duration.seconds(30)

    private(set) var quota: WatchQuota?
    private(set) var problem: WatchUpdate.Problem?
    private(set) var refreshing = false
    @ObservationIgnored private var sentAt = Date.distantPast
    @ObservationIgnored private var refreshOnActivation = false
    @ObservationIgnored private var attempts = 0
    private let session = WCSession.default

    override init() {
        super.init()
        if let saved = QuotaStorage.load() {
            quota = saved.quota
            problem = saved.problem
            sentAt = saved.sentAt
        }
        session.delegate = self
        session.activate()
    }

    func refreshIfStale() {
        if problem != nil || Date().timeIntervalSince(sentAt) > Self.freshFor { refresh() }
    }

    /// Asks the iPhone for current quota, launching its app if needed.
    func refresh() {
        guard session.activationState == .activated else {
            refreshOnActivation = true
            return
        }
        guard !refreshing else { return }
        refreshing = true
        attempts += 1
        let attempt = attempts
        Task {
            try? await Task.sleep(for: Self.replyDeadline)
            if refreshing, attempt == attempts { finish(nil) }
        }
        session.sendMessage(WatchMessage.refresh) { reply in
            let update = WatchMessage.decode(reply)
            Task { @MainActor in self.finish(update) }
        } errorHandler: { _ in
            Task { @MainActor in self.finish(nil) }
        }
    }

    /// Keeps a background launch alive until the phone's data has arrived.
    func receivePending() async {
        for _ in 0..<Self.deliveryPolls where session.activationState != .activated || session.hasContentPending {
            try? await Task.sleep(for: Self.deliveryPoll)
        }
    }

    private func finish(_ update: WatchUpdate?) {
        refreshing = false
        if let update { apply(update) } else { problem = .phoneUnreachable }
    }

    /// Updates can arrive out of order across WatchConnectivity's channels, so an older one is dropped.
    private func apply(_ update: WatchUpdate) {
        guard update.sentAt >= sentAt else { return }
        // A failed refresh carries no quota, so it must not outrank a quota update still on its way.
        if update.problem?.clearsQuota != false { sentAt = update.sentAt }
        problem = update.problem
        let next = update.quota ?? (update.problem?.clearsQuota == false ? quota : nil)
        let renamed = next?.pools.map { [$0.id, $0.name] } != quota?.pools.map { [$0.id, $0.name] }
        let changed = next != quota
        quota = next
        QuotaStorage.save(WatchUpdate(sentAt: sentAt, quota: next, problem: problem))
        if changed { WidgetCenter.shared.reloadAllTimelines() }
        if renamed { WidgetCenter.shared.invalidateConfigurationRecommendations() }
    }

    private nonisolated func receive(_ message: [String: Any]) {
        guard let update = WatchMessage.decode(message) else { return }
        Task { @MainActor in apply(update) }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        receive(session.receivedApplicationContext)
        Task { @MainActor in
            guard refreshOnActivation, state == .activated else { return }
            refreshOnActivation = false
            refresh()
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        guard session.isReachable else { return }
        Task { @MainActor in if problem == .phoneUnreachable { refresh() } }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) { receive(context) }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) { receive(userInfo) }
}
