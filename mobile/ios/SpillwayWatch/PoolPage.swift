import SwiftUI

/// One provider: its pooled gauge, then each account under it.
struct PoolPage: View {
    /// The gauge's share of the screen's width; leaves the first account peeking in as a cue to scroll.
    private static let gaugeShare: CGFloat = 0.74
    /// The open bottom of a 270° arc, as a share of the gauge's height.
    private static let openShare: CGFloat = 0.12
    /// Clear strip for the page dots, so they never cover a card.
    private static let pageDotsHeight: CGFloat = 16
    let pool: WatchQuota.Pool
    let colors: WatchQuota.Colors
    let status: UpdateStatus

    var body: some View {
        ScrollView {
            VStack(spacing: 6) {
                hero
                ForEach(pool.accounts) { AccountCard(account: $0, colors: colors) }
                status.padding(.top, 4)
            }
        }
        // A scroll view draws on into the padding; cut it there, keeping the blur under the title.
        .mask { Rectangle().ignoresSafeArea(edges: .top) }
        .padding(.bottom, Self.pageDotsHeight)
        .ignoresSafeArea(edges: .bottom)
        .foregroundStyle(Color(hex: colors.text))
    }

    private var hero: some View {
        GeometryReader { space in
            let size = space.size.width
            ZStack {
                QuotaGauge(readings: pool.readings, track: Color(hex: colors.track))
                VStack(spacing: 0) {
                    if let outer = pool.readings.last {
                        Text(outer.percent).font(.system(size: size * 0.21, weight: .bold, design: .rounded))
                            .foregroundStyle(Color(hex: outer.exhausted ? colors.critical : colors.text))
                        Text(outer.label).font(.system(size: size * 0.085)).foregroundStyle(Color(hex: colors.secondary))
                    }
                    ForEach(pool.readings.dropLast(), id: \.label) { reading in
                        let valueColor = reading.isCapped ? colors.secondary : (reading.exhausted ? colors.critical : colors.text)
                        (Text(reading.label + " ").foregroundStyle(Color(hex: colors.secondary))
                            + Text(reading.percent).bold().foregroundStyle(Color(hex: valueColor)))
                            .font(.system(size: size * 0.1, design: .rounded))
                            .opacity(reading.isCapped ? QuotaGauge.cappedOpacity : 1)
                            .padding(.top, 2)
                    }
                }.monospacedDigit().lineLimit(1)
                ProviderMark(brand: pool.provider, size: size * 0.13, tint: Color(hex: pool.color))
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, size * 0.04)
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .containerRelativeFrame(.horizontal) { width, _ in width * Self.gaugeShare }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(pool.name), \(pool.readings.reversed().map(\.spoken).joined(separator: ", "))")
    }
}

private struct AccountCard: View {
    /// The gauge's share of the screen's width; leaves a 40 mm watch room for both readings.
    private static let gaugeShare: CGFloat = 0.21
    let account: WatchQuota.Account
    let colors: WatchQuota.Colors

    /// The reset that matters next: a used-up blocking window's, else the longest window's.
    private var reset: (label: String, at: Date)? {
        let known = account.readings.reversed().filter { $0.resetsAt != nil }
        guard let reading = known.last(where: { $0.exhausted && !$0.isCapped }) ?? known.last(where: \.exhausted) ?? known.first,
              let at = reading.resetsAt else { return nil }
        return (reading.shortLabel, Date(timeIntervalSince1970: at))
    }

    var body: some View {
        HStack(spacing: 8) {
            QuotaGauge(readings: account.readings, track: Color(hex: colors.track))
                .containerRelativeFrame(.horizontal) { width, _ in width * Self.gaugeShare }
            VStack(alignment: .leading, spacing: 1) {
                Text(account.label).font(.system(.footnote, weight: .semibold))
                readings.font(.system(.caption2, weight: .semibold)).monospacedDigit()
                if let reset {
                    let time = reset.at.formatted(Self.resetFormat(reset.at))
                    ViewThatFits(in: .horizontal) {
                        Text("\(reset.label) resets \(time)")
                        Text("Resets \(time)")
                    }
                    .font(.caption2).foregroundStyle(Color(hex: colors.secondary))
                    .accessibilityElement(children: .ignore).accessibilityLabel("\(reset.label) resets \(time)")
                }
            }.lineLimit(1).minimumScaleFactor(0.75)
            Spacer(minLength: 0)
        }
        .padding(8)
        .background(Color(hex: colors.card), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    /// One text, so a narrow watch shrinks every reading alike instead of cutting one off.
    private var readings: Text {
        account.readings.reversed().enumerated().reduce(Text(verbatim: "")) { line, item in
            let element = item.element
            let color = element.isCapped
                ? Color(hex: colors.secondary).opacity(QuotaGauge.cappedOpacity)
                : Color(hex: element.exhausted ? colors.critical : colors.text)
            let reading = Text(verbatim: "\(element.shortLabel) \(element.percent)").foregroundStyle(color)
            return item.offset == 0 ? reading : Text("\(line)  \(reading)")
        }
    }

    private static func resetFormat(_ date: Date) -> Date.FormatStyle {
        let time = Date.FormatStyle.dateTime.hour().minute()
        return Calendar.current.isDateInToday(date) ? time : time.weekday(.abbreviated)
    }
}
