// Speech to text, on this Mac only (ARCHITECTURE §4, "Speech"). One job at a time, after each take stops.
//
// 1. macOS 26: SpeechTranscriber (else DictationTranscriber) with SpeechAnalyzer on the audio file. If Apple's model
//    is missing, macOS downloads it in the background (reported as `speech` events); jobs wait for it.
// 2. macOS 15, or macOS 26 where neither transcriber is available (some Intel Macs): SFSpeechRecognizer with
//    requiresOnDeviceRecognition, only if the Mac supports it on the device.
// 3. Otherwise a transcript with `text: null`: the user types. Never a server.
import AVFoundation
import Foundation
import Speech

enum SpeechStatus: String, Sendable {
    case ready, downloading
    case needsDownload = "needs-download"
    case unavailable, denied
}

/// One transcript, as the `transcript` event carries it.
struct Transcript: Sendable, Equatable {
    enum Failure: String, Sendable { case noModel = "no-model", unavailable, failed }
    var text: String?
    var engine: String
    var locale: String
    var error: Failure?

    func event(audioId: String) -> [String: Any] {
        var d: [String: Any] = ["audioId": audioId, "text": text ?? NSNull(), "engine": engine, "locale": locale]
        if let error { d["error"] = error.rawValue }
        return d
    }
}

/// Which engine transcribes.
enum SpeechBackend: Sendable, Equatable { case analyzer, recognizer }

@MainActor
final class SpeechService {
    static let shared = SpeechService()

    private(set) var status: SpeechStatus = .unavailable
    private(set) var backend: SpeechBackend = .recognizer
    private(set) var progress: Double?
    /// Called on every status change; the app sends it to every window as a `speech` event.
    var onStatus: ((SpeechStatus, Double?) -> Void)?
    /// Self-test and snapshot runs never show the macOS 15 speech permission prompt.
    var allowPrompts = true

    private var prepared: Task<Void, Never>?
    private var queue: Task<Void, Never>?
    private var download: Task<Void, Never>?
    private var waitingForModel: [CheckedContinuation<Void, Never>] = []

    /// Works out the status once (and starts the model download if it is missing). Safe to call often.
    func prepare() async {
        if prepared == nil {
            prepared = Task { await self.refresh(startDownload: true) }
        }
        await prepared?.value
    }

    private func set(_ s: SpeechStatus, _ p: Double? = nil) {
        guard s != status || p != progress else { return }
        status = s
        progress = p
        onStatus?(s, p)
        if s != .downloading {
            let waiting = waitingForModel
            waitingForModel = []
            for c in waiting { c.resume() }
        }
    }

    /// The engine to use: SpeechAnalyzer when macOS has it (`analyzer` is its status, nil before macOS 26) and it
    /// has a transcriber for the language, else SFSpeechRecognizer.
    nonisolated static func choose(analyzer: SpeechStatus?, recognizer: () -> SpeechStatus) -> (SpeechBackend, SpeechStatus) {
        if let analyzer, analyzer != .unavailable { return (.analyzer, analyzer) }
        return (.recognizer, recognizer())
    }

    private func refresh(startDownload: Bool) async {
        var analyzer: SpeechStatus?
        if #available(macOS 26.0, *) { analyzer = await Analyzer26.status(locale: Locale.current) }
        let (b, s) = Self.choose(analyzer: analyzer) { Recognizer15.status(locale: Locale.current) }
        backend = b
        set(s)
        if b == .analyzer, s == .needsDownload || s == .downloading, startDownload { beginDownload() }
    }

    /// Asks macOS for Apple's speech model (macOS does the download, not Heresay).
    func beginDownload() {
        guard #available(macOS 26.0, *), backend == .analyzer, download == nil else { return }
        set(.downloading, 0)
        download = Task {
            let ok = await Analyzer26.install(locale: Locale.current) { fraction in
                Task { @MainActor in
                    if self.status == .downloading { self.set(.downloading, (fraction * 100).rounded() / 100) }
                }
            }
            self.download = nil
            if ok { self.set(.ready) } else { self.set(.needsDownload) }
        }
    }

    /// Queues a job. Jobs run one at a time, in order.
    func transcribe(_ url: URL) async -> Transcript {
        await prepare()
        let previous = queue
        let job = Task { () -> Transcript in
            await previous?.value
            return await self.run(url)
        }
        queue = Task { _ = await job.value }
        return await job.value
    }

    private func run(_ url: URL) async -> Transcript {
        let locale = Locale.current
        // Notes recorded while Apple's model downloads wait for it (SPEC §5).
        if status == .needsDownload || status == .downloading { beginDownload() }
        if download != nil {
            await withCheckedContinuation { waitingForModel.append($0) }
        }
        let tag = locale.identifier(.bcp47)
        switch status {
        case .ready:
            if backend == .analyzer, #available(macOS 26.0, *) { return await Analyzer26.transcribe(url, locale: locale) }
            return await Recognizer15.transcribe(url, locale: locale, allowPrompt: allowPrompts)
        case .needsDownload, .downloading:
            return Transcript(text: nil, engine: "SpeechTranscriber", locale: tag, error: .noModel)
        case .denied, .unavailable:
            return Transcript(text: nil, engine: "none", locale: tag, error: .unavailable)
        }
    }

    /// Joins final result pieces into one tidy string.
    nonisolated static func join(_ parts: [String]) -> String {
        parts.joined(separator: " ").split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }
}

// MARK: - macOS 26: SpeechAnalyzer

@available(macOS 26.0, *)
enum Analyzer26 {
    /// SpeechTranscriber when it supports the locale, else DictationTranscriber.
    static func module(for locale: Locale) async -> (any SpeechModule, String, Locale)? {
        if SpeechTranscriber.isAvailable, let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            return (SpeechTranscriber(locale: loc, preset: .transcription), "SpeechTranscriber", loc)
        }
        if let loc = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            return (DictationTranscriber(locale: loc, preset: .longDictation), "DictationTranscriber", loc)
        }
        return nil
    }

    static func status(locale: Locale) async -> SpeechStatus {
        guard let (module, _, _) = await module(for: locale) else { return .unavailable }
        switch await AssetInventory.status(forModules: [module]) {
        case .installed: return .ready
        case .downloading: return .downloading
        case .supported: return .needsDownload
        default: return .unavailable
        }
    }

    /// Downloads and installs the model; `progress` gets fractions 0…1. False if it failed (offline, refused).
    static func install(locale: Locale, progress: @escaping @Sendable (Double) -> Void) async -> Bool {
        guard let (module, _, _) = await module(for: locale) else { return false }
        do {
            guard let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) else {
                return await AssetInventory.status(forModules: [module]) == .installed
            }
            let watcher = Task {
                while !Task.isCancelled {
                    progress(request.progress.fractionCompleted)
                    try? await Task.sleep(for: .milliseconds(500))
                }
            }
            defer { watcher.cancel() }
            try await request.downloadAndInstall()
            return true
        } catch {
            return false
        }
    }

    static func transcribe(_ url: URL, locale: Locale) async -> Transcript {
        guard let (module, engine, loc) = await module(for: locale) else {
            return Transcript(text: nil, engine: "none", locale: locale.identifier(.bcp47), error: .unavailable)
        }
        let tag = loc.identifier(.bcp47)
        do {
            let file = try AVAudioFile(forReading: url)
            let collector: Task<[String], any Error>
            if let t = module as? SpeechTranscriber {
                let results = t.results
                collector = Task { var p: [String] = []; for try await r in results where r.isFinal { p.append(String(r.text.characters)) }; return p }
            } else if let d = module as? DictationTranscriber {
                let results = d.results
                collector = Task { var p: [String] = []; for try await r in results where r.isFinal { p.append(String(r.text.characters)) }; return p }
            } else {
                return Transcript(text: nil, engine: engine, locale: tag, error: .unavailable)
            }
            let analyzer = try await SpeechAnalyzer(inputAudioFile: file, modules: [module], finishAfterFile: true)
            let parts = try await collector.value
            _ = analyzer
            return Transcript(text: SpeechService.join(parts), engine: engine, locale: tag)
        } catch {
            let missing = await AssetInventory.status(forModules: [module]) < .installed
            return Transcript(text: nil, engine: engine, locale: tag, error: missing ? .noModel : .failed)
        }
    }
}

// MARK: - macOS 15: SFSpeechRecognizer, on the device only

enum Recognizer15 {
    static func status(locale: Locale) -> SpeechStatus {
        guard let r = SFSpeechRecognizer(locale: locale), r.supportsOnDeviceRecognition else { return .unavailable }
        switch SFSpeechRecognizer.authorizationStatus() {
        case .denied, .restricted: return .denied
        default: return .ready
        }
    }

    static func transcribe(_ url: URL, locale: Locale, allowPrompt: Bool) async -> Transcript {
        let tag = locale.identifier(.bcp47)
        let engine = "SFSpeechRecognizer"
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition else {
            return Transcript(text: nil, engine: engine, locale: tag, error: .unavailable)
        }
        var auth = SFSpeechRecognizer.authorizationStatus()
        if auth == .notDetermined, allowPrompt {
            auth = await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0) } }
        }
        guard auth == .authorized else { return Transcript(text: nil, engine: engine, locale: tag, error: .unavailable) }
        let request = SFSpeechURLRecognitionRequest(url: url)
        request.requiresOnDeviceRecognition = true
        request.addsPunctuation = true
        request.shouldReportPartialResults = false
        let text: String? = await withCheckedContinuation { c in
            let once = Once()
            recognizer.recognitionTask(with: request) { result, error in
                if let result, result.isFinal { once.run { c.resume(returning: result.bestTranscription.formattedString) } }
                else if error != nil { once.run { c.resume(returning: nil) } }
            }
        }
        if let text { return Transcript(text: SpeechService.join([text]), engine: engine, locale: tag) }
        return Transcript(text: nil, engine: engine, locale: tag, error: .failed)
    }
}

/// Runs a closure once, from any thread.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func run(_ body: () -> Void) {
        let first = lock.withLock { () -> Bool in
            defer { done = true }
            return !done
        }
        if first { body() }
    }
}
