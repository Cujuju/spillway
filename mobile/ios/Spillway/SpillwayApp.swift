import CryptoKit
import SwiftUI
import UIKit
import UserNotifications
import WebKit

final class SpillwayAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static let earlyResetCategory = "EARLY_RESET"
    static let acknowledgeAction = "ACKNOWLEDGE_EARLY_RESET"
    private var pendingToken: Data?
    var onPushToken: ((Data) -> Void)? {
        didSet {
            if let token = pendingToken, let handler = onPushToken {
                pendingToken = nil
                handler(token)
            }
        }
    }
    var onAcknowledgeEarlyResets: (([QuotaAttributes.EarlyResetItem]) async -> Void)?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Ensure CompanionBridge registers EarlyResetAcknowledgeRouter.handler even on cold background LiveActivityIntent launches.
        let bridge = CompanionBridge.shared
        onPushToken = { token in
            Task { @MainActor in bridge.updatePushToken(token) }
        }
        onAcknowledgeEarlyResets = { items in
            await bridge.acknowledgeEarlyResets(items)
        }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let ack = UNNotificationAction(identifier: Self.acknowledgeAction, title: "Acknowledge", options: [])
        let category = UNNotificationCategory(identifier: Self.earlyResetCategory, actions: [ack], intentIdentifiers: [], options: [])
        center.setNotificationCategories([category])
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async { application.registerForRemoteNotifications() }
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        if let onPushToken { onPushToken(deviceToken) }
        else { pendingToken = deviceToken }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        guard let raw = userInfo["earlyResets"],
              let data = try? JSONSerialization.data(withJSONObject: raw),
              let items = try? JSONDecoder().decode([QuotaAttributes.EarlyResetItem].self, from: data) else { return }
        await onAcknowledgeEarlyResets?(items)
    }
}

@main
struct SpillwayApp: App {
    @UIApplicationDelegateAdaptor(SpillwayAppDelegate.self) private var appDelegate
    private let bridge = CompanionBridge.shared
    @Environment(\.scenePhase) private var phase

    init() {}

    var body: some Scene {
        WindowGroup {
            CompanionView(bridge: bridge)
                .ignoresSafeArea(.container)
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    guard let url = activity.webpageURL else { return }
                    bridge.handleUniversalLink(url)
                }
                .onOpenURL { url in
                    bridge.handleUniversalLink(url)
                }
        }
        .onChange(of: phase) { _, phase in
            if phase == .background { bridge.scheduleWatchRefresh() }
        }
        .backgroundTask(.appRefresh(WatchLink.refreshTask)) { await bridge.backgroundWatchRefresh() }
    }
}

struct CompanionView: UIViewControllerRepresentable {
    let bridge: CompanionBridge

    func makeUIViewController(context: Context) -> CompanionController { CompanionController(bridge: bridge) }
    func updateUIViewController(_ controller: CompanionController, context: Context) {}
}

private enum CompanionTab: String, CaseIterable {
    case dashboard, graphs, activity, connection

    static let withoutGraphs: [Self] = [.dashboard, .activity, .connection]
    var tag: Int { Self.allCases.firstIndex(of: self)! }
    var title: String { self == .connection ? "Settings" : rawValue.capitalized }

    var symbol: String {
        switch self {
        case .dashboard: "gauge.with.dots.needle.67percent"
        case .graphs: "chart.xyaxis.line"
        case .activity: "waveform.path"
        case .connection: "gearshape"
        }
    }
}

final class CompanionController: UIViewController, UITabBarDelegate {
    private static let tabBarHeight: CGFloat = 49
    private static let desktopUIStartupTimeout = Duration.seconds(5)
    private let bridge: CompanionBridge
    private var startupCheck: Task<Void, Never>?

    private struct DesktopUI: Decodable {
        let version: String?
        let javascript: String?
        let stylesheet: String?
    }
    private let tabs = UITabBar()
    private var visibleTabs: [CompanionTab] = []
    private let refresh = UIRefreshControl()
    private weak var web: WKWebView?

    init(bridge: CompanionBridge) {
        self.bridge = bridge
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "spillway")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = bridge
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.alwaysBounceVertical = true
        // Transparent until painted, so a page load or overscroll shows the theme background behind it.
        web.isOpaque = false
        web.backgroundColor = .clear
        web.underPageBackgroundColor = .clear
        self.web = web

        let host = UIView()
        host.backgroundColor = .systemBackground
        view = host
        [web, tabs].forEach {
            $0.translatesAutoresizingMaskIntoConstraints = false
            host.addSubview($0)
        }
        tabs.delegate = self
        updateTabs(CompanionTab.withoutGraphs)
        tabs.isHidden = true
        refresh.addTarget(self, action: #selector(refreshData), for: .valueChanged)

        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            web.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor),
            web.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            tabs.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            tabs.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -Self.tabBarHeight),
        ])

        bridge.controller = self
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            web.loadHTMLString("Spillway app assets are missing.", baseURL: nil)
            return
        }
        bridge.bundledPage = page
        let legacyDesktopUI = FileManager.default.temporaryDirectory.appendingPathComponent("spillway-desktop-ui", isDirectory: true)
        try? FileManager.default.removeItem(at: legacyDesktopUI)
        config.userContentController.addUserScript(WKUserScript(
            source: "document.documentElement.style.setProperty('--native-tab-bar', '\(Self.tabBarHeight)px')",
            injectionTime: .atDocumentEnd, forMainFrameOnly: true
        ))
        if !bridge.holdsPage,
           let desktop = try? PairingStore.load().first,
           let version = DesktopUICache.version(for: desktop.id),
           let cached = DesktopUICache.page(for: desktop.id, version: version, shell: page) {
            load(cached)
            bridge.unverifiedPage = cached
            checkDesktopUIStartup(cached)
        } else {
            loadBundledUI()
        }
        if let active = bridge.activeDesktop { loadDesktopUI(active) }
    }

    func loadBundledUI() {
        startupCheck?.cancel()
        guard let page = bridge.bundledPage, bridge.page != page else { return }
        load(page)
    }

    func loadDesktopUI(_ saved: PairedDesktop) {
        Task { [weak self] in
            guard let self, let shell = bridge.bundledPage,
                  bridge.canLoadDesktopUI(saved),
                  let ready = try? await bridge.confirmIfNeeded(saved) else { return }
            let have = DesktopUICache.version(for: ready.id)
            guard let payload = try? await bridge.request(ready.pairing, operation: .ui(have: have)),
                  bridge.canLoadDesktopUI(ready),
                  let ui = try? JSONDecoder().decode(DesktopUI.self, from: Data(payload.utf8)) else { return }
            let page: URL
            if let javascript = ui.javascript, let stylesheet = ui.stylesheet,
               !javascript.isEmpty, !stylesheet.isEmpty {
                let version = ui.version ?? SHA256.hash(data: Data("\(javascript)\0\(stylesheet)".utf8))
                    .map { String(format: "%02x", $0) }.joined()
                guard let stored = try? DesktopUICache.store(ready.id, version: version, javascript: javascript,
                                                            stylesheet: stylesheet, shell: shell) else { return }
                page = stored
            } else {
                guard ui.javascript == nil, ui.stylesheet == nil, let have, ui.version == have,
                      let stored = DesktopUICache.page(for: ready.id, version: have, shell: shell) else { return }
                page = stored
            }
            if page == bridge.page {
                bridge.unverifiedPage = nil
                return
            }
            load(page)
            checkDesktopUIStartup(page)
        }
    }

    private func checkDesktopUIStartup(_ page: URL) {
        startupCheck?.cancel()
        startupCheck = Task { [weak self] in
            do { try await Task.sleep(for: Self.desktopUIStartupTimeout) }
            catch { return }
            DesktopUICache.discard(page: page)
            self?.loadBundledUI()
        }
    }

    func desktopUIReady() {
        startupCheck?.cancel()
        startupCheck = nil
    }

    private func load(_ page: URL) {
        bridge.unverifiedPage = nil
        bridge.page = page
        updateTabs(CompanionTab.withoutGraphs)
        web?.scrollView.panGestureRecognizer.isEnabled = true
        web?.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }

    func setScrollLocked(_ locked: Bool) {
        web?.scrollView.panGestureRecognizer.isEnabled = !locked
    }

    func applyChrome(_ state: [String: String]) {
        overrideUserInterfaceStyle = switch state["scheme"] {
        case "dark": .dark
        case "light": .light
        default: .unspecified
        }
        setNeedsStatusBarAppearanceUpdate()
        view.backgroundColor = color(state["background"]) ?? .systemBackground
        tabs.tintColor = color(state["accent"])

        let desired = state["graphs"] == "true" ? CompanionTab.allCases : CompanionTab.withoutGraphs
        updateTabs(desired, selecting: state["tab"].flatMap(CompanionTab.init(rawValue:)))
        tabs.isHidden = state["editing"] == "true"
        let mode = state["refresh"]
        if mode != "busy", refresh.isRefreshing { refresh.endRefreshing() }
        let control = mode == "hidden" ? nil : refresh
        if web?.scrollView.refreshControl !== control { web?.scrollView.refreshControl = control }
    }

    private func updateTabs(_ desired: [CompanionTab], selecting selected: CompanionTab? = nil) {
        let previous = tabs.selectedItem?.tag
        if desired != visibleTabs {
            visibleTabs = desired
            tabs.items = desired.map { tab in
                UITabBarItem(title: tab.title, image: UIImage(systemName: tab.symbol), tag: tab.tag)
            }
        }
        let index = selected?.tag ?? previous
        let item = tabs.items?.first(where: { $0.tag == index }) ?? tabs.items?.first
        if previous != item?.tag { web?.scrollView.panGestureRecognizer.isEnabled = true }
        tabs.selectedItem = item
    }

    private func color(_ value: String?) -> UIColor? {
        guard let value, value.count == 7, value.first == "#",
              let rgb = UInt32(value.dropFirst(), radix: 16) else { return nil }
        let scale = CGFloat(UInt8.max)
        return UIColor(red: CGFloat(UInt8(truncatingIfNeeded: rgb >> 16)) / scale,
                       green: CGFloat(UInt8(truncatingIfNeeded: rgb >> 8)) / scale,
                       blue: CGFloat(UInt8(truncatingIfNeeded: rgb)) / scale, alpha: 1)
    }

    func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
        let tab = CompanionTab.allCases[item.tag]
        web?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('spillway-tab', {detail: '\(tab.rawValue)'}))")
    }

    @objc func refreshData() {
        web?.evaluateJavaScript("window.dispatchEvent(new Event('spillway-refresh'))")
    }

    func notifyPairingLink() {
        web?.evaluateJavaScript("window.dispatchEvent(new Event('spillway-pairing'))")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        overrideUserInterfaceStyle == .dark ? .lightContent : .default
    }
}
