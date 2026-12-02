import AppKit
import CoreGraphics
import Foundation

@MainActor
final class UpdateHUD: NSObject {
    private let flags: [String: String]
    private let parentPID: pid_t
    private var parentSource: DispatchSourceProcess?
    private var parentExitedAt: TimeInterval?
    private var shipItMissingSince: TimeInterval?
    private var relaunch: (pid: pid_t, seenAt: TimeInterval)?
    private var panel: NSPanel?

    init(arguments: [String]) {
        var flags: [String: String] = [:]
        var args = arguments.dropFirst().makeIterator()
        while let key = args.next() {
            guard key.hasPrefix("--"), let value = args.next(), flags[key] == nil else { exit(2) }
            flags[key] = value
        }
        self.flags = flags
        parentPID = flags["--parent-pid"].flatMap { pid_t($0) } ?? 0
        super.init()
    }

    func run() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let signals = [SIGTERM, SIGINT].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { self.finish() }
            source.resume()
            return source
        }
        if let value = flags["--preview-seconds"] {
            guard let seconds = Double(value), seconds.isFinite, seconds >= 0 else { exit(2) }
            showPanel()
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { self.finish() }
        } else {
            guard parentPID > 0 else { exit(2) }
            // Keep the observer for the lifetime of this process, including while waiting for quit.
            _ = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main
            ) { [weak self] _ in
                DispatchQueue.main.async { [weak self] in self?.poll() }
            }
            waitForParent()
            let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
                DispatchQueue.main.async { [weak self] in self?.poll() }
            }
            RunLoop.main.add(timer, forMode: .common)
            let requested = flags["--timeout"].flatMap { Double($0) } ?? 90
            let timeout = requested.isFinite && requested > 0 ? requested : 90
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { self.finish() }
        }
        withExtendedLifetime(signals) { app.run() }
        finish()
    }

    private func waitForParent() {
        let source = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .main)
        parentSource = source
        source.setEventHandler { self.parentExited() }
        source.resume()
        if kill(parentPID, 0) != 0 && errno == ESRCH { parentExited() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
            guard self.parentExitedAt == nil else { return }
            if kill(self.parentPID, 0) != 0 && errno == ESRCH { self.parentExited() }
            else { self.finish() }  // The app stayed open (e.g. quit was cancelled).
        }
    }

    private func parentExited() {
        guard parentExitedAt == nil else { return }
        parentSource?.cancel()
        parentSource = nil
        parentExitedAt = ProcessInfo.processInfo.systemUptime
        showPanel()
        poll()
    }

    private func poll() {
        guard let parentExitedAt else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let bundleID = flags["--bundle-id"] ?? "chat.mindroom.app"
        if relaunch == nil, let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            .first(where: { $0.processIdentifier != parentPID && !$0.isTerminated }) {
            relaunch = (app.processIdentifier, now)
        }
        if let relaunch {
            if now - relaunch.seenAt >= 2.5 || hasWindow(relaunch.pid) { finish() }
        } else if now - parentExitedAt >= 5, let state = flags["--shipit-state"],
                  !FileManager.default.fileExists(atPath: state) {
            let missingSince = shipItMissingSince ?? now
            shipItMissingSince = missingSince
            if now - missingSince >= 3 { finish() }
        } else {
            shipItMissingSince = nil
        }
    }

    private func hasWindow(_ pid: pid_t) -> Bool {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
        return windows.contains { info in
            guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.width > 1 && rect.height > 1
        }
    }

    private func showPanel() {
        let size = NSRect(x: 0, y: 0, width: 348, height: 104)
        let cornerRadius: CGFloat = 14
        let hud = NSPanel(contentRect: size, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        hud.isOpaque = false
        hud.backgroundColor = .clear
        hud.hasShadow = true
        hud.hidesOnDeactivate = false
        hud.isMovableByWindowBackground = true
        hud.level = .normal
        hud.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = NSVisualEffectView(frame: size)
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        // The content view's material mask also shapes the window's shadow.
        view.maskImage = NSImage(size: size.size, flipped: false) { rect in
            NSColor.white.setFill()
            NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius).fill()
            return true
        }
        view.wantsLayer = true
        view.layer?.cornerCurve = .circular
        view.layer?.cornerRadius = cornerRadius
        view.layer?.masksToBounds = true
        view.layer?.borderWidth = 0.75
        view.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        hud.contentView = view

        var textX: CGFloat = 20
        if let path = flags["--icon"], let image = NSImage(contentsOfFile: path) {
            let icon = NSImageView(frame: NSRect(x: 16, y: 30, width: 44, height: 44))
            icon.image = image
            icon.imageScaling = .scaleProportionallyUpOrDown
            view.addSubview(icon)
            textX = 74
        }
        let spinner = NSProgressIndicator(frame: NSRect(x: textX, y: 55, width: 16, height: 16))
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.startAnimation(nil)
        view.addSubview(spinner)
        let textWidth = size.width - textX - 24
        let title = NSTextField(labelWithString: "Updating MindRoom Chat…")
        title.font = .boldSystemFont(ofSize: 13)
        title.frame = NSRect(x: textX + 22, y: 54, width: textWidth - 22, height: 18)
        view.addSubview(title)
        let subtitle = NSTextField(labelWithString: "MindRoom Chat will reopen automatically.")
        subtitle.font = .systemFont(ofSize: 11.5)
        subtitle.textColor = .secondaryLabelColor
        subtitle.frame = NSRect(x: textX, y: 34, width: textWidth, height: 16)
        view.addSubview(subtitle)
        if let image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss update status") {
            let close = NSButton(image: image, target: self, action: #selector(dismiss))
            close.frame = NSRect(x: size.width - 27, y: 77, width: 20, height: 20)
            close.isBordered = false
            close.contentTintColor = .secondaryLabelColor
            view.addSubview(close)
        }
        let displayID = flags["--display-id"].flatMap { CGDirectDisplayID($0) }
        let screen = NSScreen.screens.first { screen in
            guard let displayID else { return false }
            let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
            return number?.uint32Value == displayID
        } ?? NSScreen.main ?? NSScreen.screens.first
        if let frame = screen?.visibleFrame {
            hud.setFrameOrigin(NSPoint(x: frame.midX - size.width / 2, y: frame.midY - size.height / 2))
        }
        panel = hud
        hud.orderFrontRegardless()
    }

    @objc private func dismiss() { finish() }

    private func finish() -> Never {
        if let path = flags["--cleanup-dir"], path.hasPrefix("/") {
            let dir = URL(fileURLWithPath: path).standardizedFileURL
            let resolved = dir.resolvingSymlinksInPath().path
            let inTemp = [NSTemporaryDirectory(), "/tmp", "/var/folders"].contains { root in
                resolved.hasPrefix(URL(fileURLWithPath: root).resolvingSymlinksInPath().path + "/")
            }
            if dir.lastPathComponent.hasPrefix("mindroom-update-hud-"), inTemp {
                try? FileManager.default.removeItem(at: dir)
            }
        }
        exit(0)
    }
}

MainActor.assumeIsolated { UpdateHUD(arguments: CommandLine.arguments).run() }
