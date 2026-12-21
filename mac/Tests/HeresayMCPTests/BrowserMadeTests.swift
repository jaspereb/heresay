// A review made by the browser app opens on the Mac (ARCH-2 §7.3): protocol/fixtures/browser-made.heresay (made by
// web/test/fsa-shim/make-fixture.mjs) opens with ReviewFolder, every file validates, `check` passes, and its audio is
// served, .m4a or .webm. Until that fixture exists, a copy of riverbend.heresay dressed as a browser review stands in.
import Foundation
import Testing
@testable import HeresayCore
@testable import HeresayMCP

/// A temporary copy of the browser-made review (or the stand-in), with its PDF beside it.
final class BrowserMadeCopy: @unchecked Sendable {
    static let fixture = Repo.fixtures.appendingPathComponent("browser-made.heresay", isDirectory: true)
    static var fixtureExists: Bool { SafeFile.kind(fixture) == .folder }

    let root: URL
    let pdf: URL
    let folder: URL
    let paths: HeresayPaths

    init() throws {
        let fm = FileManager.default
        root = URL(fileURLWithPath: SafeFile.realPath(NSTemporaryDirectory())!)
            .appendingPathComponent("heresay-browser-made-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: root.appendingPathComponent("docs"), withIntermediateDirectories: true)
        paths = HeresayPaths(appSupport: root.appendingPathComponent("AppSupport"))
        let source = Self.fixtureExists ? Self.fixture : Repo.fixtures.appendingPathComponent("riverbend.heresay")
        let notes = try JSONSerialization.jsonObject(with: Data(contentsOf: source.appendingPathComponent("notes.json"))) as! [String: Any]
        let pdfPath = (notes["review"] as! [String: Any])["pdf"] as! String   // "../<name>.pdf"
        let sourcePDF = source.appendingPathComponent(pdfPath).standardizedFileURL
        pdf = root.appendingPathComponent("docs").appendingPathComponent(sourcePDF.lastPathComponent)
        folder = ReviewFolder.besideFolder(for: pdf)
        try fm.copyItem(at: sourcePDF, to: pdf)
        try fm.copyItem(at: source, to: folder)
        if !Self.fixtureExists { try dressAsBrowserReview() }
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    /// What the browser app adds that a Mac review lacks: its own instructions fill, a check.json, and a take saved
    /// as Opus in WebM (the first bytes of a WebM file; serving doesn't decode it).
    private func dressAsBrowserReview() throws {
        let vectors = try JSONSerialization.jsonObject(with: Data(contentsOf: Repo.root.appendingPathComponent(
            "protocol/vectors/instructions.json"))) as! [String: Any]
        let paragraphs = vectors["checkParagraph"] as! [String: String]
        let template = try String(contentsOf: Repo.root.appendingPathComponent("protocol/AGENT-INSTRUCTIONS.md"), encoding: .utf8)
        try Data(template.replacingOccurrences(of: paragraphs["mac"]!, with: paragraphs["browser"]!).utf8)
            .write(to: folder.appendingPathComponent("AGENT-INSTRUCTIONS.md"))
        try Data(#"{"format": 1, "app": "Heresay 2.0.0", "ok": true, "lines": []}"#.utf8)
            .write(to: folder.appendingPathComponent(ReviewFolder.checkFile))
        try Data([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01]).write(to: folder.appendingPathComponent("audio/n-v0lc8nt5-1.webm"))
        let url = folder.appendingPathComponent("notes.json")
        var o = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
        o["app"] = "Heresay 2.0.0"
        o["notes"] = (o["notes"] as! [[String: Any]]).map { n in
            var n = n
            if n["id"] as? String == "n-v0lc8nt5" { n["audio"] = ["id": "n-v0lc8nt5-1", "durationMs": 3180, "silent": false] }
            return n
        }
        try JSONSerialization.data(withJSONObject: o, options: [.prettyPrinted, .sortedKeys]).write(to: url)
    }

    var options: ReviewFolder.Options {
        ReviewFolder.Options(paths: paths, instructionsTemplate: "Notes on {{pdfName}}: run '{{helperPath}}' check '{{folderPath}}'",
                             helperPath: "/Applications/Heresay.app/Contents/MacOS/heresay-mcp")
    }

    /// Every recording the notes name (takes and spoken replies), with the file the browser saved.
    func recordings() throws -> [(id: String, file: String)] {
        let notes = try JSONDecoder().decode(NotesFile.self, from: Data(contentsOf: folder.appendingPathComponent("notes.json")))
        var ids = notes.notes.compactMap { $0.audio?.id }
        ids += notes.notes.flatMap { $0.replies.compactMap(\.audio) }
        let files = try FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent("audio").path)
        return ids.map { id in (id, files.first { ($0 as NSString).deletingPathExtension == id } ?? "") }
    }
}

@Suite(.serialized) struct BrowserMadeTests {
    @Test func everyFileValidates() throws {
        let c = try BrowserMadeCopy()
        let notesData = try Data(contentsOf: c.folder.appendingPathComponent("notes.json"))
        let notes = try JSONDecoder().decode(NotesFile.self, from: notesData)
        let round = notes.round
        try ReviewFolder.validate(.notes, notesData, round: round.n, reviewID: notes.review.id, sha: round.pdfSha256)
        let text = c.folder.appendingPathComponent("text.json")
        if SafeFile.kind(text) == .file {
            try ReviewFolder.validate(.text, Data(contentsOf: text), round: round.n, reviewID: notes.review.id, sha: round.pdfSha256)
        }
        let agent = c.folder.appendingPathComponent("agent.json")
        if SafeFile.kind(agent) == .file { _ = try Review.parseAgent(Data(contentsOf: agent)) }
        #expect(try SafeFile.sha256(c.folder.appendingPathComponent("history/round-\(round.n)/document.pdf")) == round.pdfSha256)
        // A .gitignore of "*" can't be committed inside the repo's fixture, so it is checked only when present.
        let ignore = c.folder.appendingPathComponent(".gitignore")
        if SafeFile.kind(ignore) == .file { #expect(try Data(contentsOf: ignore) == Data("*\n".utf8)) }
    }

    @Test func opensOnTheMac() throws {
        let c = try BrowserMadeCopy()
        let rf = try ReviewFolder.open(c.pdf, options: c.options)
        #expect(!rf.isReadOnly)
        #expect(rf.folderURL.standardizedFileURL == c.folder.standardizedFileURL)
        let instructions = try String(contentsOf: c.folder.appendingPathComponent("AGENT-INSTRUCTIONS.md"), encoding: .utf8)
        #expect(instructions.hasPrefix("Notes on \(c.pdf.lastPathComponent): run '/Applications/Heresay.app/"))
        #expect(SafeFile.kind(c.folder.appendingPathComponent(ReviewFolder.checkFile)) == .missing)
        #expect(try rf.read(.notes) != nil)
    }

    @Test func checkPasses() throws {
        let c = try BrowserMadeCopy()
        let outcome = Check.run(c.folder.path, paths: c.paths, cwd: c.root.path)
        #expect(outcome.code == 0, "\(outcome.lines.joined(separator: "\n"))")
    }

    @Test func itsAudioIsServed() throws {
        let c = try BrowserMadeCopy()
        let rf = try ReviewFolder.open(c.pdf, options: c.options)
        let recordings = try c.recordings()
        #expect(!recordings.isEmpty)
        // Every recording in audio/, from any round (the ids are random), and both kinds.
        let files = try FileManager.default.contentsOfDirectory(atPath: c.folder.appendingPathComponent("audio").path)
            .filter { $0.hasSuffix(".m4a") || $0.hasSuffix(".webm") }
        #expect(files.contains { $0.hasSuffix(".webm") } && files.contains { $0.hasSuffix(".m4a") })
        let all = recordings + files.map { (id: ($0 as NSString).deletingPathExtension, file: $0) }
        for r in all {
            let served = try #require(try rf.audioData(id: r.id), "\(r.id) has no recording")
            #expect(served.contentType == (r.file.hasSuffix(".webm") ? "audio/webm" : "audio/mp4"), "\(r.file)")
            #expect(served.data == (try Data(contentsOf: c.folder.appendingPathComponent("audio/\(r.file)"))))
        }
    }
}
