import AppKit
import QuartzCore

@MainActor
final class ControlHudPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private func color(_ hex: UInt32, alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255,
            blue: CGFloat(hex & 255) / 255, alpha: alpha)
}

private func capsule(_ rect: NSRect) -> NSBezierPath {
    NSBezierPath(roundedRect: rect, xRadius: rect.height / 2, yRadius: rect.height / 2)
}

private func emit(_ type: String) {
    print("{\"type\":\"\(type)\"}")
    fflush(stdout)
}

struct Command: Decodable, Sendable {
    let type: String
    let label: String?
    let stopHint: String?
    let collapsed: Bool?
    let ariaLabel: String?
    let tooltip: String?
}

@MainActor
private final class HudButton: NSButton {
    var red = false
    private var hover = false { didSet { needsDisplay = true } }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil))
    }
    func clearHover() { hover = false }

    override func mouseEntered(with event: NSEvent) { hover = true }
    override func mouseExited(with event: NSEvent) { hover = false }
    override func draw(_ dirtyRect: NSRect) {
        let fill = red ? color(isHighlighted ? 0x991b1b : hover ? 0xc92222 : 0xb91c1c)
            : color(0x7f8fa2, alpha: isHighlighted ? 0.30 : hover ? 0.18 : 0)
        fill.setFill()
        capsule(bounds).fill()
        super.draw(dirtyRect)
    }
}

@MainActor
final class HudView: NSView {
    private let icon: NSImage?
    private let dot = CALayer()
    private let stop = HudButton()
    private let toggle = HudButton()
    #if CONTROL_HUD_TEST
    var stopButton: NSButton { stop }
    var toggleButton: NSButton { toggle }
    #endif
    private let label = NSTextField(labelWithString: "")
    private let hint = NSTextField(labelWithString: "")
    private var lastAnnouncedLabel: String?
    private var brandRect = NSRect.zero
    private var collapsed = false
    private var anchor: CGFloat?
    private var drag: (mouse: NSPoint, origin: NSPoint, started: Bool)?
    private var dark: Bool { effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua }
    private var surface: NSColor { color(dark ? 0x202329 : 0xf8fafc) }
    private var text: NSColor { color(dark ? 0xf8fafc : 0x172033) }
    private var muted: NSColor { color(dark ? 0xc1c9d5 : 0x475569) }

    init(icon: NSImage?) {
        self.icon = icon
        super.init(frame: .zero)
        wantsLayer = true
        layer?.addSublayer(dot)
        dot.cornerRadius = 3.25
        dot.borderWidth = 1.5
        dot.backgroundColor = color(0xef4444).cgColor
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        label.font = .systemFont(ofSize: 12.5, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        hint.font = .systemFont(ofSize: 11)
        for view in [label, hint, stop, toggle] as [NSView] { addSubview(view) }
        for button in [stop, toggle] {
            button.isBordered = false
            button.focusRingType = .none
            button.target = self
            button.imageScaling = .scaleNone
        }
        stop.red = true
        stop.action = #selector(stopControl)
        toggle.action = #selector(toggleCollapse)
        NotificationCenter.default.addObserver(self, selector: #selector(reclamp),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(updateMotion),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    @objc private func stopControl() { emit("stop") }
    @objc private func toggleCollapse() { emit("toggle-collapse") }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard capsule(bounds).contains(local) else { return nil }
        if stop.frame.contains(local) { return stop }
        if toggle.frame.contains(local) { return toggle }
        return self
    }

    override func draw(_ dirtyRect: NSRect) {
        surface.setFill()
        capsule(bounds).fill()
        color(dark ? 0xffffff : 0x0f172a, alpha: 0.15).setStroke()
        capsule(bounds.insetBy(dx: 0.5, dy: 0.5)).stroke()
        icon?.draw(in: brandRect, from: .zero, operation: .sourceOver, fraction: 1)
        if !collapsed {
            muted.withAlphaComponent(0.68).setFill()
            for x in [10.0, 13.0] {
                for y in [13.0, 16.5, 20.0] {
                    NSBezierPath(ovalIn: NSRect(x: x, y: y, width: 1.3, height: 1.3)).fill()
                }
            }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        label.textColor = text
        hint.textColor = muted
        toggle.contentTintColor = text
        dot.borderColor = surface.cgColor
        needsDisplay = true
    }

    @objc private func updateMotion() {
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, window?.isVisible == true {
            guard dot.animation(forKey: "breathe") == nil else { return }
            let animation = CABasicAnimation(keyPath: "opacity")
            animation.fromValue = 0.96
            animation.toValue = 0.64
            animation.duration = 1.9
            animation.autoreverses = true
            animation.repeatCount = .infinity
            animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            dot.add(animation, forKey: "breathe")
        } else { dot.removeAnimation(forKey: "breathe") }
    }

    func show(_ command: Command) {
        guard let panel = window, let primary = NSScreen.screens.first else { return }
        collapsed = command.collapsed ?? false
        label.stringValue = command.label ?? ""
        let shortcut = command.stopHint ?? ""
        hint.stringValue = shortcut.isEmpty ? "" : "·  \(shortcut)"
        label.isHidden = collapsed
        hint.isHidden = collapsed || shortcut.isEmpty
        setAccessibilityLabel(command.ariaLabel)
        toolTip = command.tooltip.flatMap { $0.isEmpty ? nil : $0 }

        let title = collapsed ? "Expand" : "Minimize"
        toggle.toolTip = title
        toggle.setAccessibilityLabel("\(title) control pill")
        toggle.image = symbol(collapsed ? "arrow.up.left.and.arrow.down.right" : "minus", size: 10)
        stop.toolTip = shortcut.isEmpty ? "Stop" : "Stop (\(shortcut))"
        stop.setAccessibilityLabel("Stop MindRoom control")
        stop.image = collapsed ? symbol("stop.fill", size: 9) : nil
        stop.attributedTitle = NSAttributedString(string: collapsed ? "" : "Stop", attributes: [
            .foregroundColor: NSColor.white, .font: NSFont.systemFont(ofSize: 12, weight: .semibold)
        ])
        stop.contentTintColor = .white
        viewDidChangeEffectiveAppearance()

        let height: CGFloat = collapsed ? 30 : 34
        var x: CGFloat = collapsed ? 7 : 22 // Expanded starts after the six-dot grip.
        func slot(_ width: CGFloat, _ h: CGFloat) -> NSRect {
            defer { x += width + 6 }
            return NSRect(x: x, y: (height - h) / 2, width: width, height: h)
        }
        brandRect = slot(18, 18)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.cornerRadius = height / 2
        layer?.masksToBounds = true
        dot.frame = NSRect(x: brandRect.maxX - 4.5, y: brandRect.minY - 2, width: 6.5, height: 6.5)
        CATransaction.commit()
        if collapsed {
            stop.frame = slot(22, 22)
            toggle.frame = slot(22, 22)
        } else {
            label.sizeToFit()
            let labelSize = label.frame.size
            label.frame = slot(min(labelSize.width, 320), labelSize.height)
            if !hint.isHidden {
                hint.sizeToFit()
                hint.frame = slot(hint.frame.width, hint.frame.height)
            }
            toggle.frame = slot(22, 22)
            stop.frame = slot(ceil(stop.attributedTitle.size().width) + 20, 22)
        }
        let width = ceil(x - 6 + (collapsed ? 7 : 5))
        let old = panel.frame
        let size = NSSize(width: width, height: height)
        let custom = anchor.map { NSRect(x: old.minX + floor(old.width * $0) - floor(width * $0), y: old.maxY - height,
                                         width: width, height: height) }
        place(custom ?? defaultFrame(size, in: primary.visibleFrame))
        if drag != nil {
            drag?.origin.x += panel.frame.minX - old.minX
            drag?.origin.y += panel.frame.minY - old.minY
        }
        needsDisplay = true
        // Refresh the shadow and alpha hit region before exposing the panel.
        panel.displayIfNeeded()
        panel.invalidateShadow()
        panel.orderFrontRegardless()
        if let announcement = command.ariaLabel, !announcement.isEmpty, announcement != lastAnnouncedLabel {
            lastAnnouncedLabel = announcement
            NSAccessibility.post(
                element: NSApp as Any,
                notification: .announcementRequested,
                userInfo: [
                    .announcement: announcement,
                    .priority: NSAccessibilityPriorityLevel.medium.rawValue,
                ]
            )
        }
        updateMotion()
    }

    private func symbol(_ name: String, size: CGFloat) -> NSImage? {
        NSImage(systemSymbolName: name, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: size, weight: .medium))
    }

    func hide() {
        cancelOperation(nil)
        window?.orderOut(nil)
        lastAnnouncedLabel = nil
        stop.clearHover()
        toggle.clearHover()
        updateMotion()
    }

    private func defaultFrame(_ size: NSSize, in area: NSRect) -> NSRect {
        NSRect(x: area.midX - size.width / 2, y: area.maxY - 18 - size.height,
               width: size.width, height: size.height)
    }

    @objc private func reclamp() {
        guard let panel = window, panel.isVisible || anchor != nil else { return }
        if anchor != nil {
            place(panel.frame)
        } else if let area = NSScreen.screens.first?.visibleFrame {
            place(defaultFrame(panel.frame.size, in: area))
        }
        drag?.origin = panel.frame.origin
        drag?.mouse = NSEvent.mouseLocation
    }

    @discardableResult func place(_ proposed: NSRect) -> NSRect {
        let center = NSPoint(x: proposed.midX, y: proposed.midY)
        func distance(_ r: NSRect) -> CGFloat {
            hypot(max(r.minX - center.x, center.x - r.maxX, 0),
                  max(r.minY - center.y, center.y - r.maxY, 0))
        }
        guard let screen = NSScreen.screens.min(by: { distance($0.frame) < distance($1.frame) }) else { return .zero }
        let area = screen.visibleFrame
        var frame = proposed
        // Clamp after rounding, using integral limits that stay inside the visible frame.
        frame.origin.x = max(ceil(area.minX), min(floor(area.maxX - frame.width), round(frame.minX)))
        frame.origin.y = max(ceil(area.minY), min(floor(area.maxY - frame.height), round(frame.minY)))
        if window?.frame != frame { window?.setFrame(frame, display: true) }
        return area
    }

    override func mouseDown(with event: NSEvent) {
        cancelOperation(nil)
        if let window { drag = (NSEvent.mouseLocation, window.frame.origin, false) }
    }
    override func mouseDragged(with event: NSEvent) {
        guard var drag, let window else { return }
        let mouse = NSEvent.mouseLocation
        let dx = mouse.x - drag.mouse.x, dy = mouse.y - drag.mouse.y
        if !drag.started {
            guard hypot(dx, dy) > 3 else { return }
            drag.started = true
            self.drag = drag
            emit("drag-start")
        }
        var frame = window.frame
        frame.origin = NSPoint(x: drag.origin.x + dx, y: drag.origin.y + dy)
        let area = place(frame)
        let fraction = (frame.midX - area.minX) / area.width
        anchor = fraction < 1.0 / 3 ? 0 : fraction > 2.0 / 3 ? 1 : 0.5
    }
    override func mouseUp(with event: NSEvent) { cancelOperation(nil) }
    override func cancelOperation(_ sender: Any?) {
        if drag?.started == true { emit("drag-end") }
        drag = nil
    }
}

@MainActor
func makeControlHudPanel(icon: NSImage?) -> (ControlHudPanel, HudView) {
    let panel = ControlHudPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: false)
    panel.animationBehavior = .none
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.allowsToolTipsWhenApplicationIsInactive = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.isReleasedWhenClosed = false
    let view = HudView(icon: icon)
    panel.contentView = view
    return (panel, view)
}

#if !CONTROL_HUD_TEST
// Swift requires a declaration in this file when compiling the test module, even in an inactive branch.
private let controlHudEntrypoint: Void = MainActor.assumeIsolated {
    var args = CommandLine.arguments.dropFirst().makeIterator()
    var icon: NSImage?
    var parent: pid_t?
    while let key = args.next() {
        guard let value = args.next() else { exit(2) }
        switch key {
        case "--icon": icon = NSImage(contentsOfFile: value)
        case "--parent-pid":
            guard let pid = pid_t(value), pid > 0 else { exit(2) }
            parent = pid
        default: exit(2)
        }
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let (panel, view) = makeControlHudPanel(icon: icon)

    signal(SIGPIPE, SIG_IGN)
    let signals = [SIGTERM, SIGINT].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler { exit(0) }
        source.resume()
        return source
    }
    let parentSource = parent.map { pid in
        let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        source.setEventHandler { exit(0) }
        source.setRegistrationHandler { if kill(pid, 0) != 0 && errno == ESRCH { exit(0) } }
        source.resume()
        return source
    }
    DispatchQueue.global(qos: .userInitiated).async {
        let decoder = JSONDecoder()
        while let line = readLine() {
            guard let command = try? decoder.decode(Command.self, from: Data(line.utf8)) else { continue }
            DispatchQueue.main.async {
                switch command.type {
                case "show": view.show(command)
                case "hide": view.hide()
                case "quit": exit(0)
                default: break
                }
            }
        }
        DispatchQueue.main.async { exit(0) }
    }
    withExtendedLifetime((panel, signals, parentSource)) { app.run() }
}
#endif
