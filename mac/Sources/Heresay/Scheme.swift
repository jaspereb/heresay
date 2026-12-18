// The heresay://local scheme (PROTOCOL.md §12): routes, response headers and the CSP.
import Foundation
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
        guard url.scheme == name, url.host() == host, url.port == nil, url.user() == nil,
              url.query() == nil, url.fragment() == nil else { return nil }
        let path = url.path(percentEncoded: true)
        guard path.hasPrefix("/"), !path.contains("%"), !path.contains("\\") else { return nil }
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
        case "audio" where segments.count == 2 && segments[1].hasSuffix(".m4a"):
            let id = String(segments[1].dropLast(4))
            let ok = id.range(of: #"^(n-[0-9a-z]{8}-[1-9][0-9]{0,3}|u-[0-9a-z]{8})$"#, options: .regularExpression) != nil
            return ok ? .audio(id) : nil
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
        default: "application/octet-stream" // .bcmap, .pfb, .icc, licence files
        }
    }

    static func headers(mime: String, length: Int) -> [String: String] {
        [
            "Content-Type": mime,
            "Content-Length": String(length),
            "Content-Security-Policy": csp,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        ]
    }
}

/// Serves heresay://local. W0 serves only /ui/ files listed in ui-files.json; /doc/ and /audio/ come with sessions.
@MainActor
final class SchemeHandler: NSObject, WKURLSchemeHandler {
    let webRoot: URL
    let allowed: Set<String>

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL.resolvingSymlinksInPath()
        let list = (try? Data(contentsOf: self.webRoot.appendingPathComponent("ui-files.json")))
            .flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
        allowed = Set(list) // missing or broken list: serve nothing
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let route = Scheme.route(url) else {
            respond(task, status: 400, data: Data("bad request".utf8), mime: "text/plain; charset=utf-8")
            return
        }
        switch route {
        case .ui(let rel):
            if let data = uiFile(rel) {
                respond(task, status: 200, data: data, mime: Scheme.mimeType(forExtension: (rel as NSString).pathExtension))
            } else {
                respond(task, status: 404, data: Data("not found".utf8), mime: "text/plain; charset=utf-8")
            }
        case .doc, .audio:
            respond(task, status: 404, data: Data("not found".utf8), mime: "text/plain; charset=utf-8")
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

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
        guard let url = task.request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                             headerFields: Scheme.headers(mime: mime, length: data.count)) else { return }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }
}
