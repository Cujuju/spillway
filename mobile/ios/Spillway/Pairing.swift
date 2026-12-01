import Foundation
import Security

enum CompanionError: LocalizedError {
    case invalidCode, notPaired, rejected, unavailable, keychain, cameraUnavailable, cameraDenied

    var errorDescription: String? {
        switch self {
        case .invalidCode: "This pairing code is invalid. Copy a new one from Spillway desktop."
        case .notPaired: "Pair with Spillway desktop first."
        case .rejected: "Desktop access was revoked. Disconnect and pair again."
        case .unavailable: "Couldn’t reach Spillway desktop. Check the desktop app and your connection."
        case .cameraUnavailable: "The camera is unavailable. Paste a pairing code instead."
        case .cameraDenied: "Allow camera access in iPhone Settings, or paste a pairing code."
        case .keychain: "The iPhone couldn’t access the stored pairing."
        }
    }
}

struct Pairing: Codable, Sendable, Equatable {
    let version: Int
    let transport: String
    let address: String
    let token: String

    static func parse(_ code: String) throws -> Pairing {
        let prefix = "spillway1."
        guard code.hasPrefix(prefix), code.utf8.count <= 8192 else { throw CompanionError.invalidCode }
        var base64 = String(code.dropFirst(prefix.count)).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let bytes = Data(base64Encoded: base64), let pairing = try? JSONDecoder().decode(Pairing.self, from: bytes),
              pairing.version == 1, pairing.token.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
            throw CompanionError.invalidCode
        }
        if pairing.transport == "tailcat" {
            guard pairing.address.range(of: "^tc[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
                throw CompanionError.invalidCode
            }
        } else {
            _ = try pairing.url(range: "7d")
        }
        return pairing
    }

    func url(range: String?) throws -> URL {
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
        origin.path = range == nil ? "/v1/ui" : "/v1/overview"
        origin.queryItems = range.map { [URLQueryItem(name: "range", value: $0)] }
        guard let url = origin.url else { throw CompanionError.invalidCode }
        return url
    }
}

enum PairingStore {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.cujuju.spillway.mobile",
        kSecAttrAccount as String: "desktop"
    ]

    static func load() throws -> Pairing? {
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { _, new in new } as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw CompanionError.keychain }
        return try JSONDecoder().decode(Pairing.self, from: data)
    }

    static func save(_ pairing: Pairing) throws {
        let data = try JSONEncoder().encode(pairing)
        let attributes = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw CompanionError.keychain }
        let item = query.merging(attributes) { _, new in new }
            .merging([kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { _, new in new }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw CompanionError.keychain }
    }

    static func forget() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CompanionError.keychain }
    }
}
