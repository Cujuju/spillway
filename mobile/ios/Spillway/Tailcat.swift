import Foundation

enum Tailcat {
    /// Brings up the desktop's kept tunnel in the background, so the first request skips relay setup.
    static func warm(_ pairing: Pairing) {
        let address = pairing.address
        Task.detached { address.withCString { SpillwayTailcatWarm($0) } }
    }

    /// Closes the kept tunnel to a desktop the phone no longer uses.
    static func forget(_ pairing: Pairing) {
        let address = pairing.address
        Task.detached { address.withCString { SpillwayTailcatForget($0) } }
    }

    private struct Reply: Decodable {
        let status: Int
        let body: String
    }

    static func request(_ pairing: Pairing, operation: CompanionRequest) async throws -> String {
        try Task.checkCancellation()
        let handle = SpillwayTailcatBegin()
        defer { SpillwayTailcatRelease(handle) }
        let rawString: String? = await withTaskCancellationHandler {
            await Task.detached {
                let raw = pairing.address.withCString { address in
                    pairing.token.withCString { token in
                        switch operation {
                        case .ui(let have):
                            return (have ?? "").withCString { SpillwayTailcatUI(handle, address, token, $0) }
                        case .confirm:
                            return pairing.invitation?.withCString { invitation in SpillwayTailcatConfirm(handle, address, token, invitation) }
                        case .overview(let range):
                            return range.withCString { rangeID in SpillwayTailcatSnapshot(handle, address, token, rangeID) }
                        case .registerActivity(let payload):
                            return payload.withCString { body in SpillwayTailcatActivity(handle, address, token, body) }
                        case .useResetCredit(let payload):
                            return payload.withCString { body in SpillwayTailcatResetCredit(handle, address, token, body) }
                        }
                    }
                }
                guard let raw else { return nil }
                defer { SpillwayTailcatFree(raw) }
                return String(cString: raw)
            }.value
        } onCancel: {
            SpillwayTailcatCancel(handle)
        }
        try Task.checkCancellation()
        guard let rawString else { throw CompanionError.unavailable }
        let reply = try JSONDecoder().decode(Reply.self, from: Data(rawString.utf8))
        if reply.status == 401 { throw CompanionError.rejected }
        guard reply.status == 200 else { throw CompanionError.unavailable }
        return reply.body
    }
}
