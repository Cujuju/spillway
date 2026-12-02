import ActivityKit
import Foundation

@MainActor
final class QuotaActivityController {
    typealias Quota = Activity<QuotaAttributes>
    typealias Register = (String) async throws -> String

    struct Status: Encodable {
        let active: Bool
        let hidden: [String]
    }

    enum Failure: String, Error {
        case disabled = "Allow Live Activities for Spillway in iPhone Settings."
        case token = "Apple hasn’t issued a Live Activity push token. Check your connection and try again."
        case registration = "The desktop couldn’t register this Live Activity for push updates."
    }

    typealias Resolve = (_ preferred: UUID?) -> (desktopID: UUID, register: Register)?

    private struct Registration: Encodable {
        let id: String
        let sandbox: Bool
        let token: String
        let hidden: [String]
        /// Lets the desktop start a new activity after iOS ends this one.
        let startToken: String?
        /// The desktop returns it in the attributes of activities it starts.
        let origin: String
    }

    private struct RegistrationReply: Decodable {
        let content: QuotaAttributes.ContentState?
    }

    private struct Binding {
        let activityID: String
        let desktopID: UUID
    }

    private static let sandbox: Bool = {
        guard let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") else {
            #if DEBUG
            return true
            #else
            return false
            #endif
        }
        guard let data = try? Data(contentsOf: profile),
              let start = data.range(of: Data("<plist".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.upperBound..<data.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: data.subdata(in: start.lowerBound..<end.upperBound),
                                                                      options: [], format: nil),
              let profile = plist as? [String: Any],
              let entitlements = profile["Entitlements"] as? [String: Any] else { return false }
        return entitlements["aps-environment"] as? String == "development"
    }()

    private let preference = "quotaActivityHiddenWindows"
    private let bindingPreference = "quotaActivityBinding"
    /// Desktop the user ended the activity on; its later push-starts are ended and the opt-out resent.
    private let stoppedPreference = "quotaActivityStoppedDesktop"
    static let optOut = "{\"end\":true}"
    private var resolve: Resolve?
    private var observer: Task<Void, Never>?
    private var observedID: String?
    private var needsSync = false
    private var syncing = false
    private var change: (desktopID: UUID, task: Task<Void, Error>)?
    private var stagedID: String?
    private var ending = false
    private var binding: Binding? {
        get {
            guard let value = UserDefaults.standard.dictionary(forKey: bindingPreference),
                  let activityID = value["activityID"] as? String,
                  let rawDesktopID = value["desktopID"] as? String,
                  let desktopID = UUID(uuidString: rawDesktopID) else { return nil }
            return Binding(activityID: activityID, desktopID: desktopID)
        }
        set {
            if let value = newValue {
                UserDefaults.standard.set(["activityID": value.activityID, "desktopID": value.desktopID.uuidString],
                                          forKey: bindingPreference)
            } else {
                UserDefaults.standard.removeObject(forKey: bindingPreference)
            }
        }
    }
    private var activity: Quota? {
        guard !ending, UserDefaults.standard.string(forKey: stoppedPreference) == nil else { return nil }
        let boundID = binding?.activityID
        return Quota.activities.first { activity in
            (boundID.map { $0 == activity.id } ?? (activity.id != stagedID)) &&
                [.active, .stale].contains(activity.activityState)
        }
    }
    var status: Status { Status(active: activity != nil, hidden: UserDefaults.standard.stringArray(forKey: preference) ?? []) }
    var boundDesktopID: UUID? { binding?.desktopID }

    /// Adopts activities the bound desktop starts by push (often while the app is in the background) and resends a changed start token.
    func watchRemoteStarts(resolve: @escaping Resolve) {
        self.resolve = resolve
        Task {
            for await started in Quota.activityUpdates {
                guard started.id != stagedID else { continue }
                let stopped = UserDefaults.standard.string(forKey: stoppedPreference).flatMap(UUID.init(uuidString:))
                // An untagged start comes from a desktop older than tagging, which only restarts its own activity.
                let sender = started.attributes.origin.flatMap(UUID.init(uuidString:)) ?? binding?.desktopID ?? stopped
                guard stopped == nil, let sender, sender == binding?.desktopID else {
                    await started.end(nil, dismissalPolicy: .immediate)
                    if let sender, sender != change?.desktopID { optOut(sender) }
                    continue
                }
                guard !ending, change == nil, started.id != binding?.activityID,
                      let target = resolve(sender), target.desktopID == sender else { continue }
                binding = Binding(activityID: started.id, desktopID: sender)
                observe(started, desktopID: sender, sendCurrent: true, register: target.register)
            }
        }
        Task {
            for await _ in Quota.pushToStartTokenUpdates {
                guard let current = activity, let desktopID = binding?.desktopID,
                      let target = resolve(desktopID), target.desktopID == desktopID else { continue }
                observe(current, desktopID: desktopID, sendCurrent: true, register: target.register)
            }
        }
    }

    func configure(desktopID: UUID, content: String, hidden: String, register: @escaping Register) async throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw Failure.disabled }
        guard !ending, change == nil else { throw Failure.registration }
        let state = try JSONDecoder().decode(QuotaAttributes.ContentState.self, from: Data(content.utf8))
        let selection = try JSONDecoder().decode([String].self, from: Data(hidden.utf8))
        try await startChange(desktopID: desktopID, state: state, selection: selection, register: register).value
    }

    private func startChange(desktopID: UUID, state: QuotaAttributes.ContentState, selection: [String],
                             register: @escaping Register) -> Task<Void, Error> {
        let task = Task {
            defer { change = nil }
            try await registerActivity(desktopID: desktopID, state: state, selection: selection, register: register)
        }
        change = (desktopID, task)
        return task
    }

    private func registerActivity(desktopID: UUID, state: QuotaAttributes.ContentState, selection: [String],
                                  register: @escaping Register) async throws {
        try Task.checkCancellation()
        let content = ActivityContent(state: state, staleDate: nil)
        let previousDesktopID = binding?.desktopID
        let existing = previousDesktopID == desktopID ? activity : nil
        let current = try existing ?? Quota.request(attributes: QuotaAttributes(origin: desktopID.uuidString), content: content,
                                                    pushType: .token)
        if existing == nil { stagedID = current.id }
        do {
            if existing != nil {
                let previousObserver = observer
                stopObserving()
                await previousObserver?.value
            }
            try Task.checkCancellation()
            let token = try await pushToken(for: current)
            try Task.checkCancellation()
            let freshState = try await send(token, current.id, selection, desktopID, register) ?? state
            try Task.checkCancellation()
            stopObserving()
            binding = Binding(activityID: current.id, desktopID: desktopID)
            UserDefaults.standard.removeObject(forKey: stoppedPreference)
            needsSync = false
            stagedID = nil
            UserDefaults.standard.set(selection, forKey: preference)
            await current.update(ActivityContent(state: freshState, staleDate: nil))
            await endOtherActivities(current)
            if let previousDesktopID, previousDesktopID != desktopID { optOut(previousDesktopID) }
            if !Task.isCancelled { observe(current, desktopID: desktopID, register: register) }
        } catch {
            if existing == nil {
                await current.end(nil, dismissalPolicy: .immediate)
            } else if !ending && binding?.activityID == current.id && binding?.desktopID == desktopID {
                observe(current, desktopID: desktopID, sendCurrent: true, register: register)
            }
            stagedID = nil
            throw error
        }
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

    private func send(_ token: Data, _ id: String, _ selection: [String], _ desktopID: UUID,
                      _ register: Register) async throws -> QuotaAttributes.ContentState? {
        let hex = { (data: Data) in data.map { String(format: "%02x", $0) }.joined() }
        let registration = Registration(id: id, sandbox: Self.sandbox, token: hex(token), hidden: selection,
                                        startToken: Quota.pushToStartToken.map(hex), origin: desktopID.uuidString)
        let payload = try JSONEncoder().encode(registration)
        do {
            let reply = try await register(String(decoding: payload, as: UTF8.self))
            return try JSONDecoder().decode(RegistrationReply.self, from: Data(reply.utf8)).content
        }
        catch { throw Failure.registration }
    }

    func sync(desktopID: UUID, register: @escaping Register) {
        if let change {
            if change.desktopID != desktopID { change.task.cancel() }
            return
        }
        guard let current = activity else { return }
        if binding?.desktopID != desktopID {
            _ = startChange(desktopID: desktopID, state: current.content.state, selection: status.hidden, register: register)
        } else if observedID != current.id || (needsSync && !syncing) {
            observe(current, desktopID: desktopID, sendCurrent: true, register: register)
        }
    }

    func clearDesktop(_ desktopID: UUID) async {
        if change?.desktopID == desktopID { change?.task.cancel() }
        if binding?.desktopID == desktopID { await end() }
    }

    private func stopObserving() {
        observer?.cancel()
        observer = nil
        observedID = nil
        syncing = false
    }

    private func observe(_ current: Quota, desktopID: UUID, sendCurrent: Bool = false, register: @escaping Register) {
        stopObserving()
        observedID = current.id
        if sendCurrent {
            needsSync = true
            syncing = true
        }
        observer = Task {
            defer {
                if !Task.isCancelled {
                    observer = nil
                    observedID = nil
                    syncing = false
                }
            }
            do {
                if sendCurrent {
                    defer { if !Task.isCancelled { syncing = false } }
                    await endOtherActivities(current)
                    try Task.checkCancellation()
                    if let token = current.pushToken, (try? await send(token, current.id, status.hidden, desktopID, register)) != nil {
                        needsSync = false
                    }
                }
                for await token in current.pushTokenUpdates {
                    try Task.checkCancellation()
                    _ = try await send(token, current.id, status.hidden, desktopID, register)
                    needsSync = false
                }
            } catch { return }
        }
    }

    private func endOtherActivities(_ current: Quota) async {
        let others = Quota.activities.filter { $0.id != current.id && $0.id != stagedID }
        for activity in others {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    /// Stops a desktop the phone isn't bound to from restarting activities; skipped when that desktop is no longer paired.
    private func optOut(_ desktopID: UUID) {
        guard let target = resolve?(desktopID), target.desktopID == desktopID else { return }
        Task { _ = try? await target.register(Self.optOut) }
    }

    func end() async {
        guard !ending else { return }
        ending = true
        if let desktopID = binding?.desktopID { UserDefaults.standard.set(desktopID.uuidString, forKey: stoppedPreference) }
        defer { ending = false }
        change?.task.cancel()
        stopObserving()
        for activity in Quota.activities { await activity.end(nil, dismissalPolicy: .immediate) }
        needsSync = false
        binding = nil
    }
}
