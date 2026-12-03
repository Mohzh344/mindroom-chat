import MindRoomWatchKit
import SwiftUI

struct AgentPickerSheet: View {
    let response: CallAgentsResponse?
    var error: String? = nil
    var participants: Set<String> = []
    var refresh: (() -> Void)? = nil
    let select: (CallAgent) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error).foregroundStyle(WatchTheme.coral)
                    if let refresh { Button("Retry", action: refresh) }
                }
                if let response {
                    if response.hasVoiceAgents {
                        ForEach(prioritized(response.agents)) { agent in agentRow(agent) }
                    } else {
                        Text("No voice agents are available in this room.").foregroundStyle(.secondary)
                    }
                    if error == nil, let refresh { Button("Refresh", action: refresh) }
                } else if error == nil {
                    ProgressView("Finding agents…").tint(WatchTheme.tealBright)
                }
            }
            .navigationTitle("Call an agent")
            .containerBackground(for: .navigation) { WatchTheme.threadBackground }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
    }

    private func agentRow(_ agent: CallAgent) -> some View {
        Button { select(agent) } label: {
            HStack(spacing: 7) {
                AgentMonogram(name: agent.displayName)
                VStack(alignment: .leading, spacing: 3) {
                    Text(agent.displayName).font(.headline).lineLimit(2)
                    if agent.busy || !agent.voiceAvailable {
                        StatusPill(text: agent.busy ? "Busy" : "Voice unavailable", foreground: .secondary,
                                   background: WatchTheme.glassFill)
                    }
                }
                Spacer(minLength: 0)
                if agent.canCall { Image(systemName: "phone.fill").foregroundStyle(WatchTheme.tealBright) }
            }
        }
        .disabled(!agent.canCall)
    }

    private func prioritized(_ agents: [CallAgent]) -> [CallAgent] {
        agents.sorted { first, second in
            if first.canCall != second.canCall { return first.canCall }
            if participants.contains(first.id) != participants.contains(second.id) { return participants.contains(first.id) }
            return first.displayName.localizedStandardCompare(second.displayName) == .orderedAscending
        }
    }
}

private struct AgentCallPresentation: View {
    let target: AgentCallTarget
    @ObservedObject var model: RoomModel
    let participants: Set<String>
    var requestedAgent: String? = nil
    var showPicker = false
    @State private var selected: CallAgent?
    @State private var checkedInitialResponse = false

    var body: some View {
        if let selected {
            AgentCallView(target: target, agent: selected)
        } else {
            let directory = model.callDirectory
            let matchesTarget = directory.server == target.server
            let response = matchesTarget ? directory.response : nil
            AgentPickerSheet(response: response, error: matchesTarget ? directory.error : nil, participants: participants,
                             refresh: { model.refreshCallAgents() }, select: { selected = $0 })
                .watchCallDirectory(model)
                .onChange(of: response, initial: true) { _, response in
                    guard !checkedInitialResponse, let response else { return }
                    checkedInitialResponse = true
                    guard response.callsEnabled, !showPicker else { return }
                    let callable = response.agents.filter(\.canCall)
                    if let requestedAgent {
                        selected = callable.first { $0.id == requestedAgent }
                    } else if callable.count == 1 {
                        selected = callable[0]
                    }
                }
        }
    }
}

struct CallAction: View {
    var compact = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("Call", systemImage: "phone.fill")
                .labelStyle(.iconOnly)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(WatchTheme.tealBright)
                .frame(width: compact ? 46 : 36, height: compact ? 46 : 36)
                .background {
                    Circle().fill(WatchTheme.tealDeep)
                        .overlay(Circle().strokeBorder(WatchTheme.tealBright.opacity(0.35), lineWidth: 1))
                }
        }
        .buttonStyle(.plain)
    }
}

extension View {
    @MainActor
    func watchCallDirectory(_ model: RoomModel, visible: Bool = true) -> some View {
        modifier(CallDirectoryObserver(model: model, visible: visible))
    }

    @MainActor
    func agentCallCover(_ target: Binding<AgentCallTarget?>, model: RoomModel, participants: Set<String> = [],
                        launchHook: Bool = false) -> some View {
        fullScreenCover(isPresented: Binding(get: { target.wrappedValue != nil }, set: {
            if !$0 { target.wrappedValue = nil }
        })) {
            if let call = target.wrappedValue {
                #if DEBUG
                AgentCallPresentation(target: call, model: model, participants: participants,
                                      requestedAgent: launchHook ? E2EHooks.callAgent : nil,
                                      showPicker: launchHook && E2EHooks.openCall == "picker")
                #else
                AgentCallPresentation(target: call, model: model, participants: participants)
                #endif
            }
        }
        .onChange(of: model.callTarget()) { _, available in
            // A config change or loss of room access closes stale discovery and active calls alike.
            if let call = target.wrappedValue, available?.server != call.server { target.wrappedValue = nil }
        }
    }
}

private struct CallDirectoryObserver: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase
    let model: RoomModel
    let visible: Bool

    func body(content: Content) -> some View {
        let active = visible && scenePhase == .active
        content.task(id: active ? ObjectIdentifier(model) : nil) {
            if active { await model.watchCallAgents() }
        }
    }
}
