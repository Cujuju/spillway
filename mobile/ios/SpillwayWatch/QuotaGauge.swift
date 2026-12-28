import SwiftUI

extension Color {
    /// `#rrggbb`, as the desktop sends its theme.
    init(hex: String) {
        self.init(rgb: UInt32(hex.dropFirst(), radix: 16) ?? 0)
    }
}

extension WatchQuota.Reading {
    var percent: String { left.map { "\(Int($0.rounded()))%" } ?? "—" }
    var shortLabel: String { label == "Week" ? "Wk" : label }
    var spoken: String { "\(label) \(left == nil ? "not reported" : percent + " left")" }
}

/// A fuel gauge's arc, open at the bottom, filled from the left.
private struct GaugeArc: Shape {
    static let sweep = 270.0
    static let start = 135.0
    var fraction: Double
    let inset: CGFloat

    var animatableData: Double {
        get { fraction }
        set { fraction = newValue }
    }

    func path(in rect: CGRect) -> Path {
        Path { path in
            path.addArc(center: CGPoint(x: rect.midX, y: rect.midY), radius: max(0, min(rect.width, rect.height) / 2 - inset),
                        startAngle: .degrees(Self.start), endAngle: .degrees(Self.start + Self.sweep * fraction), clockwise: false)
        }
    }
}

/// Nested gauges, one ring per window: the longest outside, the shortest inside.
struct QuotaGauge: View {
    /// Dimmed opacity for a window capped by an exhausted longer window (e.g. weekly = 0%).
    static let cappedOpacity: Double = 0.45
    /// Ring thickness and the gap between rings, as shares of the gauge's width.
    private static let ringShare: CGFloat = 0.085
    private static let gapShare: CGFloat = 0.03
    let readings: [WatchQuota.Reading]
    let track: Color

    var body: some View {
        GeometryReader { space in
            let size = min(space.size.width, space.size.height)
            let ring = size * Self.ringShare
            let stroke = StrokeStyle(lineWidth: ring, lineCap: .round)
            ZStack {
                ForEach(Array(readings.reversed().enumerated()), id: \.offset) { index, reading in
                    let inset = ring / 2 + CGFloat(index) * (ring + size * Self.gapShare)
                    GaugeArc(fraction: 1, inset: inset)
                        .stroke(track.opacity(reading.isCapped ? Self.cappedOpacity : 1), style: stroke)
                    if !reading.isCapped, let left = reading.left, left > 0 {
                        GaugeArc(fraction: left / 100, inset: inset).stroke(Color(hex: reading.color), style: stroke)
                    }
                }
            }.frame(width: space.size.width, height: space.size.height)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }
}
