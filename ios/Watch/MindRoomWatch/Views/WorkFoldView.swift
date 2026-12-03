import MindRoomWatchKit
import SwiftUI

/// Expandable in-card fold showing an agent reply's tool calls and intermediate work prose.
struct WorkFoldView: View {
    let message: ThreadSnapshot.Message
    let namedWorkText: String?
    let expanded: Bool
    let reduceMotion: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Button(action: toggle) {
                HStack(spacing: 5) {
                    leadingIcon
                    labelText
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.84))
                        .lineLimit(1)
                        .minimumScaleFactor(0.82)
                    Spacer(minLength: 2)
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(WatchTheme.tealBright.opacity(0.85))
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(
                    Capsule()
                        .fill(Color.white.opacity(0.09))
                        .overlay(Capsule().strokeBorder(Color.white.opacity(0.14), lineWidth: 0.6))
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: accessibilityLabel))
            .accessibilityValue(Text(expanded ? String(localized: "Expanded") : String(localized: "Collapsed")))

            if expanded {
                VStack(alignment: .leading, spacing: 5) {
                    if let workText = namedWorkText, !workText.isEmpty {
                        Text(workText)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    if !message.toolNames.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(Array(message.toolNames.enumerated()), id: \.offset) { _, tool in
                                HStack(alignment: .top, spacing: 4) {
                                    Image(systemName: "wrench.fill")
                                        .font(.system(size: 8))
                                        .foregroundStyle(WatchTheme.tealBright.opacity(0.85))
                                        .padding(.top, 3)
                                    Text(tool)
                                        .font(.system(.caption2, design: .monospaced))
                                        .foregroundStyle(.white.opacity(0.85))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }
                .padding(6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(Color.black.opacity(0.34))
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.09), lineWidth: 0.6)
                        )
                )
            }
        }
    }

    @ViewBuilder private var leadingIcon: some View {
        if message.run == .streaming {
            if reduceMotion {
                Circle()
                    .fill(WatchTheme.tealBright)
                    .frame(width: 6, height: 6)
            } else {
                ProgressView()
                    .controlSize(.mini)
                    .tint(WatchTheme.tealBright)
                    .frame(width: 10, height: 10)
            }
        } else if message.durationSeconds != nil {
            Image(systemName: "clock")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(WatchTheme.tealBright)
        } else {
            Image(systemName: "wrench.and.screwdriver")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(WatchTheme.tealBright)
        }
    }

    @ViewBuilder private var labelText: some View {
        if message.run == .streaming {
            if message.tools > 0 {
                Text(verbatim: "\(String(localized: "Working…")) · \(message.tools)")
            } else {
                Text("Working…")
            }
        } else if let secs = message.durationSeconds {
            let worked = String(localized: "Worked for \(DurationLabel.format(seconds: secs))")
            if message.tools > 0 {
                Text(verbatim: "\(worked) · \(message.tools)")
            } else {
                Text(worked)
            }
        } else if message.tools == 1 {
            Text("1 tool")
        } else {
            Text("\(message.tools) tools")
        }
    }

    private var accessibilityLabel: String {
        let toolLabel: String? = message.tools == 0 ? nil : (message.tools == 1 ? String(localized: "1 tool") : String(localized: "\(message.tools) tools"))
        if message.run == .streaming {
            let working = String(localized: "Working…")
            return toolLabel.map { "\(working), \($0)" } ?? working
        }
        if let secs = message.durationSeconds {
            let worked = String(localized: "Worked for \(DurationLabel.format(seconds: secs))")
            return toolLabel.map { "\(worked), \($0)" } ?? worked
        }
        return toolLabel ?? String(localized: "Working")
    }
}

func agentName(_ userId: String) -> String {
    let local = userId.dropFirst().split(separator: ":").first.map(String.init) ?? userId
    return local.hasPrefix("mindroom_") ? String(local.dropFirst("mindroom_".count)).capitalized : local
}
