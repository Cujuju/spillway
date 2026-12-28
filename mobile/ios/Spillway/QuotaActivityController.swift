import ActivityKit
import Foundation

@MainActor
final class QuotaActivityController {
    typealias Quota = Activity<QuotaAttributes>
    typealias Register = (String) async throws -> String

    struct Status: Encodable {
        let active: Bool
        let hidden: [String]
        let style: String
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
        let providerOrder: [String]?
        let style: String?
        /// Lets the desktop start a new activity after iOS ends this one.
        let startToken: String?
        /// The desktop returns it in the attributes of activities it starts.
        let origin: String
        /// Lets the desktop end the activity before iOS's lifetime limit, even when it registers hours after a push-start.
        let startedAt: Double?
    }

    private struct DisplayOrder: Decodable {
        let providers: [String]?
    }

    private struct RegistrationReply: Decodable {
        let content: QuotaAttributes.ContentState?
    }

    private struct Binding {
        let activityID: String
        let desktopID: UUID
    }

    static let sandbox: Bool = {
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
    private let stylePreference = "quotaActivityStyle"
    private let displayOrderPreference = "mobileDisplayOrder"
    private let bindingPreference = "quotaActivityBinding"
    /// Desktop the user ended the activity on; its later push-starts are ended and the opt-out resent.
    private let stoppedPreference = "quotaActivityStoppedDesktop"
    /// Live Activities are opt-out: set when the user taps "End Live Activity", cleared when they start one.
    private let declinedPreference = "quotaActivityDeclined"
    /// Desktops with an automatic start in flight or failed this launch; a failure isn't retried until the next launch.
    private var triedAutoStarts: Set<UUID> = []
    /// Called after an automatic start registers, so the page can show it.
    var onAutoStart: (() -> Void)?
    static let optOut = "{\"end\":true}"
    private var resolve: Resolve?
    private var observer: Task<Void, Never>?
    private var observedID: String?
    private var needsSync = false
    /// The start token changed during a change; only that change consumes it, so another observer's send can't clear it.
    private var startTokenChanged = false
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
    private var savedStyle: String {
        UserDefaults.standard.string(forKey: stylePreference) == "bands" ? "bands" : "bars"
    }
    var status: Status {
        Status(active: activity != nil, hidden: UserDefaults.standard.stringArray(forKey: preference) ?? [], style: savedStyle)
    }
    var boundDesktopID: UUID? { binding?.desktopID }
    var displayOrderJSON: String {
        UserDefaults.standard.string(forKey: displayOrderPreference) ?? "{\"providers\":[],\"accounts\":{}}"
    }
    private var providerOrder: [String] {
        guard let raw = UserDefaults.standard.string(forKey: displayOrderPreference),
              let parsed = try? JSONDecoder().decode(DisplayOrder.self, from: Data(raw.utf8)) else { return [] }
        return parsed.providers ?? []
    }

    func saveDisplayOrder(_ raw: String, content: String?, desktopID: UUID?, register: Register?) async {
        UserDefaults.standard.set(raw, forKey: displayOrderPreference)
        await pushCurrentUpdate(content, desktopID: desktopID, register: register)
    }

    func savePreferences(hidden: String, style: String, content: String?, desktopID: UUID?, register: Register?) async throws {
        let selection = try JSONDecoder().decode([String].self, from: Data(hidden.utf8))
        let normalizedStyle = style == "bands" ? "bands" : "bars"
        UserDefaults.standard.set(selection, forKey: preference)
        UserDefaults.standard.set(normalizedStyle, forKey: stylePreference)
        await pushCurrentUpdate(content, desktopID: desktopID, register: register)
    }

    private func pushCurrentUpdate(_ content: String?, desktopID: UUID?, register: Register?) async {
        guard let current = activity else { return }
        if let content, let state = try? JSONDecoder().decode(QuotaAttributes.ContentState.self, from: Data(content.utf8)) {
            guard !state.providers.isEmpty else { return }
            await current.update(ActivityContent(state: state, staleDate: nil))
        }
        guard !ending else { return }
        if change != nil {
            needsSync = true
            return
        }
        guard let desktopID, let register else { return }
        observe(current, desktopID: desktopID, sendCurrent: true, register: register)
    }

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
            for await token in Quota.pushToStartTokenUpdates {
                // A change in progress may have encoded the old token; it registers again once it completes.
                if change != nil { startTokenChanged = true }
                guard !ending, let desktopID = binding?.desktopID,
                      let target = resolve(desktopID), target.desktopID == desktopID else { continue }
                // A change's registration may fail, so the bound desktop gets the token on its own too.
                if change == nil, let current = activity {
                    observe(current, desktopID: desktopID, sendCurrent: true, register: target.register)
                } else {
                    _ = try? await target.register("{\"startToken\":\"\(hex(token))\"}")
                }
            }
        }
    }

    func configure(desktopID: UUID, content: String, hidden: String, style: String, register: @escaping Register) async throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw Failure.disabled }
        guard !ending, change == nil else { throw Failure.registration }
        let state = try JSONDecoder().decode(QuotaAttributes.ContentState.self, from: Data(content.utf8))
        let selection = try JSONDecoder().decode([String].self, from: Data(hidden.utf8))
        let normalizedStyle = style == "bands" ? "bands" : "bars"
        try await startChange(desktopID: desktopID, state: state, selection: selection, style: normalizedStyle, register: register).value
    }

    private func startChange(desktopID: UUID, state: QuotaAttributes.ContentState, selection: [String], style: String,
                             persistPreferences: Bool = true, register: @escaping Register) -> Task<Void, Error> {
        let task = Task {
            defer { change = nil }
            try await registerActivity(desktopID: desktopID, state: state, selection: selection, style: style,
                                       persistPreferences: persistPreferences, register: register)
        }
        change = (desktopID, task)
        return task
    }

    private func registerActivity(desktopID: UUID, state: QuotaAttributes.ContentState, selection: [String], style: String,
                                  persistPreferences: Bool, register: @escaping Register) async throws {
        try Task.checkCancellation()
        let content = ActivityContent(state: state, staleDate: nil)
        let previousDesktopID = binding?.desktopID
        let existing = previousDesktopID == desktopID ? activity : nil
        let current = try existing ?? Quota.request(attributes: QuotaAttributes(origin: desktopID.uuidString,
                                                                                startedAt: Date().timeIntervalSince1970),
                                                    content: content, pushType: .token)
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
            var freshState = try await send(token, current, selection, style, desktopID, register) ?? state
            // Preserve the requested style even if an older desktop reply omits `style`.
            if freshState.style == nil && style == "bands" { freshState.style = "bands" }
            try Task.checkCancellation()
            stopObserving()
            binding = Binding(activityID: current.id, desktopID: desktopID)
            UserDefaults.standard.removeObject(forKey: stoppedPreference)
            UserDefaults.standard.removeObject(forKey: declinedPreference)
            let resend = needsSync || startTokenChanged
            needsSync = false
            startTokenChanged = false
            stagedID = nil
            if persistPreferences {
                UserDefaults.standard.set(selection, forKey: preference)
                UserDefaults.standard.set(style, forKey: stylePreference)
            }
            await current.update(ActivityContent(state: freshState, staleDate: nil))
            await endOtherActivities(current)
            if let previousDesktopID, previousDesktopID != desktopID { optOut(previousDesktopID) }
            if !Task.isCancelled { observe(current, desktopID: desktopID, sendCurrent: resend, register: register) }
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

    private func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private func send(_ token: Data, _ current: Quota, _ selection: [String], _ style: String, _ desktopID: UUID,
                      _ register: Register) async throws -> QuotaAttributes.ContentState? {
        let order = providerOrder
        let registration = Registration(id: current.id, sandbox: Self.sandbox, token: hex(token), hidden: selection,
                                        providerOrder: order.isEmpty ? nil : order,
                                        style: style == "bands" ? "bands" : nil,
                                        startToken: Quota.pushToStartToken.map(hex), origin: desktopID.uuidString,
                                        startedAt: current.attributes.startedAt)
        let payload = try JSONEncoder().encode(registration)
        do {
            let reply = try await register(String(decoding: payload, as: UTF8.self))
            return try JSONDecoder().decode(RegistrationReply.self, from: Data(reply.utf8)).content
        }
        catch { throw Failure.registration }
    }

    /// `hasQuota`: the desktop's latest snapshot has quota bars to show.
    func sync(desktopID: UUID, hasQuota: Bool, register: @escaping Register) {
        if let change {
            if change.desktopID != desktopID { change.task.cancel() }
            return
        }
        guard let current = activity else {
            if hasQuota { startAutomatically(desktopID: desktopID, register: register) }
            return
        }
        if binding?.desktopID != desktopID {
            _ = startChange(desktopID: desktopID, state: current.content.state, selection: status.hidden, style: status.style,
                            persistPreferences: false, register: register)
        } else if observedID != current.id || (needsSync && !syncing) {
            observe(current, desktopID: desktopID, sendCurrent: true, register: register)
        }
    }

    /// Starts an activity unless the user ended one, ended it on this desktop before opt-out existed, or iOS disallows it.
    private func startAutomatically(desktopID: UUID, register: @escaping Register) {
        let defaults = UserDefaults.standard
        guard !ending, !defaults.bool(forKey: declinedPreference),
              defaults.string(forKey: stoppedPreference) != desktopID.uuidString,
              !triedAutoStarts.contains(desktopID), ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        // Marked before starting: `change` clears before the result arrives, so a sync in between would start again.
        triedAutoStarts.insert(desktopID)
        // Empty until the desktop's registration reply fills it in.
        let task = startChange(desktopID: desktopID, state: QuotaAttributes.ContentState(providers: [], quotaTime: nil, style: savedStyle == "bands" ? "bands" : nil),
                               selection: status.hidden, style: savedStyle, persistPreferences: false, register: register)
        Task {
            switch await task.result {
            case .success:
                triedAutoStarts.remove(desktopID)
                onAutoStart?()
            // A desktop switch cancels the start; only a real failure waits for the next launch.
            case .failure: if task.isCancelled { triedAutoStarts.remove(desktopID) }
            }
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
                    if let token = current.pushToken, (try? await send(token, current, status.hidden, status.style, desktopID, register)) != nil {
                        needsSync = false
                    }
                }
                for await token in current.pushTokenUpdates {
                    try Task.checkCancellation()
                    _ = try await send(token, current, status.hidden, status.style, desktopID, register)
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

    func clearEarlyResetAlert() async {
        for current in Quota.activities {
            var state = current.content.state
            if state.earlyReset != nil {
                state.earlyReset = nil
                await current.update(ActivityContent(state: state, staleDate: nil))
            }
        }
    }

    /// `declined`: the user ended it, so the app stops starting one on its own.
    func end(declined: Bool = false) async {
        if declined { UserDefaults.standard.set(true, forKey: declinedPreference) }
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
