// One open review in one window: the ReviewFolder (HeresayCore, W4) plus what the app adds around it — the 1 s poll,
// backups, turning takes into .m4a files, crash recovery and the transcription jobs.
import Foundation
import HeresayCore

@MainActor
final class ReviewSession: SchemeDocument {
    let folder: ReviewFolder
    let isSample: Bool
    let audioJobs = AudioJobs()
    /// The window's `emit(name, data)`.
    var emit: ((String, [String: Any]) -> Void)?

    private let poller: ReviewPoller
    private var pollTimer: Timer?
    private var polling = false
    private var backupTask: Task<Void, Never>?
    private(set) var backupWanted = false
    private var transcribing: Set<String> = []
    private(set) var lastNotesWrite = Date.distantPast
    private var closed = false

    init(folder: ReviewFolder, isSample: Bool) {
        self.folder = folder
        self.isSample = isSample
        poller = ReviewPoller(folder: folder)
    }

    /// Starts polling and converts any recording a crash left behind.
    func start() {
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        RunLoop.main.add(t, forMode: .common)
        pollTimer = t
        recoverLeftovers()
    }

    /// Stops polling and makes the backup still owed. When the app is quitting (`terminating`), the backup runs here
    /// and now: a detached one would never get to run.
    func close(terminating: Bool = false) {
        closed = true
        pollTimer?.invalidate()
        pollTimer = nil
        guard backupWanted else { return }
        if terminating, !isRecording {
            backupWanted = false
            backupTask?.cancel()
            backupTask = nil
            try? folder.backup()
        } else {
            runBackup()
        }
    }

    var isRecording: Bool { Recorder.shared.isRecording(for: self) }

    /// The `doc.session` reply (host.ts `Session`).
    func sessionJSON() async -> [String: Any] {
        let folder = self.folder
        let incoming = await Task.detached { try? folder.incomingSha256() }.value
        var recording: Any = NSNull()
        if isRecording, let id = Recorder.shared.currentAudioId {
            recording = ["audioId": id, "elapsedMs": Recorder.shared.elapsedMs]
        }
        return [
            "pdfName": folder.pdfName,
            "pdfPath": folder.pdfURL.path,
            "folderPath": folder.folderURL.path,
            "round": folder.round,
            "pdfSha256": folder.roundPDFSha256,
            "incomingSha256": incoming ?? NSNull(),
            "sync": folder.syncService ?? NSNull(),
            "fallbackFolder": folder.isFallback,
            "isSample": isSample,
            "recording": recording,
        ]
    }

    // MARK: Files (bridge file.* and round.start)

    func read(_ file: ReviewFile) async throws -> String? {
        let folder = self.folder
        return try await Task.detached { try folder.read(file) }.value
    }

    func write(_ file: ReviewFile, json: String) async throws {
        let folder = self.folder
        try await Task.detached { try folder.write(file, json: json) }.value
        if file == .notes { lastNotesWrite = Date() }
        scheduleBackup()
    }

    func writeCrop(noteId: String, png: String) async throws {
        let folder = self.folder
        try await Task.detached { try folder.writeCrop(noteID: noteId, pngBase64: png) }.value
    }

    func startRound(notes: String, text: String) async throws {
        let folder = self.folder
        try await Task.detached { try folder.startRound(notes: notes, text: text) }.value
        lastNotesWrite = Date()
        runBackup()
    }

    /// Resolves when a notes.json write lands after `date`, or after `timeout` seconds.
    func waitForNotesWrite(after date: Date, timeout: TimeInterval) async -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if lastNotesWrite > date { return true }
            try? await Task.sleep(for: .milliseconds(40))
        }
        return lastNotesWrite > date
    }

    // MARK: SchemeDocument

    func currentPDF() async throws -> Data {
        let folder = self.folder
        return try await Task.detached { try folder.currentPDFData() }.value
    }

    func incomingPDF() async throws -> Data? {
        let folder = self.folder
        return try await Task.detached { try folder.incomingPDFData() }.value
    }

    func audio(_ id: String) async throws -> (data: Data, contentType: String)? {
        _ = await audioJobs.wait(id)
        let folder = self.folder
        return try await Task.detached { try folder.audioData(id: id) }.value
    }

    // MARK: Recordings

    /// Where a new take's CAF goes. Refuses an id whose recording already exists: every take keeps its own file.
    func newTakeURL(_ id: String) throws -> URL {
        let caf = try folder.audioURL(id: id, ext: "caf")
        if folder.savedAudioExtension(id: id) != nil || FileManager.default.fileExists(atPath: caf.path) {
            throw BridgeError(.invalid, "audio id \(id) is already used")
        }
        return caf
    }

    /// A take ended: convert it, back up, and transcribe it (the transcript arrives as an event).
    func finished(_ take: TakeResult) {
        _ = audioJobs.convert(caf: take.caf, id: take.audioId)
        Task {
            if await self.audioJobs.wait(take.audioId) { self.runBackupSoon() }
        }
        _ = transcribe(take.audioId)
    }

    /// Queues a transcription. False when there is no such recording (E_NO_AUDIO).
    func transcribe(_ id: String) -> Bool {
        if transcribing.contains(id) { return true }
        guard let m4a = try? folder.audioURL(id: id), let caf = try? folder.audioURL(id: id, ext: "caf") else { return false }
        let fm = FileManager.default
        if !audioJobs.has(id), !fm.fileExists(atPath: m4a.path) {
            if folder.savedAudioExtension(id: id) == "webm" {
                // A browser's Opus recording: Apple's speech can't read WebM, so the user types instead (ARCH-2 §10.7).
                // Browser takes usually come with their words already.
                let failed = Transcript(text: nil, engine: "none", locale: Locale.current.identifier(.bcp47), error: .failed)
                Task { self.emit?("transcript", failed.event(audioId: id)) }
                return true
            }
            // A CAF with no job: a take from before a crash, not yet converted.
            guard fm.fileExists(atPath: caf.path), !isRecordingInto(id) else { return false }
            _ = audioJobs.convert(caf: caf, id: id)
        }
        transcribing.insert(id)
        Task {
            let converted = await self.audioJobs.wait(id)
            let result: Transcript
            if !converted || !fm.fileExists(atPath: m4a.path) {
                result = Transcript(text: nil, engine: "none", locale: Locale.current.identifier(.bcp47), error: .failed)
            } else {
                result = await SpeechService.shared.transcribe(m4a)
            }
            self.transcribing.remove(id)
            self.emit?("transcript", result.event(audioId: id))
        }
        return true
    }

    private func isRecordingInto(_ id: String) -> Bool { isRecording && Recorder.shared.currentAudioId == id }

    /// CAFs left by a crash: convert them (or drop one whose .m4a already exists).
    private func recoverLeftovers() {
        let ids = folder.leftoverRecordings()
        guard !ids.isEmpty else { return }
        for id in ids {
            guard let caf = try? folder.audioURL(id: id, ext: "caf"), let m4a = try? folder.audioURL(id: id) else { continue }
            if FileManager.default.fileExists(atPath: m4a.path) {
                try? FileManager.default.removeItem(at: caf)
            } else {
                _ = audioJobs.convert(caf: caf, id: id)
            }
        }
        Task {
            await self.audioJobs.waitAll()
            self.runBackupSoon()
        }
    }

    // MARK: Polling

    private func poll() {
        guard !polling, !closed else { return }
        polling = true
        Task {
            await self.pollOnce()
            self.polling = false
        }
    }

    /// One poll: off the main thread, then each event goes to the page. A changed agent.json is backed up too, so a
    /// build that wipes the folder can't bring back an older agent.json (lost replies, reused ids).
    func pollOnce() async {
        let poller = self.poller
        let events = await Task.detached { poller.poll() }.value
        guard !closed else { return }
        for e in events {
            switch e {
            case .agentChanged:
                emit?("agentChanged", [:])
                scheduleBackup()
            case .pdfChanged(let sha): emit?("pdfChanged", ["sha256": sha])
            case .folderRestored: emit?("folderRestored", [:])
            }
        }
    }

    // MARK: Backup (debounced 2 s; never while this window records, so a growing CAF is never copied)

    func scheduleBackup() {
        backupWanted = true
        backupTask?.cancel()
        backupTask = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self.runBackup()
        }
    }

    private func runBackupSoon() {
        backupWanted = true
        if !isRecording { runBackup() }
    }

    private func runBackup() {
        guard !isRecording else { return } // runs again when the take is converted
        backupWanted = false
        backupTask?.cancel()
        backupTask = nil
        let folder = self.folder
        Task.detached { try? folder.backup() }
    }
}
