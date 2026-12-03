import SwiftUI

struct RoomHomeActions: View {
    let summary: String
    let hasUrgent: Bool
    let record: () -> Void
    let call: (() -> Void)?

    var body: some View {
        HStack(spacing: 6) {
            voiceCapsule
            if let call { CallAction(compact: true, action: call) }
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
    }

    private var voiceCapsule: some View {
        Button(action: record) {
            HStack(spacing: 9) {
                ZStack {
                    Circle()
                        .fill(
                            LinearGradient(
                                colors: [WatchTheme.tealBright, WatchTheme.teal],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 34, height: 34)
                        .shadow(color: WatchTheme.tealBright.opacity(0.45), radius: 6, x: 0, y: 0)
                    Image(systemName: "mic.fill")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(WatchTheme.tealInk)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text("Talk")
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(summary)
                        .font(.caption2.weight(hasUrgent ? .semibold : .regular))
                        .foregroundStyle(hasUrgent ? WatchTheme.amberWarm : WatchTheme.tealBright.opacity(0.88))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 2)
            }
            .padding(.leading, 7)
            .padding(.trailing, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .background(
                Capsule()
                    .fill(
                        LinearGradient(
                            colors: [WatchTheme.teal.opacity(0.34), WatchTheme.tealDeep.opacity(0.75)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay(Capsule().strokeBorder(WatchTheme.tealBright.opacity(0.45), lineWidth: 0.85))
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Record a voice message"))
        .accessibilityValue(Text(summary))
    }
}

struct RoomHomeTitle: View {
    let roomName: String
    let pick: () -> Void

    var body: some View {
        Button(action: pick) {
            HStack(spacing: 4) {
                Text(roomName)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(WatchTheme.tealBright)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                Capsule()
                    .fill(Color.white.opacity(0.12))
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.75))
            )
            .frame(maxWidth: 134, alignment: .leading)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(roomName))
        .accessibilityHint(Text("Rooms"))
        // watchOS keeps a hosted toolbar button's initial accessibility label.
        .id(roomName)
    }
}
