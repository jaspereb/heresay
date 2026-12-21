// A review folder, `<name>.heresay/`, beside its PDF (PROTOCOL.md §1–2, §7; ARCHITECTURE §4 "Files", "Polling", "Backup").
//
// The app (W5) opens one `ReviewFolder` per window and does all file work through it:
//   - `ReviewFolder.open(url, options:)` finds or creates the folder, finishes a round start left in `.next/`,
//     and restores a deleted folder from its backup.
//   - `read(_:)`, `write(_:json:)`, `writeCrop(noteID:pngBase64:)` and `startRound(notes:text:)` back the bridge's
//     `file.read`, `file.write`, `file.writeCrop` and `round.start`. Every error is a `ReviewError` whose
//     `bridgeMessage` is the bridge's `"E_CODE: text"` string.
//   - `currentPDFURL`, `incomingPDFData()` and `audioURL(id:)` back the scheme's `/doc/…` and `/audio/…` routes.
//   - `ReviewPoller` (ReviewPoller.swift) runs the 1 s poll; `backup()` mirrors the folder to Application Support.
//
// It is safe to call from any thread: state is behind a lock, and file writes are atomic.
import Foundation

// MARK: - Paths outside the review folder

/// Where Heresay keeps things in `~/Library/Application Support/Heresay`.
public struct HeresayPaths: Equatable, Sendable {
    public var appSupport: URL

    public init(appSupport: URL) { self.appSupport = appSupport }

    /// `~/Library/Application Support/Heresay`.
    public static var standard: HeresayPaths {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return HeresayPaths(appSupport: base.appendingPathComponent("Heresay", isDirectory: true))
    }

    /// Review folders for PDFs whose own folder can't be written.
    public var reviews: URL { appSupport.appendingPathComponent("Reviews", isDirectory: true) }
    /// One mirror per review folder.
    public var backups: URL { appSupport.appendingPathComponent("Backups", isDirectory: true) }
    /// The first-run sample.
    public var sample: URL { appSupport.appendingPathComponent("Sample", isDirectory: true) }

    /// `Reviews/<stem>-<first 8 hex of SHA-256 of the PDF's real path>.heresay` (PROTOCOL.md §1).
    public func fallbackFolder(forPDF pdf: URL) -> URL {
        let real = SafeFile.realPath(pdf.path) ?? pdf.path
        let hash = SafeFile.sha256(Data(real.utf8)).prefix(8)
        return reviews.appendingPathComponent("\(ReviewFolder.stem(of: pdf))-\(hash).heresay", isDirectory: true)
    }

    /// The backup of one review folder: `Backups/<review id>-<first 8 hex of SHA-256 of the folder's path>`, so two
    /// copies of one review never share a backup. nil unless `reviewID` is a review id: it comes from a file anyone
    /// can write, and must never become a path.
    public func backup(reviewID: String, folder: URL) -> URL? {
        guard ProtocolID.matches(reviewID, ProtocolID.review) else { return nil }
        return backups.appendingPathComponent("\(reviewID)-\(Self.folderKey(folder))", isDirectory: true)
    }

    static func folderKey(_ folder: URL) -> String { String(SafeFile.sha256(Data(folder.path.utf8)).prefix(8)) }

    /// True when `folder` is inside `reviews` (a fallback folder).
    public func isInReviews(_ folder: URL) -> Bool {
        let base = SafeFile.realPath(reviews.path) ?? reviews.path
        return folder.path.hasPrefix(base + "/") || folder.path.hasPrefix(reviews.path + "/")
    }
}

// MARK: - Errors

/// A file error the bridge can show. `bridgeMessage` is `"E_CODE: text"` (PROTOCOL.md §12).
public struct ReviewError: Error, Equatable, Sendable, CustomStringConvertible {
    public enum Code: String, Sendable {
        case invalid = "E_INVALID"          // bad JSON, unknown keys, bad ids, wrong format
        case round = "E_ROUND"              // notes.json names another round
        case hash = "E_HASH"                // text.json or notes.json names another PDF hash
        case tooLarge = "E_TOO_LARGE"       // over a size limit
        case io = "E_IO"                    // the disk said no
        case pdfChanged = "E_PDF_CHANGED"   // the live PDF moved on during round.start
        case notFound = "E_NOT_FOUND"       // the PDF or folder isn't there
        case readOnly = "E_READ_ONLY"       // notes.json is from a newer Heresay (format > 1)
        case busy = "E_BUSY"                // an agent holds the lock for too long
    }
    public var code: Code
    public var message: String
    public init(_ code: Code, _ message: String) { self.code = code; self.message = message }
    public var bridgeMessage: String { "\(code.rawValue): \(message)" }
    public var description: String { bridgeMessage }

    static func from(_ error: Error) -> ReviewError {
        if let e = error as? ReviewError { return e }
        if let e = error as? ValidationError { return ReviewError(.invalid, e.message) }
        if let e = error as? FileIOError {
            switch e {
            case .tooLarge: return ReviewError(.tooLarge, e.description)
            case .notRegular: return ReviewError(.io, e.description)
            case .posix(let op, _, let code) where op == "lock" && code == EWOULDBLOCK:
                return ReviewError(.busy, "an agent is still writing; try again")
            case .posix: return ReviewError(.io, e.description)
            }
        }
        return ReviewError(.io, String(describing: error))
    }
}

/// The three JSON files at the top of a review folder.
public enum ReviewFile: String, CaseIterable, Sendable {
    case notes, agent, text

    /// `notes.json`, `agent.json`, `text.json`.
    public var fileName: String { rawValue + ".json" }
    /// 5 MB, or 20 MB for text.json (PROTOCOL.md §2).
    public var maxBytes: Int { self == .text ? ProtocolLimits.textJsonBytes : ProtocolLimits.jsonBytes }
}

// MARK: - The folder

public final class ReviewFolder: @unchecked Sendable {
    /// What a folder needs from the app.
    public struct Options: Sendable {
        public var paths: HeresayPaths
        /// notes.json `app`: "Heresay <version>".
        public var appName: String
        /// protocol/AGENT-INSTRUCTIONS.md from the app bundle (`Resources/AGENT-INSTRUCTIONS.md`). nil: don't write it.
        public var instructionsTemplate: String?
        /// `<app>/Contents/MacOS/heresay-mcp`, written into AGENT-INSTRUCTIONS.md.
        public var helperPath: String

        public init(paths: HeresayPaths = .standard, appName: String = "Heresay \(HeresayVersion.string)",
                    instructionsTemplate: String?, helperPath: String) {
            self.paths = paths; self.appName = appName; self.instructionsTemplate = instructionsTemplate
            self.helperPath = helperPath
        }
    }

    /// PDFs above this are refused (ARCHITECTURE §9).
    public static let maxPDFBytes = 500 * 1024 * 1024
    /// Above this, the UI warns that the PDF may be slow.
    public static let largePDFBytes = 100 * 1024 * 1024
    /// Recordings: a 5-minute AAC take is about 2.4 MB; this leaves room.
    public static let maxAudioBytes = 64 * 1024 * 1024
    /// `file.writeCrop`'s base64 limit (PROTOCOL.md §12).
    public static let maxCropBase64 = 3 * 1024 * 1024

    /// The live PDF (its real path). It may be missing for a moment while an agent rebuilds it.
    public let pdfURL: URL
    /// The `.heresay` folder (real path).
    public let folderURL: URL
    /// True when the folder is in Application Support because the PDF's own folder can't be written.
    public let isFallback: Bool
    public let options: Options

    private let lock = NSLock()
    /// Held across every check-then-write of notes.json, text.json and crops, and across a whole round start, so a
    /// save can never land after the swap (shared by every `ReviewFolder` of one folder).
    private let writeLock: NSLock
    private var _reviewID: String
    private var _round: Int
    private var _roundSha: String
    private var _readOnly: Bool
    private var liveHashCache: (FileStamp, String)?

    /// The PDF's file name, such as "Riverbend grant application.pdf".
    public var pdfName: String { pdfURL.lastPathComponent }
    /// notes.json `review.id`.
    public var reviewID: String { lock.withLock { _reviewID } }
    /// notes.json `round.n`.
    public var round: Int { lock.withLock { _round } }
    /// SHA-256 of `history/round-N/document.pdf`, the PDF the window shows.
    public var roundPDFSha256: String { lock.withLock { _roundSha } }
    /// True when notes.json has a newer format: the window shows it, and every write is refused.
    public var isReadOnly: Bool { lock.withLock { _readOnly } }
    /// `history/round-N/document.pdf`: what `/doc/current.pdf` serves.
    public var currentPDFURL: URL { historyFolder(round).appendingPathComponent("document.pdf") }
    /// `~/Library/Application Support/Heresay/Backups/<review id>-<folder key>/` (nil only for a bad review id, which
    /// `open` already refuses).
    public var backupURL: URL? { options.paths.backup(reviewID: reviewID, folder: folderURL) }
    /// Set when `open` found notes.json broken and put back the backup's copy: the broken file's new name, such as
    /// `notes.broken-20261218-101500.json`.
    public private(set) var restoredBrokenNotes: String?
    /// The cloud service that syncs the PDF's folder ("iCloud Drive", "Dropbox", "Google Drive", "OneDrive"), or nil.
    public var syncService: String? { Self.syncService(for: pdfURL) }

    private init(pdf: URL, folder: URL, fallback: Bool, options: Options, notes: NotesFile, readOnly: Bool) {
        self.pdfURL = pdf; self.folderURL = folder; self.isFallback = fallback; self.options = options
        writeLock = Self.writeLock(for: folder)
        _reviewID = notes.review.id; _round = notes.round.n; _roundSha = notes.round.pdfSha256; _readOnly = readOnly
    }

    private static let writeLocks = NSLock()
    nonisolated(unsafe) private static var writeLockByFolder: [String: NSLock] = [:]

    private static func writeLock(for folder: URL) -> NSLock {
        writeLocks.withLock {
            if let l = writeLockByFolder[folder.path] { return l }
            let l = NSLock()
            writeLockByFolder[folder.path] = l
            return l
        }
    }

    // MARK: Opening

    /// Opens the review of a PDF, or of a `.heresay` folder (which opens its PDF).
    ///
    /// Finds `<name>.heresay` beside the PDF, else the fallback folder in Application Support, else creates one
    /// (beside the PDF when that folder can be written, otherwise the fallback). A new folder gets
    /// `history/round-1/document.pdf`, a notes.json with no notes, `.gitignore` and `AGENT-INSTRUCTIONS.md`.
    /// A `.next/` left by an interrupted round start is finished. A deleted folder (or a missing notes.json) is
    /// restored from its backup when there is one.
    /// Throws `E_NOT_FOUND` (no such PDF), `E_TOO_LARGE` (over 500 MB), `E_INVALID` (a broken notes.json), `E_IO`.
    public static func open(_ url: URL, options: Options) throws -> ReviewFolder {
        do {
            let (pdf, existing) = try resolve(url, paths: options.paths)
            if let (folder, fallback) = existing {
                return try openExisting(pdf: pdf, folder: folder, fallback: fallback, options: options)
            }
            return try create(pdf: pdf, options: options)
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// Finds the review folder of a PDF without creating anything: beside it, else the fallback. nil if neither exists.
    public static func locate(pdf: URL, paths: HeresayPaths = .standard) -> (folder: URL, fallback: Bool)? {
        let beside = besideFolder(for: pdf)
        if SafeFile.kind(beside) == .folder { return (beside, false) }
        let fb = paths.fallbackFolder(forPDF: pdf)
        if SafeFile.kind(fb) == .folder { return (fb, true) }
        return nil
    }

    /// The PDF a `.heresay` folder belongs to, from its notes.json `review.pdf`.
    public static func pdf(forFolder folder: URL, paths: HeresayPaths) throws -> URL {
        guard let data = try SafeFile.read(folder.appendingPathComponent("notes.json"), maxBytes: ProtocolLimits.jsonBytes),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let review = obj["review"] as? [String: Any], let pdf = review["pdf"] as? String else {
            throw ReviewError(.notFound, "\(folder.lastPathComponent) has no notes.json that names its PDF")
        }
        return try resolvePDFReference(pdf, folder: folder, paths: paths)
    }

    /// `"../<name>.pdf"` relative to the folder, or, only for a fallback folder in `paths.reviews`, the PDF's absolute
    /// path. Nothing else is accepted: notes.json may come from anyone, and the PDF it names is read, hashed and, on
    /// "Use as new version", replaced.
    public static func resolvePDFReference(_ ref: String, folder: URL, paths: HeresayPaths) throws -> URL {
        let bad = ReviewError(.invalid, "review.pdf must be \"../<name>.pdf\", or the PDF's absolute path for a folder in Heresay's Reviews folder")
        guard ref.lowercased().hasSuffix(".pdf") else { throw bad }
        if ref.hasPrefix("/") {
            guard paths.isInReviews(folder) else { throw bad }
            // Not standardised: that would turn /private/var/… into /var/…, which is no longer the real path.
            return URL(fileURLWithPath: ref)
        }
        let name = String(ref.dropFirst(3))
        guard ref.hasPrefix("../"), !name.isEmpty, !name.contains("/") else { throw bad }
        return folder.deletingLastPathComponent().appendingPathComponent(name)
    }

    /// What `review.pdf` says for `pdf` in `folder`: `"../<name>"` beside it, its absolute path in a fallback folder.
    static func pdfReference(_ pdf: URL, fallback: Bool) -> String { fallback ? pdf.path : "../\(pdf.lastPathComponent)" }

    /// The PDF's name without `.pdf` (any case).
    public static func stem(of pdf: URL) -> String {
        let name = pdf.lastPathComponent
        return name.lowercased().hasSuffix(".pdf") ? String(name.dropLast(4)) : name
    }

    /// `<folder of the PDF>/<stem>.heresay`.
    public static func besideFolder(for pdf: URL) -> URL {
        pdf.deletingLastPathComponent().appendingPathComponent(stem(of: pdf) + ".heresay", isDirectory: true)
    }

    /// The cloud service that syncs `url`'s folder, judged from its path, or nil.
    public static func syncService(for url: URL) -> String? {
        let p = url.path
        let home = NSHomeDirectory()
        if p.contains("/Library/Mobile Documents/") { return "iCloud Drive" }
        if p.contains("/Library/CloudStorage/Dropbox") || p.hasPrefix(home + "/Dropbox/") { return "Dropbox" }
        if p.contains("/Library/CloudStorage/GoogleDrive") || p.hasPrefix(home + "/Google Drive/") { return "Google Drive" }
        if p.contains("/Library/CloudStorage/OneDrive") || p.hasPrefix(home + "/OneDrive") { return "OneDrive" }
        if p.hasPrefix(home + "/Desktop/") || p.hasPrefix(home + "/Documents/") {
            // iCloud "Desktop & Documents Folders".
            if let v = try? url.deletingLastPathComponent().resourceValues(forKeys: [.isUbiquitousItemKey]),
               v.isUbiquitousItem == true { return "iCloud Drive" }
        }
        return nil
    }

    // MARK: Reading and writing (the bridge's file.* commands)

    /// `file.read`: the file's text, or nil when it doesn't exist. Throws `E_TOO_LARGE` or `E_IO`. agent.json follows
    /// PROTOCOL.md §13.4: a UTF-8 byte order mark is dropped, and a file that isn't UTF-8 is `E_INVALID` with the
    /// sentence `heresay-mcp check` prints, so the UI's error says how to fix it.
    public func read(_ file: ReviewFile) throws -> String? {
        do {
            guard let data = try SafeFile.read(url(file), maxBytes: file.maxBytes) else { return nil }
            if file == .agent {
                guard let body = AgentDocument.utf8Body(data) else { throw ReviewError(.invalid, AgentDocument.NotUTF8.message) }
                return String(decoding: body, as: UTF8.self)
            }
            return String(decoding: data, as: UTF8.self)
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// `file.write` for `notes` or `text` (never `agent`): checks, then writes atomically.
    ///
    /// The JSON must parse, have `format: 1`, no unknown or missing keys, and valid ids and limits (`E_INVALID`,
    /// `E_TOO_LARGE`). For notes, `round.n` must be the current round (`E_ROUND`), `review.id` unchanged
    /// (`E_INVALID`) and `round.pdfSha256` the current copy's hash (`E_HASH`). For text, `pdfSha256` must be the
    /// current copy's hash (`E_HASH`).
    public func write(_ file: ReviewFile, json: String) throws {
        writeLock.lock()
        defer { writeLock.unlock() }
        do {
            try checkWritable()
            let data = Data(json.utf8)
            try Self.validate(file, data, round: round, reviewID: reviewID, sha: roundPDFSha256)
            try SafeFile.write(data, to: url(file))
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// `file.writeCrop`: saves `crops/<note id>.png`. The id must match its pattern, the base64 must be at most 3 MB
    /// and decode to a PNG of at most 2 MB (`E_INVALID`, `E_TOO_LARGE`).
    public func writeCrop(noteID: String, pngBase64: String) throws {
        writeLock.lock()
        defer { writeLock.unlock() }
        do {
            try checkWritable()
            guard ProtocolID.matches(noteID, ProtocolID.note) else { throw ReviewError(.invalid, "bad note id") }
            guard pngBase64.utf8.count <= Self.maxCropBase64 else { throw ReviewError(.tooLarge, "the crop is too large") }
            guard let png = Data(base64Encoded: pngBase64) else { throw ReviewError(.invalid, "the crop is not base64") }
            guard png.count <= ProtocolLimits.cropBytes else { throw ReviewError(.tooLarge, "the crop is over 2 MB") }
            guard png.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) else {
                throw ReviewError(.invalid, "the crop is not a PNG")
            }
            let crops = folderURL.appendingPathComponent("crops", isDirectory: true)
            try SafeFile.makeFolder(crops)
            try SafeFile.write(png, to: crops.appendingPathComponent("\(noteID).png"))
        } catch {
            throw ReviewError.from(error)
        }
    }

    // MARK: Rounds (the bridge's round.start)

    /// `round.start`: files the current round into `history/round-N/` and starts round N+1 (PROTOCOL.md §7).
    ///
    /// `notes` and `text` are the new round's files, built by the UI. Checks them as `write` does, with
    /// `round.n` = N+1 and both hashes equal to the live PDF's. Then, holding the agent lock: stages the files and a
    /// copy of the live PDF in `.next/`, re-checks the copy's hash (`E_PDF_CHANGED` if the PDF moved on), moves
    /// notes.json, agent.json, text.json and crops/ into `history/round-N/`, moves the staged files in, and rewrites
    /// AGENT-INSTRUCTIONS.md and `.gitignore`. An interrupted start is finished the next time the folder opens.
    /// The caller refuses while recording (`E_RECORDING` is the app's) and backs up afterwards.
    public func startRound(notes notesJSON: String, text textJSON: String) throws {
        writeLock.lock()
        defer { writeLock.unlock() }
        do {
            try checkWritable()
            let from = round
            let notesData = Data(notesJSON.utf8), textData = Data(textJSON.utf8)
            let (notes, text) = try Self.validateRoundStart(notes: notesData, text: textData, from: from, reviewID: reviewID)

            let held = try FileLock(folderURL.appendingPathComponent(".agent.lock"))
            defer { withExtendedLifetime(held) {} }
            let next = folderURL.appendingPathComponent(".next", isDirectory: true)
            SafeFile.remove(next)
            try SafeFile.makeFolder(next)
            do {
                let staged = next.appendingPathComponent("document.pdf")
                try SafeFile.copy(pdfURL, to: staged)
                guard try SafeFile.sha256(staged) == text.pdfSha256 else {
                    throw ReviewError(.pdfChanged, "the PDF changed again; try once it has finished building")
                }
                try SafeFile.write(notesData, to: next.appendingPathComponent("notes.json"))
                try SafeFile.write(textData, to: next.appendingPathComponent("text.json"))
                // Written last: its presence means "staging is complete, finish the swap".
                try SafeFile.write(Data(#"{"from":\#(from),"to":\#(from + 1)}"#.utf8), to: next.appendingPathComponent("round.json"))
            } catch {
                SafeFile.remove(next)
                throw error
            }
            try Self.finishRoundStart(folder: folderURL)
            lock.withLock {
                _round = notes.round.n
                _roundSha = notes.round.pdfSha256
            }
            try writeFolderFiles()
        } catch {
            throw ReviewError.from(error)
        }
    }

    // MARK: PDFs and audio (the scheme's routes)

    /// The live PDF's SHA-256, or nil while it is missing. Cached by (size, mtime, inode).
    public func liveSha256() throws -> String? {
        guard let stamp = SafeFile.stamp(pdfURL) else { return nil }
        if let (s, h) = lock.withLock({ liveHashCache }), s == stamp { return h }
        let h = try SafeFile.sha256(pdfURL)
        lock.withLock { liveHashCache = (stamp, h) }
        return h
    }

    /// The live PDF's hash when it differs from the round's copy (a new version is waiting), else nil.
    public func incomingSha256() throws -> String? {
        guard let h = try liveSha256(), h != roundPDFSha256 else { return nil }
        return h
    }

    /// `/doc/current.pdf`: the round's copy. Throws `E_NOT_FOUND`, `E_TOO_LARGE` or `E_IO`.
    public func currentPDFData() throws -> Data {
        do {
            guard let d = try SafeFile.read(currentPDFURL, maxBytes: Self.maxPDFBytes) else {
                throw ReviewError(.notFound, "this round's copy of the PDF is missing")
            }
            return d
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// `/doc/incoming.pdf`: the live PDF, only while its hash differs from the round's copy; else nil.
    public func incomingPDFData() throws -> Data? {
        do {
            guard try incomingSha256() != nil else { return nil }
            return try SafeFile.read(pdfURL, maxBytes: Self.maxPDFBytes)
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// `audio/<id>.<ext>` for a note take (`n-xxxxxxxx-<take>`) or a spoken reply (`u-xxxxxxxx`).
    /// `ext` is "m4a", "webm" (a browser's recording, PROTOCOL.md §1) or "caf" (the recorder's working file). Makes
    /// `audio/` if needed. Throws `E_INVALID`.
    public func audioURL(id: String, ext: String = "m4a") throws -> URL {
        guard Self.isAudioID(id), ["m4a", "webm", "caf"].contains(ext) else { throw ReviewError(.invalid, "bad audio id") }
        let audio = folderURL.appendingPathComponent("audio", isDirectory: true)
        do { try SafeFile.makeFolder(audio) } catch { throw ReviewError.from(error) }
        return audio.appendingPathComponent("\(id).\(ext)")
    }

    /// The kinds of recording a review can hold, in the order readers look for them (PROTOCOL.md §1): AAC in MP4 (the
    /// Mac, and browsers that can), else Opus in WebM (browsers that can't record AAC).
    public static let audioKinds: [(ext: String, contentType: String)] = [("m4a", "audio/mp4"), ("webm", "audio/webm")]

    /// `/audio/<id>`: the recording's bytes and content type, `.m4a` first, else `.webm`; nil if there is neither.
    /// Throws `E_INVALID`, `E_TOO_LARGE`, `E_IO`.
    public func audioData(id: String) throws -> (data: Data, contentType: String)? {
        guard Self.isAudioID(id) else { throw ReviewError(.invalid, "bad audio id") }
        do {
            for kind in Self.audioKinds {
                if let data = try SafeFile.read(folderURL.appendingPathComponent("audio/\(id).\(kind.ext)"), maxBytes: Self.maxAudioBytes) {
                    return (data, kind.contentType)
                }
            }
            return nil
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// The extension of the recording saved for `id` ("m4a" or "webm"), or nil when there is none yet.
    public func savedAudioExtension(id: String) -> String? {
        guard Self.isAudioID(id) else { return nil }
        return Self.audioKinds.map(\.ext).first { SafeFile.kind(folderURL.appendingPathComponent("audio/\(id).\($0)")) == .file }
    }

    /// Leftover recorder files (`audio/*.caf`) to convert at open (crash recovery). Returns their audio ids.
    public func leftoverRecordings() -> [String] {
        let audio = folderURL.appendingPathComponent("audio", isDirectory: true)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: audio.path)) ?? []
        return names.filter { $0.hasSuffix(".caf") }.map { String($0.dropLast(4)) }.filter(Self.isAudioID).sorted()
    }

    /// "Use as new version": copies `newPDF` over the reviewed PDF's path. The old version is already in `history/`.
    /// The poller then reports `pdfChanged`.
    public func replacePDF(with newPDF: URL) throws {
        do {
            guard let size = SafeFile.stamp(newPDF)?.size else { throw ReviewError(.notFound, "\(newPDF.lastPathComponent) is not a file") }
            guard size <= Self.maxPDFBytes else { throw ReviewError(.tooLarge, "the PDF is larger than 500 MB") }
            try SafeFile.copy(newPDF, to: pdfURL, mode: 0o644)
        } catch {
            throw ReviewError.from(error)
        }
    }

    static func isAudioID(_ id: String) -> Bool {
        ProtocolID.matches(id, ProtocolID.noteAudio) || ProtocolID.matches(id, ProtocolID.reply)
    }

    // MARK: The agent lock

    /// Runs `body` while holding the `flock` on `.agent.lock`, the same lock `heresay-mcp` holds while it changes
    /// agent.json. Waits up to `timeout` seconds (`E_BUSY`).
    public func withAgentLock<T>(timeout: TimeInterval = 10, _ body: () throws -> T) throws -> T {
        let held: FileLock
        do { held = try FileLock(folderURL.appendingPathComponent(".agent.lock"), timeout: timeout) } catch {
            throw ReviewError.from(error)
        }
        return try withExtendedLifetime(held) { try body() }
    }

    // MARK: - Internals

    func url(_ file: ReviewFile) -> URL { folderURL.appendingPathComponent(file.fileName) }

    func historyFolder(_ n: Int) -> URL {
        folderURL.appendingPathComponent("history", isDirectory: true).appendingPathComponent("round-\(n)", isDirectory: true)
    }

    private func checkWritable() throws {
        if isReadOnly { throw ReviewError(.readOnly, "these notes are from a newer Heresay; update Heresay to change them") }
    }

    /// `file.write`'s checks, before anything is written (protocol/vectors/validate.json; the browser app's twin is
    /// web/src/core/validate.ts). `round`, `reviewID` and `sha` are the folder's current round, review id and the
    /// round's PDF hash. Throws `E_TOO_LARGE`, `E_INVALID`, `E_ROUND` or `E_HASH`.
    public static func validate(_ file: ReviewFile, _ data: Data, round: Int, reviewID: String, sha: String) throws {
        do {
            guard data.count <= file.maxBytes else { throw ReviewError(.tooLarge, "\(file.fileName) is over the size limit") }
            switch file {
            case .agent:
                throw ReviewError(.invalid, "agent.json belongs to the agent")
            case .notes:
                let notes = try ProtocolValidation.notes(data)
                try checkNotes(notes, round: round, reviewID: reviewID, sha: sha)
            case .text:
                let text = try ProtocolValidation.text(data)
                guard text.pdfSha256 == sha else {
                    throw ReviewError(.hash, "text.json is for another version of the PDF")
                }
            }
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// `round.start`'s checks of the new round's files, before anything is staged (protocol/vectors/validate.json).
    /// `from` is the current round. Throws `E_TOO_LARGE`, `E_INVALID`, `E_ROUND` or `E_HASH`.
    public static func validateRoundStart(notes notesData: Data, text textData: Data, from: Int,
                                          reviewID: String) throws -> (NotesFile, TextFile) {
        do {
            guard notesData.count <= ProtocolLimits.jsonBytes, textData.count <= ProtocolLimits.textJsonBytes else {
                throw ReviewError(.tooLarge, "the new round's files are over the size limit")
            }
            let notes = try ProtocolValidation.notes(notesData)
            let text = try ProtocolValidation.text(textData)
            guard notes.round.n == from + 1 else { throw ReviewError(.round, "the new notes.json must be round \(from + 1)") }
            guard notes.round.pdfSha256 == text.pdfSha256 else {
                throw ReviewError(.hash, "notes.json and text.json name different PDFs")
            }
            try checkNotes(notes, round: from + 1, reviewID: reviewID, sha: text.pdfSha256)
            return (notes, text)
        } catch {
            throw ReviewError.from(error)
        }
    }

    private static func checkNotes(_ notes: NotesFile, round: Int, reviewID: String, sha: String) throws {
        guard notes.round.n == round else { throw ReviewError(.round, "notes.json is for round \(notes.round.n), not \(round)") }
        guard notes.review.id == reviewID else { throw ReviewError(.invalid, "notes.json has another review id") }
        guard notes.round.pdfSha256 == sha else { throw ReviewError(.hash, "notes.json names another version of the PDF") }
    }

    /// Resolves what the user opened to (real PDF path, existing folder if any).
    static func resolve(_ url: URL, paths: HeresayPaths) throws -> (URL, (URL, Bool)?) {
        guard let real = SafeFile.realPath(url.path) else { throw ReviewError(.notFound, "\(url.lastPathComponent) doesn't exist") }
        let target = URL(fileURLWithPath: real)
        switch SafeFile.kind(target) {
        case .folder:
            guard target.pathExtension == "heresay" else { throw ReviewError(.notFound, "\(target.lastPathComponent) is not a PDF") }
            let pdf = try pdf(forFolder: target, paths: paths)
            let fallback = paths.isInReviews(target)
            let realPDF = SafeFile.realPath(pdf.path).map { URL(fileURLWithPath: $0) } ?? pdf
            guard SafeFile.kind(realPDF) == .file else { throw ReviewError(.notFound, "\(pdf.lastPathComponent) doesn't exist") }
            return (realPDF, (target, fallback))
        case .file:
            guard !target.deletingLastPathComponent().pathComponents.contains(where: { $0.hasSuffix(".heresay") }) else {
                throw ReviewError(.notFound, "this is a copy kept in a notes folder; open the PDF itself")
            }
            guard let size = SafeFile.stamp(target)?.size else { throw ReviewError(.notFound, "\(target.lastPathComponent) is not a file") }
            guard size <= maxPDFBytes else { throw ReviewError(.tooLarge, "the PDF is larger than 500 MB") }
            if let found = locate(pdf: target, paths: paths) { return (target, (found.folder, found.fallback)) }
            return (target, nil)
        default:
            throw ReviewError(.notFound, "\(target.lastPathComponent) is not a file")
        }
    }

    private static func openExisting(pdf: URL, folder: URL, fallback: Bool, options: Options) throws -> ReviewFolder {
        let next = folder.appendingPathComponent(".next", isDirectory: true)
        if SafeFile.kind(folder.appendingPathComponent("notes.json")) == .missing, SafeFile.kind(next) == .missing {
            // An agent's build or a sync deleted notes.json: put back what the backup has.
            _ = restoreMissing(folder: folder, from: backupFor(folder: folder, paths: options.paths))
        }
        var brokenNotes: String?
        let (notes, format): (NotesFile, Int)
        do {
            (notes, format) = try readNotes(folder: folder)
        } catch let e as ReviewError where e.code == .invalid {
            // notes.json is damaged: keep it aside and put back the backup's copy, if there is one that reads.
            guard let aside = restoreBrokenNotes(folder: folder, paths: options.paths) else {
                throw ReviewError(.invalid, "notes.json is damaged and there is no backup of it")
            }
            brokenNotes = aside
            (notes, format) = try readNotes(folder: folder)
        }
        let readOnly = format > ProtocolFormat.current
        if !readOnly, SafeFile.kind(next) != .missing {
            // A round start that stopped half way.
            if SafeFile.kind(next.appendingPathComponent("round.json")) == .file {
                let held = try FileLock(folder.appendingPathComponent(".agent.lock"))
                try withExtendedLifetime(held) { try finishRoundStart(folder: folder) }
                return try openExisting(pdf: pdf, folder: folder, fallback: fallback, options: options)
            }
            SafeFile.remove(next) // staging never finished, so the old round is intact
        }
        if !readOnly {
            // The PDF and its folder were renamed together: point review.pdf at the PDF again, or agents are refused.
            let natural = fallback ? options.paths.fallbackFolder(forPDF: pdf) : besideFolder(for: pdf)
            let ref = pdfReference(pdf, fallback: fallback)
            if natural.path == folder.path, notes.review.pdf != ref {
                writeLock(for: folder).withLock { updatePDFReference(folder: folder, to: ref) }
            }
        }
        let rf = ReviewFolder(pdf: pdf, folder: folder, fallback: fallback, options: options, notes: notes, readOnly: readOnly)
        rf.restoredBrokenNotes = brokenNotes
        if !readOnly {
            // AGENT-INSTRUCTIONS.md gets the Mac's fill again (the browser app writes its own), and a check.json the
            // browser app left behind goes: nothing here keeps it up to date (PROTOCOL.md §11, §13.2).
            try rf.writeFolderFiles()
            let check = folder.appendingPathComponent(Self.checkFile)
            if SafeFile.kind(check) == .file { SafeFile.remove(check) }
        }
        return rf
    }

    /// Rewrites notes.json's `review.pdf`, changing nothing else. Leaves a file that doesn't pass the strict checks
    /// alone.
    private static func updatePDFReference(folder: URL, to ref: String) {
        let url = folder.appendingPathComponent("notes.json")
        guard let data = try? SafeFile.read(url, maxBytes: ProtocolLimits.jsonBytes),
              var notes = try? ProtocolValidation.notes(data) else { return }
        notes.review.pdf = ref
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let out = try? encoder.encode(notes), (try? ProtocolValidation.notes(out)) != nil else { return }
        try? SafeFile.write(out, to: url)
    }

    /// Moves a damaged notes.json aside as `notes.broken-<UTC time>.json` and copies the backup's notes.json in, when
    /// the backup has one that reads. Returns the damaged file's new name, or nil (then nothing was changed).
    private static func restoreBrokenNotes(folder: URL, paths: HeresayPaths) -> String? {
        guard let backup = backupFor(folder: folder, paths: paths) else { return nil }
        let saved = backup.appendingPathComponent("notes.json")
        guard let data = try? SafeFile.read(saved, maxBytes: ProtocolLimits.jsonBytes), (try? decodeNotes(data)) != nil else {
            return nil
        }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd-HHmmss"
        let aside = "notes.broken-\(f.string(from: Date())).json"
        do {
            try SafeFile.move(folder.appendingPathComponent("notes.json"), to: folder.appendingPathComponent(aside))
            try SafeFile.copy(saved, to: folder.appendingPathComponent("notes.json"))
        } catch {
            return nil
        }
        return aside
    }

    private static func create(pdf: URL, options: Options) throws -> ReviewFolder {
        var folder = besideFolder(for: pdf)
        var fallback = false
        // A backup of a folder that was deleted while Heresay was closed: restore it rather than start again.
        for candidate in [folder, options.paths.fallbackFolder(forPDF: pdf)] {
            if let backup = backupFor(folder: candidate, paths: options.paths) {
                try SafeFile.makeFolders(candidate.deletingLastPathComponent())
                if restoreMissing(folder: candidate, from: backup) {
                    return try openExisting(pdf: pdf, folder: candidate,
                                            fallback: candidate != folder, options: options)
                }
            }
        }
        if mkdir(folder.path, 0o700) != 0 {
            let code = errno
            guard [EACCES, EPERM, EROFS].contains(code) else { throw FileIOError.posix("mkdir", path: folder.lastPathComponent, code: code) }
            folder = options.paths.fallbackFolder(forPDF: pdf)
            fallback = true
            try SafeFile.makeFolders(options.paths.reviews)
            try SafeFile.makeFolder(folder)
        }
        do {
            let round1 = folder.appendingPathComponent("history/round-1", isDirectory: true)
            try SafeFile.makeFolders(round1)
            let copy = round1.appendingPathComponent("document.pdf")
            try SafeFile.copy(pdf, to: copy)
            let sha = try SafeFile.sha256(copy)
            let ref = pdfReference(pdf, fallback: fallback)
            let notes = NotesFile(app: options.appName, review: .init(id: newReviewID(), pdf: ref),
                                  round: .init(n: 1, pdfSha256: sha), send: nil, nextNumber: 1, notes: [])
            let rf = ReviewFolder(pdf: pdf, folder: folder, fallback: fallback, options: options, notes: notes, readOnly: false)
            try rf.writeFolderFiles()
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.withoutEscapingSlashes]
            try SafeFile.write(encoder.encode(notes), to: folder.appendingPathComponent("notes.json"))
            return rf
        } catch {
            // Don't leave a half-made folder behind.
            SafeFile.remove(folder)
            throw error
        }
    }

    /// notes.json, read leniently (unknown keys ignored), and its format. During an interrupted round start the
    /// staged copy stands in for a missing one.
    private static func readNotes(folder: URL) throws -> (file: NotesFile, format: Int) {
        var data = try SafeFile.read(folder.appendingPathComponent("notes.json"), maxBytes: ProtocolLimits.jsonBytes)
        if data == nil {
            data = try SafeFile.read(folder.appendingPathComponent(".next/notes.json"), maxBytes: ProtocolLimits.jsonBytes)
        }
        guard let data else { throw ReviewError(.notFound, "\(folder.lastPathComponent) has no notes.json") }
        return try decodeNotes(data)
    }

    /// Decodes notes.json leniently. Its review id must be a review id: it becomes the name of the backup folder.
    private static func decodeNotes(_ data: Data) throws -> (file: NotesFile, format: Int) {
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        let format = (obj?["format"] as? Int) ?? 0
        let notes: NotesFile
        do {
            notes = try JSONDecoder().decode(NotesFile.self, from: data)
        } catch {
            if format > ProtocolFormat.current {
                throw ReviewError(.readOnly, "these notes are from a newer Heresay; update Heresay to open them")
            }
            throw ReviewError(.invalid, "notes.json can't be read")
        }
        guard ProtocolID.matches(notes.review.id, ProtocolID.review) else {
            throw ReviewError(.invalid, "notes.json has a bad review id")
        }
        return (notes, format)
    }

    /// Writes `.gitignore` ("*") and AGENT-INSTRUCTIONS.md when they are missing or out of date.
    func writeFolderFiles() throws {
        let ignore = folderURL.appendingPathComponent(".gitignore")
        if (try? SafeFile.read(ignore, maxBytes: 1024)) != Data("*\n".utf8) {
            try SafeFile.write(Data("*\n".utf8), to: ignore, mode: 0o644)
        }
        if let template = options.instructionsTemplate {
            let text = AgentInstructions.fill(template, pdfName: pdfName, helperPath: options.helperPath,
                                              folderPath: folderURL.path)
            let file = folderURL.appendingPathComponent("AGENT-INSTRUCTIONS.md")
            if (try? SafeFile.read(file, maxBytes: 1 << 20)) != Data(text.utf8) {
                try SafeFile.write(Data(text.utf8), to: file, mode: 0o644)
            }
        }
    }

    /// The swap after staging (PROTOCOL.md §7). Every step checks what is already done, so it can run again after a
    /// crash. The caller holds the agent lock.
    static func finishRoundStart(folder: URL) throws {
        let next = folder.appendingPathComponent(".next", isDirectory: true)
        guard let marker = try SafeFile.read(next.appendingPathComponent("round.json"), maxBytes: 1024),
              let obj = try JSONSerialization.jsonObject(with: marker) as? [String: Any],
              let from = obj["from"] as? Int, let to = obj["to"] as? Int, to == from + 1, from >= 1 else {
            throw ReviewError(.io, ".next/round.json is broken")
        }
        let history = folder.appendingPathComponent("history", isDirectory: true)
        let old = history.appendingPathComponent("round-\(from)", isDirectory: true)
        let new = history.appendingPathComponent("round-\(to)", isDirectory: true)
        try SafeFile.makeFolders(old)
        try SafeFile.makeFolders(new)
        let stagedPDF = next.appendingPathComponent("document.pdf")
        if SafeFile.kind(stagedPDF) == .file { try SafeFile.move(stagedPDF, to: new.appendingPathComponent("document.pdf")) }
        let stagedNotes = next.appendingPathComponent("notes.json"), stagedText = next.appendingPathComponent("text.json")
        let notesStaged = SafeFile.kind(stagedNotes) == .file
        // The old round's files go to history; text.json and notes.json only while their new copies are still staged.
        // Once the new notes.json is in, a top-level agent.json belongs to the new round.
        let moves: [(String, Bool)] = [("agent.json", notesStaged), ("crops", notesStaged),
                                       ("text.json", SafeFile.kind(stagedText) == .file), ("notes.json", notesStaged)]
        for (name, go) in moves where go {
            let src = folder.appendingPathComponent(name), dst = old.appendingPathComponent(name)
            if SafeFile.kind(src) != .missing && SafeFile.kind(dst) == .missing { try SafeFile.move(src, to: dst) }
        }
        if SafeFile.kind(stagedText) == .file { try SafeFile.move(stagedText, to: folder.appendingPathComponent("text.json")) }
        // notes.json last: the moment it lands, the new round has begun.
        if notesStaged { try SafeFile.move(stagedNotes, to: folder.appendingPathComponent("notes.json")) }
        SafeFile.remove(next)
    }

    /// The browser app's report on agent.json (PROTOCOL.md §13.2). The Mac app never writes it.
    public static let checkFile = "check.json"

    static func newReviewID() -> String { "h-" + randomBase36(8) }

    /// Random `[0-9a-z]` characters, from the system's secure generator.
    public static func randomBase36(_ count: Int) -> String {
        let chars = Array("0123456789abcdefghijklmnopqrstuvwxyz")
        var g = SystemRandomNumberGenerator()
        return String((0..<count).map { _ in chars[Int.random(in: 0..<chars.count, using: &g)] })
    }
}
