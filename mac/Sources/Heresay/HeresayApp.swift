// Heresay.app: windows and documents (ARCHITECTURE §4, "Windows"; SPEC §3–5).
//
// - One window per PDF; opening a PDF that is already open focuses its window. A window with no PDF shows the UI's
//   start screen. Finder, the Dock, `open -a Heresay x.pdf`, ⌘O, Open Recent and drops all come through `open`.
// - The first launch opens the sample from Application Support.
// - Quitting or closing a window while recording stops and saves the take first.
import AppKit
import HeresayCore

/// Command-line flags. LaunchServices may add its own (such as -NSDocumentRevisionsDebugMode); unknown ones are ignored.
struct LaunchArgs: Equatable {
    /// Write a PNG of the window once the page reports `data-state`, then quit (no screen recording needed).
    var snapshotPath: String?
    /// Open this PDF at launch.
    var openPath: String?
    /// Run the self-test on a copy of this PDF, then quit with 0 (pass) or 1 (fail).
    var selftestPath: String?
    /// Record from this audio file instead of the microphone.
    var fakeMic: String?
    /// Use this folder instead of ~/Library/Application Support/Heresay.
    var supportDir: String?
    /// Self-test: words the transcript must contain.
    var expectText: String?
    /// Snapshot: window size, such as 1280x800.
    var size: NSSize?
    /// Snapshot: extra milliseconds to wait after `data-state` before the picture.
    var settleMs = 300
    /// Snapshot: pretend this is the first launch.
    var firstRun = false
    var timeout: Double = 30

    var isTest: Bool { snapshotPath != nil || selftestPath != nil }

    static func parse(_ arguments: [String]) -> LaunchArgs {
        var a = LaunchArgs()
        var it = arguments.dropFirst().makeIterator()
        var timeoutSet = false
        while let arg = it.next() {
            switch arg {
            case "--snapshot": a.snapshotPath = it.next()
            case "--open": a.openPath = it.next()
            case "--selftest": a.selftestPath = it.next()
            case "--fake-mic": a.fakeMic = it.next()
            case "--support-dir": a.supportDir = it.next()
            case "--expect-text": a.expectText = it.next()
            case "--settle": a.settleMs = Int(it.next() ?? "") ?? a.settleMs
            case "--first-run": a.firstRun = true
            case "--size":
                let p = (it.next() ?? "").split(separator: "x").compactMap { Double($0) }
                if p.count == 2, p[0] >= 400, p[1] >= 300 { a.size = NSSize(width: p[0], height: p[1]) }
            case "--timeout":
                a.timeout = Double(it.next() ?? "") ?? a.timeout
                timeoutSet = true
            default: break
            }
        }
        if a.selftestPath != nil, !timeoutSet { a.timeout = 300 } // room for a first speech model download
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
        app.setActivationPolicy(args.isTest ? .accessory : .regular)
        app.run()
        _ = delegate // keep the delegate alive while the app runs
    }
}

/// Routes Open Recent (and any other NSDocumentController open) to the app's own `open`, since Heresay has no
/// NSDocument classes.
final class HeresayDocumentController: NSDocumentController {
    override func openDocument(withContentsOf url: URL, display: Bool,
                               completionHandler: @escaping (NSDocument?, Bool, (any Error)?) -> Void) {
        MainActor.assumeIsolated { _ = (NSApp.delegate as? AppDelegate)?.open(url) }
        completionHandler(nil, false, nil)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    let args: LaunchArgs
    let env = AppEnvironment.shared
    private(set) var windows: [WebWindowController] = []
    private var launched = false
    private var pendingOpens: [URL] = []
    private var terminating = false
    private var tempSupport: URL?
    private var testCopies: [URL] = []

    init(args: LaunchArgs) { self.args = args }

    var webRoot: URL? { Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true) }

    // MARK: Launch

    func applicationWillFinishLaunching(_ notification: Notification) {
        _ = HeresayDocumentController() // the first instance becomes NSDocumentController.shared
        env.testMode = args.isTest
        if let dir = args.supportDir {
            env.paths = HeresayPaths(appSupport: URL(fileURLWithPath: dir, isDirectory: true))
        } else if args.isTest {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("heresay-test-\(UUID().uuidString)")
            tempSupport = dir
            env.paths = HeresayPaths(appSupport: dir)
        }
        env.firstRun = args.isTest ? args.firstRun : env.noteLaunch()
        NSApp.mainMenu = MainMenu.make()
        NSApp.servicesMenu = NSApp.mainMenu?.item(withTitle: "Heresay")?.submenu?.item(withTitle: "Services")?.submenu
        NSApp.windowsMenu = NSApp.mainMenu?.item(withTitle: "Window")?.submenu
        NSApp.helpMenu = NSApp.mainMenu?.item(withTitle: "Help")?.submenu
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard webRoot.map({ FileManager.default.fileExists(atPath: $0.appendingPathComponent("index.html").path) }) == true else {
            fputs("Heresay: no Resources/web in the bundle (run `make app`)\n", stderr)
            exit(1)
        }
        if let fake = args.fakeMic { Recorder.shared.fakeMic = URL(fileURLWithPath: fake) }
        Recorder.shared.primer = { [weak self] in await self?.micPrimer() ?? false }
        SpeechService.shared.allowPrompts = !args.isTest
        SpeechService.shared.onStatus = { [weak self] status, progress in
            var d: [String: Any] = ["status": status.rawValue]
            if let progress { d["progress"] = progress }
            for w in self?.windows ?? [] { w.emit("speech", d) }
        }
        Task { await SpeechService.shared.prepare() }
        launched = true

        if args.isTest {
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(args.timeout))
                fputs("Heresay: timed out after \(args.timeout) s\n", stderr)
                self.cleanUpTemp()
                exit(2)
            }
        }
        if let path = args.selftestPath {
            Task { await SelfTest(app: self, pdf: URL(fileURLWithPath: path), expect: args.expectText).run() }
            return
        }

        var toOpen = pendingOpens
        pendingOpens = []
        if let p = args.openPath {
            let url = URL(fileURLWithPath: p)
            if args.isTest {
                // Snapshots open a private copy: opening a review can update its folder (instructions, backups).
                guard let copy = try? SelfTest.privateCopy(of: url) else {
                    fputs("Heresay: can't copy \(p)\n", stderr)
                    exit(1)
                }
                testCopies.append(copy.deletingLastPathComponent())
                toOpen.append(copy)
            } else {
                toOpen.append(url)
            }
        }
        if toOpen.isEmpty {
            if env.firstRun && !args.isTest { openSample(in: nil) } else { newWindow().show() }
        } else {
            for url in toOpen { open(url) }
        }
        if !args.isTest, AppLocation.current.shouldOfferMove {
            Task { await offerMoveToApplications() }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard launched else {
            pendingOpens += urls
            return
        }
        for url in urls { open(url) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag, windows.isEmpty { newWindow().show() }
        return true
    }

    /// The app stays open with no windows, like a document app; the Dock icon opens a start window.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// ⌘Q: stop and save each take (the UI gets `recordingStopped` and writes notes.json), let each page save what
    /// it still holds (at most 2 s), wait a moment for the conversions, then quit. A conversion that doesn't finish
    /// is redone at the next open.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if terminating { return .terminateNow }
        let busy = windows.filter { $0.session?.isRecording == true || $0.session?.audioJobs.isIdle == false }
        let pages = windows.filter { $0.session != nil }
        guard !busy.isEmpty || !pages.isEmpty else {
            Recorder.shared.coolDownNow()
            return .terminateNow
        }
        terminating = true
        Task { @MainActor in
            for w in busy { await w.stopRecordingForClosing() }
            let flushes = pages.map { w in Task { @MainActor in await w.flushPage() } }
            for f in flushes { await f.value }
            let deadline = Date().addingTimeInterval(3)
            for w in busy {
                while w.session?.audioJobs.isIdle == false, Date() < deadline { try? await Task.sleep(for: .milliseconds(50)) }
            }
            Recorder.shared.coolDownNow()
            for w in windows { w.session?.close(terminating: true) }
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        for w in windows { w.session?.close(terminating: true) }
        cleanUpTemp()
    }

    func cleanUpTemp() {
        for dir in testCopies + [tempSupport].compactMap({ $0 }) { try? FileManager.default.removeItem(at: dir) }
    }

    // MARK: Windows

    func newWindow() -> WebWindowController {
        let w = WebWindowController(webRoot: webRoot!, app: self, testMode: args.isTest, size: args.size)
        if args.snapshotPath != nil { w.snapshotPath = args.snapshotPath; w.settleMs = args.settleMs }
        if let last = windows.last?.window { w.window?.setFrameTopLeftPoint(last.cascadeTopLeft(from: last.frame.origin)) }
        windows.append(w)
        return w
    }

    func windowClosed(_ w: WebWindowController) {
        windows.removeAll { $0 === w }
    }

    /// The window to load a PDF into: `preferred` if it is empty, else the key window if it is empty, else a new one.
    private func targetWindow(_ preferred: WebWindowController?) -> WebWindowController {
        if let preferred, preferred.session == nil { return preferred }
        if let key = windows.first(where: { $0.window?.isKeyWindow == true }), key.session == nil { return key }
        if let empty = windows.first(where: { $0.session == nil && $0.isVisible }) { return empty }
        return newWindow()
    }

    /// Opens a PDF (or a `.heresay` folder's PDF). Focuses its window if it is already open.
    @discardableResult
    func open(_ url: URL, in preferred: WebWindowController? = nil, isSample: Bool = false) -> Task<WebWindowController?, Never> {
        Task { @MainActor in
            let real = SafeFile.realPath(url.path).map { URL(fileURLWithPath: $0) } ?? url
            if let w = windows.first(where: { $0.session?.folder.pdfURL.path == real.path || $0.session?.folder.folderURL.path == real.path }) {
                w.bringToFront()
                return w
            }
            if SafeFile.kind(real) == .file, !Self.looksLikePDF(real) {
                await showOpenError(name: url.lastPathComponent, code: .invalid, window: preferred, notes: false)
                return nil
            }
            let options = env.folderOptions
            let result = await Task.detached { () -> Result<ReviewFolder, ReviewError> in
                do { return .success(try ReviewFolder.open(real, options: options)) } catch {
                    return .failure((error as? ReviewError) ?? ReviewError(.io, "\(error)"))
                }
            }.value
            switch result {
            case .failure(let e):
                await showOpenError(name: url.lastPathComponent, code: e.code, window: preferred, notes: e.code == .invalid)
                return nil
            case .success(let folder):
                // Opened twice at once (a double drop): keep the first window.
                if let w = windows.first(where: { $0.session?.folder.folderURL.path == folder.folderURL.path }) {
                    w.bringToFront()
                    return w
                }
                let sample = isSample || folder.pdfURL.path == SafeFile.realPath(env.sampleURL.path)
                let session = ReviewSession(folder: folder, isSample: sample)
                let w = targetWindow(preferred)
                w.load(session)
                if !args.isTest { NSDocumentController.shared.noteNewRecentDocumentURL(folder.pdfURL) }
                if let aside = folder.restoredBrokenNotes {
                    let text = Self.restoredNotesMessage(pdfName: folder.pdfName, aside: aside)
                    if args.isTest { fputs("Heresay: \(text.message) \(text.detail)\n", stderr) } else {
                        Task { await w.showNotice(text.message, detail: text.detail) }
                    }
                }
                return w
            }
        }
    }

    static func looksLikePDF(_ url: URL) -> Bool {
        guard let h = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? h.close() }
        let head = (try? h.read(upToCount: 1024)) ?? Data()
        return head.range(of: Data("%PDF-".utf8)) != nil
    }

    /// What the open-error alert says. `notes`: the PDF is fine, but its notes.json is damaged (with no backup).
    static func openErrorMessage(name: String, code: ReviewError.Code, notes: Bool) -> (message: String, detail: String) {
        if code == .tooLarge { return ("This PDF is too large for Heresay.", "") }
        if notes {
            return ("Heresay can't read the notes for \u{201C}\(name)\u{201D}.",
                    "The notes file in its notes folder is damaged, and there is no backup to put back. The PDF itself is fine.")
        }
        return ("Heresay can't open \u{201C}\(name)\u{201D}. It may be damaged or password-protected.", "")
    }

    /// The notice after a damaged notes.json was replaced by its backup.
    static func restoredNotesMessage(pdfName: String, aside: String) -> (message: String, detail: String) {
        ("The notes for \u{201C}\(pdfName)\u{201D} were damaged, so Heresay put back their last backup.",
         "The damaged file is kept in the notes folder as \(aside).")
    }

    private func showOpenError(name: String, code: ReviewError.Code, window: WebWindowController?, notes: Bool) async {
        if args.isTest {
            fputs("Heresay: can't open \(name) (\(code.rawValue))\n", stderr)
            return
        }
        let text = Self.openErrorMessage(name: name, code: code, notes: notes)
        let alert = NSAlert()
        alert.messageText = text.message
        alert.informativeText = text.detail
        alert.addButton(withTitle: "Choose another file")
        alert.addButton(withTitle: "Cancel")
        let response: NSApplication.ModalResponse
        if let sheetWindow = window?.window, sheetWindow.isVisible {
            response = await alert.beginSheetModal(for: sheetWindow)
        } else {
            response = alert.runModal()
        }
        if response == .alertFirstButtonReturn { await runOpenPanel(for: window) }
    }

    /// ⌘O and the start screen's Open a PDF…: an open panel (a sheet on `window` when given).
    func runOpenPanel(for window: WebWindowController?) async {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.pdf]
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.message = "Choose a PDF to review."
        let response: NSApplication.ModalResponse
        if let w = window?.window, w.isVisible {
            response = await panel.beginSheetModal(for: w)
        } else {
            response = panel.runModal()
        }
        guard response == .OK else { return }
        for (i, url) in panel.urls.enumerated() { open(url, in: i == 0 ? window : nil) }
    }

    /// Copies the bundled sample into Application Support (once), then opens it.
    func openSample(in window: WebWindowController?) {
        let dest = env.sampleURL
        if !FileManager.default.fileExists(atPath: dest.path) {
            guard let bundled = env.bundledSample, FileManager.default.fileExists(atPath: bundled.path) else {
                fputs("Heresay: this build has no sample PDF\n", stderr)
                if windows.isEmpty { newWindow().show() }
                return
            }
            do {
                try SafeFile.makeFolders(env.paths.sample)
                try SafeFile.copy(bundled, to: dest, mode: 0o644)
            } catch {
                fputs("Heresay: can't install the sample: \(error)\n", stderr)
                if windows.isEmpty { newWindow().show() }
                return
            }
        }
        open(dest, in: window, isSample: true)
    }

    // MARK: Menu actions (app level)

    @objc func openDocument(_ sender: Any?) {
        let key = windows.first { $0.window?.isKeyWindow == true }
        Task { await runOpenPanel(for: key?.session == nil ? key : nil) }
    }

    @objc func newStartWindow(_ sender: Any?) { newWindow().show() }

    @objc func openSampleAction(_ sender: Any?) { openSample(in: nil) }

    @objc func showWebsite(_ sender: Any?) { NSWorkspace.shared.open(AppEnvironment.website) }
    @objc func showReleases(_ sender: Any?) { NSWorkspace.shared.open(AppEnvironment.releases) }

    @objc func showAbout(_ sender: Any?) {
        var options: [NSApplication.AboutPanelOptionKey: Any] = [:]
        if let credits = Self.acknowledgements() { options[.credits] = credits }
        NSApp.orderFrontStandardAboutPanel(options: options)
        NSApp.activate()
    }

    /// The About panel's scrolling credits: a short line, then THIRD_PARTY_NOTICES.md as plain text.
    static func acknowledgements() -> NSAttributedString? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("Licenses/THIRD_PARTY_NOTICES.md"),
              let notices = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        let head = "Heresay is free software under the Apache License 2.0. It never uploads anything.\n\nAcknowledgements\n\n"
        let body = NSMutableAttributedString(string: head, attributes: [
            .font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.labelColor,
        ])
        body.append(NSAttributedString(string: notices, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 9, weight: .regular), .foregroundColor: NSColor.secondaryLabelColor,
        ]))
        return body
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { true }

    // MARK: Microphone primer (SPEC §5): once, before the macOS prompt

    /// In the first session the UI shows the primer itself before its first `rec.start`; later, the first take that
    /// meets an undecided microphone permission shows the same words natively.
    private func micPrimer() async -> Bool {
        if env.testMode { return false }
        if env.firstRun { return true }
        let alert = NSAlert()
        alert.messageText = "Heresay records your notes with the microphone."
        alert.informativeText = "Speech becomes text on this Mac."
        alert.addButton(withTitle: "Continue")
        if let key = NSApp.keyWindow { _ = await alert.beginSheetModal(for: key) } else { alert.runModal() }
        return true
    }

    // MARK: Move to Applications (SPEC §5)

    private func offerMoveToApplications() async {
        try? await Task.sleep(for: .milliseconds(600)) // let the first window appear
        let alert = NSAlert()
        alert.messageText = "Move Heresay to your Applications folder first, so your agent can find it."
        alert.addButton(withTitle: "Move to Applications")
        alert.addButton(withTitle: "Not Now")
        let response: NSApplication.ModalResponse
        if let w = windows.first?.window, w.isVisible {
            response = await alert.beginSheetModal(for: w)
        } else {
            response = alert.runModal()
        }
        guard response == .alertFirstButtonReturn else { return }
        do { try await moveToApplications() } catch {
            let fail = NSAlert()
            if (error as? BridgeError)?.text == Self.newerInstalledText {
                fail.messageText = "A newer Heresay is already in your Applications folder."
                fail.informativeText = "Open Heresay from your Applications folder."
            } else {
                fail.messageText = "Heresay couldn't move itself."
                fail.informativeText = "Drag Heresay from the disk image into your Applications folder, then open it from there."
            }
            fail.runModal()
        }
    }

    static let newerInstalledText = "a newer Heresay is already in Applications"

    /// `app.moveToApplications`: copy, open the copy with the same PDFs, quit. Does nothing unless the app runs from
    /// somewhere it should be moved from (a disk image, or translocated): the page can't make an installed app
    /// replace itself.
    func moveToApplications(location: AppLocation = .current,
                            install: @escaping @Sendable (URL) throws -> URL = { try MoveToApplications.install(from: $0) }) async throws {
        guard location.shouldOfferMove else { return }
        let docs = windows.compactMap { $0.session?.folder.pdfURL }
        for w in windows where w.session?.isRecording == true { await w.stopRecordingForClosing() }
        let source = location.bundleURL
        let dest: URL
        do {
            dest = try await Task.detached { try install(source) }.value
        } catch MoveError.newerInstalled {
            throw BridgeError(.io, Self.newerInstalledText)
        } catch {
            throw BridgeError(.io, "couldn't copy Heresay to Applications")
        }
        try await MoveToApplications.relaunch(dest, opening: docs)
        terminating = true
        NSApp.terminate(nil)
    }
}
