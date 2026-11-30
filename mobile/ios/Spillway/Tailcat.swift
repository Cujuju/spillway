import Foundation

enum Tailcat {
    private struct Reply: Decodable {
        let status: Int
        let body: String
    }

    static func snapshot(_ pairing: Pairing, range: String) async throws -> String {
        try await Task.detached {
            let raw = pairing.address.withCString { address in
                pairing.token.withCString { token in
                    range.withCString { rangeID in SpillwayTailcatSnapshot(address, token, rangeID) }
                }
            }
            guard let raw else { throw CompanionError.unavailable }
            defer { SpillwayTailcatFree(raw) }
            let reply = try JSONDecoder().decode(Reply.self, from: Data(String(cString: raw).utf8))
            if reply.status == 401 { throw CompanionError.rejected }
            guard reply.status == 200 else { throw CompanionError.unavailable }
            return reply.body
        }.value
    }
}
