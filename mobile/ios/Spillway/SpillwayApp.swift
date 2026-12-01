import SwiftUI
import WebKit

@main
struct SpillwayApp: App {
    var body: some Scene {
        WindowGroup {
            CompanionView()
                .ignoresSafeArea(.container)
        }
    }
}

struct CompanionView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> CompanionController { CompanionController() }
    func updateUIViewController(_ controller: CompanionController, context: Context) {}
}

private enum CompanionTab: String, CaseIterable {
    case dashboard, activity, connection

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
    private let bridge = CompanionBridge()
    private let tabs = UITabBar()
    private let refresh = UIButton(configuration: .glass())
    private weak var web: WKWebView?

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "spillway")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = bridge
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.underPageBackgroundColor = .systemBackground
        self.web = web

        let host = UIView()
        view = host
        [web, tabs, refresh].forEach {
            $0.translatesAutoresizingMaskIntoConstraints = false
            host.addSubview($0)
        }
        tabs.delegate = self
        tabs.items = CompanionTab.allCases.enumerated().map { index, tab in
            UITabBarItem(title: tab.rawValue.capitalized, image: UIImage(systemName: tab.symbol), tag: index)
        }
        tabs.selectedItem = tabs.items?.first
        tabs.isHidden = true
        refresh.isHidden = true
        refresh.configuration?.image = UIImage(systemName: "arrow.clockwise")
        refresh.configuration?.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold)
        refresh.accessibilityLabel = "Refresh desktop data"
        refresh.addTarget(self, action: #selector(refreshData), for: .touchUpInside)

        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            web.topAnchor.constraint(equalTo: host.topAnchor),
            web.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            tabs.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            tabs.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            tabs.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -Self.tabBarHeight),
            refresh.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor, constant: 6),
            refresh.trailingAnchor.constraint(equalTo: host.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            refresh.widthAnchor.constraint(equalToConstant: 44),
            refresh.heightAnchor.constraint(equalTo: refresh.widthAnchor),
        ])

        bridge.controller = self
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            web.loadHTMLString("Spillway app assets are missing.", baseURL: nil)
            return
        }
        bridge.page = page
        config.userContentController.addUserScript(WKUserScript(
            source: "document.documentElement.style.setProperty('--native-tab-bar', '\(Self.tabBarHeight)px')",
            injectionTime: .atDocumentEnd, forMainFrameOnly: true
        ))
        web.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }

    func applyChrome(_ state: [String: String]) {
        overrideUserInterfaceStyle = switch state["scheme"] {
        case "dark": .dark
        case "light": .light
        default: .unspecified
        }
        setNeedsStatusBarAppearanceUpdate()
        if let accent = state["accent"], accent.count == 7, accent.first == "#",
           let rgb = UInt32(accent.dropFirst(), radix: 16) {
            let scale = CGFloat(UInt8.max)
            tabs.tintColor = UIColor(red: CGFloat((rgb >> 16) & 255) / scale,
                                     green: CGFloat((rgb >> 8) & 255) / scale,
                                     blue: CGFloat(rgb & 255) / scale, alpha: 1)
        }
        if let name = state["tab"], let tab = CompanionTab(rawValue: name),
           let index = CompanionTab.allCases.firstIndex(of: tab) {
            tabs.selectedItem = tabs.items?[index]
        }
        tabs.isHidden = state["editing"] == "true"
        refresh.isHidden = state["refresh"] == "hidden"
        refresh.isEnabled = state["refresh"] == "ready"
    }

    func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
        let tab = CompanionTab.allCases[item.tag]
        web?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('spillway-tab', {detail: '\(tab.rawValue)'}))")
    }

    @objc private func refreshData() {
        web?.evaluateJavaScript("window.dispatchEvent(new Event('spillway-refresh'))")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        overrideUserInterfaceStyle == .dark ? .lightContent : .default
    }
}
