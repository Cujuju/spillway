import Foundation
import LocalAuthentication
import UIKit
import UserNotifications
import WebKit
import VisionKit

final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class CompanionBridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    static let shared = CompanionBridge()
    weak var controller: CompanionController?
    var page: URL?
    var bundledPage: URL?
    /// A stored desktop page opened at launch before its desktop answered.
    var unverifiedPage: URL?
    private var activeID: UUID?
    private enum DesktopResult { case success, rejected, unreachable }
    private var results: [UUID: DesktopResult] = [:]
    /// Keeps the bundled page while pairing.
    private var holdBundled = false
    /// Keeps the shown page, whichever it is, from when its link form opens until Settings closes.
    private var holdForm = false
    var holdsPage: Bool { holdBundled || holdForm }
    private var startPairing = false
    private var visitedConnection = false
    private struct PendingLink {
        let id: UUID
        let code: String
        let pairing: Pairing
    }
    private var pendingLink: PendingLink?
    private var inFlightPairingCode: String?
    private var promotion: Task<Void, Never>?
    private var pendingConfirmations: Task<Void, Never>?
    private static let defaultRange = "7d"
    private var lastRange = defaultRange
    private var lastTab = "dashboard"
    private var lastSnapshot: CachedSnapshot? {
        didSet { SnapshotCache.save(lastSnapshot) }
    }
    private let quotaActivity = QuotaActivityController()
    private lazy var watch = WatchLink(displayOrder: { [quotaActivity] in quotaActivity.displayOrderJSON },
                                       refresh: { [weak self] in
        // Not `??`: nil from `refreshWatch` means success.
        guard let self else { return .desktopUnreachable }
        return await refreshWatch()
    })
    /// The shortest range; the watch shows quota only.
    private static let watchRange = "24h"
    private let localNetwork = LocalNetwork()
    /// LAN routes snapshots reported, by pairing address (`PairingStore.lanRoutes`).
    private lazy var learnedRoutes = PairingStore.lanRoutes()
    /// Pairing addresses whose last answer came over the LAN route.
    private var localAddresses: Set<String> = []
    private let pairingScanner = PairingScanner()
    private let pendingDismissalsKey = EarlyResetAcknowledgeRouter.pendingKey
    private let pendingDismissalsByDesktopKey = "pendingEarlyResetDismissalsByDesktop"
    private let pushTokenKey = "apnsDeviceTokenHex"
    private var syncedPushTokenDesktops: Set<UUID> = []
    private let ranges: Set<String> = ["24h", defaultRange, "30d", "90d"]
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 15
        config.httpShouldSetCookies = false
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    override init() {
        super.init()
        _ = watch
        warmActiveDesktop()
        NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.warmActiveDesktop()
                Task { [weak self] in await self?.flushPendingDismissals() }
            }
        }
        quotaActivity.watchRemoteStarts { [weak self] preferred in
            guard let self, let desktops = try? PairingStore.load(),
                  let desktop = desktops.first(where: { $0.id == preferred }) ?? desktops.first(where: { $0.id == self.activeID }) ?? desktops.first
            else { return nil }
            return (desktop.id, self.registrar(desktop))
        }
        quotaActivity.onAutoStart = { [weak self] in self?.controller?.refreshData() }
        EarlyResetAcknowledgeRouter.handler = { [weak self] items in
            await self?.acknowledgeEarlyResets(items)
        }
        Task { [weak self] in await self?.flushPendingDismissals() }
    }

    func updatePushToken(_ data: Data) {
        let hex = data.map { String(format: "%02x", $0) }.joined()
        let previous = UserDefaults.standard.string(forKey: pushTokenKey)
        if previous != hex {
            UserDefaults.standard.set(hex, forKey: pushTokenKey)
            syncedPushTokenDesktops.removeAll()
        }
        guard let desktops = try? PairingStore.load() else { return }
        for desktop in desktops {
            syncPushTokenIfNeeded(desktop)
        }
    }

    private func syncPushTokenIfNeeded(_ desktop: PairedDesktop) {
        guard !syncedPushTokenDesktops.contains(desktop.id),
              let token = UserDefaults.standard.string(forKey: pushTokenKey), !token.isEmpty else { return }
        syncedPushTokenDesktops.insert(desktop.id)
        let payload = "{\"token\":\"\(token)\",\"sandbox\":\(QuotaActivityController.sandbox ? "true" : "false")}"
        Task { [weak self] in
            guard let self else { return }
            do {
                let ready = try await self.confirmIfNeeded(desktop)
                _ = try await self.request(ready.pairing, operation: .registerPushToken(payload))
            } catch {
                self.syncedPushTokenDesktops.remove(desktop.id)
            }
        }
    }

    /// Clears the Live Activity early-reset view and delivered notifications, then syncs dismissal to desktop (and linked instances).
    func acknowledgeEarlyResets(_ items: [QuotaAttributes.EarlyResetItem]) async {
        await quotaActivity.clearEarlyResetAlert()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        guard !items.isEmpty else { return }
        mergePendingDismissals(items)
        await flushPendingDismissals()
        controller?.refreshData()
    }

    private func loadPendingDismissals() -> [QuotaAttributes.EarlyResetItem] {
        guard let data = UserDefaults.standard.data(forKey: pendingDismissalsKey),
              let decoded = try? JSONDecoder().decode([QuotaAttributes.EarlyResetItem].self, from: data) else { return [] }
        return decoded
    }

    private func savePendingDismissals(_ items: [QuotaAttributes.EarlyResetItem]) {
        if items.isEmpty {
            UserDefaults.standard.removeObject(forKey: pendingDismissalsKey)
        } else if let data = try? JSONEncoder().encode(items) {
            UserDefaults.standard.set(data, forKey: pendingDismissalsKey)
        }
    }

    private func mergePendingDismissals(_ incoming: [QuotaAttributes.EarlyResetItem]) {
        var existing = loadPendingDismissals()
        for item in incoming where !existing.contains(item) { existing.append(item) }
        savePendingDismissals(Array(existing.suffix(50)))
    }

    private func loadPendingDismissalsByDesktop() -> [String: [QuotaAttributes.EarlyResetItem]] {
        guard let data = UserDefaults.standard.data(forKey: pendingDismissalsByDesktopKey),
              let decoded = try? JSONDecoder().decode([String: [QuotaAttributes.EarlyResetItem]].self, from: data) else { return [:] }
        return decoded
    }

    private func savePendingDismissalsByDesktop(_ map: [String: [QuotaAttributes.EarlyResetItem]]) {
        let nonEmpty = map.filter { !$0.value.isEmpty }
        if nonEmpty.isEmpty {
            UserDefaults.standard.removeObject(forKey: pendingDismissalsByDesktopKey)
        } else if let data = try? JSONEncoder().encode(nonEmpty) {
            UserDefaults.standard.set(data, forKey: pendingDismissalsByDesktopKey)
        }
    }

    private func flushPendingDismissals() async {
        // Never wipe pending queues on a transient Keychain read error; only prune when PairingStore explicitly loads empty.
        guard let desktops = try? PairingStore.load() else { return }
        guard !desktops.isEmpty else {
            savePendingDismissalsByDesktop([:])
            return
        }
        let validIDs = Set(desktops.map { $0.id.uuidString })
        var byDesktop = loadPendingDismissalsByDesktop().filter { validIDs.contains($0.key) }
        let globalPending = loadPendingDismissals()
        if !globalPending.isEmpty {
            for desktop in desktops {
                let key = desktop.id.uuidString
                var queue = byDesktop[key] ?? []
                for item in globalPending where !queue.contains(item) { queue.append(item) }
                byDesktop[key] = Array(queue.suffix(50))
            }
            savePendingDismissalsByDesktop(byDesktop)
            savePendingDismissals([])
        }
        guard !byDesktop.isEmpty else { return }
        struct Payload: Encodable { let items: [QuotaAttributes.EarlyResetItem] }
        let ordered = desktops.sorted { lhs, rhs in
            if lhs.id == quotaActivity.boundDesktopID { return true }
            if rhs.id == quotaActivity.boundDesktopID { return false }
            if lhs.id == activeID { return true }
            if rhs.id == activeID { return false }
            return false
        }
        for desktop in ordered {
            let key = desktop.id.uuidString
            guard let queue = byDesktop[key], !queue.isEmpty,
                  let body = try? json(Payload(items: queue)) else { continue }
            do {
                let ready = try await confirmIfNeeded(desktop)
                _ = try await request(ready.pairing, operation: .dismissEarlyResets(body))
                var latest = loadPendingDismissalsByDesktop()
                latest[key] = (latest[key] ?? []).filter { !queue.contains($0) }
                savePendingDismissalsByDesktop(latest)
            } catch {
                continue
            }
        }
    }

    /// Starts the active desktop's Tailcat tunnel while the page loads, so its first request skips setup.
    private func warmActiveDesktop() {
        guard let desktops = try? PairingStore.load(),
              let desktop = desktops.first(where: { $0.id == activeID }) ?? desktops.first,
              desktop.pairing.transport == "tailcat" else { return }
        Tailcat.warm(desktop.pairing)
    }

    func handleUniversalLink(_ url: URL) {
        guard let pairing = try? Pairing.parse(url.absoluteString) else { return }
        let code = url.absoluteString
        guard code != pendingLink?.code, code != inFlightPairingCode else { return }
        pendingLink = PendingLink(id: UUID(), code: code, pairing: pairing)
        holdBundled = true
        if bundledPage == nil || page != bundledPage { startPairing = true }
        if bundledPage != nil && page != bundledPage {
            visitedConnection = false
            controller?.loadBundledUI()
        } else {
            controller?.notifyPairingLink()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        navigationAction.request.url == page && navigationAction.targetFrame?.isMainFrame == true ? .allow : .cancel
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == page,
              let body = message.body as? [String: String], let action = body["action"] else { return (nil, "Invalid app request.") }
        do {
            switch action {
            case "chrome":
                if let tab = body["tab"], tab == "dashboard" || tab == "graphs" || tab == "activity" || tab == "connection" {
                    lastTab = tab
                }
                self.controller?.applyChrome(body)
                self.controller?.desktopUIReady()
                if body["tab"] == "connection" {
                    visitedConnection = true
                    if body["form"] == "true" { holdForm = true }
                } else if holdsPage {
                    holdForm = false
                    if visitedConnection && !startPairing && pendingLink == nil && inFlightPairingCode == nil { holdBundled = false }
                    if !holdsPage, let activeID, let active = try? PairingStore.desktop(activeID) {
                        self.controller?.loadDesktopUI(active)
                    }
                }
                return ("null", nil)
            case "status":
                let desktops = try PairingStore.load()
                let desktop = desktops.first { $0.id == activeID } ?? desktops.first
                return (try json(desktop?.pairing.transport), nil)
            case "desktops":
                return (try desktopList(PairingStore.load()), nil)
            case "scanSupported":
                return (try json(DataScannerViewController.isSupported), nil)
            case "scan":
                guard page == bundledPage, let controller = self.controller else { throw CompanionError.cameraUnavailable }
                let code = try await pairingScanner.scan(from: controller, title: "Scan pairing QR code") { (try? Pairing.parse($0)) != nil }
                return (try json(code), nil)
            case "pendingPairingLink":
                guard page == bundledPage, let pending = pendingLink else { return ("null", nil) }
                startPairing = false
                let pairing = pending.pairing
                let destination = pairing.transport == "tailcat" ? nil : pairing.address
                return (try json(PendingPairingLink(id: pending.id, name: pairing.displayName, transport: pairing.transport, destination: destination)), nil)
            case "confirmPairingLink":
                guard page == bundledPage, let id = body["id"], let pending = pendingLink, pending.id.uuidString == id else {
                    throw CompanionError.listChanged
                }
                pendingLink = nil
                inFlightPairingCode = pending.code
                defer { inFlightPairingCode = nil }
                let (desktop, payload) = try await pair(pending.pairing)
                try finishPairing(desktop, payload: payload)
                return ("{\"snapshot\":\(payload)}", nil)
            case "dismissPairingLink":
                guard page == bundledPage, let id = body["id"], pendingLink?.id.uuidString == id else { return ("null", nil) }
                pendingLink = nil
                startPairing = false
                visitedConnection = false
                holdBundled = false
                if let activeID, let active = try PairingStore.desktop(activeID) {
                    self.controller?.loadDesktopUI(active)
                }
                return ("null", nil)
            case "pair":
                guard page == bundledPage else { throw CompanionError.invalidCode }
                let code = body["code"]
                inFlightPairingCode = code
                defer { inFlightPairingCode = nil }
                let (desktop, payload) = try await pair(Pairing.parse(code ?? ""))
                try finishPairing(desktop, payload: payload)
                return ("{\"snapshot\":\(payload)}", nil)
            case "addDesktop":
                if page != bundledPage {
                    startPairing = true
                    holdBundled = true
                    visitedConnection = false
                    self.controller?.loadBundledUI()
                }
                return ("null", nil)
            case "activityStatus":
                return (try json(quotaActivity.status), nil)
            case "displayOrder":
                return (quotaActivity.displayOrderJSON, nil)
            case "setDisplayOrder":
                guard let order = body["order"] else { return (nil, "Invalid display order.") }
                let desktops = (try? PairingStore.load()) ?? []
                let target = desktops.first(where: { $0.id == quotaActivity.boundDesktopID })
                    ?? desktops.first(where: { $0.id == activeID }) ?? desktops.first
                await quotaActivity.saveDisplayOrder(order, content: body["content"], desktopID: target?.id,
                                                     register: target.map(registrar))
                watch.displayOrderChanged()
                return ("null", nil)
            case "endActivity":
                // Tells the desktop to stop restarting it; an older desktop rejects this and the activity still ends.
                if let id = quotaActivity.boundDesktopID, let desktop = try? PairingStore.desktop(id) {
                    _ = try? await registrar(desktop)(QuotaActivityController.optOut)
                }
                await quotaActivity.end(declined: true)
                return ("null", nil)
            case "scrollLock":
                self.controller?.setScrollLocked(body["locked"] == "true")
                return ("null", nil)
            case "setActivityPreferences":
                guard let hidden = body["hidden"] else { return (nil, "Invalid Live Activity settings.") }
                let desktops = (try? PairingStore.load()) ?? []
                let target = desktops.first(where: { $0.id == quotaActivity.boundDesktopID })
                    ?? desktops.first(where: { $0.id == activeID }) ?? desktops.first
                try await quotaActivity.savePreferences(
                    hidden: hidden,
                    style: body["style"] ?? "bars",
                    content: body["content"],
                    desktopID: target?.id,
                    register: target.map(registrar)
                )
                return ("null", nil)
            case "setActivity":
                guard let content = body["content"], let hidden = body["hidden"] else { throw CompanionError.notPaired }
                let desktops = try PairingStore.load()
                guard let current = desktops.first(where: { $0.id == activeID }) ?? desktops.first else {
                    throw CompanionError.notPaired
                }
                let ready = try await confirmIfNeeded(current)
                try await quotaActivity.configure(desktopID: ready.id, content: content, hidden: hidden,
                                                  style: body["style"] ?? "bars", register: registrar(ready))
                return ("null", nil)
            case "forget":
                try await forget(body["id"])
                return ("null", nil)
            case "reorder":
                return (try reorder(body["ids"]), nil)
            case "snapshot":
                guard let range = body["range"], ranges.contains(range) else { return (nil, "Invalid time range.") }
                lastRange = range
                return (try await snapshot(range), nil)
            case "useResetCredit":
                guard let payload = body["payload"] else { return (nil, "Invalid reset request.") }
                let desktops = try PairingStore.load()
                guard let current = desktops.first(where: { $0.id == activeID }) ?? desktops.first else {
                    throw CompanionError.notPaired
                }
                let ready = try await confirmIfNeeded(current)
                return (try await request(ready.pairing, operation: .useResetCredit(payload)), nil)
            case "dismissEarlyResets":
                guard let payload = body["payload"] else { return (nil, "Invalid early-reset dismissal request.") }
                await quotaActivity.clearEarlyResetAlert()
                UNUserNotificationCenter.current().removeAllDeliveredNotifications()
                let desktops = try PairingStore.load()
                guard let current = desktops.first(where: { $0.id == activeID }) ?? desktops.first else {
                    throw CompanionError.notPaired
                }
                let ready = try await confirmIfNeeded(current)
                return (try await request(ready.pairing, operation: .dismissEarlyResets(payload)), nil)
            case "linkSpillway":
                guard let id = body["id"].flatMap(UUID.init(uuidString:)), let desktop = try PairingStore.desktop(id) else {
                    throw CompanionError.listChanged
                }
                return (try await linkSpillway(to: desktop, pasted: body["link"]), nil)
            case "resume":
                // No desktop answered yet on a cold launch, so the cached overview stands in until one does.
                if lastSnapshot == nil, let cached = SnapshotCache.load(), activeID == nil || activeID == cached.desktopID,
                   (try? PairingStore.desktop(cached.desktopID)) != nil, ranges.contains(cached.range) {
                    lastSnapshot = cached
                }
                guard let lastSnapshot, activeID == nil || lastSnapshot.desktopID == activeID else { return ("null", nil) }
                let resumeTab = lastTab == "graphs" && page != bundledPage ? "dashboard" : lastTab
                let tab = try json(resumeTab)
                let range = try json(lastRange)
                let loadedRange = try json(lastSnapshot.range)
                return ("{\"tab\":\(tab),\"range\":\(range),\"loadedRange\":\(loadedRange),\"snapshot\":\(lastSnapshot.payload)}", nil)
            default:
                return (nil, "Unknown app request.")
            }
        } catch {
            if let failure = error as? QuotaActivityController.Failure { return (nil, failure.rawValue) }
            return (nil, (error as? CompanionError)?.localizedDescription ?? CompanionError.unavailable.localizedDescription)
        }
    }

    /// Sends another Spillway's sign-in link to `desktop`, which links it. "null" when the scan is cancelled.
    private func linkSpillway(to desktop: PairedDesktop, pasted: String?) async throws -> String {
        var input = pasted
        if input == nil {
            guard let controller else { throw CompanionError.cameraUnavailable }
            input = try await pairingScanner.scan(from: controller, title: "Scan the other Spillway") { SignInLink($0) != nil }
        }
        guard let input else { return "null" }
        guard let link = SignInLink(input) else { throw CompanionError.invalidLink }
        // A linked machine can control every other, which a paired phone alone can't, so an unlocked phone isn't enough.
        let owner = LAContext()
        guard (try? await owner.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Link another Spillway to \(desktop.pairing.displayName)")) == true else {
            throw CompanionError.ownerUnconfirmed
        }
        let ready = try await confirmIfNeeded(desktop)
        do {
            return try await request(ready.pairing, operation: .linkSpillway(json(link)))
        } catch TransportFailure.status(404), TransportFailure.status(405) {
            throw CompanionError.desktopOutdated
        } catch TransportFailure.timeout {
            throw CompanionError.linkTimedOut
        }
    }

    private func finishPairing(_ desktop: PairedDesktop, payload: String) throws {
        holdBundled = pendingLink != nil
        startPairing = false
        visitedConnection = false
        let desktops = try PairingStore.load()
        // Seed only when the new desktop's page loads next; another active desktop keeps its cache.
        if payload != "null", activeID == nil || activeID == desktop.id {
            lastSnapshot = CachedSnapshot(payload: payload, range: Self.defaultRange, desktopID: desktop.id)
        }
        if let activeID, let active = desktops.first(where: { $0.id == activeID }) {
            controller?.loadDesktopUI(active)
        } else if desktops.count == 1, desktops[0].id == desktop.id {
            setActive(desktop)
        }
        if activeID == desktop.id {
            publishQuota(desktop, payload)
        }
    }

    private func registrar(_ desktop: PairedDesktop) -> QuotaActivityController.Register {
        { [weak self] payload in
            guard let self, try PairingStore.desktop(desktop.id) == desktop else { throw CompanionError.notPaired }
            let reply = try await self.request(desktop.pairing, operation: .registerActivity(payload))
            guard try PairingStore.desktop(desktop.id) == desktop else { throw CompanionError.notPaired }
            return reply
        }
    }

    private func desktopList(_ desktops: [PairedDesktop]) throws -> String {
        let list = desktops.map { desktop in
            let state: String = switch results[desktop.id] {
            case .rejected: "revoked"
            case .unreachable: "unreachable"
            case .success, nil: desktop.id == activeID ? "connected" : "standby"
            }
            let status = DesktopStatusStore.status(desktop.id)
            let details = DesktopList.Details(address: desktop.pairing.shownAddress, reachedAt: status?.reachedAt,
                                              failure: status?.failure, about: status?.about)
            return DesktopList.Desktop(id: desktop.id, name: desktop.pairing.displayName, transport: desktop.pairing.transport,
                                       state: state, local: localAddresses.contains(desktop.pairing.address), details: details)
        }
        defer { startPairing = false }
        return try json(DesktopList(desktops: list, canPair: page == bundledPage, startPairing: startPairing))
    }

    private func forget(_ rawID: String?) async throws {
        var desktops = try PairingStore.load()
        let id = if let rawID { UUID(uuidString: rawID) } else { activeID ?? desktops.first?.id }
        if rawID == nil && id == nil { return }
        guard let index = desktops.firstIndex(where: { $0.id == id }) else { throw CompanionError.listChanged }
        let desktop = desktops.remove(at: index)
        try PairingStore.save(desktops)
        DesktopUICache.remove(desktop.id)
        DesktopStatusStore.remove(desktop.id)
        // Best effort: stops the removed desktop restarting Live Activities on this phone.
        Task { [weak self] in
            _ = try? await self?.request(desktop.pairing, operation: .registerActivity(QuotaActivityController.optOut))
            // Re-pairing the same desktop meanwhile keeps its address, and so its tunnel.
            let repaired = (try? PairingStore.load())?.contains { $0.pairing.address == desktop.pairing.address } ?? true
            if desktop.pairing.transport == "tailcat", !repaired { Tailcat.forget(desktop.pairing) }
            if !repaired { self?.learnLanRoute(nil, address: desktop.pairing.address) }
        }
        results[desktop.id] = nil
        // Until a desktop answers after launch, any of them may be the source of the watch's quota.
        let mayBeQuotaSource = activeID == nil || activeID == desktop.id
        if activeID == desktop.id { activeID = nil }
        if desktops.isEmpty || lastSnapshot?.desktopID == desktop.id { lastSnapshot = nil }
        if desktops.isEmpty {
            watch.unpaired()
            await quotaActivity.end()
        } else {
            if mayBeQuotaSource { watch.clearQuota() }
            await quotaActivity.clearDesktop(desktop.id)
        }
        let removedDisplayedPage = page.map { DesktopUICache.contains($0, desktop: desktop.id) } ?? false
        if rawID == nil || desktops.isEmpty || removedDisplayedPage {
            controller?.loadBundledUI()
            // A desktop that is already active gets no setActive call, so load its UI here.
            if let activeID, let active = desktops.first(where: { $0.id == activeID }) { controller?.loadDesktopUI(active) }
        }
    }

    private func reorder(_ rawIDs: String?) throws -> String {
        let desktops = try PairingStore.load()
        guard let rawIDs else { throw CompanionError.listChanged }
        let parts = rawIDs.isEmpty ? [] : rawIDs.split(separator: ",", omittingEmptySubsequences: false)
        let ids = parts.compactMap { UUID(uuidString: String($0)) }
        let byID = Dictionary(uniqueKeysWithValues: desktops.map { ($0.id, $0) })
        guard ids.count == parts.count, ids.count == desktops.count, Set(ids) == Set(byID.keys) else {
            throw CompanionError.listChanged
        }
        let ordered = ids.compactMap { byID[$0] }
        try PairingStore.save(ordered)
        promote(lastRange)
        return try desktopList(ordered)
    }

    private func pair(_ pairing: Pairing) async throws -> (PairedDesktop, String) {
        var desktops = try PairingStore.load()
        let sameDesktop: (PairedDesktop) -> Bool = { $0.pairing.transport == pairing.transport && $0.pairing.address == pairing.address }
        let previous = desktops.first(where: sameDesktop)
        if let previous, previous.pairing.invitation == nil, pairing.deviceId != nil {
            let pendingPairing = try pairing.pending()
            do {
                _ = try await request(pendingPairing, operation: .confirm)
            } catch CompanionError.rejected {
                throw CompanionError.expiredCode
            }
            learnLanRoute(nil, address: pairing.address)
            desktops = try PairingStore.load()
            guard let index = desktops.firstIndex(where: sameDesktop), desktops[index] == previous else {
                throw CompanionError.listChanged
            }
            let ready = PairedDesktop(id: previous.id, pairing: pendingPairing.confirmed)
            desktops[index] = ready
            try PairingStore.save(desktops)
            DesktopStatusStore.remove(ready.id)
            let payload = try? await overview(ready, range: Self.defaultRange).1
            guard try PairingStore.desktop(ready.id) == ready else { throw CompanionError.notPaired }
            return (ready, payload ?? "null")
        }
        let payload: String?
        let pendingPairing: Pairing
        if pairing.deviceId == nil {
            payload = try await request(pairing, operation: .overview(Self.defaultRange))
            desktops = try PairingStore.load()
            guard desktops.first(where: sameDesktop) == previous else { throw CompanionError.listChanged }
            pendingPairing = pairing
        } else {
            payload = nil
            if let previous, previous.pairing.invitation == pairing.token, previous.pairing.deviceId == pairing.deviceId {
                pendingPairing = previous.pairing
            } else {
                pendingPairing = try pairing.pending()
            }
        }
        let pending = PairedDesktop(id: previous?.id ?? UUID(), pairing: pendingPairing)
        if let index = desktops.firstIndex(where: { $0.id == pending.id }) { desktops[index] = pending }
        else { desktops.append(pending) }
        try PairingStore.save(desktops)
        if previous != nil { DesktopStatusStore.remove(pending.id) }
        if let payload {
            results[pending.id] = .success
            DesktopStatusStore.reached(pending.id, payload: payload)
            return (pending, payload)
        }
        let previousResult = results[pending.id]
        do {
            let ready = try await confirmIfNeeded(pending)
            learnLanRoute(nil, address: pairing.address)
            let payload = try? await overview(ready, range: Self.defaultRange).1
            guard try PairingStore.desktop(ready.id) == ready else { throw CompanionError.notPaired }
            return (ready, payload ?? "null")
        } catch CompanionError.rejected {
            desktops = try PairingStore.load()
            if let index = desktops.firstIndex(of: pending) {
                let restored = previous == pending ? nil : previous
                if let restored { desktops[index] = restored }
                else { desktops.remove(at: index) }
                try PairingStore.save(desktops)
                results[pending.id] = restored == nil ? nil : previousResult
                if restored == nil && activeID == pending.id { activeID = nil }
            }
            throw CompanionError.expiredCode
        }
    }

    func confirmIfNeeded(_ desktop: PairedDesktop) async throws -> PairedDesktop {
        let stored = try PairingStore.desktop(desktop.id)
        let confirmed = PairedDesktop(id: desktop.id, pairing: desktop.pairing.confirmed)
        if stored == confirmed { return confirmed }
        guard stored == desktop else { throw CompanionError.notPaired }
        _ = try await request(desktop.pairing, operation: .confirm)
        var desktops = try PairingStore.load()
        guard let index = desktops.firstIndex(where: { $0.id == desktop.id }) else { throw CompanionError.notPaired }
        if desktops[index] == desktop {
            desktops[index] = confirmed
            try PairingStore.save(desktops)
        } else if desktops[index] != confirmed {
            throw CompanionError.notPaired
        }
        return confirmed
    }

    private func overview(_ desktop: PairedDesktop, range: String) async throws -> (PairedDesktop, String) {
        var ready = desktop
        do {
            ready = try await confirmIfNeeded(desktop)
            let payload = try await request(ready.pairing, operation: .overview(range))
            guard try PairingStore.desktop(ready.id) == ready else { throw CompanionError.notPaired }
            learnLanRoute(Self.lanRoute(payload), address: ready.pairing.address)
            results[ready.id] = .success
            DesktopStatusStore.reached(ready.id, payload: payload)
            return (ready, payload)
        } catch {
            if try PairingStore.desktop(ready.id) == ready {
                results[ready.id] = (error as? CompanionError) == .rejected ? .rejected : .unreachable
                DesktopStatusStore.failed(ready.id, error)
            }
            throw error
        }
    }

    private func snapshot(_ range: String) async throws -> String {
        while true {
            var desktops = try PairingStore.load()
            guard !desktops.isEmpty else { throw CompanionError.notPaired }
            let initialActive = activeID
            if let index = desktops.firstIndex(where: { $0.id == initialActive }) {
                desktops.insert(desktops.remove(at: index), at: 0)
            }
            var allRejected = true
            for desktop in desktops {
                do {
                    let (ready, payload) = try await overview(desktop, range: range)
                    guard activeID == initialActive || activeID == ready.id else { break }
                    let ordered = try PairingStore.load()
                    if range == lastRange { lastSnapshot = CachedSnapshot(payload: payload, range: range, desktopID: ready.id) }
                    setActive(ready)
                    publishQuota(ready, payload)
                    for desktop in ordered.drop(while: { $0.id != ready.id }).dropFirst() where results[desktop.id] != .rejected {
                        results[desktop.id] = nil
                    }
                    confirmPendingDesktops(ordered)
                    promote(range)
                    return payload
                } catch {
                    allRejected = allRejected && (error as? CompanionError) == .rejected
                    if activeID != initialActive { break }
                }
            }
            if activeID == initialActive { throw allRejected ? CompanionError.rejected : .unavailable }
        }
    }

    private func confirmPendingDesktops(_ desktops: [PairedDesktop]) {
        guard pendingConfirmations == nil else { return }
        let pending = desktops.filter { $0.id != activeID && $0.pairing.invitation != nil }
        guard !pending.isEmpty else { return }
        pendingConfirmations = Task {
            defer { pendingConfirmations = nil }
            for desktop in pending where desktop.id != activeID {
                do {
                    _ = try await confirmIfNeeded(desktop)
                } catch {
                    guard (try? PairingStore.desktop(desktop.id)) == desktop else { continue }
                    if (error as? CompanionError) == .rejected { results[desktop.id] = .rejected }
                    DesktopStatusStore.failed(desktop.id, error)
                }
            }
        }
    }

    private func higherPriority() throws -> [PairedDesktop] {
        guard let activeID else { return [] }
        let desktops = try PairingStore.load()
        guard let index = desktops.firstIndex(where: { $0.id == activeID }) else { return [] }
        return Array(desktops[..<index])
    }

    private func promote(_ range: String) {
        guard promotion == nil, let candidates = try? higherPriority(), !candidates.isEmpty else { return }
        promotion = Task {
            defer { promotion = nil }
            var ordered = candidates
            var remaining = candidates[...]
            while let desktop = remaining.popFirst() {
                let result = try? await overview(desktop, range: range)
                guard let current = try? higherPriority() else { return }
                if current.map(\.id) != ordered.map(\.id) {
                    ordered = current
                    remaining = current[...]
                } else if let (ready, payload) = result {
                    setActive(ready)
                    publishQuota(ready, payload)
                    controller?.refreshData()
                    return
                }
            }
        }
    }

    /// Passes the active desktop's quota on to the Live Activity and Apple Watch.
    private func publishQuota(_ desktop: PairedDesktop, _ payload: String) {
        // iOS refuses to start an activity from the background, and a refused start isn't retried until the next launch.
        let canStart = UIApplication.shared.applicationState != .background
        quotaActivity.sync(desktopID: desktop.id, hasQuota: canStart && Self.hasQuota(payload), register: registrar(desktop))
        syncPushTokenIfNeeded(desktop)
        Task { [weak self] in await self?.flushPendingDismissals() }
        if payload != "null" { watch.publish(payload: payload) }
    }

    /// Fetches quota for the watch, trying desktops in order as the page does. Nil once it is published.
    private func refreshWatch() async -> WatchUpdate.Problem? {
        do {
            _ = try await snapshot(Self.watchRange)
            return nil
        } catch CompanionError.notPaired, CompanionError.rejected {
            return .notPaired
        } catch {
            return .desktopUnreachable
        }
    }

    func scheduleWatchRefresh() { watch.scheduleRefresh() }
    func backgroundWatchRefresh() async { await watch.backgroundRefresh() }

    /// The snapshot has a quota reading for a Live Activity to show (a non-null `pool` in MobileSnapshot's `providerQuotaPools`).
    private static func hasQuota(_ payload: String) -> Bool {
        let snapshot = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any]
        let providers = snapshot?["providerQuotaPools"] as? [[String: Any]] ?? []
        return providers.contains { provider in
            (provider["columns"] as? [[String: Any]] ?? []).contains { $0["pool"] is [String: Any] }
        }
    }

    private func setActive(_ desktop: PairedDesktop) {
        guard activeID != desktop.id else { return }
        activeID = desktop.id
        if canLoadDesktopUI(desktop) { controller?.loadDesktopUI(desktop) }
    }

    /// The desktop that answered last; set before the page exists when Apple Watch launched the app.
    var activeDesktop: PairedDesktop? { activeID.flatMap { try? PairingStore.desktop($0) } }

    func canLoadDesktopUI(_ desktop: PairedDesktop) -> Bool {
        (page == bundledPage || (page != nil && page == unverifiedPage))
            && !holdsPage && activeID == desktop.id && (try? PairingStore.desktop(desktop.id)) == desktop
    }

    /// The snapshot's LAN route (`MobileSnapshot.lan`); nil when the desktop has none or the snapshot predates LAN routes.
    private static func lanRoute(_ payload: String) -> LanRoute? {
        struct Envelope: Decodable { let lan: LanRoute? }
        let route = (try? JSONDecoder().decode(Envelope.self, from: Data(payload.utf8)))?.lan
        return route?.isValid == true ? route : nil
    }

    private func learnLanRoute(_ route: LanRoute?, address: String) {
        guard learnedRoutes[address] != route else { return }
        var routes = learnedRoutes
        routes[address] = route
        guard (try? PairingStore.saveLanRoutes(routes)) != nil else { return }
        learnedRoutes = routes
    }

    /// Tries the desktop's LAN route, then the pairing's transport. A pairing being confirmed uses only its own code's route.
    func request(_ pairing: Pairing, operation: CompanionRequest) async throws -> String {
        if let route = pairing.invitation == nil ? learnedRoutes[pairing.address] ?? pairing.lan : pairing.lan,
           let payload = try await localNetwork.request(route, pairing: pairing, operation: operation) {
            localAddresses.insert(pairing.address)
            return payload
        }
        localAddresses.remove(pairing.address)
        return try await remoteRequest(pairing, operation: operation)
    }

    private func remoteRequest(_ pairing: Pairing, operation: CompanionRequest) async throws -> String {
        if pairing.transport == "tailcat" { return try await Tailcat.request(pairing, operation: operation) }
        var request = URLRequest(url: try pairing.url(for: operation), cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = operation.method
        switch operation {
        case .confirm:
            request.setValue(pairing.invitation, forHTTPHeaderField: "X-Spillway-Pairing-Code")
        case .registerActivity(let payload), .useResetCredit(let payload), .linkSpillway(let payload),
             .dismissEarlyResets(let payload), .registerPushToken(let payload):
            request.httpBody = Data(payload.utf8)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        case .overview, .ui:
            break
        }
        request.setValue("Bearer " + pairing.token, forHTTPHeaderField: "Authorization")
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: request) }
        catch let error as URLError where error.code != .cancelled { throw TransportFailure(error) }
        guard let response = response as? HTTPURLResponse else { throw TransportFailure.invalid }
        if response.statusCode == 401 { throw CompanionError.rejected }
        guard response.statusCode == 200 else { throw TransportFailure.status(response.statusCode) }
        guard response.mimeType == "application/json", let payload = String(data: data, encoding: .utf8) else {
            throw TransportFailure.invalid
        }
        return payload
    }

    private func json<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }
}
