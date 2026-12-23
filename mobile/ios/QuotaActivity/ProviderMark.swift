import SwiftUI

extension Color {
    init(rgb: UInt32) {
        self.init(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255)
    }
}

struct ProviderMark: View {
    let brand: String
    var size: CGFloat = 13
    /// The desktop's colour for a single-colour mark; nil keeps the mark's own or inherits.
    var tint: Color?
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
            case "gemini", "gemini-cli", "gemini cli": Image(systemName: "sparkle").foregroundStyle(tint ?? .blue)
            case "devin": Image(systemName: "chevron.left.forwardslash.chevron.right")
            case "meta", "muse": Image(systemName: "infinity").foregroundStyle(tint ?? .blue)
            default: Text(brand.prefix(1).uppercased()).fontWeight(.bold)
            }
        }.foregroundStyle(tint.map(AnyShapeStyle.init) ?? AnyShapeStyle(.foreground))
            .font(.system(size: size * 11 / 13)).frame(width: size, height: size).accessibilityHidden(true)
    }
}
