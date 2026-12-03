import MindRoomWatchKit
import SwiftUI

struct RoomHome: View {
    @ObservedObject var model: RoomModel
    @Binding var path: [ThreadTarget]
    let isPickingRoom: Bool
    let pick: () -> Void
    let roomGone: () -> Void
    @ObservedObject private var request = RecordRequest.shared
    @EnvironmentObject private var session: MatrixSession
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var recording = false
    @State private var call: AgentCallTarget?
    @State private var sendError: String?
    @State private var resolveFailed = false
    /// The file name of the voice message that just went out: its thread opens once it has an id.
    @State private var following: String?
    @State private var collapsed: Set<ThreadSectionKind> = []

    /// What the capsule says of the rows: a send that failed needs the person, as in the section below it.
    private var counts: WidgetSnapshot {
        WidgetSnapshot.home(roomName: model.roomName, states: model.rows.map(\.state), at: Date())
    }

    private var hasUrgent: Bool { counts.needsYou > 0 }
    private var offline: Bool { model.isOffline || session.isSyncUnavailable }
    private var showsRoom: Bool { path.isEmpty && !isPickingRoom && !recording && call == nil }

    var body: some View {
        #if DEBUG
        // The simulator run's screenshot shows the rows, which start below the mic.
        ScrollViewReader { scroll in
            list.onChange(of: model.rows) { _, rows in
                if E2EHooks.scrollToRows,
                   let first = groupThreadRows(rows, state: \.state).first?.items.first {
                    scroll.scrollTo(first.id, anchor: .top)
                }
            }
        }
        #else
        list
        #endif
    }

    private var list: some View {
        let sections = groupThreadRows(model.rows, state: \.state)
        return List {
            Section {
                RoomHomeActions(summary: summary, hasUrgent: hasUrgent, record: { recording = true },
                                call: model.offersCalls ? { call = model.callTarget() } : nil)
                if let sendError {
                    Text(sendError)
                        .font(.footnote)
                        .foregroundStyle(WatchTheme.coral)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 2, trailing: 6))
                }
            }
            if offline {
                statusRow(Text("No connection"))
            } else if !model.hasLoaded {
                statusRow(ProgressView().tint(WatchTheme.tealBright))
            } else if sections.isEmpty {
                statusRow(Text("No open threads"))
            }
            if sections.count > 1 {
                ForEach(sections) { section in
                    Section {
                        if !collapsed.contains(section.kind) {
                            ForEach(section.items) { row in
                                threadRowLink(row)
                            }
                        }
                    } header: {
                        sectionHeader(for: section)
                            .textCase(nil)
                    }
                }
            } else if let sole = sections.first {
                Section {
                    ForEach(sole.items) { row in
                        threadRowLink(row)
                    }
                }
            }
        }
        .listSectionSpacing(6)
        .containerBackground(for: .navigation) {
            WatchTheme.homeBackground(hasUrgent: hasUrgent)
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                RoomHomeTitle(roomName: model.roomName, pick: pick)
            }
        }
        .agentCallCover($call, model: model, launchHook: true)
        .fullScreenCover(isPresented: $recording) {
            RecordingView { take in
                following = take.url.lastPathComponent
                Task {
                    do { sendError = nil; try await model.sendVoice(take) } catch {
                        following = nil
                        sendError = String(localized: "Not sent")
                    }
                }
            }
        }
        .onChange(of: model.rows) { oldRows, newRows in
            openSent(newRows)
            let oldUrgentIds = Set(oldRows.filter { $0.state == .needsYou || $0.state == .failed }.map(\.id))
            let newUrgentIds = Set(newRows.filter { $0.state == .needsYou || $0.state == .failed }.map(\.id))
            if !newUrgentIds.subtracting(oldUrgentIds).isEmpty {
                collapsed.remove(.needsYou)
            }
        }
        .onChange(of: path) { _, _ in following = nil }
        .task(id: following) {
            // Offline the message waits in the queue: stay on the room, where its row says so.
            guard following != nil else { return }
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled { following = nil }
        }
        // The timeline drives updates. A minute poll also finds changes outside the loaded timeline.
        .task(id: scenePhase == .active && path.isEmpty) {
            guard scenePhase == .active, path.isEmpty else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled else { return }
                model.scheduleRefresh()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.foregrounded() }
        }
        .onChange(of: session.isSyncUnavailable) { wasOffline, isOffline in
            if wasOffline && !isOffline { model.scheduleRefresh() }
        }
        .alert(Text(RoomModel.resolveFailureMessage), isPresented: Binding(
            get: { showsRoom && resolveFailed }, set: { if !$0 { resolveFailed = false } }
        )) { Button("OK", role: .cancel) {} }
        .watchCallDirectory(model, visible: showsRoom)
        .onAppear { takeRequest() }
        .onChange(of: request.pending) { _, _ in takeRequest() }
        .onChange(of: model.gone, initial: true) { _, gone in if gone { roomGone() } }
        #if DEBUG
        .onChange(of: model.callDirectory.response?.hasVoiceAgents == true, initial: true) { _, available in
            if available, !recording, E2EHooks.takeCallRequest() { call = model.callTarget() }
        }
        .onChange(of: model.rows) { _, rows in
            // The thread of the message the hooks just sent: the newest root, once it has an event id.
            if E2EHooks.openNewest, path.isEmpty, let row = rows.max(by: { $0.rootTs < $1.rootTs }),
               row.rootTs >= E2EHooks.launchedAt, let rootId = row.rootId {
                path = [ThreadTarget(roomId: model.room.id(), rootId: rootId)]
            }
            if E2EHooks.resolveNewest, !E2EHooks.resolved, let rootId = rows.first(where: { $0.state != .queued })?.rootId {
                E2EHooks.resolved = true
                Task { if await model.resolve(rootId) { E2EHooks.log("resolved \(rootId)") } }
            }
        }
        #endif
    }

    private func statusRow(_ content: some View) -> some View {
        content.font(.footnote).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity).listRowBackground(Color.clear)
    }

    private func sectionHeader(for section: ThreadSection<ThreadRow>) -> some View {
        let isCollapsed = collapsed.contains(section.kind)
        return Button {
            let toggle = {
                if collapsed.contains(section.kind) {
                    collapsed.remove(section.kind)
                } else {
                    collapsed.insert(section.kind)
                }
            }
            if reduceMotion { toggle() } else { withAnimation(.easeInOut(duration: 0.2), toggle) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 10)
                sectionIndicator(for: section.kind)
                Text(sectionTitle(for: section.kind))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(sectionTint(for: section.kind))
                Text(verbatim: "· \(section.items.count)")
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: "\(sectionTitleString(for: section.kind)), \(section.items.count)"))
        .accessibilityValue(Text(isCollapsed ? String(localized: "Collapsed") : String(localized: "Expanded")))
    }

    @ViewBuilder
    private func sectionIndicator(for kind: ThreadSectionKind) -> some View {
        switch kind {
        case .needsYou:
            Circle()
                .fill(WatchTheme.amber)
                .frame(width: 6, height: 6)
        case .working:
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
        case .recent:
            Circle()
                .fill(Color.white.opacity(0.35))
                .frame(width: 6, height: 6)
        }
    }

    private func sectionTitle(for kind: ThreadSectionKind) -> LocalizedStringKey {
        switch kind {
        case .needsYou: "Needs you"
        case .working: "Working"
        case .recent: "Recent"
        }
    }

    private func sectionTitleString(for kind: ThreadSectionKind) -> String {
        switch kind {
        case .needsYou: String(localized: "Needs you")
        case .working: String(localized: "Working")
        case .recent: String(localized: "Recent")
        }
    }

    private func sectionTint(for kind: ThreadSectionKind) -> Color {
        switch kind {
        case .needsYou: WatchTheme.amberWarm
        case .working: WatchTheme.tealBright
        case .recent: .secondary
        }
    }

    private func threadRowLink(_ row: ThreadRow) -> some View {
        NavigationLink(value: ThreadTarget(roomId: model.room.id(), rootId: row.rootId ?? row.id)) {
            ThreadRowView(row: row)
        }
        .id(row.id)
        .disabled(row.rootId == nil)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 3, leading: 2, bottom: 3, trailing: 2))
        .swipeActions {
            if let rootId = row.rootId {
                Button {
                    Task { if await !model.resolve(rootId) { resolveFailed = true } }
                } label: {
                    Label("Done", systemImage: "checkmark")
                }
                .tint(.green)
            } else if row.state == .failed {
                // A message that could not be sent: drop it (Delete), which also frees the queue.
                Button(role: .destructive) { Task { await model.discard(transactionId: row.id) } } label: {
                    Label("Delete", systemImage: "trash")
                }
            }
        }
    }

    private var summary: String {
        // Recording still works offline: the message waits in the queue.
        if offline { return String(localized: "No connection") }
        return counts.needsYou + counts.running == 0 ? String(localized: "Tap to talk") : counts.summary
    }

    /// After Send: opens the message's thread once it has an id. Each recording's file has its own name.
    private func openSent(_ rows: [ThreadRow]) {
        guard let sent = following, path.isEmpty,
              let rootId = rows.first(where: { $0.voiceFile == sent })?.rootId else { return }
        following = nil
        path = [ThreadTarget(roomId: model.room.id(), rootId: rootId)]
    }

    private func takeRequest() {
        guard request.pending else { return }
        request.pending = false
        recording = true
    }
}
