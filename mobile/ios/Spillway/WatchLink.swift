import BackgroundTasks
import UIKit
import WatchConnectivity

/// Forwards desktop quota to the Apple Watch app, which has no connection of its own to any desktop.
@MainActor
final class WatchLink: NSObject, WCSessionDelegate {
    nonisolated static let refreshTask = "com.cujuju.spillway.watch-refresh"
    /// Earliest gap between background refreshes. A 5-hour window moves at most a tenth in this time; iOS picks the actual moment.
    private static let refreshInterval: TimeInterval = 30 * 60

    private struct DisplayOrder: Decodable {
        var providers: [String]?
        var accounts: [String: [String]]?
    }

    private struct Envelope: Decodable { let watch: WatchQuota? }

    /// WatchConnectivity's reply blocks may be called from any thread but predate Sendable.
    private struct Reply: @unchecked Sendable { let send: ([String: Any]) -> Void }

    private let session = WCSession.default
    /// Asks a desktop for quota now; the result arrives through `publish` before it returns.
    private let refresh: () async -> WatchUpdate.Problem?
    private let displayOrder: () -> String
    /// In the desktop's order, so a changed display order can be applied again.
    private var quota: WatchQuota?
    private var update: WatchUpdate?
    private var complicationPools: [WatchQuota.Pool]?

    init(displayOrder: @escaping () -> String, refresh: @escaping () async -> WatchUpdate.Problem?) {
        self.displayOrder = displayOrder
        self.refresh = refresh
        super.init()
        guard WCSession.isSupported() else { return }
        session.delegate = self
        session.activate()
    }

    /// Sends the quota in a desktop's snapshot. A desktop from before the watch app sends none.
    func publish(payload: String) {
        quota = (try? JSONDecoder().decode(Envelope.self, from: Data(payload.utf8)))?.watch
        send(quota == nil ? WatchUpdate(problem: .desktopOutdated) : WatchUpdate(quota: ordered()))
    }

    func displayOrderChanged() {
        guard quota != nil else { return }
        send(WatchUpdate(quota: ordered()))
    }

    func unpaired() {
        quota = nil
        send(WatchUpdate(problem: .notPaired))
    }

    func clearQuota() {
        quota = nil
        send(WatchUpdate())
    }

    func scheduleRefresh() {
        guard WCSession.isSupported(), session.activationState == .activated, session.isComplicationEnabled else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshTask)
        request.earliestBeginDate = Date(timeIntervalSinceNow: Self.refreshInterval)
        try? BGTaskScheduler.shared.submit(request)
    }

    func backgroundRefresh() async {
        scheduleRefresh()
        _ = await refresh()
    }

    private func send(_ next: WatchUpdate) {
        update = next
        flush()
    }

    private func flush() {
        guard let update, session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        let message = WatchMessage.encode(update)
        do { try session.updateApplicationContext(message) }
        catch { NSLog("[watch] update failed: %@", error.localizedDescription) }
        // A context waits for the watch app to run; a complication transfer launches it, within a daily budget.
        guard session.isComplicationEnabled, session.remainingComplicationUserInfoTransfers > 0,
              update.quota?.pools != complicationPools else { return }
        complicationPools = update.quota?.pools
        session.transferCurrentComplicationUserInfo(message)
    }

    /// The phone's saved order: listed providers and accounts first, the rest as the desktop sent them.
    private func ordered() -> WatchQuota? {
        guard var quota else { return nil }
        let order = try? JSONDecoder().decode(DisplayOrder.self, from: Data(displayOrder().utf8))
        quota.pools = Self.sorted(quota.pools, by: order?.providers ?? []) { [$0.provider] }
        for index in quota.pools.indices {
            let saved = order?.accounts?[quota.pools[index].provider] ?? []
            quota.pools[index].accounts = Self.sorted(quota.pools[index].accounts, by: saved) { [$0.id, $0.label] }
        }
        return quota
    }

    private static func sorted<Item>(_ items: [Item], by saved: [String], keys: (Item) -> [String]) -> [Item] {
        let ranks = items.map { item in keys(item).lazy.compactMap { saved.firstIndex(of: $0) }.first ?? saved.count }
        return items.indices.sorted { (ranks[$0], $0) < (ranks[$1], $1) }.map { items[$0] }
    }

    private func answer(_ reply: Reply) async {
        // The watch's message launches the app in the background, where iOS may suspend it mid-request.
        let task = UIApplication.shared.beginBackgroundTask()
        defer { UIApplication.shared.endBackgroundTask(task) }
        let problem = await refresh()
        reply.send(WatchMessage.encode(problem.map { WatchUpdate(problem: $0) } ?? update ?? WatchUpdate(problem: .desktopUnreachable)))
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any],
                             replyHandler: @escaping ([String: Any]) -> Void) {
        let reply = Reply(send: replyHandler)
        guard WatchMessage.isRefresh(message) else { return reply.send([:]) }
        Task { await answer(reply) }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        Task { @MainActor in
            flush()
            scheduleRefresh()
        }
    }

    /// Runs when the watch app is installed or its complication is added.
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in
            flush()
            scheduleRefresh()
        }
    }

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    /// The user switched to another watch.
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
}
