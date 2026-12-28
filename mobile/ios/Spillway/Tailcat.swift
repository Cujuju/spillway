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

    struct Reply: Decodable {
        let status: Int
        let body: String?
        /// Set by `SpillwayLanRequest` when nothing reached the desktop.
        let unsent: Bool?
        /// A `TransportFailure` kind when the request got no usable reply.
        let error: String?
    }

    /// Runs one Go transport call off the main actor; Swift task cancellation cancels it in Go. Nil when Go returned nothing.
    static func call(_ body: @escaping @Sendable (UInt64) -> UnsafeMutablePointer<CChar>?) async throws -> Reply? {
        try Task.checkCancellation()
        let handle = SpillwayTailcatBegin()
        defer { SpillwayTailcatRelease(handle) }
        let rawString: String? = await withTaskCancellationHandler {
            await Task.detached {
                guard let raw = body(handle) else { return nil }
                defer { SpillwayTailcatFree(raw) }
                return String(cString: raw)
            }.value
        } onCancel: {
            SpillwayTailcatCancel(handle)
        }
        try Task.checkCancellation()
        guard let rawString else { return nil }
        return try JSONDecoder().decode(Reply.self, from: Data(rawString.utf8))
    }

    static func request(_ pairing: Pairing, operation: CompanionRequest) async throws -> String {
        let reply = try await call { handle in
            pairing.address.withCString { address in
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
                    case .linkSpillway(let payload):
                        return payload.withCString { body in SpillwayTailcatLink(handle, address, token, body) }
                    case .dismissEarlyResets, .registerPushToken:
                        let op = operation.lan(invitation: pairing.invitation)
                        return op.kind.withCString { kind in
                            op.argument.withCString { arg in SpillwayTailcatRequest(handle, address, token, kind, arg) }
                        }
                    }
                }
            }
        }
        guard let reply else { throw CompanionError.unavailable }
        if let kind = reply.error { throw TransportFailure(tailcatKind: kind) }
        if reply.status == 401 { throw CompanionError.rejected }
        guard reply.status == 200 else { throw TransportFailure.status(reply.status) }
        guard let body = reply.body else { throw TransportFailure.invalid }
        return body
    }
}
