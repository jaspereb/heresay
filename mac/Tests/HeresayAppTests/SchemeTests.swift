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
        ("heresay://local/audio/n-d4te1c2m-1", .audio("n-d4te1c2m-1")),   // 2.0: no extension, .m4a or .webm
        ("heresay://local/audio/u-r3ply58a", .audio("u-r3ply58a")),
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
        "heresay://local/audio/n-d4te1c2m-1%0A.m4a",
        "heresay://local/audio/n-d4te1c2m-1.webm",
        "heresay://local/audio/n-d4te1c2m-1.caf",
        "heresay://local/audio/n-d4te1c2m",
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
        #expect(Scheme.mimeType(forExtension: "m4a") == "audio/mp4")
        #expect(Scheme.mimeType(forExtension: "webm") == "audio/webm")
    }

    @Test func audioCanBeReadInParts() {
        #expect(Scheme.headers(mime: "audio/mp4", length: 10)["Accept-Ranges"] == "bytes")
        #expect(Scheme.headers(mime: "audio/webm", length: 10)["Accept-Ranges"] == "bytes")
        #expect(Scheme.headers(mime: "text/html; charset=utf-8", length: 10)["Accept-Ranges"] == nil)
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

    @Test(arguments: [
        ("bytes=0-9", 0..<10),
        ("bytes=10-", 10..<100),
        ("bytes=-10", 90..<100),
        ("bytes=90-500", 90..<100),
        ("bytes=-500", 0..<100),
        ("bytes=99-99", 99..<100),
        ("bytes=100-", 0..<0),         // starts past the end: 416
        ("bytes=500-600", 0..<0),
    ])
    func byteRanges(header: String, range: Range<Int>) {
        #expect(Scheme.byteRange(header, total: 100) == range)
    }

    @Test(arguments: [nil, "", "bytes=", "bytes=-", "bytes=5-2", "bytes=0-1,4-5", "bytes=-0", "bytes=a-b", "items=0-9",
                      "bytes=-1-2"])
    func unusableRangesServeTheWholeBody(header: String?) {
        #expect(Scheme.byteRange(header, total: 100) == nil)
    }
}
