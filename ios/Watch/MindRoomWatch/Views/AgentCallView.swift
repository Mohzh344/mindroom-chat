import MindRoomWatchKit
import SwiftUI

struct AgentCallView: View {
    let target: AgentCallTarget
    let agent: CallAgent
    @EnvironmentObject private var session: MatrixSession
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var controller = AgentCallController.shared
    @State private var owner = UUID()
    @State private var busy = false
    @State private var didAttemptInitialDial = false

    var body: some View {
        let state = controller.state
        let name = busy || state.agentDisplayName.isEmpty ? agent.displayName : state.agentDisplayName
        // Keep dialing and teardown attached to the presentation, not its changing phase layout.
        ZStack {
            AgentCallContent(name: name,
                             phase: busy ? .failed(String(localized: "Another call is already in progress.")) : state.phase,
                             connectedAt: controller.connectedAt, level: controller.level, muted: state.muted,
                             micDenied: !busy && controller.micDenied, transcript: busy ? nil : state.lastTranscript?.text,
                             notice: busy ? nil : state.notice,
                             mute: controller.toggleMute, end: controller.hangUp, redial: dial, close: { dismiss() })
        }
        .task {
            guard !Task.isCancelled, !didAttemptInitialDial else { return }
            didAttemptInitialDial = true
            dial()
        }
        .onDisappear { controller.stop(owner: owner) }
    }

    private func dial() { busy = !controller.start(owner: owner, target: target, agent: agent, session: session) }
}

struct AgentCallContent: View {
    let name: String
    let phase: AgentCallPhase
    let connectedAt: Date?
    let level: Double
    let muted: Bool
    let micDenied: Bool
    let transcript: String?
    var notice: String? = nil
    let mute: () -> Void
    let end: () -> Void
    let redial: () -> Void
    let close: () -> Void
    var elapsedOverride: Duration? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            switch phase {
            case .failed, .ended:
                ScrollView {
                    VStack(spacing: 6) {
                        identity
                        statusRow
                        outcome
                    }
                    .frame(maxWidth: .infinity)
                }
                .defaultScrollAnchor(.center, for: .alignment)
            default:
                VStack(spacing: 5) {
                    if dynamicTypeSize.isAccessibilitySize {
                        ScrollView { callDetails }
                    } else {
                        callDetails
                        Spacer(minLength: 0)
                    }
                    controls
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 8)
        .padding(.bottom, 4)
        .background {
            RadialGradient(colors: [tint.opacity(0.27), WatchTheme.tealDeep.opacity(0.36), .black],
                           center: .init(x: 0.5, y: 0.36), startRadius: 1, endRadius: 124)
                .ignoresSafeArea()
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: tint)
    }

    private var callDetails: some View {
        VStack(spacing: 5) {
            HStack(spacing: 8) {
                identity
                orb
            }
            statusRow
            if let caption = notice ?? transcript, !caption.isEmpty {
                Text(caption)
                    .font(.caption2)
                    .foregroundStyle(notice == nil ? .white.opacity(0.85) : WatchTheme.amberWarm)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6).padding(.vertical, 4)
                    .frame(maxWidth: .infinity)
                    .background(GlassCardBackground(cornerRadius: 8))
            }
        }
        .frame(maxWidth: .infinity)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var identity: some View {
        HStack(spacing: 6) {
            AgentMonogram(name: name).scaleEffect(1.2).padding(.horizontal, 2)
            Text(name).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
        }
        .accessibilityAddTraits(.isHeader)
    }

    private var statusRow: some View {
        HStack(spacing: 7) {
            StatusPill(text: status, foreground: tint, background: tint.opacity(0.16), showSpinner: phase == .starting)
            if let connectedAt, case .active = phase {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let elapsed = elapsedOverride ?? .seconds(max(0, Int(context.date.timeIntervalSince(connectedAt))))
                    Text(elapsed.formatted(.time(pattern: .minuteSecond))).font(.caption2.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.8))
                        .fixedSize()
                }
                .fixedSize()
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var outcome: some View {
        switch phase {
        case let .failed(message):
            Text(message).font(.footnote).foregroundStyle(WatchTheme.coral).padding(.vertical, 4)
            if !micDenied { Button("Redial", action: redial) }
            Button("Close", action: close).buttonStyle(.plain)
        case let .ended(reason, willWriteback):
            if willWriteback {
                Text("The transcript will appear in the conversation.").font(.footnote).foregroundStyle(.secondary)
            } else if reason == "revoked" {
                Text("You no longer have access to this call.").font(.footnote).foregroundStyle(.secondary)
            } else if reason != "hangup" {
                Button("Redial", action: redial)
            }
            Button("Done", action: close)
        default: EmptyView()
        }
    }

    private var orb: some View {
        let amplitude = reduceMotion ? 0.18 : min(1, level * 6)
        return ZStack {
            Circle().fill(tint.opacity(0.22)).frame(width: 34, height: 34).blur(radius: 4)
            Circle().strokeBorder(tint.opacity(0.44), lineWidth: 1).frame(width: 34, height: 34)
            HStack(spacing: 2) {
                ForEach(Array([0.45, 0.72, 1.0, 0.72, 0.45].enumerated()), id: \.offset) { _, weight in
                    Capsule().fill(tint).frame(width: 2.5, height: 3 + weight * (4 + 14 * amplitude))
                }
            }
        }
        .frame(width: 36, height: 36)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: amplitude)
        .accessibilityHidden(true)
    }

    private var controls: some View {
        HStack(spacing: 20) {
            control(muted ? "Unmute" : "Mute", symbol: muted ? "mic.slash.fill" : "mic.fill", color: tint, action: mute)
                .disabled(!canMute)
            control("End call", symbol: "phone.down.fill", color: WatchTheme.coral, action: end)
                .disabled(phase == .ending)
        }
    }

    private func control(_ title: LocalizedStringKey, symbol: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(.iconOnly)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(WatchTheme.tealInk)
                .frame(width: 44, height: 44)
                .background(color, in: Circle())
        }
        .buttonStyle(.plain)
    }

    private var canMute: Bool { if case .active = phase { true } else { false } }

    private var status: LocalizedStringKey {
        switch phase {
        case .starting, .idle, .active(.connecting): "Connecting"
        case .active(.listening): "Listening"
        case .active(.thinking): "Thinking"
        case .active(.speaking): "Speaking"
        case .ending: "Ending call"
        case .ended: "Call ended"
        case .failed: micDenied ? "Microphone off" : "Call failed"
        }
    }

    private var tint: Color {
        switch phase {
        case .active(.thinking): WatchTheme.amberWarm
        case .active(.speaking): .mint
        case .failed: WatchTheme.coral
        case .ended, .ending: .secondary
        default: WatchTheme.tealBright
        }
    }
}
