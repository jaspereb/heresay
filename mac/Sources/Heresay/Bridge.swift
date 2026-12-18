// The JS-to-Swift bridge (PROTOCOL.md §12): one reply handler named "heresay", sender checks, an allowlist of commands.
import AppKit
import HeresayCore
import WebKit

enum BridgeReply {
    case value(Any)
    case error(String) // "E_CODE: text"
}

@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "heresay"
    weak var webView: WKWebView?

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              origin.protocol == Scheme.name, origin.host == Scheme.host, origin.port == 0 else {
            replyHandler(nil, "E_ORIGIN: refused")
            return
        }
        switch Self.dispatch(body: message.body) {
        case .value(let v): replyHandler(v, nil)
        case .error(let e): replyHandler(nil, e)
        }
    }

    /// Checks the request's shape and runs the command. Arguments are checked by type and length; never a path or URL.
    static func dispatch(body: Any) -> BridgeReply {
        guard let req = body as? [String: Any], let v = req["v"] as? Int, v == 1,
              let cmd = req["cmd"] as? String, cmd.count <= 64 else {
            return .error("E_INVALID: bad request")
        }
        let args = req["args"] as? [String: Any] ?? [:]
        switch cmd {
        case "app.hello":
            guard args.isEmpty else { return .error("E_INVALID: app.hello takes no arguments") }
            return .value(hello())
        default:
            return .error("E_UNKNOWN: unknown command")
        }
    }

    static func hello() -> [String: Any] {
        let os = ProcessInfo.processInfo.operatingSystemVersion
        return [
            "version": HeresayVersion.string,
            "macOS": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
            "locale": Locale.current.identifier(.bcp47),
            "speech": "unavailable",           // W5: the real speech status
            "firstRun": false,                 // W5
            "claudeDesktopInstalled": false,   // W4/W5
        ]
    }
}
