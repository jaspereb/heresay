// The heresay://local scheme (PROTOCOL.md §12): routes, response headers and the CSP.
//
// | Route                  | Serves                                                          |
// | /ui/<path>             | Resources/web files listed in the build's ui-files.json         |
// | /doc/current.pdf       | history/round-N/document.pdf, the current round's copy          |
// | /doc/incoming.pdf      | the live PDF, only while its hash differs from the copy         |
// | /audio/<audio id>      | audio/<audio id>.m4a, else audio/<audio id>.webm (a browser's)  |
// | /audio/<audio id>.m4a  | the same (1.0's address); the id must match its pattern         |
//
// Every response carries the exact Content-Type, Content-Length, the CSP, nosniff and no-store. Queries, fragments,
// "..", "." and any percent-encoding are refused. PDFs and audio also answer byte ranges (WebKit's media player asks
// for them).
import Foundation
import HeresayCore
import WebKit

enum Scheme {
    static let name = "heresay"
    static let host = "local"
    static let startURL = URL(string: "heresay://local/ui/index.html")!
    static let csp = [
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
    ].joined(separator: "; ")

    enum Route: Equatable {
        case ui(String)              // a path relative to Resources/web
        case doc(current: Bool)      // /doc/current.pdf or /doc/incoming.pdf
        case audio(String)           // an audio id
    }

    /// The route for a request URL, or nil when it is refused: another scheme or host, a query, a fragment,
    /// any percent-encoding, backslashes, empty, "." or ".." segments, or an unknown path.
    static func route(_ url: URL) -> Route? {
        guard url.scheme == name, url.host() == host, url.port == nil, url.user() == nil, url.password() == nil,
              url.query() == nil, url.fragment() == nil else { return nil }
        let path = url.path(percentEncoded: true)
        guard path.hasPrefix("/"), !path.contains("%"), !path.contains("\\"), path.utf8.count <= 512 else { return nil }
        let segments = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        guard segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { return nil }
        switch segments.first {
        case "ui" where segments.count > 1:
            return .ui(segments.dropFirst().joined(separator: "/"))
        case "doc" where segments.count == 2:
            switch segments[1] {
            case "current.pdf": return .doc(current: true)
            case "incoming.pdf": return .doc(current: false)
            default: return nil
            }
        case "audio" where segments.count == 2:
            let id = segments[1].hasSuffix(".m4a") ? String(segments[1].dropLast(4)) : String(segments[1])
            return AudioFiles.isAudioId(id) ? .audio(id) : nil
        default:
            return nil
        }
    }

    static func mimeType(forExtension ext: String) -> String {
        switch ext.lowercased() {
        case "html": "text/html; charset=utf-8"
        case "js", "mjs": "text/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "json": "application/json"
        case "wasm": "application/wasm"
        case "svg": "image/svg+xml"
        case "png": "image/png"
        case "pdf": "application/pdf"
        case "m4a": "audio/mp4"
        case "webm": "audio/webm"
        default: "application/octet-stream" // .bcmap, .pfb, .icc, licence files
        }
    }

    static func headers(mime: String, length: Int) -> [String: String] {
        var h = [
            "Content-Type": mime,
            "Content-Length": String(length),
            "Content-Security-Policy": csp,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        ]
        // The PDF and recordings can be read in parts (the <audio> element seeks with Range requests).
        if mime == "application/pdf" || mime.hasPrefix("audio/") { h["Accept-Ranges"] = "bytes" }
        return h
    }

    /// Parses a single `Range: bytes=a-b`, `bytes=a-` or `bytes=-n` against a body of `total` bytes.
    /// nil: no usable range (serve the whole body). An empty range means "unsatisfiable" (416).
    static func byteRange(_ header: String?, total: Int) -> Range<Int>? {
        guard let header, header.hasPrefix("bytes="), !header.contains(",") else { return nil }
        let spec = header.dropFirst(6)
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let a = Int(parts[0]), b = Int(parts[1])
        switch (parts[0].isEmpty, parts[1].isEmpty) {
        case (false, _):
            guard let a, a >= 0 else { return nil }
            guard a < total else { return 0..<0 }
            let end = parts[1].isEmpty ? total - 1 : min(b ?? -1, total - 1)
            return end >= a ? a..<(end + 1) : nil
        case (true, false):
            guard let b, b > 0 else { return nil }
            return max(0, total - b)..<total
        default:
            return nil
        }
    }
}

/// What the scheme handler needs from the window's open review.
@MainActor
protocol SchemeDocument: AnyObject {
    func currentPDF() async throws -> Data
    func incomingPDF() async throws -> Data?
    /// A recording's bytes and its content type (audio/mp4 or audio/webm), or nil when there is none.
    func audio(_ id: String) async throws -> (data: Data, contentType: String)?
}

/// Serves heresay://local for one window.
@MainActor
final class SchemeHandler: NSObject, WKURLSchemeHandler {
    let webRoot: URL
    let allowed: Set<String>
    weak var document: SchemeDocument?
    private var active: Set<ObjectIdentifier> = []

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL.resolvingSymlinksInPath()
        let list = (try? Data(contentsOf: self.webRoot.appendingPathComponent("ui-files.json")))
            .flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
        allowed = Set(list) // missing or broken list: serve nothing
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let route = Scheme.route(url), task.request.httpMethod ?? "GET" == "GET" else {
            respond(task, status: 400, data: Data("bad request".utf8), mime: "text/plain; charset=utf-8")
            return
        }
        if case .ui(let rel) = route {
            if let data = uiFile(rel) {
                respond(task, status: 200, data: data, mime: Scheme.mimeType(forExtension: (rel as NSString).pathExtension))
            } else {
                respond(task, status: 404, data: Data("not found".utf8), mime: "text/plain; charset=utf-8")
            }
            return
        }
        // Documents and audio come from disk off the main thread; the task may be stopped meanwhile.
        let key = ObjectIdentifier(task)
        active.insert(key)
        let range = task.request.value(forHTTPHeaderField: "Range")
        nonisolated(unsafe) let t = task
        Task { @MainActor in
            let (status, data, mime) = await self.load(route)
            guard self.active.remove(key) != nil else { return }
            if status == 200, let range, let r = Scheme.byteRange(range, total: data.count) {
                self.respondRange(t, data: data, range: r, mime: mime)
            } else {
                self.respond(t, status: status, data: data, mime: mime)
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        active.remove(ObjectIdentifier(task))
    }

    private func load(_ route: Scheme.Route) async -> (Int, Data, String) {
        let notFound = (404, Data("not found".utf8), "text/plain; charset=utf-8")
        guard let document else { return notFound }
        do {
            switch route {
            case .doc(current: true):
                return (200, try await document.currentPDF(), Scheme.mimeType(forExtension: "pdf"))
            case .doc(current: false):
                guard let data = try await document.incomingPDF() else { return notFound }
                return (200, data, Scheme.mimeType(forExtension: "pdf"))
            case .audio(let id):
                guard let audio = try await document.audio(id) else { return notFound }
                return (200, audio.data, audio.contentType)
            case .ui:
                return notFound
            }
        } catch let e as ReviewError where e.code == .tooLarge {
            return (413, Data("too large".utf8), "text/plain; charset=utf-8")
        } catch {
            return notFound
        }
    }

    /// A file from Resources/web, only if the build listed it, it is a regular file and it stays inside the web root.
    func uiFile(_ rel: String) -> Data? {
        guard allowed.contains(rel) else { return nil }
        let file = webRoot.appendingPathComponent(rel).standardizedFileURL
        guard file.path.hasPrefix(webRoot.path + "/"),
              let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
              attrs[.type] as? FileAttributeType == .typeRegular else { return nil }
        return try? Data(contentsOf: file)
    }

    private func respond(_ task: any WKURLSchemeTask, status: Int, data: Data, mime: String) {
        let headers = Scheme.headers(mime: mime, length: data.count)
        guard let url = task.request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                             headerFields: headers) else { return }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    private func respondRange(_ task: any WKURLSchemeTask, data: Data, range: Range<Int>, mime: String) {
        guard let url = task.request.url else { return }
        if range.isEmpty {
            var h = Scheme.headers(mime: "text/plain; charset=utf-8", length: 0)
            h["Content-Range"] = "bytes */\(data.count)"
            if let r = HTTPURLResponse(url: url, statusCode: 416, httpVersion: "HTTP/1.1", headerFields: h) {
                task.didReceive(r)
                task.didReceive(Data())
                task.didFinish()
            }
            return
        }
        var h = Scheme.headers(mime: mime, length: range.count)
        h["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(data.count)"
        guard let r = HTTPURLResponse(url: url, statusCode: 206, httpVersion: "HTTP/1.1", headerFields: h) else { return }
        task.didReceive(r)
        task.didReceive(data.subdata(in: range))
        task.didFinish()
    }
}
