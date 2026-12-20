// Regression tests for the app-side fixes (C2, C7, C9, C11, C13, S10, S11, S12) and the page prefs and flush (D3, R9).
import Foundation
import HeresayCore
import Testing
@testable import Heresay

/// A temporary copy of the fixture review, opened as a session.
@MainActor
final class SessionCopy {
    let root: URL
    let paths: HeresayPaths
    let session: ReviewSession

    init() throws {
        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("protocol/fixtures")
        root = URL(fileURLWithPath: SafeFile.realPath(NSTemporaryDirectory())!)
            .appendingPathComponent("heresay-app-test-\(UUID().uuidString)", isDirectory: true)
        let docs = root.appendingPathComponent("docs")
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        try FileManager.default.copyItem(at: fixtures.appendingPathComponent("riverbend.pdf"), to: docs.appendingPathComponent("riverbend.pdf"))
        try FileManager.default.copyItem(at: fixtures.appendingPathComponent("riverbend.heresay"), to: docs.appendingPathComponent("riverbend.heresay"))
        paths = HeresayPaths(appSupport: root.appendingPathComponent("AppSupport"))
        let rf = try ReviewFolder.open(docs.appendingPathComponent("riverbend.pdf"),
                                       options: ReviewFolder.Options(paths: paths, instructionsTemplate: nil, helperPath: "h"))
        session = ReviewSession(folder: rf, isSample: false)
    }

    func cleanUp() { try? FileManager.default.removeItem(at: root) }

    var backup: URL { session.folder.backupURL! }
}

@Suite(.serialized) @MainActor struct SessionFixTests {
    /// C9: quitting makes the owed backup before the app exits, not in a detached task that never runs.
    @Test func quittingBacksUpAtOnce() throws {
        let c = try SessionCopy()
        defer { c.cleanUp() }
        try c.session.folder.backup()
        try Data(#"{"format":1,"round":1,"changes":[],"messages":[]}"#.utf8)
            .write(to: c.session.folder.folderURL.appendingPathComponent("agent.json"))
        c.session.scheduleBackup()
        c.session.close(terminating: true)
        #expect(try Data(contentsOf: c.backup.appendingPathComponent("agent.json"))
                == Data(contentsOf: c.session.folder.folderURL.appendingPathComponent("agent.json")))
        #expect(!c.session.backupWanted)
    }

    /// C2: a new agent.json is backed up, so a build that wipes the folder can't bring back an older one.
    @Test func anAgentChangeSchedulesABackup() async throws {
        let c = try SessionCopy()
        defer { c.cleanUp() }
        await c.session.pollOnce()
        #expect(!c.session.backupWanted)
        try Data(#"{"format":1,"round":1,"changes":[],"messages":[]}"#.utf8)
            .write(to: c.session.folder.folderURL.appendingPathComponent("agent.json"))
        await c.session.pollOnce()
        #expect(c.session.backupWanted)
        c.session.close(terminating: true)
        #expect(SafeFile.kind(c.backup.appendingPathComponent("agent.json")) == .file)
    }
}

@Suite @MainActor struct AppFixTests {
    /// C7: a damaged notes.json is reported as damaged notes, not as a damaged or locked PDF.
    @Test func damagedNotesSayNotes() {
        let notes = AppDelegate.openErrorMessage(name: "a.pdf", code: .invalid, notes: true)
        #expect(notes.message.contains("notes") && !notes.message.contains("password"))
        #expect(notes.detail.contains("PDF itself is fine"))
        #expect(AppDelegate.openErrorMessage(name: "a.pdf", code: .invalid, notes: false).message.contains("password-protected"))
        #expect(AppDelegate.restoredNotesMessage(pdfName: "a.pdf", aside: "notes.broken-20261218-101500.json").detail
                .contains("notes.broken-20261218-101500.json"))
    }

    /// S10: the page can't make an installed app copy itself over /Applications.
    @Test func moveToApplicationsDoesNothingWhenInstalled() async throws {
        final class Called: @unchecked Sendable { var yes = false }
        let called = Called()
        let app = AppDelegate(args: LaunchArgs.parse(["Heresay"]))
        let installed = AppLocation(bundleURL: URL(fileURLWithPath: "/Applications/Heresay.app"), isTranslocated: false,
                                    isReadOnlyVolume: false)
        try await app.moveToApplications(location: installed) { _ in
            called.yes = true
            throw MoveError.invalidCopy
        }
        #expect(!called.yes)
    }

    /// S11: the copy is checked strictly, nested code included.
    @Test func theCopyIsCheckedStrictly() {
        let flags = MoveToApplications.signatureFlags.rawValue
        #expect(flags & kSecCSStrictValidate != 0)
        #expect(flags & kSecCSCheckNestedCode != 0)
        #expect(flags & kSecCSCheckAllArchitectures != 0)
    }

    /// S11: a newer Heresay already installed is never replaced by an older one.
    @Test func aNewerInstalledCopyIsKept() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("heresay-move-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        func app(_ at: URL, version: String) throws {
            let contents = at.appendingPathComponent("Contents", isDirectory: true)
            try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
            let plist = try PropertyListSerialization.data(fromPropertyList: ["CFBundleShortVersionString": version], format: .xml, options: 0)
            try plist.write(to: contents.appendingPathComponent("Info.plist"))
        }
        let source = dir.appendingPathComponent("dmg/Heresay.app")
        let apps = dir.appendingPathComponent("Applications", isDirectory: true)
        try app(source, version: "0.9.0")
        try app(apps.appendingPathComponent("Heresay.app"), version: "0.10.0")
        #expect(throws: MoveError.newerInstalled) { _ = try MoveToApplications.install(from: source, into: [apps]) }
        #expect(MoveToApplications.version(of: apps.appendingPathComponent("Heresay.app")) == "0.10.0")
    }

    /// S12: a page that keeps crashing is reloaded at most 3 times a minute.
    @Test func crashedPagesReloadAtMostThreeTimesAMinute() {
        let limiter = ReloadLimiter()
        let t = Date()
        #expect(limiter.allow(at: t))
        #expect(limiter.allow(at: t.addingTimeInterval(1)))
        #expect(limiter.allow(at: t.addingTimeInterval(2)))
        #expect(!limiter.allow(at: t.addingTimeInterval(3)))
        #expect(!limiter.allow(at: t.addingTimeInterval(59)))
        #expect(limiter.allow(at: t.addingTimeInterval(61)))
    }

    /// C11: watching again replaces the earlier listener, so one change is handled once.
    @Test func oneListenerAtATime() async {
        let center = NotificationCenter()
        let name = Notification.Name("heresay.test.change")
        let observer = SingleObserver(center: center)
        var calls = 0
        observer.watch(name, object: nil) { calls += 1 }
        observer.watch(name, object: nil) { calls += 1 }
        center.post(name: name, object: nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(calls == 1)
        observer.stop()
        center.post(name: name, object: nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(calls == 1)
    }

    /// C13: on macOS 26 without SpeechTranscriber or DictationTranscriber (some Intel Macs), SFSpeechRecognizer is used.
    @Test func speechFallsBackToTheRecognizer() {
        #expect(SpeechService.choose(analyzer: .unavailable) { .ready } == (.recognizer, .ready))
        #expect(SpeechService.choose(analyzer: nil) { .denied } == (.recognizer, .denied))
        #expect(SpeechService.choose(analyzer: .needsDownload) { Issue.record("not asked"); return .ready } == (.analyzer, .needsDownload))
    }

    /// R9: the page flush is waited for, but never more than the timeout.
    @Test func waitAtMostStopsWaiting() async {
        let start = Date()
        await WebWindowController.waitAtMost(.milliseconds(200)) { try? await Task.sleep(for: .seconds(5)) }
        // The work takes 5 s, so ending well before that proves the timeout cut it off. The margin is wide because other
        // suites share the main actor (2.26 s was seen on a hosted GitHub Mac).
        #expect(Date().timeIntervalSince(start) < 4)
        var ran = false
        await WebWindowController.waitAtMost(.seconds(5)) { ran = true }
        #expect(ran)
        #expect(Date().timeIntervalSince(start) < 4.5)
    }
}

/// D3: `app.setPref` and the prefs in `app.hello`.
@Suite @MainActor struct PrefTests {
    private func parse(_ args: Any) -> Result<BridgeCommand, BridgeError> {
        BridgeCommand.parse(["v": 1, "cmd": "app.setPref", "args": args])
    }

    private func json(_ text: String) -> Any { try! JSONSerialization.jsonObject(with: Data(text.utf8)) }

    @Test func goodPrefsParse() throws {
        #expect(try parse(json(#"{"key": "sidebarHidden", "value": true}"#)).get() == .setPref(.sidebarHidden, .flag(true)))
        #expect(try parse(json(#"{"key": "primerShown", "value": false}"#)).get() == .setPref(.primerShown, .flag(false)))
        #expect(try parse(json(#"{"key": "copiedSheetHidden", "value": true}"#)).get() == .setPref(.copiedSheetHidden, .flag(true)))
        #expect(try parse(json(#"{"key": "agentChoice", "value": "claude-code"}"#)).get() == .setPref(.agentChoice, .text("claude-code")))
    }

    @Test(arguments: [
        #"{"key": "theme", "value": true}"#,                          // not one of the four
        #"{"key": "sidebarHidden"}"#,
        #"{"key": "sidebarHidden", "value": 1}"#,                     // a number, not a boolean
        #"{"key": "sidebarHidden", "value": "true"}"#,
        #"{"key": "sidebarHidden", "value": null}"#,
        #"{"key": "sidebarHidden", "value": true, "x": 1}"#,
        #"{"key": "agentChoice", "value": true}"#,
        #"{"key": "agentChoice", "value": ""}"#,
        #"{"key": "agentChoice", "value": "Claude Code"}"#,
        #"{"key": "agentChoice", "value": "../x"}"#,
        #"{"key": "agentChoice", "value": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#,   // 41 characters
        #"{"key": 1, "value": true}"#,
    ])
    func badPrefsAreRefused(args: String) {
        guard case .failure(let e) = parse(json(args)) else { Issue.record("accepted \(args)"); return }
        #expect(e.code == "E_INVALID")
    }

    @Test func theStoreReportsOnlyGoodValues() {
        let store = PrefStore(defaults: nil)
        #expect(store.json.isEmpty)
        store.set(.sidebarHidden, .flag(true))
        store.set(.agentChoice, .text("codex"))
        #expect(store.json["sidebarHidden"] as? Bool == true)
        #expect(store.json["agentChoice"] as? String == "codex")
        #expect(store.json.count == 2)
        let odd = PrefStore(defaults: nil, memory: ["pref.primerShown": 1, "pref.agentChoice": "Not OK!"])
        #expect(odd.json.isEmpty)
    }
}
