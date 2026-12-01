import ActivityKit
import Foundation

@MainActor
final class QuotaActivityController {
    typealias Quota = Activity<QuotaAttributes>
    typealias Register = (String) async throws -> Void

    struct Status: Encodable {
        let active: Bool
        let hidden: [String]
    }

    enum Failure: String, Error {
        case disabled = "Allow Live Activities for Spillway in iPhone Settings."
        case token = "Apple hasn’t issued a Live Activity push token. Check your connection and try again."
        case registration = "The desktop couldn’t register this Live Activity for push updates."
    }

    private struct Registration: Encodable {
        let id: String
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        let token: String
        let hidden: [String]
    }

    private let preference = "quotaActivityHiddenWindows"
    private var observer: Task<Void, Never>?
    private var observedID: String?
    private var registeredDesktopID: UUID?
    private var activity: Quota? { Quota.activities.first { [.active, .stale].contains($0.activityState) } }
    var status: Status { Status(active: activity != nil, hidden: UserDefaults.standard.stringArray(forKey: preference) ?? []) }

    func configure(desktopID: UUID, content: String, hidden: String, register: @escaping Register) async throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw Failure.disabled }
        let state = try JSONDecoder().decode(QuotaAttributes.ContentState.self, from: Data(content.utf8))
        let selection = try JSONDecoder().decode([String].self, from: Data(hidden.utf8))
        let content = ActivityContent(state: state, staleDate: nil)
        let existing = activity
        let current = try existing ?? Quota.request(attributes: QuotaAttributes(), content: content, pushType: .token)
        do {
            let token = try await pushToken(for: current)
            try await send(token, current.id, selection, register)
        } catch {
            if existing == nil { await current.end(nil, dismissalPolicy: .immediate) }
            throw error
        }
        UserDefaults.standard.set(selection, forKey: preference)
        if existing != nil { await current.update(content) }
        registeredDesktopID = desktopID
        observe(current, desktopID: desktopID, register: register)
    }

    private func pushToken(for current: Quota) async throws -> Data {
        if let token = current.pushToken { return token }
        return try await withThrowingTaskGroup(of: Data.self) { group in
            group.addTask {
                for await token in current.pushTokenUpdates { return token }
                throw Failure.token
            }
            group.addTask {
                try await Task.sleep(for: .seconds(15))
                throw Failure.token
            }
            defer { group.cancelAll() }
            guard let token = try await group.next() else { throw Failure.token }
            return token
        }
    }

    private func send(_ token: Data, _ id: String, _ selection: [String], _ register: Register) async throws {
        let registration = Registration(id: id, token: token.map { String(format: "%02x", $0) }.joined(), hidden: selection)
        let payload = try JSONEncoder().encode(registration)
        do { try await register(String(decoding: payload, as: UTF8.self)) }
        catch { throw Failure.registration }
    }

    func sync(desktopID: UUID, register: @escaping Register) {
        guard let current = activity else { return }
        if registeredDesktopID == desktopID && current.id == observedID { return }
        let needsSend = registeredDesktopID != desktopID
        observe(current, desktopID: desktopID, sendCurrent: needsSend, register: register)
    }

    func clearDesktop(_ desktopID: UUID) {
        guard registeredDesktopID == desktopID else { return }
        observer?.cancel()
        observer = nil
        observedID = nil
        registeredDesktopID = nil
    }

    private func observe(_ current: Quota, desktopID: UUID, sendCurrent: Bool = false, register: @escaping Register) {
        observer?.cancel()
        observedID = current.id
        observer = Task {
            if sendCurrent, let token = current.pushToken {
                do {
                    try await send(token, current.id, status.hidden, register)
                    registeredDesktopID = desktopID
                } catch {
                    observedID = nil
                    return
                }
            }
            for await token in current.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                do {
                    try await send(token, current.id, status.hidden, register)
                    registeredDesktopID = desktopID
                } catch {
                    observedID = nil
                    return
                }
            }
        }
    }

    func end() async {
        observer?.cancel()
        observer = nil
        observedID = nil
        registeredDesktopID = nil
        for activity in Quota.activities { await activity.end(nil, dismissalPolicy: .immediate) }
    }
}
