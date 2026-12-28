import Foundation
import Security

enum CompanionError: LocalizedError {
    case invalidCode, expiredCode, notPaired, rejected, unavailable, keychain, cameraUnavailable, cameraDenied, listChanged
    case invalidLink, linkTimedOut, desktopOutdated, ownerUnconfirmed

    var errorDescription: String? {
        switch self {
        case .invalidCode: "This pairing code is invalid. Copy a new one from Spillway desktop."
        case .expiredCode: "This pairing code has expired or been replaced. Open a new QR code on Spillway desktop."
        case .notPaired: "Pair with Spillway desktop first."
        case .rejected: "Desktop access was revoked. Remove the desktop in Settings and pair again."
        case .unavailable: "Couldn’t reach Spillway desktop. Check the desktop app and your connection."
        case .cameraUnavailable: "The camera is unavailable. Paste a pairing code instead."
        case .cameraDenied: "Allow camera access in iPhone Settings, or paste a pairing code."
        case .keychain: "The iPhone couldn’t access the stored pairing."
        case .listChanged: "The desktop list changed. Try again."
        case .invalidLink: "This isn’t a sign-in link. Get one from Settings → Instances on the other Spillway."
        case .linkTimedOut: "That desktop took too long to answer. Check its Settings → Instances before trying again."
        case .desktopOutdated: "Update Spillway on that desktop to link others from iPhone."
        case .ownerUnconfirmed: "Linking needs Face ID, Touch ID or your iPhone passcode."
        }
    }
}

enum CompanionRequest: Sendable {
    case overview(String)
    case ui(have: String?)
    case confirm
    case registerActivity(String)
    case useResetCredit(String)
    case linkSpillway(String)
    case dismissEarlyResets(String)
    case registerPushToken(String)

    var path: String {
        switch self {
        case .overview: "/v1/overview"
        case .ui: "/v1/ui"
        case .confirm: "/v1/pairing/confirm"
        case .registerActivity: "/v1/live-activity"
        case .useResetCredit: "/v1/reset-credit"
        case .linkSpillway: "/v1/link"
        case .dismissEarlyResets: "/v1/early-resets/dismiss"
        case .registerPushToken: "/v1/push-token"
        }
    }

    var method: String {
        switch self {
        case .confirm, .registerActivity, .useResetCredit, .linkSpillway, .dismissEarlyResets, .registerPushToken: "POST"
        case .overview, .ui: "GET"
        }
    }

    /// The request kind and argument `OperationFor` (mobile/transport/transport.go) takes.
    func lan(invitation: String?) -> (kind: String, argument: String) {
        switch self {
        case .overview(let range): ("overview", range)
        case .ui(let have): ("ui", have ?? "")
        case .confirm: ("confirm", invitation ?? "")
        case .registerActivity(let payload): ("activity", payload)
        case .useResetCredit(let payload): ("reset-credit", payload)
        case .linkSpillway(let payload): ("link", payload)
        case .dismissEarlyResets(let payload): ("dismiss-early-resets", payload)
        case .registerPushToken(let payload): ("push-token", payload)
        }
    }
}

/// A one-time sign-in link another Spillway showed (`webLoginUrl` in src/shared/webAccess.ts). The desktop validates the code.
struct SignInLink: Encodable {
    private static let fragmentPrefix = "login="
    let link: String

    init?(_ input: String) {
        let link = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URLComponents(string: link), url.scheme == "http" || url.scheme == "https", url.host?.isEmpty == false,
              let fragment = url.fragment, fragment.hasPrefix(Self.fragmentPrefix), fragment != Self.fragmentPrefix else { return nil }
        self.link = link
    }
}

struct Pairing: Codable, Sendable, Equatable {
    private static let desktopNameMax = 64
    private static let codePrefix = "spillway1."
    static let pairingHost = "spillway.cujuju.foo"
    static let pairingPath = "/pair"
    let version: Int
    let transport: String
    let address: String
    let token: String
    let deviceId: UUID?
    let invitation: String?
    let name: String?
    /// Tried before `transport`; codes from desktops without a LAN listener omit it.
    let lan: LanRoute?

    var displayName: String {
        if let name { return name }
        if transport == "simulator" { return "Simulator" }
        if transport == "tailscale", let label = URLComponents(string: address)?.host?.split(separator: ".").first {
            return String(label)
        }
        return "Spillway desktop"
    }

    /// Where requests go, safe to show. A Tailcat address embeds the tunnel's preshared key, so it shows none.
    var shownAddress: String? {
        guard transport != "tailcat", let url = URLComponents(string: address), let host = url.host else { return nil }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    func pending() throws -> Pairing {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw CompanionError.keychain
        }
        let credential = Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        return Pairing(version: version, transport: transport, address: address, token: credential,
                       deviceId: deviceId, invitation: token, name: name, lan: lan)
    }

    var confirmed: Pairing {
        Pairing(version: version, transport: transport, address: address, token: token, deviceId: nil, invitation: nil, name: name, lan: lan)
    }

    static func isPairingURL(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && url.host?.lowercased() == pairingHost && url.port == nil && url.path() == pairingPath
    }

    static func code(from url: URL) -> String? {
        guard isPairingURL(url), url.user == nil, url.password == nil, url.query == nil,
              let fragment = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedFragment,
              fragment.hasPrefix(codePrefix) else { return nil }
        return fragment
    }

    static func parse(_ input: String) throws -> Pairing {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = trimmed.hasPrefix(codePrefix) ? trimmed : URL(string: trimmed).flatMap { Self.code(from: $0) }
        guard let code, code.utf8.count <= 8192 else { throw CompanionError.invalidCode }
        var base64 = String(code.dropFirst(codePrefix.count)).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let bytes = Data(base64Encoded: base64), let pairing = try? JSONDecoder().decode(Pairing.self, from: bytes),
              pairing.version == 1, pairing.invitation == nil, pairing.token.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
            throw CompanionError.invalidCode
        }
        if let name = pairing.name {
            guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  name.unicodeScalars.count <= desktopNameMax,
                  name.rangeOfCharacter(from: .controlCharacters) == nil else { throw CompanionError.invalidCode }
        }
        if let lan = pairing.lan, !lan.isValid { throw CompanionError.invalidCode }
        if pairing.transport == "tailcat" {
            guard pairing.address.range(of: "^tc[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
                throw CompanionError.invalidCode
            }
        } else {
            _ = try pairing.url(for: .overview("7d"))
        }
        return pairing
    }

    func url(for operation: CompanionRequest) throws -> URL {
        guard var origin = URLComponents(string: address), origin.user == nil, origin.password == nil,
              origin.path.isEmpty, origin.query == nil, origin.fragment == nil else { throw CompanionError.invalidCode }
        switch transport {
        case "tailscale":
            guard origin.scheme == "https", origin.host?.lowercased().hasSuffix(".ts.net") == true else { throw CompanionError.invalidCode }
        #if targetEnvironment(simulator) && DEBUG
        case "simulator":
            guard origin.scheme == "http", origin.host == "127.0.0.1", origin.port != nil else { throw CompanionError.invalidCode }
        #endif
        default:
            throw CompanionError.invalidCode
        }
        origin.path = operation.path
        if case .overview(let range) = operation {
            origin.queryItems = [URLQueryItem(name: "range", value: range)]
        } else if case .ui(let have?) = operation {
            origin.queryItems = [URLQueryItem(name: "have", value: have)]
        }
        guard let url = origin.url else { throw CompanionError.invalidCode }
        return url
    }
}

struct PendingPairingLink: Encodable, Equatable {
    let id: UUID
    let name: String
    let transport: String
    let destination: String?

    private enum CodingKeys: String, CodingKey { case id, name, transport, destination }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(name, forKey: .name)
        try container.encode(transport, forKey: .transport)
        try container.encode(destination, forKey: .destination)
    }
}

struct PairedDesktop: Codable, Equatable {
    let id: UUID
    var pairing: Pairing
}

struct DesktopList: Encodable {
    struct Desktop: Encodable {
        let id: UUID
        let name: String
        let transport: String
        let state: String
        /// The last answer came over the local network rather than `transport`.
        let local: Bool
        let details: Details
    }
    /// Connection details (`MobileDesktopDetails` in mobile/src/desktop.ts); never the token.
    struct Details: Encodable {
        let address: String?
        let reachedAt: Double?
        let failure: DesktopStatus.Failure?
        let about: DesktopAbout?
    }
    let desktops: [Desktop]
    let canPair: Bool
    let startPairing: Bool
}

@MainActor
enum PairingStore {
    private static let listAccount = "desktops"
    private static let legacyAccount = "desktop"
    private static let lanAccount = "lan-routes"
    private static let listAccessibility = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.cujuju.spillway",
         kSecAttrAccount as String: account]
    }

    static func load() throws -> [PairedDesktop] {
        if let data = try read(listAccount) { return try JSONDecoder().decode([PairedDesktop].self, from: data) }
        guard let data = try read(legacyAccount) else { return [] }
        let desktops = [PairedDesktop(id: UUID(), pairing: try JSONDecoder().decode(Pairing.self, from: data))]
        try save(desktops)
        let status = SecItemDelete(query(legacyAccount) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CompanionError.keychain }
        return desktops
    }

    static func desktop(_ id: UUID) throws -> PairedDesktop? {
        try load().first { $0.id == id }
    }

    private static func read(_ account: String) throws -> Data? {
        var item: CFTypeRef?
        let query = query(account)
        let match = query.merging([kSecReturnData as String: true, kSecReturnAttributes as String: true]) { _, new in new }
        let status = SecItemCopyMatching(match as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let attributes = item as? [String: Any],
              let data = attributes[kSecValueData as String] as? Data else { throw CompanionError.keychain }
        if account == listAccount, attributes[kSecAttrAccessible as String] as? String != listAccessibility {
            let update = [kSecAttrAccessible as String: listAccessibility]
            _ = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        }
        return data
    }

    /// LAN routes snapshots reported, by pairing address; they replace the route in the pairing code.
    static func lanRoutes() -> [String: LanRoute] {
        guard let data = try? read(lanAccount) else { return [:] }
        return (try? JSONDecoder().decode([String: LanRoute].self, from: data)) ?? [:]
    }

    static func saveLanRoutes(_ routes: [String: LanRoute]) throws {
        try write(lanAccount, JSONEncoder().encode(routes))
    }

    static func save(_ desktops: [PairedDesktop]) throws {
        try write(listAccount, JSONEncoder().encode(desktops))
    }

    private static func write(_ account: String, _ data: Data) throws {
        let query = query(account)
        let attributes = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw CompanionError.keychain }
        let item = query.merging(attributes) { _, new in new }
            .merging([kSecAttrAccessible as String: listAccessibility]) { _, new in new }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw CompanionError.keychain }
    }
}

/// The last overview shown, kept on disk so a cold launch paints it while the desktop is reached.
struct CachedSnapshot: Codable, Sendable {
    let payload: String
    let range: String
    let desktopID: UUID
}

enum SnapshotCache {
    private static let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("last-snapshot.json")
    // Serial, so writes land in the order snapshots arrive.
    private static let writes = DispatchQueue(label: "com.cujuju.spillway.snapshot-cache")

    static func load() -> CachedSnapshot? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(CachedSnapshot.self, from: data)
    }

    /// Nil deletes the cache. The cache file is readable only while the phone is unlocked.
    static func save(_ snapshot: CachedSnapshot?) {
        writes.async {
            guard let snapshot, let data = try? JSONEncoder().encode(snapshot) else {
                try? FileManager.default.removeItem(at: file)
                return
            }
            try? data.write(to: file, options: [.atomic, .completeFileProtection])
        }
    }
}
