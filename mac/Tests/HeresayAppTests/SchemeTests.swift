import Foundation
import WebKit
import Testing
@testable import Heresay

@Suite struct SchemeTests {
    @Test(arguments: [
        ("heresay://local/ui/index.html", Scheme.Route.ui("index.html")),
        ("heresay://local/ui/pdfjs/pdf.worker.min.mjs", .ui("pdfjs/pdf.worker.min.mjs")),
        ("heresay://local/doc/current.pdf", .doc(current: true)),
        ("heresay://local/doc/incoming.pdf", .doc(current: false)),
        ("heresay://local/audio/n-d4te1c2m-1.m4a", .audio("n-d4te1c2m-1")),
        ("heresay://local/audio/u-r3ply58a.m4a", .audio("u-r3ply58a")),
    ])
    func allowedRoutes(url: String, route: Scheme.Route) {
        #expect(Scheme.route(URL(string: url)!) == route)
    }

    @Test(arguments: [
        "https://local/ui/index.html",
        "heresay://other/ui/index.html",
        "heresay://local:8080/ui/index.html",
        "heresay://local/ui/index.html?x=1",
        "heresay://local/ui/index.html#top",
        "heresay://local/ui/../doc/current.pdf",
        "heresay://local/ui/./index.html",
        "heresay://local/ui//index.html",
        "heresay://local/ui/%2e%2e/secret",
        "heresay://local/ui/",
        "heresay://local/doc/other.pdf",
        "heresay://local/audio/n-d4te1c2m.m4a",
        "heresay://local/audio/../notes.json",
        "heresay://local/notes.json",
        "heresay://local/",
    ])
    func refusedRoutes(url: String) {
        #expect(Scheme.route(URL(string: url)!) == nil)
    }

    @Test func mimeTypes() {
        #expect(Scheme.mimeType(forExtension: "mjs") == "text/javascript; charset=utf-8")
        #expect(Scheme.mimeType(forExtension: "wasm") == "application/wasm")
        #expect(Scheme.mimeType(forExtension: "bcmap") == "application/octet-stream")
    }

    @Test func headersCarryTheCSP() {
        let h = Scheme.headers(mime: "text/html; charset=utf-8", length: 10)
        #expect(h["Content-Security-Policy"]?.contains("default-src 'none'") == true)
        #expect(h["X-Content-Type-Options"] == "nosniff")
        #expect(h["Content-Length"] == "10")
    }

    @Test @MainActor func handlerServesOnlyListedFiles() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("heresay-ui-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data("<p>hi</p>".utf8).write(to: dir.appendingPathComponent("index.html"))
        try Data("secret".utf8).write(to: dir.appendingPathComponent("unlisted.txt"))
        try Data(#"["index.html"]"#.utf8).write(to: dir.appendingPathComponent("ui-files.json"))
        let handler = SchemeHandler(webRoot: dir)
        #expect(handler.uiFile("index.html") == Data("<p>hi</p>".utf8))
        #expect(handler.uiFile("unlisted.txt") == nil)
        #expect(handler.uiFile("ui-files.json") == nil)
    }
}

@Suite struct BridgeTests {
    @Test @MainActor func helloAnswers() {
        guard case .value(let v) = Bridge.dispatch(body: ["v": 1, "cmd": "app.hello", "args": [String: Any]()]),
              let hello = v as? [String: Any] else {
            Issue.record("app.hello failed")
            return
        }
        #expect(hello["version"] as? String == "0.1.0")
        #expect(hello["speech"] as? String == "unavailable")
    }

    @Test @MainActor func badRequestsAreRefused() {
        let cases: [(Any, String)] = [
            ("app.hello", "E_INVALID"),
            (["v": 2, "cmd": "app.hello", "args": [String: Any]()], "E_INVALID"),
            (["v": 1, "cmd": "app.nope", "args": [String: Any]()], "E_UNKNOWN"),
            (["v": 1, "cmd": "app.hello", "args": ["x": 1]], "E_INVALID"),
        ]
        for (body, code) in cases {
            guard case .error(let e) = Bridge.dispatch(body: body) else {
                Issue.record("expected \(code)")
                continue
            }
            #expect(e.hasPrefix("\(code): "))
        }
    }

    @Test func launchArgs() {
        #expect(LaunchArgs.parse(["Heresay"]) == LaunchArgs())
        let a = LaunchArgs.parse(["Heresay", "-NSDocumentRevisionsDebugMode", "YES", "--snapshot", "/tmp/x.png", "--timeout", "5"])
        #expect(a.snapshotPath == "/tmp/x.png")
        #expect(a.timeout == 5)
    }
}

@Suite struct ContentRuleTests {
    @Test @MainActor func blockRulesCompile() async throws {
        let store = try #require(WKContentRuleListStore(url: FileManager.default.temporaryDirectory
            .appendingPathComponent("heresay-rules-\(UUID().uuidString)")))
        let list = try await store.compileContentRuleList(forIdentifier: "test", encodedContentRuleList: WebWindowController.blockRules)
        #expect(list != nil)
    }

    @Test @MainActor func blockRulesCoverEveryNetworkScheme() {
        for url in ["https://example.com/", "http://127.0.0.1/", "ws://x/", "wss://x/", "ftp://x/", "file:///etc/hosts"] {
            #expect(WebWindowController.blockedSchemes.contains { url.range(of: $0, options: .regularExpression) != nil }, "\(url)")
        }
        #expect(!WebWindowController.blockedSchemes.contains { "heresay://local/ui/index.html".range(of: $0, options: .regularExpression) != nil })
    }
}
