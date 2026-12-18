// One window with the locked-down web view (ARCHITECTURE §4, "Web view").
import AppKit
import WebKit

@MainActor
final class WebWindowController: NSObject, WKNavigationDelegate, WKUIDelegate {
    let window: NSWindow
    let webView: WKWebView
    let schemeHandler: SchemeHandler
    let bridge = Bridge()
    let snapshotPath: String?

    /// Blocks every network and file URL; the page may only use heresay://. One rule per scheme: WebKit's
    /// url-filter has no "|" alternation.
    static let blockedSchemes = ["^https?:", "^wss?:", "^ftp:", "^file:"]
    static let blockRules: String = {
        let rules = blockedSchemes.map { ["trigger": ["url-filter": $0], "action": ["type": "block"]] }
        let data = try! JSONSerialization.data(withJSONObject: rules, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }()

    init(webRoot: URL, snapshotPath: String?) {
        self.snapshotPath = snapshotPath
        schemeHandler = SchemeHandler(webRoot: webRoot)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: Scheme.name)
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.name)
        let frame = NSRect(x: 0, y: 0, width: 960, height: 680)
        webView = WKWebView(frame: frame, configuration: config)
        #if DEBUG
        webView.isInspectable = true
        #else
        webView.isInspectable = false
        #endif
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        super.init()
        bridge.webView = webView
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.title = "Heresay"
        window.contentView = webView
        window.center()
        window.isReleasedWhenClosed = false
    }

    func show() {
        if snapshotPath != nil {
            // A window behind others stops WebKit drawing; float it without taking focus (spike finding).
            window.level = .floating
            window.orderFrontRegardless()
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate()
        }
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "heresay-block-network",
                                                                encodedContentRuleList: Self.blockRules) { list, error in
            MainActor.assumeIsolated {
                guard let list else {
                    fputs("Heresay: content rules failed: \(String(describing: error))\n", stderr)
                    return // fail closed: no page without the rules
                }
                self.webView.configuration.userContentController.add(list)
                self.webView.load(URLRequest(url: Scheme.startURL))
            }
        }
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

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.load(URLRequest(url: Scheme.startURL))
    }

    // MARK: No popups, no web media capture.

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    // MARK: Snapshot mode (--snapshot <png>): waits for <html data-state>, writes a PNG, quits.

    private func snapshotWhenReady() async {
        guard let path = snapshotPath else { return }
        var state: String?
        for _ in 0..<200 {
            state = try? await webView.callAsyncJavaScript("return document.documentElement.dataset.state ?? null",
                                                           contentWorld: .page) as? String
            if state != nil { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        try? await Task.sleep(for: .milliseconds(200)) // let the last frame paint
        do {
            let image = try await webView.takeSnapshot(configuration: WKSnapshotConfiguration())
            guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
            try png.write(to: URL(fileURLWithPath: path))
            print("Heresay: snapshot \(path) \(rep.pixelsWide)x\(rep.pixelsHigh), page state \(state ?? "none")")
        } catch {
            fputs("Heresay: snapshot failed: \(error)\n", stderr)
            exit(3)
        }
        exit(state == "ready" ? 0 : 1)
    }
}
