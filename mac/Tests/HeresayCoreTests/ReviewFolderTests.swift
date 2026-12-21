// ReviewFolder: finding and creating folders, atomic writes, limits, symlinks, round start and .next/ recovery,
// the poller, backup and restore.
import Foundation
import Testing
@testable import HeresayCore

/// A temporary folder holding a copy of the fixture PDF (and optionally its review folder).
final class Sandbox {
    let root: URL
    let paths: HeresayPaths

    init(withReview: Bool = false) throws {
        root = URL(fileURLWithPath: SafeFile.realPath(NSTemporaryDirectory())!)
            .appendingPathComponent("heresay-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("docs"), withIntermediateDirectories: true)
        paths = HeresayPaths(appSupport: root.appendingPathComponent("AppSupport", isDirectory: true))
        try FileManager.default.copyItem(at: Fixture.folder.deletingLastPathComponent().appendingPathComponent("riverbend.pdf"), to: pdf)
        if withReview {
            try FileManager.default.copyItem(at: Fixture.folder, to: folder)
        }
    }

    deinit {
        chmod(root.appendingPathComponent("docs").path, 0o755)
        try? FileManager.default.removeItem(at: root)
    }

    var pdf: URL { root.appendingPathComponent("docs/riverbend.pdf") }
    var folder: URL { root.appendingPathComponent("docs/riverbend.heresay", isDirectory: true) }
    var options: ReviewFolder.Options {
        ReviewFolder.Options(paths: paths, instructionsTemplate: "Notes on {{pdfName}}: run '{{helperPath}}' check '{{folderPath}}'",
                             helperPath: "/Applications/Heresay.app/Contents/MacOS/heresay-mcp")
    }

    func open() throws -> ReviewFolder { try ReviewFolder.open(pdf, options: options) }

    /// Changes the live PDF's bytes (a "rebuild").
    func rebuildPDF(_ marker: String = "rebuilt") throws {
        var data = try Data(contentsOf: pdf)
        data.append(Data("\n%\(marker)\n".utf8))
        try data.write(to: pdf)
    }

    func json(_ url: URL) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }
}

func mode(_ url: URL) -> Int {
    var st = stat()
    lstat(url.path, &st)
    return Int(st.st_mode & 0o777)
}

func expectError(_ code: ReviewError.Code, _ body: () throws -> Void, sourceLocation: SourceLocation = #_sourceLocation) {
    do {
        try body()
        Issue.record("expected \(code.rawValue)", sourceLocation: sourceLocation)
    } catch let e as ReviewError {
        #expect(e.code == code, "\(e.bridgeMessage)", sourceLocation: sourceLocation)
        #expect(e.bridgeMessage.hasPrefix(code.rawValue + ": "), sourceLocation: sourceLocation)
    } catch {
        Issue.record("unexpected \(error)", sourceLocation: sourceLocation)
    }
}

@Suite struct ReviewFolderOpenTests {
    @Test func createsTheFolderBesideThePDF() throws {
        let s = try Sandbox()
        let rf = try s.open()
        #expect(rf.folderURL.path == s.folder.path)
        #expect(!rf.isFallback && rf.round == 1)
        #expect(ProtocolID.matches(rf.reviewID, ProtocolID.review))
        #expect(mode(s.folder) == 0o700)
        let copy = s.folder.appendingPathComponent("history/round-1/document.pdf")
        #expect(try SafeFile.sha256(copy) == SafeFile.sha256(s.pdf))
        #expect(rf.roundPDFSha256 == (try SafeFile.sha256(copy)))
        let notes = try ProtocolValidation.notes(Data(contentsOf: s.folder.appendingPathComponent("notes.json")))
        #expect(notes.review.pdf == "../riverbend.pdf" && notes.send == nil && notes.notes.isEmpty && notes.nextNumber == 1)
        #expect(mode(s.folder.appendingPathComponent("notes.json")) == 0o600)
        #expect(try String(contentsOf: s.folder.appendingPathComponent(".gitignore"), encoding: .utf8) == "*\n")
        let instructions = try String(contentsOf: s.folder.appendingPathComponent("AGENT-INSTRUCTIONS.md"), encoding: .utf8)
        #expect(instructions == "Notes on riverbend.pdf: run '/Applications/Heresay.app/Contents/MacOS/heresay-mcp' check '\(s.folder.path)'")
        #expect(try rf.read(.text) == nil && rf.read(.agent) == nil)
    }

    @Test func opensTheSameFolderAgainAndFromTheFolder() throws {
        let s = try Sandbox()
        let first = try s.open()
        let again = try s.open()
        #expect(again.reviewID == first.reviewID)
        let viaFolder = try ReviewFolder.open(s.folder, options: s.options)
        #expect(viaFolder.reviewID == first.reviewID && viaFolder.pdfURL.path == s.pdf.path)
        #expect(ReviewFolder.locate(pdf: s.pdf, paths: s.paths)?.folder.path == s.folder.path)
    }

    @Test func opensTheFixtureReview() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        #expect(rf.reviewID == "h-7rvb2k4q" && rf.round == 1)
        #expect(try rf.incomingSha256() == nil)
        #expect(try rf.currentPDFData() == Data(contentsOf: s.pdf))
        #expect(try rf.incomingPDFData() == nil)
    }

    @Test func fixtureNotesAndTextPassTheStrictChecks() throws {
        _ = try ProtocolValidation.notes(Fixture.data("notes.json"))
        _ = try ProtocolValidation.text(Fixture.data("text.json"))
    }

    @Test func usesTheFallbackFolderWhenThePDFsFolderIsReadOnly() throws {
        let s = try Sandbox()
        chmod(s.root.appendingPathComponent("docs").path, 0o555)
        let rf = try s.open()
        #expect(rf.isFallback)
        #expect(rf.folderURL.path.hasPrefix(s.paths.reviews.path + "/riverbend-"))
        #expect(rf.folderURL.lastPathComponent.hasSuffix(".heresay") && rf.folderURL.lastPathComponent.count == "riverbend-12345678.heresay".count)
        let notes = try s.json(rf.folderURL.appendingPathComponent("notes.json"))
        #expect((notes["review"] as? [String: Any])?["pdf"] as? String == s.pdf.path)
        // Found again, and the folder resolves to the PDF.
        #expect(try s.open().folderURL == rf.folderURL)
        #expect(try ReviewFolder.pdf(forFolder: rf.folderURL, paths: s.paths).path == s.pdf.path)
    }

    @Test func refusesMissingFilesAndHistoryCopies() throws {
        let s = try Sandbox(withReview: true)
        expectError(.notFound) { _ = try ReviewFolder.open(s.root.appendingPathComponent("docs/nope.pdf"), options: s.options) }
        expectError(.notFound) {
            _ = try ReviewFolder.open(s.folder.appendingPathComponent("history/round-1/document.pdf"), options: s.options)
        }
    }

    @Test func aNewerFormatOpensReadOnly() throws {
        let s = try Sandbox(withReview: true)
        var notes = try s.json(s.folder.appendingPathComponent("notes.json"))
        notes["format"] = 2
        try JSONSerialization.data(withJSONObject: notes).write(to: s.folder.appendingPathComponent("notes.json"))
        let rf = try s.open()
        #expect(rf.isReadOnly)
        expectError(.readOnly) { try rf.write(.notes, json: "{}") }
    }

    @Test func syncServiceComesFromThePath() {
        let home = NSHomeDirectory()
        #expect(ReviewFolder.syncService(for: URL(fileURLWithPath: home + "/Library/Mobile Documents/com~apple~CloudDocs/a.pdf")) == "iCloud Drive")
        #expect(ReviewFolder.syncService(for: URL(fileURLWithPath: home + "/Library/CloudStorage/Dropbox/a.pdf")) == "Dropbox")
        #expect(ReviewFolder.syncService(for: URL(fileURLWithPath: home + "/Library/CloudStorage/GoogleDrive-x/a.pdf")) == "Google Drive")
        #expect(ReviewFolder.syncService(for: URL(fileURLWithPath: home + "/Library/CloudStorage/OneDrive-x/a.pdf")) == "OneDrive")
        #expect(ReviewFolder.syncService(for: URL(fileURLWithPath: "/tmp/a.pdf")) == nil)
    }
}

@Suite struct ReviewFolderWriteTests {
    func fixtureNotes(_ s: Sandbox) throws -> [String: Any] { try s.json(Fixture.folder.appendingPathComponent("notes.json")) }
    func string(_ obj: [String: Any]) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: obj), as: UTF8.self) }

    @Test func writesValidNotesAndText() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        var notes = try fixtureNotes(s)
        notes["nextNumber"] = 9
        try rf.write(.notes, json: try string(notes))
        #expect(try s.json(s.folder.appendingPathComponent("notes.json"))["nextNumber"] as? Int == 9)
        try rf.write(.text, json: try String(contentsOf: Fixture.folder.appendingPathComponent("text.json"), encoding: .utf8))
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: s.folder.path).filter { $0.contains(".tmp-") }
        #expect(leftovers.isEmpty)
    }

    @Test func refusesBadNotes() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let good = try fixtureNotes(s)
        expectError(.invalid) { try rf.write(.notes, json: "{not json") }
        expectError(.invalid) { try rf.write(.agent, json: "{}") }
        var unknown = good
        unknown["extra"] = true
        expectError(.invalid) { try rf.write(.notes, json: try string(unknown)) }
        var nested = good
        var list = nested["notes"] as! [[String: Any]]
        list[0]["surprise"] = 1
        nested["notes"] = list
        expectError(.invalid) { try rf.write(.notes, json: try string(nested)) }
        var missing = good
        missing.removeValue(forKey: "send")
        expectError(.invalid) { try rf.write(.notes, json: try string(missing)) }
        var badID = good
        list = badID["notes"] as! [[String: Any]]
        list[0]["id"] = "n-UPPER123"
        badID["notes"] = list
        expectError(.invalid) { try rf.write(.notes, json: try string(badID)) }
        var control = good
        list = control["notes"] as! [[String: Any]]
        var t = list[0]["transcript"] as! [String: Any]
        t["text"] = "bell \u{7}"
        list[0]["transcript"] = t
        control["notes"] = list
        expectError(.invalid) { try rf.write(.notes, json: try string(control)) }
        var round = good
        round["round"] = ["n": 2, "pdfSha256": rf.roundPDFSha256]
        expectError(.round) { try rf.write(.notes, json: try string(round)) }
        var review = good
        review["review"] = ["id": "h-00000000", "pdf": "../riverbend.pdf"]
        expectError(.invalid) { try rf.write(.notes, json: try string(review)) }
        var hash = good
        hash["round"] = ["n": 1, "pdfSha256": String(repeating: "0", count: 64)]
        expectError(.hash) { try rf.write(.notes, json: try string(hash)) }
        expectError(.tooLarge) { try rf.write(.notes, json: String(repeating: " ", count: ProtocolLimits.jsonBytes + 1)) }
    }

    @Test func refusesTextForAnotherPDF() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        var text = try s.json(Fixture.folder.appendingPathComponent("text.json"))
        text["pdfSha256"] = String(repeating: "a", count: 64)
        expectError(.hash) { try rf.write(.text, json: String(decoding: try JSONSerialization.data(withJSONObject: text), as: UTF8.self)) }
    }

    @Test func writesCrops() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let png = try Data(contentsOf: Fixture.folder.appendingPathComponent("crops/n-d4te1c2m.png"))
        try rf.writeCrop(noteID: "n-abcdefgh", pngBase64: png.base64EncodedString())
        #expect(try Data(contentsOf: s.folder.appendingPathComponent("crops/n-abcdefgh.png")) == png)
        expectError(.invalid) { try rf.writeCrop(noteID: "../evil", pngBase64: png.base64EncodedString()) }
        expectError(.invalid) { try rf.writeCrop(noteID: "n-abcdefgh", pngBase64: Data("GIF89a".utf8).base64EncodedString()) }
        expectError(.invalid) { try rf.writeCrop(noteID: "n-abcdefgh", pngBase64: "%%%") }
        expectError(.tooLarge) { try rf.writeCrop(noteID: "n-abcdefgh", pngBase64: String(repeating: "A", count: 3 * 1024 * 1024 + 4)) }
    }

    @Test func readsRefuseSymlinksAndOversizedFiles() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let secret = s.root.appendingPathComponent("secret.txt")
        try "private".write(to: secret, atomically: true, encoding: .utf8)
        try FileManager.default.removeItem(at: s.folder.appendingPathComponent("agent.json"))
        try FileManager.default.createSymbolicLink(at: s.folder.appendingPathComponent("agent.json"), withDestinationURL: secret)
        expectError(.io) { _ = try rf.read(.agent) }
        try FileManager.default.removeItem(at: s.folder.appendingPathComponent("agent.json"))
        try Data(count: ProtocolLimits.jsonBytes + 1).write(to: s.folder.appendingPathComponent("agent.json"))
        expectError(.tooLarge) { _ = try rf.read(.agent) }
    }

    @Test func atomicWriteReplacesASymlinkInsteadOfFollowingIt() throws {
        let s = try Sandbox()
        let target = s.root.appendingPathComponent("target.txt")
        try "keep".write(to: target, atomically: true, encoding: .utf8)
        let link = s.root.appendingPathComponent("link.json")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
        try SafeFile.write(Data("{}".utf8), to: link)
        #expect(try String(contentsOf: target, encoding: .utf8) == "keep")
        #expect(SafeFile.kind(link) == .file)
        #expect(mode(link) == 0o600)
    }

    @Test func audioIDsAreChecked() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        #expect(try rf.audioURL(id: "n-d4te1c2m-2").lastPathComponent == "n-d4te1c2m-2.m4a")
        #expect(try rf.audioURL(id: "u-r3ply58a", ext: "caf").lastPathComponent == "u-r3ply58a.caf")
        expectError(.invalid) { _ = try rf.audioURL(id: "../../x") }
        expectError(.invalid) { _ = try rf.audioURL(id: "n-d4te1c2m-1", ext: "sh") }
        #expect(try rf.audioData(id: "n-d4te1c2m-1")?.data.isEmpty == false)
        #expect(try rf.audioData(id: "n-d4te1c2m-1")?.contentType == "audio/mp4")
        #expect(try rf.audioData(id: "n-d4te1c2m-9") == nil)
        try Data().write(to: s.folder.appendingPathComponent("audio/n-d4te1c2m-3.caf"))
        #expect(rf.leftoverRecordings() == ["n-d4te1c2m-3"])
    }

    /// 2.0: a browser saves its recording as .webm when it can't record AAC (PROTOCOL.md §1). /audio/<id> serves it,
    /// and the .m4a wins when both exist.
    @Test func browserRecordingsAreServed() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        #expect(try rf.audioURL(id: "n-d4te1c2m-2", ext: "webm").lastPathComponent == "n-d4te1c2m-2.webm")
        let webm = Data([0x1A, 0x45, 0xDF, 0xA3, 1, 2, 3])
        try webm.write(to: s.folder.appendingPathComponent("audio/n-d4te1c2m-2.webm"))
        let served = try rf.audioData(id: "n-d4te1c2m-2")
        #expect(served?.data == webm && served?.contentType == "audio/webm")
        #expect(rf.savedAudioExtension(id: "n-d4te1c2m-2") == "webm")
        #expect(rf.savedAudioExtension(id: "n-d4te1c2m-1") == "m4a")
        #expect(rf.savedAudioExtension(id: "n-d4te1c2m-9") == nil)
        #expect(rf.savedAudioExtension(id: "../x") == nil)
        try Data("m4a".utf8).write(to: s.folder.appendingPathComponent("audio/n-d4te1c2m-2.m4a"))
        #expect(try rf.audioData(id: "n-d4te1c2m-2")?.contentType == "audio/mp4")
        #expect(rf.leftoverRecordings().isEmpty)
    }

    /// Opening a review the browser app worked on: the Mac writes its own AGENT-INSTRUCTIONS.md again, and removes the
    /// browser's check.json (nothing on the Mac keeps it up to date). A read-only open changes neither.
    @Test func openingABrowserReviewTidiesItsFiles() throws {
        let s = try Sandbox(withReview: true)
        let instructions = s.folder.appendingPathComponent("AGENT-INSTRUCTIONS.md")
        let check = s.folder.appendingPathComponent("check.json")
        try Data("Before you finish, check your work: open the review in the Heresay tab…".utf8).write(to: instructions)
        try Data(#"{"format": 1, "ok": true, "lines": []}"#.utf8).write(to: check)
        _ = try s.open()
        #expect(try String(contentsOf: instructions, encoding: .utf8).hasPrefix("Notes on riverbend.pdf: run "))
        #expect(SafeFile.kind(check) == .missing)

        // A folder named check.json is not the browser's file: it stays.
        try FileManager.default.createDirectory(at: check, withIntermediateDirectories: false)
        _ = try s.open()
        #expect(SafeFile.kind(check) == .folder)
    }

    /// agent.json follows PROTOCOL.md §13.4 on the Mac too: a UTF-8 BOM is dropped, and a file in another encoding is
    /// refused with the sentence that says how to fix it.
    @Test func agentFileEncoding() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let agent = s.folder.appendingPathComponent("agent.json")
        let json = #"{"format": 1, "round": 1, "changes": [], "messages": []}"#
        try (Data([0xEF, 0xBB, 0xBF]) + Data(json.utf8)).write(to: agent)
        #expect(try rf.read(.agent) == json)
        var utf16 = Data([0xFF, 0xFE])
        utf16.append(json.data(using: .utf16LittleEndian)!)
        try utf16.write(to: agent)
        do {
            _ = try rf.read(.agent)
            Issue.record("a UTF-16 agent.json was read")
        } catch let e as ReviewError {
            #expect(e.code == .invalid)
            #expect(e.bridgeMessage.contains(AgentDocument.NotUTF8.message))
        }
        try Data([0x7B, 0x22, 0x91, 0x22, 0x7D]).write(to: agent) // Windows-1252 curly quote
        expectError(.invalid) { _ = try rf.read(.agent) }
    }
}

@Suite struct ReviewFolderRoundTests {
    /// Round 2's notes.json and text.json, as the UI would build them after a rebuild.
    func nextRound(_ s: Sandbox, _ rf: ReviewFolder) throws -> (notes: String, text: String, sha: String) {
        let sha = try SafeFile.sha256(s.pdf)
        var notes = try s.json(Fixture.folder.appendingPathComponent("notes.json"))
        notes["round"] = ["n": rf.round + 1, "pdfSha256": sha]
        notes["send"] = ["seq": 3, "next": "answer"]
        notes["decisions"] = [String: Any]()
        var text = try s.json(Fixture.folder.appendingPathComponent("text.json"))
        text["pdfSha256"] = sha
        func str(_ o: [String: Any]) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self) }
        return (try str(notes), try str(text), sha)
    }

    @Test func startsRoundTwo() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let oldSha = rf.roundPDFSha256
        try s.rebuildPDF()
        #expect(try rf.incomingSha256() != nil)
        #expect(try rf.incomingPDFData() == Data(contentsOf: s.pdf))
        let (notes, text, sha) = try nextRound(s, rf)
        try rf.startRound(notes: notes, text: text)
        #expect(rf.round == 2 && rf.roundPDFSha256 == sha)
        let h1 = s.folder.appendingPathComponent("history/round-1")
        for name in ["notes.json", "agent.json", "text.json", "crops", "document.pdf"] {
            #expect(SafeFile.kind(h1.appendingPathComponent(name)) != .missing, "history/round-1/\(name)")
        }
        #expect(try SafeFile.sha256(h1.appendingPathComponent("document.pdf")) == oldSha)
        #expect(try SafeFile.sha256(s.folder.appendingPathComponent("history/round-2/document.pdf")) == sha)
        #expect(SafeFile.kind(s.folder.appendingPathComponent("agent.json")) == .missing)
        #expect(SafeFile.kind(s.folder.appendingPathComponent("crops")) == .missing)
        #expect(SafeFile.kind(s.folder.appendingPathComponent(".next")) == .missing)
        #expect((try s.json(s.folder.appendingPathComponent("notes.json"))["round"] as? [String: Any])?["n"] as? Int == 2)
        #expect(try rf.incomingSha256() == nil)
        #expect(try rf.currentPDFData() == Data(contentsOf: s.pdf))
        #expect(SafeFile.kind(s.folder.appendingPathComponent("AGENT-INSTRUCTIONS.md")) == .file)
    }

    @Test func refusesWhenThePDFMovedOnOrTheRoundIsWrong() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try s.rebuildPDF("v2")
        let (notes, text, _) = try nextRound(s, rf)
        try s.rebuildPDF("v3") // the agent rebuilt again before the user started the round
        expectError(.pdfChanged) { try rf.startRound(notes: notes, text: text) }
        #expect(rf.round == 1)
        #expect(SafeFile.kind(s.folder.appendingPathComponent(".next")) == .missing)
        #expect(SafeFile.kind(s.folder.appendingPathComponent("agent.json")) == .file)
        expectError(.round) { try rf.startRound(notes: try String(contentsOf: s.folder.appendingPathComponent("notes.json"), encoding: .utf8), text: text) }
    }

    @Test func finishesAnInterruptedRoundStart() throws {
        for crashAfter in ["staged", "pdf moved", "old files moved", "notes moved"] {
            let s = try Sandbox(withReview: true)
            let rf = try s.open()
            try s.rebuildPDF()
            let (notes, text, sha) = try nextRound(s, rf)
            // Stage by hand, as startRound would, then stop at `crashAfter`.
            let next = s.folder.appendingPathComponent(".next")
            try SafeFile.makeFolder(next)
            try SafeFile.copy(s.pdf, to: next.appendingPathComponent("document.pdf"))
            try SafeFile.write(Data(notes.utf8), to: next.appendingPathComponent("notes.json"))
            try SafeFile.write(Data(text.utf8), to: next.appendingPathComponent("text.json"))
            try SafeFile.write(Data(#"{"from":1,"to":2}"#.utf8), to: next.appendingPathComponent("round.json"))
            let h1 = s.folder.appendingPathComponent("history/round-1"), h2 = s.folder.appendingPathComponent("history/round-2")
            if crashAfter != "staged" {
                try SafeFile.makeFolders(h2)
                try SafeFile.move(next.appendingPathComponent("document.pdf"), to: h2.appendingPathComponent("document.pdf"))
            }
            if crashAfter == "old files moved" || crashAfter == "notes moved" {
                for n in ["agent.json", "crops", "text.json", "notes.json"] {
                    try SafeFile.move(s.folder.appendingPathComponent(n), to: h1.appendingPathComponent(n))
                }
            }
            if crashAfter == "notes moved" {
                try SafeFile.move(next.appendingPathComponent("text.json"), to: s.folder.appendingPathComponent("text.json"))
                try SafeFile.move(next.appendingPathComponent("notes.json"), to: s.folder.appendingPathComponent("notes.json"))
            }
            let reopened = try s.open()
            #expect(reopened.round == 2 && reopened.roundPDFSha256 == sha, "\(crashAfter)")
            #expect(SafeFile.kind(next) == .missing, "\(crashAfter)")
            #expect(SafeFile.kind(h1.appendingPathComponent("notes.json")) == .file, "\(crashAfter)")
            #expect(SafeFile.kind(h1.appendingPathComponent("agent.json")) == .file, "\(crashAfter)")
            #expect(try SafeFile.sha256(h2.appendingPathComponent("document.pdf")) == sha, "\(crashAfter)")
        }
    }

    @Test func dropsAnIncompleteStaging() throws {
        let s = try Sandbox(withReview: true)
        let next = s.folder.appendingPathComponent(".next")
        try SafeFile.makeFolder(next)
        try SafeFile.write(Data("{}".utf8), to: next.appendingPathComponent("notes.json"))
        let rf = try s.open()
        #expect(rf.round == 1)
        #expect(SafeFile.kind(next) == .missing)
        #expect(SafeFile.kind(s.folder.appendingPathComponent("agent.json")) == .file)
    }

    @Test func roundStartWaitsForTheAgentLock() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try s.rebuildPDF()
        let (notes, text, _) = try nextRound(s, rf)
        var held: FileLock? = try FileLock(s.folder.appendingPathComponent(".agent.lock"))
        let started = Date()
        let done = DispatchSemaphore(value: 0)
        let box = ErrorBox()
        DispatchQueue.global().async {
            do { try rf.startRound(notes: notes, text: text) } catch { box.error = error }
            done.signal()
        }
        #expect(done.wait(timeout: .now() + 0.3) == .timedOut)
        #expect(rf.round == 1)
        #expect(held != nil)
        held = nil
        #expect(done.wait(timeout: .now() + 5) == .success)
        #expect(box.error == nil && rf.round == 2)
        #expect(Date().timeIntervalSince(started) >= 0.3)
    }
}

final class ErrorBox: @unchecked Sendable { var error: Error? }

@Suite struct ReviewPollerTests {
    @Test func reportsAgentChangesAndASettledNewPDF() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        let poller = ReviewPoller(folder: rf)
        #expect(poller.poll().isEmpty)
        try Data(#"{"format":1,"round":1}"#.utf8).write(to: s.folder.appendingPathComponent("agent.json"))
        #expect(poller.poll() == [.agentChanged])
        #expect(poller.poll().isEmpty)
        try s.rebuildPDF()
        #expect(poller.poll().isEmpty) // changed: wait for it to settle
        let sha = try SafeFile.sha256(s.pdf)
        #expect(poller.poll() == [.pdfChanged(sha256: sha)])
        #expect(poller.poll().isEmpty)
        // Put back the original bytes: same hash as the round's copy, so nothing to report.
        try FileManager.default.removeItem(at: s.pdf)
        try FileManager.default.copyItem(at: s.folder.appendingPathComponent("history/round-1/document.pdf"), to: s.pdf)
        _ = poller.poll()
        #expect(poller.poll().isEmpty)
    }

    @Test func restoresADeletedFolderFromItsBackup() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try rf.backup()
        let backup = s.paths.backup(reviewID: "h-7rvb2k4q", folder: s.folder)!
        #expect(SafeFile.kind(backup.appendingPathComponent("notes.json")) == .file)
        #expect(SafeFile.kind(backup.appendingPathComponent("audio/n-d4te1c2m-1.m4a")) == .file)
        #expect(SafeFile.kind(backup.appendingPathComponent("history/round-1/document.pdf")) == .file)
        #expect(SafeFile.kind(backup.appendingPathComponent("crops")) == .missing)
        let poller = ReviewPoller(folder: rf)
        try FileManager.default.removeItem(at: s.folder)
        #expect(poller.poll() == [.folderRestored])
        #expect(try Data(contentsOf: s.folder.appendingPathComponent("notes.json")) == Data(contentsOf: Fixture.folder.appendingPathComponent("notes.json")))
        #expect(SafeFile.kind(s.folder.appendingPathComponent("audio/n-d4te1c2m-1.m4a")) == .file)
        #expect(poller.poll().isEmpty)
    }

    @Test func waitsWhileThePDFsFolderIsGone() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try rf.backup()
        let poller = ReviewPoller(folder: rf)
        let docs = s.root.appendingPathComponent("docs")
        let moved = s.root.appendingPathComponent("docs-away")
        try FileManager.default.moveItem(at: docs, to: moved)
        #expect(poller.poll().isEmpty)
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: false)
        try FileManager.default.copyItem(at: moved.appendingPathComponent("riverbend.pdf"), to: s.pdf)
        #expect(poller.poll() == [.folderRestored])
    }

    @Test func backupMirrorsTopFilesAndKeepsHistory() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try rf.backup()
        let backup = s.paths.backup(reviewID: "h-7rvb2k4q", folder: s.folder)!
        try FileManager.default.removeItem(at: s.folder.appendingPathComponent("agent.json"))
        try rf.backup()
        #expect(SafeFile.kind(backup.appendingPathComponent("agent.json")) == .missing)
        // A folder with no notes.json is never mirrored, so the backup survives a half-deleted folder.
        try FileManager.default.removeItem(at: s.folder.appendingPathComponent("notes.json"))
        try rf.backup()
        #expect(SafeFile.kind(backup.appendingPathComponent("notes.json")) == .file)
        #expect(rf.restoreFromBackup())
        #expect(SafeFile.kind(s.folder.appendingPathComponent("notes.json")) == .file)
    }

    @Test func reopeningAfterTheFolderWasDeletedRestoresIt() throws {
        let s = try Sandbox(withReview: true)
        let rf = try s.open()
        try rf.backup()
        try FileManager.default.removeItem(at: s.folder)
        let again = try s.open()
        #expect(again.reviewID == "h-7rvb2k4q")
    }
}
