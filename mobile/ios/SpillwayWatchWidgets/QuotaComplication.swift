import SwiftUI
import WidgetKit

struct PoolEntry: TimelineEntry {
    let date: Date
    var pool: WatchQuota.Pool?
    var colors: WatchQuota.Colors?
    var stale = false
}

struct PoolTimeline: AppIntentTimelineProvider {
    /// A reading this old is dimmed: a 5-hour window can be nearly half spent or refilled by then.
    private static let staleAfter: TimeInterval = 2 * 60 * 60

    func placeholder(in context: Context) -> PoolEntry { PoolEntry(date: .now) }

    func snapshot(for choice: PoolChoice, in context: Context) async -> PoolEntry { entries(choice)[0] }

    func timeline(for choice: PoolChoice, in context: Context) async -> Timeline<PoolEntry> {
        Timeline(entries: entries(choice), policy: .never)
    }

    func recommendations() -> [AppIntentRecommendation<PoolChoice>] {
        let pools = PoolQuery.stored.map { AppIntentRecommendation(intent: PoolChoice($0), description: Text($0.name)) }
        return pools.isEmpty ? [AppIntentRecommendation(intent: PoolChoice(), description: Text("Quota"))] : pools
    }

    /// The reading now, and again once it goes stale. The app reloads the timeline when new quota arrives.
    private func entries(_ choice: PoolChoice) -> [PoolEntry] {
        let quota = QuotaStorage.load()?.quota
        let pool = quota?.pools.first { choice.pool == nil || $0.id == choice.pool?.id }
        let staleAt = Date(timeIntervalSince1970: quota?.quotaAt ?? 0).addingTimeInterval(Self.staleAfter)
        let entry = PoolEntry(date: .now, pool: pool, colors: quota?.colors, stale: staleAt <= .now)
        guard pool != nil, !entry.stale else { return [entry] }
        return [entry, PoolEntry(date: staleAt, pool: pool, colors: quota?.colors, stale: true)]
    }
}

struct PoolComplicationView: View {
    private static let staleOpacity = 0.5
    /// Tinted faces give every accented colour the same hue, so only opacity separates a track from its fill.
    private static let accentedTrackOpacity = 0.3
    @Environment(\.widgetRenderingMode) private var renderingMode
    @Environment(\.widgetFamily) private var family
    let entry: PoolEntry

    var body: some View {
        Group {
            if let pool = entry.pool, let colors = entry.colors {
                switch family {
                case .accessoryInline: inline(pool)
                case .accessoryCorner: corner(pool)
                case .accessoryRectangular: rectangular(pool, colors)
                default: circular(pool, colors)
                }
            } else if family == .accessoryInline {
                Text("Open Spillway")
            } else {
                Image(systemName: "gauge.with.dots.needle.67percent").font(.title3)
            }
        }
        .opacity(entry.stale ? Self.staleOpacity : 1)
        .containerBackground(.clear, for: .widget)
        .widgetURL(entry.pool.flatMap { PoolLink.url($0.id) })
    }

    private func track(_ colors: WatchQuota.Colors) -> Color {
        Color(hex: colors.track).opacity(renderingMode == .fullColor ? 1 : Self.accentedTrackOpacity)
    }

    private func summary(_ pool: WatchQuota.Pool) -> String {
        pool.readings.reversed().map { "\($0.shortLabel) \($0.percent)" }.joined(separator: " · ")
    }

    private func spoken(_ pool: WatchQuota.Pool) -> String {
        "\(pool.name), \(pool.readings.reversed().map(\.spoken).joined(separator: ", "))"
    }

    private func inline(_ pool: WatchQuota.Pool) -> some View { Text("\(pool.name) \(summary(pool))") }

    private func circular(_ pool: WatchQuota.Pool, _ colors: WatchQuota.Colors) -> some View {
        ZStack {
            QuotaGauge(readings: pool.readings, track: track(colors)).widgetAccentable()
            ProviderMark(brand: pool.provider, size: 14, tint: Color(hex: pool.color))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(pool))
    }

    private func corner(_ pool: WatchQuota.Pool) -> some View {
        ProviderMark(brand: pool.provider, size: 22, tint: Color(hex: pool.color))
            .widgetLabel {
                if let outer = pool.readings.last {
                    Gauge(value: outer.left ?? 0, in: 0...100) { Text(outer.shortLabel) } currentValueLabel: { Text(outer.percent) }
                        minimumValueLabel: { Text(outer.shortLabel) } maximumValueLabel: { Text(outer.percent) }
                        .tint(Color(hex: outer.color))
                }
            }
            .accessibilityLabel(spoken(pool))
    }

    private func rectangular(_ pool: WatchQuota.Pool, _ colors: WatchQuota.Colors) -> some View {
        HStack(spacing: 8) {
            QuotaGauge(readings: pool.readings, track: track(colors)).widgetAccentable()
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    ProviderMark(brand: pool.provider, tint: Color(hex: pool.color))
                    Text(pool.name).font(.headline)
                }
                ForEach(pool.readings.reversed(), id: \.label) { reading in
                    Text("\(reading.label) \(reading.percent)").font(.body).monospacedDigit()
                        .foregroundStyle(reading.isCapped ? .secondary : (reading.exhausted ? Color(hex: colors.critical) : .primary))
                        .opacity(reading.isCapped ? QuotaGauge.cappedOpacity : 1)
                }
            }.lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(pool))
    }
}

@main
struct QuotaComplication: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "quota", intent: PoolChoice.self, provider: PoolTimeline()) { PoolComplicationView(entry: $0) }
            .configurationDisplayName("Quota")
            .description("Quota left with one provider.")
            .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}
