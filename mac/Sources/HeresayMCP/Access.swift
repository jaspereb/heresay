// The access rule (PROTOCOL.md §10, ARCHITECTURE §9): `document` is a PDF or its `.heresay` folder; the server works
// only on a folder with an app-made notes.json whose review.pdf is that PDF; it reads notes.json, text.json and
// crops/*.png, never audio, hashes the live PDF (never parses it), writes only agent.json, and refuses a folder with
// any symlink in it.
import Foundation
import HeresayCore

/// A tool error the agent can act on: a code from PROTOCOL.md §10 and a sentence saying what to do.
struct ToolError: Error, Equatable {
    var code: String
    var message: String
    var extra: JSONObject = JSONObject()

    init(_ code: String, _ message: String, _ extra: JSONObject = JSONObject()) {
        self.code = code; self.message = message; self.extra = extra
    }

    var json: JSON {
        var o = JSONObject()
        o["error"] = JSON(code)
        o["message"] = JSON(message)
        for (k, v) in extra { o[k] = v }
        return .object(o)
    }
}

/// A review the server may work on.
struct Review {
    let folder: URL
    let pdf: URL
    let notes: NotesFile

    var pdfName: String { pdf.lastPathComponent }
    var agentURL: URL { folder.appendingPathComponent("agent.json") }
    var lockURL: URL { folder.appendingPathComponent(".agent.lock") }

    /// text.json, which must belong to this round's PDF.
    func text() throws -> TextFile {
        let stale = ToolError("TEXT_OUT_OF_DATE",
                              "Heresay hasn't saved the text of this version of the PDF yet. Ask the user to open the PDF in Heresay, then try again.")
        guard let data = try? SafeFile.read(folder.appendingPathComponent("text.json"), maxBytes: ProtocolLimits.textJsonBytes),
              let text = try? JSONDecoder().decode(TextFile.self, from: data) else { throw stale }
        guard text.pdfSha256 == notes.round.pdfSha256 else { throw stale }
        return text
    }

    /// agent.json, or nil when there is none. A file that isn't UTF-8 JSON is an error the agent must fix.
    func agent() throws -> AgentDocument? {
        try agentBytes().map(Self.parseAgent)
    }

    /// agent.json's exact bytes, or nil when there is none.
    func agentBytes() throws -> Data? {
        do {
            return try SafeFile.read(agentURL, maxBytes: ProtocolLimits.jsonBytes)
        } catch FileIOError.tooLarge {
            throw Self.tooLarge
        } catch {
            throw ToolError("NOT_A_REVIEW", "agent.json is not a regular file. Remove it and call start again.")
        }
    }

    static let tooLarge = ToolError("AGENT_FILE_BROKEN", "agent.json is larger than 5 MB. Remove what you don't need from it.")

    /// Reads agent.json's bytes (PROTOCOL.md §5, §13.4): UTF-8, with or without a byte order mark, and JSON.
    static func parseAgent(_ data: Data) throws -> AgentDocument {
        guard data.count <= ProtocolLimits.jsonBytes else { throw tooLarge }
        do {
            return try AgentDocument(data: data)
        } catch is AgentDocument.NotUTF8 {
            throw ToolError("AGENT_FILE_BROKEN", AgentDocument.NotUTF8.message)
        } catch let e as JSONParseError {
            throw ToolError("AGENT_FILE_BROKEN",
                            "agent.json has a mistake at line \(e.line), column \(e.column): \(e.message). Fix it (or delete the file if you have nothing in it to keep), then try again.")
        }
    }

    /// Whether the live PDF has been rebuilt since this round started: `unchanged` while its bytes still hash to
    /// `round.pdfSha256` (the copy in history/), `rebuilt` once they differ, `missing` while it isn't there (a build
    /// may have removed it for a moment). The PDF is only hashed, never parsed.
    enum PDFState: String { case unchanged, rebuilt, missing }

    var pdfState: PDFState {
        guard SafeFile.kind(pdf) == .file, let sha = try? SafeFile.sha256(pdf) else { return .missing }
        return sha == notes.round.pdfSha256 ? .unchanged : .rebuilt
    }

    /// The current snapshot: notes.json plus agent.json, if agent.json is for this round.
    func snapshot() throws -> ReviewSnapshot { ReviewSnapshot(notes: notes, agent: try agent()) }

    /// Writes agent.json atomically. The caller holds the lock.
    func save(_ doc: AgentDocument) throws {
        do {
            try SafeFile.write(doc.data, to: agentURL)
        } catch {
            throw ToolError("WRITE_FAILED", "Couldn't save agent.json: \(error). Check the folder can be written, then try again.")
        }
    }

    /// Holds the lock the app also takes while it starts a round, re-reads notes.json under it, and runs `body`.
    func locked<T>(_ body: (Review) throws -> T) throws -> T {
        let held: FileLock
        do {
            held = try FileLock(lockURL, timeout: 15)
        } catch {
            throw ToolError("BUSY", "Heresay is busy with this review (starting a new round). Try again in a few seconds.")
        }
        return try withExtendedLifetime(held) {
            let fresh = try Access.load(folder: folder, pdf: pdf)
            return try body(fresh)
        }
    }
}

enum Access {
    static let notAReview = "No Heresay review found for this path. Pass the path of the PDF the user reviewed in Heresay (or its .heresay folder). If the user hasn't opened it in Heresay yet, ask them to open it, leave notes and press Send to agent."

    /// Finds the review for `document` and checks the access rule.
    static func open(_ document: String, paths: HeresayPaths = .standard, cwd: String = FileManager.default.currentDirectoryPath) throws -> Review {
        var path = document.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { throw ToolError("NOT_A_REVIEW", "document is empty. Pass the PDF's path.") }
        if path.count > 2 && ((path.hasPrefix("\"") && path.hasSuffix("\"")) || (path.hasPrefix("'") && path.hasSuffix("'"))) {
            path = String(path.dropFirst().dropLast())
        }
        if path.hasPrefix("file://"), let u = URL(string: path), u.isFileURL { path = u.path }
        path = (path as NSString).expandingTildeInPath
        if !path.hasPrefix("/") { path = (cwd as NSString).appendingPathComponent(path) }
        while path.count > 1 && path.hasSuffix("/") { path.removeLast() }
        let given = URL(fileURLWithPath: path).standardizedFileURL

        switch SafeFile.kind(given) {
        case .symlink where SafeFile.realPath(given.path).map({ SafeFile.kind(URL(fileURLWithPath: $0)) == .folder }) == true:
            throw ToolError("NOT_A_REVIEW", "\(given.lastPathComponent) is a symlink. Pass the real path of the PDF instead.")
        default: break
        }
        // The real path of the thing named, or of its folder when the PDF is missing (an agent's build may have
        // deleted it for a moment).
        let real: URL
        if let r = SafeFile.realPath(given.path) {
            real = URL(fileURLWithPath: r)
        } else if let parent = SafeFile.realPath(given.deletingLastPathComponent().path), given.pathExtension.lowercased() == "pdf" {
            real = URL(fileURLWithPath: parent).appendingPathComponent(given.lastPathComponent)
        } else {
            throw ToolError("NOT_A_REVIEW", "\(given.path) doesn't exist. " + notAReview)
        }

        if SafeFile.kind(real) == .folder {
            guard real.pathExtension == "heresay" else { throw ToolError("NOT_A_REVIEW", notAReview) }
            let notes = try readNotes(real)
            guard let pdf = try? ReviewFolder.resolvePDFReference(notes.review.pdf, folder: real, paths: paths) else {
                throw ToolError("NOT_A_REVIEW", "notes.json doesn't name a PDF. " + notAReview)
            }
            let pdfReal = realOrParentReal(pdf)
            guard folderFor(pdf: pdfReal, paths: paths)?.path == real.path else {
                throw ToolError("NOT_A_REVIEW", "This notes folder doesn't belong to \(pdf.lastPathComponent). " + notAReview)
            }
            try checkNoSymlinks(real)
            return Review(folder: real, pdf: pdfReal, notes: notes)
        }
        guard let folder = folderFor(pdf: real, paths: paths) else { throw ToolError("NOT_A_REVIEW", notAReview) }
        if SafeFile.kind(folder) == .symlink {
            throw ToolError("NOT_A_REVIEW", "\(folder.lastPathComponent) is a symlink, so Heresay won't use it.")
        }
        let notes = try readNotes(folder)
        guard let named = try? ReviewFolder.resolvePDFReference(notes.review.pdf, folder: folder, paths: paths),
              realOrParentReal(named).path == real.path else {
            throw ToolError("NOT_A_REVIEW", "The notes folder next to this PDF belongs to another PDF. " + notAReview)
        }
        try checkNoSymlinks(folder)
        return Review(folder: folder, pdf: real, notes: notes)
    }

    /// Re-reads a review's notes.json (after taking the lock).
    static func load(folder: URL, pdf: URL) throws -> Review {
        try checkNoSymlinks(folder)
        return Review(folder: folder, pdf: pdf, notes: try readNotes(folder))
    }

    /// The `.heresay` folder for a PDF: beside it, else the fallback in Application Support. nil if neither exists.
    static func folderFor(pdf: URL, paths: HeresayPaths) -> URL? {
        let beside = ReviewFolder.besideFolder(for: pdf)
        switch SafeFile.kind(beside) {
        case .folder: return beside
        case .symlink: return beside
        default: break
        }
        let fallback = paths.fallbackFolder(forPDF: pdf)
        return SafeFile.kind(fallback) == .folder ? fallback : nil
    }

    static func realOrParentReal(_ url: URL) -> URL {
        if let r = SafeFile.realPath(url.path) { return URL(fileURLWithPath: r) }
        if let p = SafeFile.realPath(url.deletingLastPathComponent().path) {
            return URL(fileURLWithPath: p).appendingPathComponent(url.lastPathComponent)
        }
        return url.standardizedFileURL
    }

    static func readNotes(_ folder: URL) throws -> NotesFile {
        let data: Data?
        do {
            data = try SafeFile.read(folder.appendingPathComponent("notes.json"), maxBytes: ProtocolLimits.jsonBytes)
        } catch {
            throw ToolError("NOT_A_REVIEW", "notes.json can't be read (\(error)). " + notAReview)
        }
        guard let data, let parsed = try? JSONParser.parse(data), let obj = parsed.value.object else {
            throw ToolError("NOT_A_REVIEW", notAReview)
        }
        guard obj["app"]?.string?.hasPrefix("Heresay ") == true else { throw ToolError("NOT_A_REVIEW", notAReview) }
        if let f = obj["format"]?.int, f > ProtocolFormat.current {
            throw ToolError("FORMAT_TOO_NEW", "These notes were made by a newer Heresay. Ask the user to update Heresay; this helper reads format \(ProtocolFormat.current).")
        }
        guard obj["format"]?.int == ProtocolFormat.current, let notes = try? JSONDecoder().decode(NotesFile.self, from: data) else {
            throw ToolError("NOT_A_REVIEW", "notes.json can't be read. Ask the user to open the PDF in Heresay again.")
        }
        // Note ids build paths (crops/<id>.png), so a note with any other id refuses the whole file. Heresay never
        // writes one.
        guard notes.notes.allSatisfy({ ProtocolID.matches($0.id, ProtocolID.note) }) else {
            throw ToolError("NOT_A_REVIEW", "notes.json has a note with a bad id, so Heresay won't use it. Ask the user to open the PDF in Heresay again.")
        }
        return notes
    }

    /// The most entries `checkNoSymlinks` looks at. A bigger folder is refused rather than half checked.
    static let maxEntries = 20_000

    /// Refuses a folder with a symlink anywhere in it, or with more than `limit` entries.
    static func checkNoSymlinks(_ folder: URL, limit: Int = maxEntries) throws {
        var stack = [folder]
        var seen = 0
        while let dir = stack.popLast() {
            for name in (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [] {
                seen += 1
                if seen > limit {
                    throw ToolError("NOT_A_REVIEW", "The notes folder holds more than \(limit) files, so Heresay won't check or use it. Ask the user to tidy it up.")
                }
                let u = dir.appendingPathComponent(name)
                switch SafeFile.kind(u) {
                case .symlink:
                    let rel = String(u.path.dropFirst(folder.path.count + 1))
                    throw ToolError("NOT_A_REVIEW", "The notes folder has a symlink (\(rel)), so Heresay won't use it. Ask the user to remove it.")
                case .folder:
                    stack.append(u)
                default:
                    continue
                }
            }
        }
    }
}
