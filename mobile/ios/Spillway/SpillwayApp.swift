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

final class CompanionController: UIViewController {
    private let bridge = CompanionBridge()

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "spillway")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = bridge
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.underPageBackgroundColor = .systemBackground
        view = web

        bridge.controller = self
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            web.loadHTMLString("Spillway app assets are missing.", baseURL: nil)
            return
        }
        bridge.page = page
        web.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        overrideUserInterfaceStyle == .dark ? .lightContent : .default
    }
}
