import SwiftUI
import WidgetKit

typealias Provider = QuotaAttributes.Provider
typealias Reading = QuotaAttributes.Reading

extension Provider {
    var brand: String { (provider ?? name).lowercased() }
    var title: String { brand == "antigravity" && name.lowercased() != brand ? "Antigravity " + name : name }
    var weekly: Reading? { readings.first { $0.label == "Week" } ?? readings.first }
}

struct QuotaPalette {
    let dark: Bool
    var ink: Color { dark ? Color(rgb: 0xf1f4f9) : Color(rgb: 0x0f172a) }
    var secondary: Color { dark ? Color(rgb: 0xd6deee).opacity(0.62) : Color(rgb: 0x1e293b).opacity(0.58) }
    var glass: Color { dark ? Color(rgb: 0x12161e).opacity(0.82) : Color(rgb: 0xfafcff).opacity(0.86) }
    var rule: Color { (dark ? Color.white : ink).opacity(0.07) }
    var track: Color { (dark ? Color.white : ink).opacity(dark ? 0.12 : 0.11) }
    var bandSurface: Color { (dark ? Color.white : ink).opacity(dark ? 0.06 : 0.045) }
    var bandBorder: Color { (dark ? Color.white : ink).opacity(dark ? 0.10 : 0.09) }
    var critical: Color { Color(rgb: dark ? 0xef4444 : 0xdc2626) }

    // Spillway's red, amber and green sRGB stops expressed as OKLCH (hue in radians), matching quotaColor's CSS interpolation.
    func fill(_ percent: Double) -> Color {
        let red = dark ? SIMD3(0.636834, 0.207849, 0.442115) : SIMD3(0.577099, 0.215157, 0.476912)
        let amber = dark ? SIMD3(0.768590, 0.164659, 1.223134) : SIMD3(0.665840, 0.157422, 1.017847)
        let green = dark ? SIMD3(0.695873, 0.149074, 2.835804) : SIMD3(0.595971, 0.127418, 2.848821)
        let (start, end, distance) = percent <= 50 ? (red, amber, percent) : (amber, green, percent - 50)
        let lch = start + (end - start) * (min(100, max(0, distance * 2)).rounded() / 100)
        let a = lch.y * cos(lch.z), b = lch.y * sin(lch.z)
        let l = pow(lch.x + 0.3963377774 * a + 0.2158037573 * b, 3)
        let m = pow(lch.x - 0.1055613458 * a - 0.0638541728 * b, 3)
        let s = pow(lch.x - 0.0894841775 * a - 1.2914855480 * b, 3)
        return Color(.sRGBLinear, red: 4.0767416621*l - 3.3077115913*m + 0.2309699292*s,
                     green: -1.2684380046*l + 2.6097574011*m - 0.3413193965*s,
                     blue: -0.0041960863*l - 0.7034186147*m + 1.7076147010*s)
    }
}

private extension Color {
    init(rgb: UInt32) {
        self.init(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255)
    }
}

struct QuotaBar: View {
    let reading: Reading
    let palette: QuotaPalette
    let height: CGFloat
    var compact = false

    var body: some View {
        GeometryReader { space in
            ZStack(alignment: .leading) {
                Capsule().fill(compact ? Color.white.opacity(0.18) : palette.track)
                if let left = reading.remaining, left > 0 {
                    Capsule().fill(palette.fill(left))
                        .frame(width: space.size.width * min(100, max(compact ? 8 : 4, left)) / 100)
                }
            }
        }.frame(height: height).accessibilityHidden(true)
    }
}

struct QuotaBand: View {
    let reading: Reading
    let palette: QuotaPalette
    let hero: Bool
    let dense: Bool

    private var fraction: CGFloat {
        guard let left = reading.remaining, left > 0 else { return 0 }
        return min(1, max(0.04, CGFloat(left) / 100))
    }

    var body: some View {
        let radius: CGFloat = hero ? 9 : 6.5
        let edgeHeight: CGFloat = hero ? 3.5 : (dense ? 2 : 2.5)
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        ZStack {
            shape.fill(palette.bandSurface)
            if let left = reading.remaining, left > 0 {
                GeometryReader { space in
                    LinearGradient(
                        colors: [palette.fill(left).opacity(0.14), palette.fill(left).opacity(0.0)],
                        startPoint: .leading, endPoint: .trailing
                    ).frame(width: space.size.width * fraction)
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(reading.label)
                    .font(.system(size: hero ? 11.5 : (dense ? 9 : 9.5), weight: .medium))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 2)
                Text(reading.remaining.map { String(Int($0.rounded())) + "%" } ?? "—")
                    .font(.system(size: dense ? 10 : (hero ? 16 : 11), weight: .bold)).monospacedDigit()
                    .foregroundStyle(reading.remaining.map { $0 <= 20 } == true ? palette.critical : palette.ink)
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal, hero ? 9 : 6)
            .padding(.bottom, edgeHeight)
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                GeometryReader { space in
                    ZStack(alignment: .leading) {
                        Rectangle().fill(palette.track)
                        if let left = reading.remaining, left > 0 {
                            Rectangle().fill(palette.fill(left))
                                .frame(width: space.size.width * fraction)
                        }
                    }
                }.frame(height: edgeHeight)
            }
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(palette.bandBorder, lineWidth: 1))
        .accessibilityElement(children: .combine)
    }
}

struct SpillwayMark: View {
    var body: some View {
        Image("SpillwayMark").resizable().renderingMode(.original).frame(width: 15, height: 15)
            .clipShape(RoundedRectangle(cornerRadius: 4)).accessibilityHidden(true)
    }
}

struct ProviderMark: View {
    let brand: String
    private func polygon(_ points: [CGPoint]) -> Path {
        Path { path in path.addLines(points); path.closeSubpath() }
    }

    var body: some View {
        Group {
            switch brand {
            case "claude", "codex", "antigravity":
                Canvas { context, size in
                    context.scaleBy(x: size.width / 24, y: size.height / 24)
                    switch brand {
                    case "claude":
                        let tips = [(-11, -1), (-9, -6), (-5, -11), (1, -10), (8, -8), (11, -3), (11, 2),
                                    (8, 7), (5, 10), (-1, 11), (-7, 9), (-11, 5)]
                        context.translateBy(x: 12, y: 12)
                        for (x, y) in tips {
                            let radius = hypot(Double(x), Double(y))
                            context.fill(polygon([.init(x: -Double(y)/radius * 2, y: Double(x)/radius * 2),
                                                  .init(x: x, y: y), .init(x: Double(y)/radius * 2, y: -Double(x)/radius * 2)]),
                                         with: .color(Color(rgb: 0xd97757)))
                        }
                    case "codex":
                        context.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: 24, height: 24), cornerRadius: 5.5), with: .color(Color(rgb: 0x10a37f)))
                        var prompt = Path()
                        prompt.addLines([.init(x: 8.8, y: 9.7), .init(x: 10.8, y: 12), .init(x: 8.8, y: 14.3)])
                        prompt.addLines([.init(x: 13.3, y: 14.3), .init(x: 16.7, y: 14.3)])
                        context.stroke(prompt, with: .color(.white), style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
                    default:
                        context.fill(polygon([.init(x: 12, y: 2.2), .init(x: 21, y: 21.5), .init(x: 12, y: 18), .init(x: 3, y: 21.5)]), with: .color(Color(rgb: 0x3b82f6)))
                        context.fill(polygon([.init(x: 12, y: 6.8), .init(x: 16.5, y: 16.2), .init(x: 12, y: 14.3), .init(x: 7.5, y: 16.2)]), with: .color(Color(rgb: 0x93c5fd)))
                    }
                }
            case "gemini", "gemini-cli", "gemini cli": Image(systemName: "sparkle").foregroundStyle(.blue)
            case "devin": Image(systemName: "chevron.left.forwardslash.chevron.right")
            case "meta", "muse": Image(systemName: "infinity").foregroundStyle(.blue)
            default: Text(brand.prefix(1).uppercased()).fontWeight(.bold)
            }
        }.font(.system(size: 11)).frame(width: 13, height: 13).accessibilityHidden(true)
    }
}

#if DEBUG
private let sample = QuotaAttributes.ContentState(providers: [
    ("Claude", "claude", 97, 51), ("Codex", "codex", 91, 77),
    ("Gemini", "antigravity", 84, 68), ("Claude & GPT", "antigravity", 14, 42)
].map { Provider(name: $0.0, provider: $0.1, readings: [.init(label: "5h", remaining: $0.2), .init(label: "Week", remaining: $0.3)]) },
    quotaTime: Date.now.timeIntervalSince1970)
#Preview("Lock Screen", as: .content, using: QuotaAttributes()) { QuotaWidget() } contentStates: {
    sample
    QuotaAttributes.ContentState(providers: Array(sample.providers.prefix(1)), quotaTime: sample.quotaTime)
}
#Preview("Island", as: .dynamicIsland(.expanded), using: QuotaAttributes()) { QuotaWidget() } contentStates: { sample }
#endif
