import SwiftUI

@main
struct SpillwayWatchApp: App {
    @State private var model = WatchModel()

    var body: some Scene {
        WindowGroup { QuotaPages(model: model) }
            .backgroundTask(.watchConnectivity) { await model.receivePending() }
    }
}

/// Swipe sideways between providers; turn the Crown to scroll one provider's accounts.
private struct QuotaPages: View {
    let model: WatchModel
    @Environment(\.scenePhase) private var phase
    @State private var selection: String?

    var body: some View {
        NavigationStack {
            if let quota = model.quota, !quota.pools.isEmpty {
                let shown = quota.pools.first { $0.id == selection } ?? quota.pools[0]
                TabView(selection: Binding(get: { shown.id }, set: { selection = $0 })) {
                    ForEach(quota.pools) { pool in
                        PoolPage(pool: pool, colors: quota.colors, status: UpdateStatus(model: model)).tag(pool.id)
                    }
                }
                .tabViewStyle(.page)
                .toolbar { TitleItem(name: shown.name, color: Color(hex: quota.colors.text)) }
                .background(Color(hex: quota.colors.background).ignoresSafeArea())
            } else {
                ScrollView { EmptyStatus(model: model) }.toolbar { TitleItem(name: "Spillway", color: .primary) }
            }
        }
        .onChange(of: phase, initial: true) { _, phase in
            if phase == .active { model.refreshIfStale() }
        }
        .onOpenURL { selection = PoolLink.id($0) }
    }
}

/// The page's name beside the clock; a navigation title would take a line of its own.
private struct TitleItem: ToolbarContent {
    let name: String
    let color: Color

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Text(name).font(.headline).foregroundStyle(color).lineLimit(1).fixedSize().accessibilityAddTraits(.isHeader)
        }
    }
}

extension WatchUpdate.Problem {
    var message: String {
        switch self {
        case .notPaired: "Open Spillway on your iPhone and pair a desktop."
        case .desktopOutdated: "Update Spillway on your desktop to see quota here."
        case .desktopUnreachable: "Couldn’t reach your desktop."
        case .phoneUnreachable: "Couldn’t reach your iPhone."
        }
    }
}

/// The reading's age and any refresh problem; tapping refreshes.
struct UpdateStatus: View {
    let model: WatchModel

    var body: some View {
        Button { model.refresh() } label: {
            VStack(spacing: 2) {
                if let problem = model.problem { Text(problem.message) }
                Label {
                    if let at = model.quota?.quotaAt {
                        let date = Date(timeIntervalSince1970: at)
                        Text("Updated \(date, format: Calendar.current.isDateInToday(date) ? .dateTime.hour().minute() : .dateTime.weekday(.abbreviated).hour().minute())")
                    } else {
                        Text("Refresh")
                    }
                } icon: {
                    if model.refreshing { ProgressView().controlSize(.mini).frame(width: 12, height: 12) }
                    else { Image(systemName: "arrow.clockwise") }
                }
            }
            .font(.caption2)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.plain)
        .foregroundStyle(model.quota.map { Color(hex: $0.colors.secondary) } ?? .secondary)
        .disabled(model.refreshing)
    }
}

private struct EmptyStatus: View {
    let model: WatchModel

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "gauge.with.dots.needle.67percent").font(.title2).foregroundStyle(.secondary)
            if model.quota != nil {
                Text("No accounts on your desktop yet.").multilineTextAlignment(.center)
            } else if model.problem == nil {
                Text("Getting quota from your iPhone…").multilineTextAlignment(.center)
            }
            UpdateStatus(model: model)
        }
        .padding(.top, 8)
    }
}
