import ActivityKit
import SwiftUI
import WidgetKit

private struct QuotaBars: View {
    let state: QuotaAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("Quota remaining").bold()
                Spacer()
                if let time = state.quotaTime {
                    Text(Date(timeIntervalSince1970: time), style: .time)
                        .accessibilityLabel("Quota read at")
                }
            }.font(.caption)
            ForEach(state.providers, id: \.name) { provider in
                HStack {
                    Text(provider.name).font(.caption).lineLimit(1)
                    ForEach(provider.readings, id: \.label) { reading in
                        VStack(alignment: .leading, spacing: 1) {
                            HStack {
                                Text(reading.label)
                                Spacer()
                                Text(reading.remaining.map { $0.formatted(.number.precision(.fractionLength(0))) + "%" } ?? "—")
                            }.font(.caption2)
                            if let remaining = reading.remaining {
                                ProgressView(value: remaining, total: 100)
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
    }
}

@main
struct QuotaWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: QuotaAttributes.self) { context in
            QuotaBars(state: context.state).padding(.horizontal).padding(.vertical, 8)
        } dynamicIsland: { context in
            let lowest = context.state.providers.flatMap(\.readings).compactMap(\.remaining).min()
            return DynamicIsland {
                DynamicIslandExpandedRegion(.center) { QuotaBars(state: context.state) }
            } compactLeading: {
                Image(systemName: "gauge.with.dots.needle.50percent")
            } compactTrailing: {
                Text(lowest.map { $0.formatted(.number.precision(.fractionLength(0))) + "%" } ?? "—")
                    .accessibilityLabel("Lowest remaining quota")
            } minimal: {
                if let lowest {
                    ProgressView(value: lowest, total: 100).progressViewStyle(.circular)
                } else {
                    Image(systemName: "gauge.with.dots.needle.50percent")
                }
            }
        }
    }
}
