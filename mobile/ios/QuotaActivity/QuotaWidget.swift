import ActivityKit
import SwiftUI
import WidgetKit

private struct Brand: View {
    let palette: QuotaPalette
    var body: some View {
        HStack(spacing: 6) { SpillwayMark(); Text("Spillway") }
            .font(.system(size: 11.5, weight: .semibold)).foregroundStyle(palette.secondary)
    }
}

private struct Timestamp: View {
    let state: QuotaAttributes.ContentState
    let palette: QuotaPalette
    var body: some View {
        Group {
            if let time = state.quotaTime { Text(Date(timeIntervalSince1970: time), style: .time) }
            else { Text("—") }
        }.font(.system(size: 11, weight: .medium)).monospacedDigit().foregroundStyle(palette.secondary)
    }
}

private struct QuotaRows: View {
    let rows: [Provider]
    let palette: QuotaPalette
    let allowHero: Bool
    let bands: Bool
    var dense: Bool { rows.count > 4 }
    private var hero: Bool { allowHero && rows.count == 1 }

    private func cell(_ reading: Reading) -> some View {
        let percentText = reading.isCapped ? "0%" : (reading.remaining.map { String(Int($0.rounded())) + "%" } ?? "—")
        let percentColor = reading.isCapped ? palette.secondary : (reading.remaining.map { $0 <= 20 } == true ? palette.critical : palette.ink)
        return VStack(spacing: dense ? 0 : (hero ? 6 : 3.5)) {
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(reading.label).font(.system(size: hero ? 11.5 : 10, weight: .medium)).foregroundStyle(palette.secondary)
                Spacer(minLength: 0)
                Text(percentText)
                    .font(.system(size: dense ? 11 : (hero ? 18 : 11.5), weight: .bold)).monospacedDigit()
                    .foregroundStyle(percentColor)
            }.lineLimit(1).minimumScaleFactor(0.8)
            QuotaBar(reading: reading, palette: palette, height: dense ? 4.5 : (hero ? 8 : 5.5))
        }
        .opacity(reading.isCapped ? QuotaPalette.cappedOpacity : 1)
        .accessibilityElement(children: .combine)
    }

    private func readings(_ row: Provider) -> some View {
        GeometryReader { space in
            if bands {
                let gap: CGFloat = hero ? 10 : 5
                if row.readings.count <= 1 {
                    if let first = row.readings.first {
                        QuotaBand(reading: first, palette: palette, hero: hero, dense: dense)
                            .frame(width: space.size.width)
                    }
                } else {
                    let usable = max(0, space.size.width - gap * CGFloat(row.readings.count - 1))
                    let shortWidth = usable / 2.35
                    HStack(spacing: gap) {
                        ForEach(Array(row.readings.enumerated()), id: \.offset) { index, reading in
                            let wide = index == 1 || reading.label == "Week"
                            QuotaBand(reading: reading, palette: palette, hero: hero, dense: dense)
                                .frame(width: wide ? usable - shortWidth : shortWidth)
                        }
                    }
                }
            } else {
                let gap: CGFloat = hero ? 28 : 8
                if row.readings.count <= 1 {
                    if let first = row.readings.first {
                        cell(first).frame(width: space.size.width)
                    }
                } else {
                    let usable = max(0, space.size.width - gap * CGFloat(row.readings.count - 1))
                    let shortWidth = usable / 2.35
                    HStack(spacing: gap) {
                        ForEach(Array(row.readings.enumerated()), id: \.offset) { index, reading in
                            let wide = index == 1 || reading.label == "Week"
                            cell(reading).frame(width: wide ? usable - shortWidth : shortWidth)
                                .overlay(alignment: .leading) {
                                    if hero && index == 1 { Rectangle().fill(palette.rule).frame(width: 1).offset(x: -gap / 2) }
                                }
                        }
                    }
                }
            }
        }.frame(height: dense ? (bands ? 19 : 18) : (hero ? 36 : (bands ? 24 : 23)))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: dense ? 4 : (bands ? 6 : 7)) {
            ForEach(rows, id: \.self) { row in
                let layout = hero ? AnyLayout(VStackLayout(alignment: .leading, spacing: 7)) :
                                    AnyLayout(HStackLayout(spacing: 8))
                layout {
                    HStack(spacing: hero ? 7 : 5) {
                        ProviderMark(brand: row.brand)
                        Text(hero ? row.title : row.name).font(.system(size: hero ? 13.5 : 11, weight: .semibold))
                            .tracking(-0.15).lineLimit(1).minimumScaleFactor(0.9)
                    }.foregroundStyle(palette.ink).frame(width: hero ? nil : 95, alignment: .leading)
                    readings(row)
                }.accessibilityElement(children: .combine)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct LockScreen: View {
    @Environment(\.colorScheme) var scheme
    let state: QuotaAttributes.ContentState
    var body: some View {
        let palette = QuotaPalette(dark: scheme == .dark)
        let rows = QuotaRows(rows: state.providers, palette: palette, allowHero: true, bands: state.style == "bands")
        VStack(spacing: rows.dense ? 0 : 7) {
            HStack { Brand(palette: palette); Spacer(); Timestamp(state: state, palette: palette) }
                .frame(height: rows.dense ? 12 : nil)
                .padding(.bottom, rows.dense ? 4 : 6).overlay(alignment: .bottom) { Rectangle().fill(palette.rule).frame(height: 1) }
            rows
        }.padding(.horizontal, 12).padding(.top, rows.dense ? 8 : 10).padding(.bottom, rows.dense ? 8 : 11)
            .activityBackgroundTint(palette.glass)
    }
}

private struct WeeklyStack: View {
    let rows: [Provider]
    let minimal: Bool
    private var barHeight: CGFloat {
        switch rows.count {
        case 1: minimal ? 4 : 5
        case 2: minimal ? 3.5 : 4.5
        case 3: minimal ? 2.2 : 3.5
        default: minimal ? 2.2 : 3
        }
    }
    var body: some View {
        let count = CGFloat(max(1, rows.count))
        let spacing = min(minimal ? 2 : 2.5, 12 / count)
        let height = min(barHeight, (24 - (count - 1) * spacing) / count)
        VStack(spacing: spacing) {
            if rows.isEmpty { Text("—").font(.system(size: 11)).foregroundStyle(Color.white.opacity(0.45)) }
            ForEach(rows, id: \.self) { row in
                if let reading = row.weekly {
                    QuotaBar(reading: reading, palette: QuotaPalette(dark: true), height: height, compact: true)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(row.title + " " + reading.label)
                        .accessibilityValue(reading.remaining.map { String(Int($0.rounded())) + "%" } ?? "Unavailable")
                }
            }
        }.frame(width: minimal ? 17 : 38)
    }
}

@main
struct QuotaWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: QuotaAttributes.self) { context in
            LockScreen(state: context.state)
        } dynamicIsland: { context in
            let palette = QuotaPalette(dark: true)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Brand(palette: palette) }
                DynamicIslandExpandedRegion(.trailing) { Timestamp(state: context.state, palette: palette) }
                DynamicIslandExpandedRegion(.bottom) { QuotaRows(rows: context.state.providers, palette: palette, allowHero: false, bands: context.state.style == "bands") }
            } compactLeading: { SpillwayMark() }
              compactTrailing: { WeeklyStack(rows: context.state.providers, minimal: false) }
              minimal: { WeeklyStack(rows: context.state.providers, minimal: true) }
        }
    }
}
