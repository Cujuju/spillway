import Foundation
import UIKit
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
    weak var controller: CompanionController?
    var page: URL?
    var bundledPage: URL?
    private let pairingScanner = PairingScanner()
    private let ranges: Set<String> = ["24h", "7d", "30d", "90d"]
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 15
        config.httpShouldSetCookies = false
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        navigationAction.request.url == page && navigationAction.targetFrame?.isMainFrame == true ? .allow : .cancel
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == page,
              let body = message.body as? [String: String], let action = body["action"] else { return (nil, "Invalid app request.") }
        do {
            switch action {
            case "chrome":
                self.controller?.applyChrome(body)
                self.controller?.desktopUIReady()
                return ("null", nil)
            case "status":
                return (try json(PairingStore.load()?.transport), nil)
            case "scanSupported":
                return (try json(DataScannerViewController.isSupported), nil)
            case "scan":
                guard page == bundledPage, let controller = self.controller else { throw CompanionError.cameraUnavailable }
                return (try await json(pairingScanner.scan(from: controller)), nil)
            case "pair":
                guard page == bundledPage else { throw CompanionError.invalidCode }
                let pairing = try Pairing.parse(body["code"] ?? "")
                let payload = try await request(pairing, range: "7d")
                try PairingStore.save(pairing)
                self.controller?.loadDesktopUI(pairing)
                let mode = try json(pairing.transport)
                return ("{\"transport\":\(mode),\"snapshot\":\(payload)}", nil)
            case "forget":
                try PairingStore.forget()
                self.controller?.loadBundledUI()
                return ("null", nil)
            case "snapshot":
                guard let range = body["range"], ranges.contains(range) else { return (nil, "Invalid time range.") }
                guard let pairing = try PairingStore.load() else { throw CompanionError.notPaired }
                return (try await request(pairing, range: range), nil)
            default:
                return (nil, "Unknown app request.")
            }
        } catch {
            return (nil, (error as? CompanionError)?.localizedDescription ?? CompanionError.unavailable.localizedDescription)
        }
    }

    func request(_ pairing: Pairing, range: String?) async throws -> String {
        if pairing.transport == "tailcat" { return try await Tailcat.request(pairing, range: range) }
        var request = URLRequest(url: try pairing.url(range: range), cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer " + pairing.token, forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw CompanionError.unavailable }
        if response.statusCode == 401 { throw CompanionError.rejected }
        guard response.statusCode == 200, response.mimeType == "application/json",
              let payload = String(data: data, encoding: .utf8) else { throw CompanionError.unavailable }
        return payload
    }

    private func json<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }
}
