import Foundation
import HeresayCore
import Testing
@testable import Heresay

/// Every bridge request is checked by key, type and length before anything runs (PROTOCOL §12).
@Suite struct BridgeTests {
    private func parse(_ cmd: String, _ args: Any? = [String: Any]()) -> Result<BridgeCommand, BridgeError> {
        var body: [String: Any] = ["v": 1, "cmd": cmd]
        if let args { body["args"] = args }
        return BridgeCommand.parse(body)
    }

    private func code(_ r: Result<BridgeCommand, BridgeError>) -> String? {
        if case .failure(let e) = r { return e.code }
        return nil
    }

    @Test func goodRequestsParse() throws {
        #expect(try parse("app.hello").get() == .hello)
        #expect(try parse("app.hello", nil).get() == .hello)
        #expect(try parse("doc.session", NSNull()).get() == .session)
        #expect(try parse("file.read", ["name": "agent"]).get() == .read(.agent))
        #expect(try parse("file.write", ["name": "notes", "json": "{}"]).get() == .write(.notes, json: "{}"))
        #expect(try parse("file.writeCrop", ["noteId": "n-abcd1234", "png": "iVBOR"]).get()
                == .writeCrop(noteId: "n-abcd1234", png: "iVBOR"))
        #expect(try parse("round.start", ["notes": "{}", "text": "{}"]).get() == .startRound(notes: "{}", text: "{}"))
        #expect(try parse("rec.start", ["audioId": "n-abcd1234-1"]).get() == .recStart(audioId: "n-abcd1234-1"))
        #expect(try parse("rec.start", ["audioId": "u-abcd1234"]).get() == .recStart(audioId: "u-abcd1234"))
        #expect(try parse("speech.transcribe", ["audioId": "n-abcd1234-12"]).get() == .transcribe(audioId: "n-abcd1234-12"))
        #expect(try parse("ui.copy", ["text": "hello"]).get() == .copy("hello"))
        #expect(try parse("ui.openSettings", ["pane": "speech"]).get() == .openSettings(pane: "speech"))
        #expect(try parse("app.moveToApplications").get() == .moveToApplications)
    }

    /// The page's messages arrive as JSON-like values: these are parsed from JSON the same way.
    private func json(_ text: String) -> Any { try! JSONSerialization.jsonObject(with: Data(text.utf8), options: .fragmentsAllowed) }

    @Test(arguments: [
        #"{"v": 1}"#,                                                     // no command
        #"{"v": 2, "cmd": "app.hello"}"#,                                 // another version
        #"{"v": "1", "cmd": "app.hello"}"#,                               // version as text
        #"{"v": true, "cmd": "app.hello"}"#,                              // version as a boolean
        #"{"v": 1.5, "cmd": "app.hello"}"#,
        #"{"v": 1, "cmd": 7}"#,
        #"{"v": 1, "cmd": "app.hello", "extra": 1}"#,                     // unknown top-level key
        #"{"v": 1, "cmd": "app.hello", "args": [1, 2]}"#,                 // args not an object
        #"{"v": 1, "cmd": "app.hello", "args": "x"}"#,
        #""app.hello""#,
        #"[1, 2, 3]"#,
        #"null"#,
    ])
    func badEnvelopesAreRefused(body: String) {
        #expect(code(BridgeCommand.parse(json(body))) == "E_INVALID")
    }

    @Test func longCommandNamesAreRefused() {
        #expect(code(BridgeCommand.parse(["v": 1, "cmd": String(repeating: "x", count: 65)])) == "E_INVALID")
    }

    @Test func unknownCommandsAreRefused() {
        #expect(code(parse("app.quit")) == "E_UNKNOWN")
        #expect(code(parse("file.delete", ["name": "notes"])) == "E_UNKNOWN")
        #expect(code(parse("")) == "E_UNKNOWN")
    }

    @Test(arguments: [
        ("app.hello", #"{"x": 1}"#),                                      // commands without arguments take none
        ("rec.stop", #"{"audioId": "n-abcd1234-1"}"#),
        ("file.read", #"{}"#),
        ("file.read", #"{"name": "../notes"}"#),                          // not a file name
        ("file.read", #"{"name": "/etc/passwd"}"#),
        ("file.read", #"{"name": "notes.json"}"#),
        ("file.read", #"{"name": "Notes"}"#),
        ("file.read", #"{"name": 1}"#),
        ("file.read", #"{"name": "notes", "path": "/tmp"}"#),             // extra key
        ("file.write", #"{"name": "agent", "json": "{}"}"#),              // the app never writes agent.json
        ("file.write", #"{"name": "notes"}"#),
        ("file.write", #"{"name": "notes", "json": {"a": 1}}"#),
        ("file.writeCrop", #"{"noteId": "../x", "png": "AA"}"#),
        ("file.writeCrop", #"{"noteId": "n-ABCD1234", "png": "AA"}"#),
        ("file.writeCrop", #"{"noteId": "n-abcd1234", "png": 5}"#),
        ("file.writeCrop", #"{"noteId": "n-abcd1234\n", "png": "AA"}"#),
        ("round.start", #"{"notes": "{}"}"#),
        ("rec.start", #"{"audioId": "../../x"}"#),
        ("rec.start", #"{"audioId": "n-abcd1234"}"#),                     // a note id, not an audio id
        ("rec.start", #"{"audioId": "n-abcd1234-0"}"#),
        ("rec.start", #"{"audioId": "n-abcd1234-10000"}"#),
        ("rec.start", #"{"audioId": "n-abcd1234-1.m4a"}"#),
        ("rec.start", #"{"audioId": "n-abcd1234-1\n"}"#),
        ("rec.start", #"{"audioId": 12}"#),
        ("speech.transcribe", #"{"audioId": "/tmp/a.m4a"}"#),
        ("ui.copy", #"{"text": 1}"#),
        ("ui.openSettings", #"{"pane": "camera"}"#),
        ("ui.openSettings", #"{"pane": "x-apple.systempreferences:com.apple.preference.security"}"#),
    ])
    func badArgumentsAreRefused(cmd: String, args: String) {
        #expect(code(parse(cmd, json(args))) == "E_INVALID", "\(cmd) \(args)")
    }

    @Test func oversizedArgumentsAreRefused() {
        let big = String(repeating: "a", count: BridgeCommand.maxJSONBytes + 1)
        #expect(code(parse("file.write", ["name": "notes", "json": big])) == "E_TOO_LARGE")
        let png = String(repeating: "A", count: ReviewFolder.maxCropBase64 + 1)
        #expect(code(parse("file.writeCrop", ["noteId": "n-abcd1234", "png": png])) == "E_TOO_LARGE")
        let copy = String(repeating: "c", count: BridgeCommand.maxCopyBytes + 1)
        #expect(code(parse("ui.copy", ["text": copy])) == "E_INVALID")
        #expect(code(parse("round.start", ["notes": big, "text": "{}"])) == "E_INVALID")
    }

    @Test func errorsKeepTheirCodes() {
        #expect(BridgeError(raw: "E_HASH: the PDF changed").code == "E_HASH")
        #expect(BridgeError(raw: "E_HASH: the PDF changed").message == "E_HASH: the PDF changed")
        #expect(BridgeError.from(RecorderError.busy).code == "E_BUSY")
        #expect(BridgeError.from(RecorderError.micDenied).code == "E_MIC_DENIED")
        #expect(BridgeError.from(RecorderError.notRecording).code == "E_NOT_RECORDING")
        #expect(BridgeError.from(CocoaError(.fileNoSuchFile)).code == "E_IO")
    }
}
