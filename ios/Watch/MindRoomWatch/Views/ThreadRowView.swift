import MindRoomWatchKit
import SwiftUI

struct ThreadRowView: View {
    let row: ThreadRow

    private var accentBar: Color? {
        switch row.state {
        case .needsYou: WatchTheme.amber
        case .running: WatchTheme.teal
        case .failed: WatchTheme.coral
        case .idle, .queued: nil
        }
    }

    private var cardTint: Color {
        switch row.state {
        case .needsYou: WatchTheme.amber.opacity(0.14)
        case .failed: WatchTheme.coral.opacity(0.12)
        default: WatchTheme.glassFill
        }
    }

    private var cardBorder: Color {
        switch row.state {
        case .needsYou: WatchTheme.amber.opacity(0.36)
        case .running: WatchTheme.teal.opacity(0.28)
        case .failed: WatchTheme.coral.opacity(0.35)
        default: WatchTheme.glassBorder
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: 4) {
                    Text(row.title)
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .frame(minWidth: 64, idealWidth: 64, maxWidth: .infinity, alignment: .leading)
                    chip
                        .fixedSize(horizontal: true, vertical: true)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.title)
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    chip
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(row.line)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.leading, accentBar == nil ? 10 : 12)
        .padding(.trailing, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            GlassCardBackground(
                tint: cardTint,
                border: cardBorder,
                accentBar: accentBar,
                cornerRadius: 13
            )
        )
    }

    @ViewBuilder private var chip: some View {
        switch row.state {
        case .needsYou:
            StatusPill(text: "Needs you", foreground: WatchTheme.amberWarm, background: WatchTheme.amber.opacity(0.24))
        case .running:
            StatusPill(text: "Live", foreground: WatchTheme.tealBright, background: WatchTheme.teal.opacity(0.22), showSpinner: true)
        case .queued:
            Image(systemName: "clock")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .accessibilityLabel(Text("Queued"))
        case .failed:
            StatusPill(text: "Not sent", foreground: WatchTheme.coral, background: WatchTheme.coral.opacity(0.22))
        case let .idle(date):
            Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}
