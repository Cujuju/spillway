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
                let (pairing, payload) = try await pair(Pairing.parse(body["code"] ?? ""))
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
                let ready = try await confirmIfNeeded(pairing)
                if pairing.invitation != nil { self.controller?.loadDesktopUI(ready) }
                return (try await request(ready, operation: .overview(range)), nil)
            default:
                return (nil, "Unknown app request.")
            }
        } catch {
            return (nil, (error as? CompanionError)?.localizedDescription ?? CompanionError.unavailable.localizedDescription)
        }
    }

    private func pair(_ pairing: Pairing) async throws -> (Pairing, String) {
        if pairing.deviceId == nil {
            let payload = try await request(pairing, operation: .overview("7d"))
            try PairingStore.save(pairing)
            return (pairing, payload)
        }
        let previous = try PairingStore.load()
        let pending: Pairing
        if let previous, previous.invitation == pairing.token, previous.deviceId == pairing.deviceId {
            pending = previous
        } else {
            pending = try pairing.pending()
        }
        try PairingStore.save(pending)
        do {
            let ready = try await confirmIfNeeded(pending)
            let payload = try? await request(ready, operation: .overview("7d"))
            return (ready, payload ?? "null")
        } catch CompanionError.rejected {
            if try PairingStore.load() == pending {
                if let previous, previous != pending { try PairingStore.save(previous) }
                else { try PairingStore.forget() }
            }
            throw CompanionError.expiredCode
        }
    }

    func confirmIfNeeded(_ pairing: Pairing) async throws -> Pairing {
        guard pairing.invitation != nil else { return pairing }
        _ = try await request(pairing, operation: .confirm)
        let stored = try PairingStore.load()
        if stored == pairing { try PairingStore.save(pairing.confirmed) }
        else if stored != pairing.confirmed { throw CompanionError.notPaired }
        return pairing.confirmed
    }

    func request(_ pairing: Pairing, operation: CompanionRequest) async throws -> String {
        if pairing.transport == "tailcat" { return try await Tailcat.request(pairing, operation: operation) }
        var request = URLRequest(url: try pairing.url(for: operation), cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = operation.method
        if case .confirm = operation {
            request.setValue(pairing.invitation, forHTTPHeaderField: "X-Spillway-Pairing-Code")
        }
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
