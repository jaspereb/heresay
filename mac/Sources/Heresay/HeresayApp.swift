// Heresay.app entry point. W0 skeleton: one window that shows the web UI and answers `app.hello`.
import AppKit
import HeresayCore

/// Command-line flags. LaunchServices may add its own (such as -NSDocumentRevisionsDebugMode); unknown ones are ignored.
struct LaunchArgs: Equatable {
    /// Write a PNG of the window once the page reports `data-state`, then quit (tests; no screen recording needed).
    var snapshotPath: String?
    var timeout: Double = 30

    static func parse(_ arguments: [String]) -> LaunchArgs {
        var a = LaunchArgs()
        var it = arguments.dropFirst().makeIterator()
        while let arg = it.next() {
            switch arg {
            case "--snapshot": a.snapshotPath = it.next()
            case "--timeout": a.timeout = Double(it.next() ?? "") ?? a.timeout
            default: break
            }
        }
        return a
    }
}

@main
@MainActor
enum HeresayApp {
    static func main() {
        let args = LaunchArgs.parse(CommandLine.arguments)
        let app = NSApplication.shared
        let delegate = AppDelegate(args: args)
        app.delegate = delegate
        app.setActivationPolicy(args.snapshotPath == nil ? .regular : .accessory)
        app.run()
        _ = delegate // keep the delegate alive while the app runs
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let args: LaunchArgs
    private var windows: [WebWindowController] = []

    init(args: LaunchArgs) { self.args = args }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = Self.makeMenu()
        guard let webRoot = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true) else {
            fputs("Heresay: no Resources/web in the bundle\n", stderr)
            exit(1)
        }
        let controller = WebWindowController(webRoot: webRoot, snapshotPath: args.snapshotPath)
        windows.append(controller)
        controller.show()
        if args.snapshotPath != nil {
            let timeout = args.timeout
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(timeout))
                fputs("Heresay: snapshot timed out after \(timeout) s\n", stderr)
                exit(2)
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// A minimal menu so the standard keys work. The full menus (ARCHITECTURE §4) replace it.
    static func makeMenu() -> NSMenu {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Heresay", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Heresay", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        return main
    }
}
