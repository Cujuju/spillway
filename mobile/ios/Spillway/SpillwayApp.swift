import SwiftUI
import WebKit

@main
struct SpillwayApp: App {
    private let bridge = CompanionBridge()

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
    }
}

struct CompanionView: UIViewControllerRepresentable {
    let bridge: CompanionBridge

    func makeUIViewController(context: Context) -> CompanionController { CompanionController(bridge: bridge) }
    func updateUIViewController(_ controller: CompanionController, context: Context) {}
}

private enum CompanionTab: String, CaseIterable {
    case dashboard, activity, connection

    var title: String { self == .connection ? "Settings" : rawValue.capitalized }

    var symbol: String {
        switch self {
        case .dashboard: "gauge.with.dots.needle.67percent"
        case .activity: "waveform.path"
        case .connection: "gearshape"
        }
    }
}

final class CompanionController: UIViewController, UITabBarDelegate {
    private static let tabBarHeight: CGFloat = 49
    private static let desktopUIStartupTimeout = Duration.seconds(5)
    private let bridge: CompanionBridge
    private let desktopUIRoot = FileManager.default.temporaryDirectory.appendingPathComponent("spillway-desktop-ui", isDirectory: true)
    private var startupCheck: Task<Void, Never>?

    private struct DesktopUI: Decodable {
        let javascript: String
        let stylesheet: String
    }
    private let tabs = UITabBar()
    private let titleBar = UINavigationBar()
    private let titleItem = UINavigationItem()
    private let refresh = UIRefreshControl()
    private weak var web: WKWebView?
    private var webBelowTitle: NSLayoutConstraint!
    private var webBelowStatus: NSLayoutConstraint!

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
        [web, titleBar, tabs].forEach {
            $0.translatesAutoresizingMaskIntoConstraints = false
            host.addSubview($0)
        }
        tabs.delegate = self
        tabs.items = CompanionTab.allCases.enumerated().map { index, tab in
            UITabBarItem(title: tab.title, image: UIImage(systemName: tab.symbol), tag: index)
        }
        tabs.selectedItem = tabs.items?.first
        tabs.isHidden = true
        let appearance = UINavigationBarAppearance()
        appearance.configureWithTransparentBackground()
        titleBar.standardAppearance = appearance
        titleBar.scrollEdgeAppearance = appearance
        titleBar.isHidden = true
        titleBar.setItems([titleItem], animated: false)
        refresh.addTarget(self, action: #selector(refreshData), for: .valueChanged)

        webBelowTitle = web.topAnchor.constraint(equalTo: titleBar.bottomAnchor)
        webBelowStatus = web.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor)
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            webBelowStatus,
            web.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            tabs.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            tabs.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -Self.tabBarHeight),
            titleBar.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor),
            titleBar.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            titleBar.trailingAnchor.constraint(equalTo: host.trailingAnchor),
        ])

        bridge.controller = self
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            web.loadHTMLString("Spillway app assets are missing.", baseURL: nil)
            return
        }
        bridge.bundledPage = page
        try? FileManager.default.removeItem(at: desktopUIRoot)
        config.userContentController.addUserScript(WKUserScript(
            source: "document.documentElement.style.setProperty('--native-tab-bar', '\(Self.tabBarHeight)px')",
            injectionTime: .atDocumentEnd, forMainFrameOnly: true
        ))
        loadBundledUI()
    }

    func loadBundledUI() {
        startupCheck?.cancel()
        guard let page = bridge.bundledPage, bridge.page != page else { return }
        load(page)
        try? FileManager.default.removeItem(at: desktopUIRoot)
    }

    func loadDesktopUI(_ saved: PairedDesktop) {
        Task { [weak self] in
            guard let self, let shell = bridge.bundledPage,
                  bridge.canLoadDesktopUI(saved),
                  let ready = try? await bridge.confirmIfNeeded(saved),
                  let payload = try? await bridge.request(ready.pairing, operation: .ui),
                  bridge.canLoadDesktopUI(ready),
                  let ui = try? JSONDecoder().decode(DesktopUI.self, from: Data(payload.utf8)),
                  !ui.javascript.isEmpty, !ui.stylesheet.isEmpty else { return }
            let folder = desktopUIRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
            let page = folder.appendingPathComponent("index.html")
            do {
                let files = FileManager.default
                try files.createDirectory(at: folder, withIntermediateDirectories: true)
                try files.copyItem(at: shell, to: page)
                try ui.javascript.write(to: folder.appendingPathComponent("app.js"), atomically: true, encoding: .utf8)
                try ui.stylesheet.write(to: folder.appendingPathComponent("app.css"), atomically: true, encoding: .utf8)
                load(page)
                startupCheck?.cancel()
                startupCheck = Task { [weak self] in
                    do { try await Task.sleep(for: Self.desktopUIStartupTimeout) }
                    catch { return }
                    self?.loadBundledUI()
                }
            } catch {
                try? FileManager.default.removeItem(at: folder)
            }
        }
    }

    func desktopUIReady() {
        startupCheck?.cancel()
        startupCheck = nil
    }

    private func load(_ page: URL) {
        bridge.page = page
        web?.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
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

        if let name = state["tab"], let tab = CompanionTab(rawValue: name),
           let index = CompanionTab.allCases.firstIndex(of: tab) {
            tabs.selectedItem = tabs.items?[index]
            let showTitle = tab == .connection && state["subpage"] != "true"
            titleBar.isHidden = !showTitle
            if webBelowTitle.isActive != showTitle {
                if showTitle {
                    webBelowStatus.isActive = false
                    webBelowTitle.isActive = true
                } else {
                    webBelowTitle.isActive = false
                    webBelowStatus.isActive = true
                }
            }
            titleItem.title = showTitle ? tab.title : nil
        }
        tabs.isHidden = state["editing"] == "true"
        let mode = state["refresh"]
        if mode != "busy", refresh.isRefreshing { refresh.endRefreshing() }
        let control = mode == "hidden" ? nil : refresh
        if web?.scrollView.refreshControl !== control { web?.scrollView.refreshControl = control }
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
