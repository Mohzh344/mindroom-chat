import AppKit

@main
@MainActor
private enum ControlHudTests {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        expect(app.activationPolicy() == .prohibited, "App activation must be prohibited")
        let screens = NSScreen.screens
        expect(!screens.isEmpty, "Control HUD tests require an AppKit screen")

        let (panel, view) = makeControlHudPanel(icon: nil)
        defer { panel.close() }

        expect(panel.animationBehavior == .none, "HUD-04: control panel must not animate on show")
        // .borderless is a zero-valued mask, so check for the absence of .titled too.
        expect(panel.styleMask.contains([.borderless, .nonactivatingPanel]) && !panel.styleMask.contains(.titled),
               "Control panel must be borderless and nonactivating")
        expect(!panel.isOpaque, "Control panel must not be opaque")
        expect(panel.backgroundColor == .clear, "Control panel must have a clear background")
        expect(panel.hasShadow, "Control panel must have a shadow")
        expect(!panel.hidesOnDeactivate, "Control panel must stay visible when inactive")
        expect(panel.allowsToolTipsWhenApplicationIsInactive, "Control panel must allow tooltips when inactive")
        expect(panel.level == .floating, "Control panel must float above other windows")
        expect(panel.collectionBehavior.contains([.canJoinAllSpaces, .fullScreenAuxiliary]),
               "Control panel must appear in all spaces, including full screen")
        expect(!panel.isReleasedWhenClosed, "Control panel must not release itself on close")
        expect(panel.contentView === view, "Control panel must host the HUD view")
        expect(!panel.canBecomeKey, "HUD-03: control panel must not become key")
        expect(!panel.canBecomeMain, "HUD-03: control panel must not become main")

        // Electron responds to toggle-collapse with another show command.
        let states: [(String, Bool, CGFloat)] = [
            ("expanded", false, 17),
            ("collapsed", true, 15),
            ("re-expanded", false, 17),
        ]
        for (state, collapsed, radius) in states {
            view.show(Command(type: "show", label: "Test control", stopHint: "Esc", collapsed: collapsed,
                              ariaLabel: nil, tooltip: nil))
            expect(panel.isVisible, "\(state): show must make the panel visible")
            checkPill(view, radius: radius, state: state)
        }

        checkPlacement(view, panel: panel, screens: screens)
        view.hide()
        expect(!panel.isVisible, "hide must order the panel out")
        print("Control HUD tests passed: panel configuration, expanded/collapsed/re-expanded pill, placement, hide")
    }

    private static func checkPill(_ view: HudView, radius: CGFloat, state: String) {
        expect(view.layer?.cornerRadius == radius, "\(state): expected a layer corner radius of \(radius)")
        expect(view.layer?.masksToBounds == true, "\(state): layer must mask to its rounded bounds")

        func hit(_ point: NSPoint) -> NSView? {
            view.hitTest(view.convert(point, to: view.superview))
        }
        let bounds = view.bounds
        let corners = [
            NSPoint(x: bounds.minX + 0.5, y: bounds.minY + 0.5),
            NSPoint(x: bounds.maxX - 0.5, y: bounds.minY + 0.5),
            NSPoint(x: bounds.minX + 0.5, y: bounds.maxY - 0.5),
            NSPoint(x: bounds.maxX - 0.5, y: bounds.maxY - 0.5),
        ]
        for corner in corners {
            expect(hit(corner) == nil, "HUD-04 (\(state)): corner \(corner) must pass clicks through")
        }

        let stop = view.stopButton.frame
        let toggle = view.toggleButton.frame
        expect(hit(NSPoint(x: stop.midX, y: stop.midY)) === view.stopButton, "\(state): stop center must hit stop")
        expect(hit(NSPoint(x: toggle.midX, y: toggle.midY)) === view.toggleButton,
               "\(state): toggle center must hit toggle")
        expect(hit(NSPoint(x: bounds.minX + radius, y: bounds.midY)) === view, "\(state): pill interior must hit HUD")
    }

    private static func checkPlacement(_ view: HudView, panel: ControlHudPanel, screens: [NSScreen]) {
        let desktop = screens.reduce(NSRect.null) { $0.union($1.frame) }
        let size = panel.frame.size
        let bottomLeft = NSPoint(x: desktop.minX - size.width, y: desktop.minY - size.height)
        let topRight = NSPoint(x: desktop.maxX + size.width, y: desktop.maxY + size.height)
        for origin in [bottomLeft, topRight] {
            let area = view.place(NSRect(origin: origin, size: size))
            let frame = panel.frame
            let expectedOrigin = origin == bottomLeft
                ? NSPoint(x: ceil(area.minX), y: ceil(area.minY))
                : NSPoint(x: floor(area.maxX - size.width), y: floor(area.maxY - size.height))
            expect(screens.contains { $0.visibleFrame == area }, "place must use a screen's visible frame")
            expect(area.contains(frame), "place(\(origin)): \(frame) must fit in \(area)")
            expect(frame.origin == expectedOrigin && frame.size == size,
                   "place(\(origin)): must clamp to \(expectedOrigin) without resizing")
        }
    }

    private static func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else {
            FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
            exit(1)
        }
    }
}
