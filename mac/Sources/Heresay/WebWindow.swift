// One window: a locked-down web view showing the UI, and the review it has open (ARCHITECTURE §4, "Web view").
//
// - Data store `.nonPersistent()`; inspector only in debug builds; no popups; navigation only to the UI's one page;
//   a content rule list blocks every network and file URL; web media capture is denied.
// - If the web content process dies, the page reloads from disk; a recording carries on (the recorder is native).
// - Transparent title bar over the UI's 52 px toolbar, with the traffic lights centred in it. The toolbar's empty
//   areas drag the window, and a double-click there zooms it, as in any Mac app.
// - PDFs dropped on the window open; a PDF dropped on a review asks "Use this as the new version…?".
import AppKit
import HeresayCore
import WebKit

/// The web view, with window dragging from the toolbar and native handling of dropped PDFs.
final class HeresayWebView: WKWebView {
    weak var host: WebWindowController?
    private var ownDrag = false

    override func mouseDown(with event: NSEvent) {
        super.mouseDown(with: event)
        host?.maybeDragWindow(with: event)
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        ownDrag = host?.droppedFiles(sender) != nil
        return ownDrag ? .copy : super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        ownDrag ? .copy : super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        if ownDrag { ownDrag = false } else { super.draggingExited(sender) }
    }

    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        ownDrag ? true : super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard ownDrag else { return super.performDragOperation(sender) }
        ownDrag = false
        guard let urls = host?.droppedFiles(sender) else { return false }
        host?.handleDrop(urls)
        return true
    }

    override func concludeDragOperation(_ sender: (any NSDraggingInfo)?) {
        if !ownDrag { super.concludeDragOperation(sender) }
    }
}

@MainActor
final class WebWindowController: NSWindowController, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate,
    WKUIDelegate {
    static let toolbarHeight: CGFloat = 52
    static let minSize = NSSize(width: 760, height: 520)

    let webView: HeresayWebView
    let schemeHandler: SchemeHandler
    let bridge = Bridge()
    weak var app: AppDelegate?
    let testMode: Bool
    private(set) var session: ReviewSession?
    var snapshotPath: String?
    var settleMs = 300
    private var closeApproved = false
    private var rulesReady = false
    private var loadWanted = false

    /// Blocks every network and file URL; the page may only use heresay://. One rule per scheme: WebKit's
    /// url-filter has no "|" alternation.
    static let blockedSchemes = ["^https?:", "^wss?:", "^ftp:", "^file:"]
    static let blockRules: String = {
        let rules = blockedSchemes.map { ["trigger": ["url-filter": $0], "action": ["type": "block"]] }
        let data = try! JSONSerialization.data(withJSONObject: rules, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }()

    /// The canvas colour (SPEC §9), shown before the page paints.
    static let canvasColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0x16 / 255, green: 0x16 / 255, blue: 0x18 / 255, alpha: 1)
            : NSColor(srgbRed: 0xE4 / 255, green: 0xE4 / 255, blue: 0xE8 / 255, alpha: 1)
    }

    init(webRoot: URL, app: AppDelegate, testMode: Bool, size: NSSize? = nil) {
        self.app = app
        self.testMode = testMode
        schemeHandler = SchemeHandler(webRoot: webRoot)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: Scheme.name)
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.isElementFullscreenEnabled = false
        config.preferences.tabFocusesLinks = true   // Tab reaches buttons and links, not only text fields (SPEC §8)
        // Test runs (--selftest, --snapshot) use an invisible window; keep WebKit running as if it were in front.
        if testMode { config.preferences.inactiveSchedulingPolicy = .none }
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.name)
        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let contentSize = size ?? NSSize(width: min(1280, screen.width - 80), height: min(860, screen.height - 60))
        let frame = NSRect(origin: .zero, size: contentSize)
        webView = HeresayWebView(frame: frame, configuration: config)
        if testMode { Self.keepDrawingWhileCovered(webView) }
        #if DEBUG
        webView.isInspectable = true
        #else
        webView.isInspectable = false
        #endif
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.setValue(false, forKey: "drawsBackground") // the window's canvas colour shows until the page paints
        let window = NSWindow(contentRect: frame,
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.backgroundColor = Self.canvasColor
        window.minSize = Self.minSize
        window.title = "Heresay"
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.collectionBehavior.insert(.fullScreenPrimary)
        super.init(window: window)
        window.delegate = self
        window.contentView = webView
        if size == nil { window.center() }
        bridge.webView = webView
        bridge.controller = self
        webView.host = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    var isVisible: Bool { window?.isVisible == true }

    func show() {
        guard let window else { return }
        if snapshotPath != nil || testMode {
            // Test runs must never appear on the user's screen or take focus: the window is fully transparent,
            // ignores the mouse, has no shadow and stays out of the window cycle. WebKit keeps drawing because of
            // keepDrawingWhileCovered and inactiveSchedulingPolicy .none; snapshots render the web view, not the screen.
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.hasShadow = false
            window.collectionBehavior.formUnion([.transient, .ignoresCycle])
            window.orderFrontRegardless()
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate()
        }
        layoutTrafficLights()
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "heresay-block-network",
                                                                encodedContentRuleList: Self.blockRules) { list, error in
            MainActor.assumeIsolated {
                guard let list else {
                    fputs("Heresay: content rules failed: \(String(describing: error))\n", stderr)
                    return // fail closed: no page without the rules
                }
                self.webView.configuration.userContentController.add(list)
                self.rulesReady = true
                self.webView.load(URLRequest(url: Scheme.startURL))
            }
        }
    }

    func bringToFront() {
        if testMode { window?.orderFrontRegardless() } else { window?.makeKeyAndOrderFront(nil); NSApp.activate() }
    }

    /// Shows `session` in this window (a start-screen window becomes a review window) and reloads the UI.
    func load(_ session: ReviewSession) {
        self.session?.close()
        self.session = session
        schemeHandler.document = session
        session.emit = { [weak self] name, data in self?.emit(name, data) }
        session.start()
        window?.title = session.folder.pdfName
        window?.representedURL = session.folder.pdfURL
        if isVisible {
            if rulesReady { webView.load(URLRequest(url: Scheme.startURL)) }
            bringToFront()
        } else {
            show()
        }
    }

    /// Sends an event to the page: `window.__heresay.emit(name, data)`, with both values passed as arguments.
    func emit(_ name: String, _ data: [String: Any]) {
        webView.callAsyncJavaScript("window.__heresay?.emit(name, data)", arguments: ["name": name, "data": data],
                                    in: nil, in: .page, completionHandler: nil)
    }

    // MARK: Navigation: only our one page.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let ok = action.targetFrame?.isMainFrame == true && action.request.url == Scheme.startURL
        decisionHandler(ok ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if snapshotPath != nil { Task { await snapshotWhenReady() } }
    }

    /// The web content process died: load the page again from disk. The recorder is native, so a take carries on,
    /// and the reloaded UI finds it in `doc.session`. A page that keeps crashing (more than 3 times a minute) is not
    /// reloaded again: an endless loop would spin the CPU and hide the problem.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if reloads.allow(at: Date()) {
            webView.load(URLRequest(url: Scheme.startURL))
            return
        }
        if testMode {
            fputs("Heresay: the page keeps crashing; not reloading it again\n", stderr)
            return
        }
        Task {
            await showError("Heresay's window stopped working.",
                            detail: "It crashed several times in a row. Your notes are saved. Close this window and open the PDF again.")
        }
    }

    let reloads = ReloadLimiter()
    private var closing = false

    // MARK: No popups, no file pickers, no web media capture.

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        completionHandler(nil)
    }

    // MARK: Title bar: traffic lights centred in the UI's toolbar; the toolbar's empty areas drag the window.

    /// Moves the close, minimise and zoom buttons down so they sit in the middle of the 52 px toolbar.
    func layoutTrafficLights() {
        guard let window, !window.styleMask.contains(.fullScreen),
              let close = window.standardWindowButton(.closeButton),
              let mini = window.standardWindowButton(.miniaturizeButton),
              let zoom = window.standardWindowButton(.zoomButton),
              let container = close.superview?.superview else { return }
        let height = Self.toolbarHeight
        var frame = container.frame
        frame.size.height = height
        frame.origin.y = window.frame.height - height
        container.frame = frame
        let spacing = mini.frame.minX - close.frame.minX
        let y = ((height - close.frame.height) / 2).rounded()
        for (i, b) in [close, mini, zoom].enumerated() {
            b.setFrameOrigin(NSPoint(x: 20 + CGFloat(i) * spacing, y: y))
        }
    }

    func windowDidResize(_ notification: Notification) { layoutTrafficLights() }
    func windowDidExitFullScreen(_ notification: Notification) { layoutTrafficLights() }
    func windowDidBecomeKey(_ notification: Notification) { layoutTrafficLights() }
    func windowDidResignKey(_ notification: Notification) { layoutTrafficLights() }

    /// Is the point (CSS px from the top-left) on the toolbar's background rather than on a control?
    static let dragProbe = """
    if (y > 52) return false;
    const el = document.elementFromPoint(x, y);
    if (!el) return true;
    const live = 'button,a,input,textarea,select,label,summary,[role=button],[role=link],[role=tab],[role=slider],' +
      '[role=menuitem],[role=switch],[role=checkbox],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"]),[data-no-drag]';
    return !el.closest(live);
    """

    func maybeDragWindow(with event: NSEvent) {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        let p = webView.convert(event.locationInWindow, from: nil)
        let y = webView.isFlipped ? p.y : webView.bounds.height - p.y
        guard y >= 0, y <= Self.toolbarHeight else { return }
        let clicks = event.clickCount
        Task {
            let onBar = (try? await webView.callAsyncJavaScript(Self.dragProbe, arguments: ["x": p.x, "y": y],
                                                                in: nil, contentWorld: .page)) as? Bool ?? false
            guard onBar else { return }
            if clicks == 2 {
                let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
                if action == "Minimize" { window.performMiniaturize(nil) } else if action != "None" { window.performZoom(nil) }
            } else if NSEvent.pressedMouseButtons & 1 == 1 {
                window.performDrag(with: event)
            }
        }
    }

    // MARK: Drops: PDFs (and .heresay folders) handled natively.

    func droppedFiles(_ info: any NSDraggingInfo) -> [URL]? {
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                       options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        let ok = urls.filter { $0.pathExtension.lowercased() == "pdf" || $0.pathExtension == "heresay" }
        return ok.isEmpty ? nil : ok
    }

    func handleDrop(_ urls: [URL]) {
        guard let app else { return }
        guard let session, urls.count == 1, urls[0].pathExtension.lowercased() == "pdf" else {
            for (i, url) in urls.enumerated() { app.open(url, in: i == 0 ? self : nil) }
            return
        }
        let dropped = urls[0]
        let real = SafeFile.realPath(dropped.path)
        if real == session.folder.pdfURL.path { return }
        Task { await askUseAsNewVersion(dropped, session: session) }
    }

    /// "Use as new version" (SPEC §4.9): copies the dropped PDF over the reviewed one; the poll then offers round N+1.
    func askUseAsNewVersion(_ pdf: URL, session: ReviewSession) async {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "Use this as the new version of \(session.folder.pdfName)?"
        alert.informativeText = "The current version is kept in the notes folder\u{2019}s history."
        alert.addButton(withTitle: "Use as new version")
        alert.addButton(withTitle: "Open separately")
        alert.addButton(withTitle: "Cancel")
        switch await alert.beginSheetModal(for: window) {
        case .alertFirstButtonReturn:
            guard AppDelegate.looksLikePDF(pdf) else {
                await showError("Heresay can't open \u{201C}\(pdf.lastPathComponent)\u{201D}. It may be damaged or password-protected.")
                return
            }
            let folder = session.folder
            do {
                try await Task.detached { try folder.replacePDF(with: pdf) }.value
            } catch {
                await showError("Heresay couldn't replace \(folder.pdfName).",
                                detail: (error as? ReviewError)?.message ?? "")
            }
        case .alertSecondButtonReturn:
            app?.open(pdf)
        default:
            break
        }
    }

    /// An information sheet on this window (outside tests).
    func showNotice(_ text: String, detail: String) async { await showError(text, detail: detail) }

    private func showError(_ text: String, detail: String = "") async {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = text
        alert.informativeText = detail
        _ = await alert.beginSheetModal(for: window)
    }

    // MARK: Menu actions

    @objc func sendMenuCommand(_ sender: NSMenuItem) {
        guard let command = sender.representedObject as? String else { return }
        emit("menu", ["command": command])
    }

    /// True when a text field in the page has focus: then ⌘Z is the field's own undo, not the review's.
    static let editingProbe = """
    const e = document.activeElement;
    if (!e) return false;
    if (e.isContentEditable || e.tagName === 'TEXTAREA') return true;
    return e.tagName === 'INPUT' && !['button','checkbox','radio','range','submit','reset','color','file','image'].includes(e.type);
    """

    @objc func undoAction(_ sender: Any?) { Task { await undoOrForward(redo: false) } }
    @objc func redoAction(_ sender: Any?) { Task { await undoOrForward(redo: true) } }

    private func undoOrForward(redo: Bool) async {
        let editing = (try? await webView.callAsyncJavaScript(Self.editingProbe, arguments: [:], in: nil,
                                                              contentWorld: .page)) as? Bool ?? false
        if editing {
            if redo { webView.undoManager?.redo() } else { webView.undoManager?.undo() }
        } else {
            emit("menu", ["command": redo ? MenuCommand.redo.rawValue : MenuCommand.undo.rawValue])
        }
    }

    @objc func useNewVersion(_ sender: Any?) {
        guard let session, let window else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.pdf]
        panel.message = "Choose the new version of \(session.folder.pdfName)."
        Task {
            guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return }
            await askUseAsNewVersion(url, session: session)
        }
    }

    @objc func showNotesFolder(_ sender: Any?) {
        guard let session else { return }
        NSWorkspace.shared.activateFileViewerSelecting([session.folder.folderURL])
    }

    /// File › Remove Review…: moves the notes folder and its backup to the Trash, then closes the window.
    @objc func removeReview(_ sender: Any?) {
        guard let session, let window else { return }
        let alert = NSAlert()
        alert.messageText = "Remove the review of \(session.folder.pdfName)?"
        alert.informativeText = "Its notes, recordings and backup move to the Trash. The PDF stays where it is."
        alert.addButton(withTitle: "Move to Trash")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        Task {
            guard await alert.beginSheetModal(for: window) == .alertFirstButtonReturn else { return }
            if session.isRecording { try? Recorder.shared.cancel(owner: session) }
            await session.audioJobs.waitAll()
            session.close()
            let fm = FileManager.default
            for url in [session.folder.folderURL, session.folder.backupURL].compactMap({ $0 }) where fm.fileExists(atPath: url.path) {
                try? fm.trashItem(at: url, resultingItemURL: nil)
            }
            self.session = nil
            schemeHandler.document = nil
            closeApproved = true
            window.close()
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(useNewVersion(_:)), #selector(showNotesFolder(_:)), #selector(removeReview(_:)):
            return session != nil
        case #selector(sendMenuCommand(_:)):
            let command = item.representedObject as? String
            return session != nil || command == MenuCommand.connect.rawValue
        default:
            return true
        }
    }

    // MARK: Closing: a take in progress is stopped and saved first, then the page saves what it still holds.

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if closeApproved { return true }
        guard session != nil else { return true }
        guard !closing else { return false }
        closing = true
        Task {
            await stopRecordingForClosing()
            await flushPage()
            closeApproved = true
            window?.close()
        }
        return false
    }

    /// Asks the page to save what it hasn't yet (the field being typed in, a pending notes.json write), for at most
    /// `timeout`. A page that doesn't answer (crashed, or busy) doesn't hold up closing or quitting.
    func flushPage(timeout: Duration = .seconds(2)) async {
        let webView = self.webView
        await Self.waitAtMost(timeout) {
            _ = try? await webView.callAsyncJavaScript("await window.__heresay?.flush?.()", contentWorld: .page)
        }
    }

    /// Runs `work`, returning when it finishes or after `timeout`, whichever is first. `work` is not cancelled.
    static func waitAtMost(_ timeout: Duration, _ work: @escaping @MainActor () async -> Void) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let once = Once()
            Task { @MainActor in
                await work()
                once.run { c.resume() }
            }
            Task { @MainActor in
                try? await Task.sleep(for: timeout)
                once.run { c.resume() }
            }
        }
    }

    /// Stops this window's take, tells the UI (`recordingStopped`, reason `closing`) and gives it a moment to save.
    func stopRecordingForClosing() async {
        guard let session, let take = Recorder.shared.stopForClosing(owner: session) else { return }
        let since = Date()
        session.finished(take)
        emit("recordingStopped", ["recording": take.json, "reason": StopReason.closing.rawValue])
        _ = await session.waitForNotesWrite(after: since, timeout: 1.5)
    }

    func windowWillClose(_ notification: Notification) {
        session?.close()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Bridge.name, contentWorld: .page)
        webView.stopLoading()
        app?.windowClosed(self)
    }

    // MARK: Snapshot mode (--snapshot <png>): waits for <html data-state>, writes a PNG, quits.

    /// Test runs use an invisible window, which macOS reports as covered, so WebKit marks the page hidden and stops
    /// drawing it (no PDF pages, animations frozen). WebKit's own test runner turns occlusion detection off for the
    /// same reason. It is not public API, so it is called only in test runs and only when it exists.
    static func keepDrawingWhileCovered(_ webView: WKWebView) {
        let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard webView.responds(to: sel) else {
            fputs("Heresay: this WebKit can't draw a covered window; snapshots may be blank\n", stderr)
            return
        }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(webView.method(for: sel), to: Setter.self)(webView, sel, false)
    }

    private func snapshotWhenReady() async {
        guard let path = snapshotPath else { return }
        var state: String?
        for _ in 0..<300 {
            state = try? await webView.callAsyncJavaScript("return document.documentElement.dataset.state ?? null",
                                                           contentWorld: .page) as? String
            if state != nil { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        try? await Task.sleep(for: .milliseconds(settleMs)) // let the last frame paint
        // A hidden page draws no PDF and freezes its fades, so the picture would be blank: fail instead.
        let hidden = (try? await webView.callAsyncJavaScript("return document.hidden", contentWorld: .page) as? Bool) ?? false
        do {
            let image = try await webView.takeSnapshot(configuration: WKSnapshotConfiguration())
            guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
            try png.write(to: URL(fileURLWithPath: path))
            print("Heresay: snapshot \(path) \(rep.pixelsWide)x\(rep.pixelsHigh), page state \(state ?? "none")")
            if hidden { fputs("Heresay: the page was hidden, so the snapshot shows no PDF\n", stderr) }
        } catch {
            fputs("Heresay: snapshot failed: \(error)\n", stderr)
            app?.cleanUpTemp()
            exit(3)
        }
        app?.cleanUpTemp()
        exit(state == "ready" && !hidden ? 0 : 1)
    }
}

/// Allows at most `limit` reloads in any `window` seconds.
final class ReloadLimiter {
    let limit: Int
    let window: TimeInterval
    private var times: [Date] = []

    init(limit: Int = 3, window: TimeInterval = 60) {
        self.limit = limit
        self.window = window
    }

    /// True, and counts it, when one more reload at `now` keeps within the limit.
    func allow(at now: Date) -> Bool {
        times.removeAll { now.timeIntervalSince($0) >= window }
        guard times.count < limit else { return false }
        times.append(now)
        return true
    }
}
