// The JS-to-Swift bridge (PROTOCOL.md §12): one reply handler named "heresay" per window, sender checks, and an
// allowlist of commands whose arguments are checked by key, type and length. No command takes a path or a URL.
// Replies are JSON-able values; failures are "E_CODE: text" strings, which reject the promise in JavaScript.
import AppKit
import HeresayCore
import WebKit

struct BridgeError: Error, Equatable {
    enum Code: String {
        case invalid = "E_INVALID", unknown = "E_UNKNOWN", origin = "E_ORIGIN", tooLarge = "E_TOO_LARGE"
        case noAudio = "E_NO_AUDIO", recording = "E_RECORDING", io = "E_IO", noSession = "E_NO_SESSION"
    }
    var code: String
    var text: String
    init(_ code: Code, _ text: String) { self.code = code.rawValue; self.text = text }
    init(raw message: String) {
        let parts = message.split(separator: ":", maxSplits: 1)
        code = String(parts.first ?? "E_IO")
        text = parts.count > 1 ? parts[1].trimmingCharacters(in: .whitespaces) : ""
    }
    var message: String { "\(code): \(text)" }

    static func from(_ error: Error) -> BridgeError {
        if let e = error as? BridgeError { return e }
        if let e = error as? ReviewError { return BridgeError(raw: e.bridgeMessage) }
        if let e = error as? RecorderError { return BridgeError(raw: e.bridgeError) }
        return BridgeError(.io, "something went wrong")
    }
}

/// A checked request.
enum BridgeCommand: Equatable {
    case hello, session, openPanel, openSample
    case read(ReviewFile)
    case write(ReviewFile, json: String)
    case writeCrop(noteId: String, png: String)
    case startRound(notes: String, text: String)
    case recStart(audioId: String), recStop, recCancel
    case transcribe(audioId: String)
    case copy(String), reveal
    case openSettings(pane: String)
    case agentInfo, addToClaudeDesktop, moveToApplications
    case setPref(Pref, PrefValue)

    /// The longest strings each argument may carry (before the folder's own limits apply).
    static let maxJSONBytes = ProtocolLimits.textJsonBytes
    static let maxCopyBytes = 100 * 1024

    static func parse(_ body: Any) -> Result<BridgeCommand, BridgeError> {
        guard let req = body as? [String: Any], Set(req.keys).isSubset(of: ["v", "cmd", "args"]),
              let v = req["v"] as? NSNumber, !isBool(v), v.intValue == 1, v.doubleValue == 1,
              let cmd = req["cmd"] as? String, cmd.utf8.count <= 64 else {
            return .failure(BridgeError(.invalid, "bad request"))
        }
        let args: [String: Any]
        switch req["args"] {
        case nil, is NSNull: args = [:]
        case let d as [String: Any]: args = d
        default: return .failure(BridgeError(.invalid, "args must be an object"))
        }
        func keys(_ allowed: Set<String>) -> Bool { Set(args.keys) == allowed }
        func str(_ k: String, max: Int) -> String? {
            guard let s = args[k] as? String, s.utf8.count <= max else { return nil }
            return s
        }
        let bad = Result<BridgeCommand, BridgeError>.failure(BridgeError(.invalid, "bad arguments for \(cmd)"))
        func none(_ c: BridgeCommand) -> Result<BridgeCommand, BridgeError> { args.isEmpty ? .success(c) : bad }

        switch cmd {
        case "app.hello": return none(.hello)
        case "doc.session": return none(.session)
        case "doc.openPanel": return none(.openPanel)
        case "doc.openSample": return none(.openSample)
        case "file.read":
            guard keys(["name"]), let n = str("name", max: 8), let f = ReviewFile(rawValue: n) else { return bad }
            return .success(.read(f))
        case "file.write":
            guard keys(["name", "json"]), let n = str("name", max: 8), let f = ReviewFile(rawValue: n), f != .agent,
                  args["json"] is String else { return bad }
            guard let json = str("json", max: maxJSONBytes) else {
                return .failure(BridgeError(.tooLarge, "\(f.fileName) is over the size limit"))
            }
            return .success(.write(f, json: json))
        case "file.writeCrop":
            guard keys(["noteId", "png"]), let id = str("noteId", max: 16), AudioFiles.wholeMatch(id, ProtocolID.note),
                  args["png"] is String else { return bad }
            guard let png = str("png", max: ReviewFolder.maxCropBase64) else {
                return .failure(BridgeError(.tooLarge, "the crop is too large"))
            }
            return .success(.writeCrop(noteId: id, png: png))
        case "round.start":
            guard keys(["notes", "text"]), let n = str("notes", max: maxJSONBytes), let t = str("text", max: maxJSONBytes)
            else { return bad }
            return .success(.startRound(notes: n, text: t))
        case "rec.start":
            guard keys(["audioId"]), let id = str("audioId", max: 20), AudioFiles.isAudioId(id) else { return bad }
            return .success(.recStart(audioId: id))
        case "rec.stop": return none(.recStop)
        case "rec.cancel": return none(.recCancel)
        case "speech.transcribe":
            guard keys(["audioId"]), let id = str("audioId", max: 20), AudioFiles.isAudioId(id) else { return bad }
            return .success(.transcribe(audioId: id))
        case "ui.copy":
            guard keys(["text"]), args["text"] is String else { return bad }
            guard let t = str("text", max: maxCopyBytes) else { return .failure(BridgeError(.invalid, "text is over 100 KB")) }
            return .success(.copy(t))
        case "ui.reveal": return none(.reveal)
        case "ui.openSettings":
            guard keys(["pane"]), let p = str("pane", max: 16), p == "microphone" || p == "speech" else { return bad }
            return .success(.openSettings(pane: p))
        case "agent.info": return none(.agentInfo)
        case "agent.addToClaudeDesktop": return none(.addToClaudeDesktop)
        case "app.moveToApplications": return none(.moveToApplications)
        case "app.setPref":
            guard keys(["key", "value"]), let k = str("key", max: 32), let pref = Pref(rawValue: k) else { return bad }
            if pref.isFlag {
                guard let n = args["value"] as? NSNumber, isBool(n) else { return bad }
                return .success(.setPref(pref, .flag(n.boolValue)))
            }
            guard let v = str("value", max: 40), Pref.isChoice(v) else { return bad }
            return .success(.setPref(pref, .text(v)))
        default:
            return .failure(BridgeError(.unknown, "unknown command"))
        }
    }

    static func isBool(_ n: NSNumber) -> Bool { CFGetTypeID(n) == CFBooleanGetTypeID() }
}

@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "heresay"
    weak var webView: WKWebView?
    weak var controller: WebWindowController?

    /// The sender check: this window's web view, its main frame, origin heresay://local.
    static func senderOK(_ message: WKScriptMessage, webView: WKWebView?) -> Bool {
        let origin = message.frameInfo.securityOrigin
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame else { return false }
        return origin.protocol == Scheme.name && origin.host == Scheme.host && origin.port == 0
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard Self.senderOK(message, webView: webView), let controller else {
            replyHandler(nil, BridgeError(.origin, "refused").message)
            return
        }
        switch BridgeCommand.parse(message.body) {
        case .failure(let e):
            replyHandler(nil, e.message)
        case .success(let cmd):
            Task { @MainActor in
                do {
                    replyHandler(try await controller.execute(cmd), nil)
                } catch {
                    replyHandler(nil, BridgeError.from(error).message)
                }
            }
        }
    }
}

// MARK: - Running commands

extension WebWindowController {
    /// Runs a checked command for this window. Returns a JSON-able reply (NSNull for null).
    func execute(_ cmd: BridgeCommand) async throws -> Any {
        let null = NSNull()
        switch cmd {
        case .hello:
            return await AppEnvironment.shared.hello()
        case .session:
            guard let session else { return null }
            return await session.sessionJSON()
        case .openPanel:
            await app?.runOpenPanel(for: self)
            return null
        case .openSample:
            app?.openSample(in: self)
            return null
        case .read(let f):
            return try await requireSession().read(f) ?? null
        case .write(let f, let json):
            try await requireSession().write(f, json: json)
            return null
        case .writeCrop(let id, let png):
            try await requireSession().writeCrop(noteId: id, png: png)
            return null
        case .startRound(let notes, let text):
            let s = try requireSession()
            if s.isRecording { throw BridgeError(.recording, "finish the recording first") }
            try await s.startRound(notes: notes, text: text)
            return await s.sessionJSON()
        case .recStart(let id):
            try await startRecording(id)
            return null
        case .recStop:
            let s = try requireSession()
            let take = try Recorder.shared.stop(owner: s)
            s.finished(take)
            return take.json
        case .recCancel:
            try Recorder.shared.cancel(owner: requireSession())
            return null
        case .transcribe(let id):
            guard try requireSession().transcribe(id) else { throw BridgeError(.noAudio, "no recording \(id)") }
            return null
        case .copy(let text):
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            return null
        case .reveal:
            NSWorkspace.shared.activateFileViewerSelecting([try requireSession().folder.folderURL])
            return null
        case .openSettings(let pane):
            AppEnvironment.openPrivacySettings(pane)
            return null
        case .agentInfo:
            return ConnectSupport.info()
        case .addToClaudeDesktop:
            try await ConnectSupport.addToClaudeDesktop()
            return null
        case .moveToApplications:
            try await app?.moveToApplications()
            return null
        case .setPref(let pref, let value):
            AppEnvironment.shared.prefs.set(pref, value)
            return null
        }
    }

    func requireSession() throws -> ReviewSession {
        guard let session else { throw BridgeError(.noSession, "no PDF is open in this window") }
        return session
    }

    private func startRecording(_ id: String) async throws {
        let s = try requireSession()
        let caf = try s.newTakeURL(id)
        try await Recorder.shared.start(
            audioId: id, caf: caf, owner: s,
            onLevel: { [weak self] dbfs, device in
                var d: [String: Any] = ["dbfs": (dbfs * 10).rounded() / 10]
                if let device { d["device"] = device }
                self?.emit("level", d)
            },
            onAutoStop: { [weak self, weak s] take, reason in
                s?.finished(take)
                self?.emit("recordingStopped", ["recording": take.json, "reason": reason.rawValue])
            })
    }
}
