// The voice recorder (ARCHITECTURE §4, "Recorder"): one AVAudioEngine for the whole app, one take at a time.
//
// - A tap writes PCM to audio/<id>.caf as it arrives, so a crash loses nothing (AudioFiles.recover converts it later).
// - Level (RMS dBFS) goes out 20 times a second; a take is `silent` when no 100 ms window rose above −45 dBFS.
// - The engine stays warm for 10 s after a stop, so the next note starts at once.
// - A route change (AirPods, a mic unplugged) restarts the engine and keeps appending; with no input left the take
//   stops with reason `device`. A take stops by itself at 5:00 (`cap`).
// - `--fake-mic <file>` feeds a file through the same writer, in real time, then silence (tests and CI).
import AVFoundation
import Foundation

/// Why a take stopped without the UI asking (HostEvents.recordingStopped).
enum StopReason: String, Sendable { case cap, device, closing }

/// A finished take, as `rec.stop` reports it. The CAF is still on disk; AudioFiles turns it into the .m4a.
struct TakeResult: Sendable, Equatable {
    var audioId: String
    var durationMs: Int
    var peakDbfs: Double
    var silent: Bool
    var caf: URL

    var json: [String: Any] {
        ["audioId": audioId, "durationMs": durationMs, "peakDbfs": peakDbfs, "silent": silent]
    }
}

enum RecorderError: Error, Equatable {
    case micDenied, noMic, busy, notRecording
    case io(String)

    var bridgeError: String {
        switch self {
        case .micDenied: "E_MIC_DENIED: the microphone is off for Heresay"
        case .noMic: "E_NO_MIC: no microphone found"
        case .busy: "E_BUSY: another note is recording"
        case .notRecording: "E_NOT_RECORDING: nothing is recording"
        case .io(let s): "E_IO: \(s)"
        }
    }
}

/// Level and silence maths, kept apart so tests can check it without audio hardware.
struct LevelMeter {
    static let silenceDbfs = -45.0
    static let floorDbfs = -160.0

    let windowFrames: Int
    private(set) var peak: Float = 0
    private(set) var heard = false
    private var windowSum = 0.0
    private var windowCount = 0
    private var levelSum = 0.0
    private var levelCount = 0
    private var lastLevel = LevelMeter.floorDbfs

    init(sampleRate: Double) { windowFrames = max(1, Int(sampleRate / 10)) }

    static func dbfs(meanSquare: Double) -> Double {
        meanSquare > 0 ? max(floorDbfs, 10 * log10(meanSquare)) : floorDbfs
    }

    mutating func add(_ samples: UnsafeBufferPointer<Float>) {
        for s in samples {
            let sq = Double(s) * Double(s)
            peak = max(peak, abs(s))
            levelSum += sq
            levelCount += 1
            windowSum += sq
            windowCount += 1
            if windowCount == windowFrames {
                if Self.dbfs(meanSquare: windowSum / Double(windowCount)) > Self.silenceDbfs { heard = true }
                windowSum = 0
                windowCount = 0
            }
        }
    }

    /// The level since the last call, or the previous one if nothing arrived.
    mutating func takeLevel() -> Double {
        if levelCount > 0 {
            lastLevel = Self.dbfs(meanSquare: levelSum / Double(levelCount))
            levelSum = 0
            levelCount = 0
        }
        return lastLevel
    }

    var peakDbfs: Double { peak > 0 ? max(Self.floorDbfs, 20 * log10(Double(peak))) : Self.floorDbfs }
}

/// The writer for one take. The audio tap calls `append` off the main thread, so everything is behind a lock.
final class TakeWriter: @unchecked Sendable {
    /// Every take is written as mono at this rate (16-bit PCM in a CAF, float32 while processing).
    static let sampleRate = 48_000.0
    static let processing = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1,
                                          interleaved: false)!
    static let capFrames = AVAudioFramePosition(sampleRate * 300) // the 5:00 cap

    let audioId: String
    let caf: URL
    let maxFrames: AVAudioFramePosition
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var converter: AVAudioConverter?
    private var converterInput: AVAudioFormat?
    private var meter = LevelMeter(sampleRate: TakeWriter.sampleRate)
    private var frames: AVAudioFramePosition = 0
    private var failure: String?

    init(audioId: String, caf: URL, maxFrames: AVAudioFramePosition = TakeWriter.capFrames) throws {
        self.audioId = audioId
        self.caf = caf
        self.maxFrames = maxFrames
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: Self.sampleRate, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        do {
            file = try AVAudioFile(forWriting: caf, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        } catch {
            throw RecorderError.io("can't create the recording file")
        }
        chmod(caf.path, 0o600)
    }

    /// Appends a buffer in any format: converted to mono 48 kHz first. Stops writing at the cap.
    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard let file, buffer.frameLength > 0, frames < maxFrames else { return }
        guard let mono = convert(buffer) else { return }
        let room = maxFrames - frames
        if AVAudioFramePosition(mono.frameLength) > room { mono.frameLength = AVAudioFrameCount(room) }
        do {
            try file.write(from: mono)
            frames += AVAudioFramePosition(mono.frameLength)
            if let data = mono.floatChannelData {
                meter.add(UnsafeBufferPointer(start: data[0], count: Int(mono.frameLength)))
            }
        } catch {
            failure = "can't write the recording"
        }
    }

    private func convert(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let buffer = Self.mixDown(input)
        let fmt = buffer.format
        if fmt == Self.processing { return buffer }
        if converterInput != fmt {
            converter = AVAudioConverter(from: fmt, to: Self.processing)
            converter?.downmix = true
            converterInput = fmt
        }
        guard let converter else { return nil }
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * Self.sampleRate / fmt.sampleRate).rounded(.up)) + 256
        guard let out = AVAudioPCMBuffer(pcmFormat: Self.processing, frameCapacity: capacity) else { return nil }
        // The converter asks for a number of frames at a time and drops any extra it is handed, so it gets the buffer
        // in slices of exactly the size it asks for.
        let feeder = Feeder(buffer)
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { wanted, outStatus in
            guard let slice = feeder.next(wanted) else {
                outStatus.pointee = .noDataNow
                return nil
            }
            outStatus.pointee = .haveData
            return slice
        }
        return status == .error ? nil : out
    }

    /// Averages the channels of a float input into one. (AVAudioConverter turns inputs with a discrete channel
    /// layout, such as a 3-microphone array or an audio interface, into silence when it downmixes them.)
    static func mixDown(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        let fmt = buffer.format
        let channels = Int(fmt.channelCount)
        guard channels > 1, fmt.commonFormat == .pcmFormatFloat32, !fmt.isInterleaved, let data = buffer.floatChannelData,
              let monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: fmt.sampleRate, channels: 1,
                                             interleaved: false),
              let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength),
              let out = mono.floatChannelData?[0] else { return buffer }
        let frames = Int(buffer.frameLength)
        let scale = 1 / Float(channels)
        for i in 0..<frames {
            var sum: Float = 0
            for c in 0..<channels { sum += data[c][i] }
            out[i] = sum * scale
        }
        mono.frameLength = buffer.frameLength
        return mono
    }

    /// Hands out consecutive slices of one buffer. Used only inside `convert`, on the calling thread.
    private final class Feeder: @unchecked Sendable {
        let buffer: AVAudioPCMBuffer
        var offset: AVAudioFrameCount = 0
        init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }

        func next(_ wanted: AVAudioPacketCount) -> AVAudioPCMBuffer? {
            let n = min(wanted, buffer.frameLength - offset)
            guard n > 0, let slice = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: n) else { return nil }
            let bytesPerFrame = Int(buffer.format.streamDescription.pointee.mBytesPerFrame)
            let src = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer.audioBufferList))
            let dst = UnsafeMutableAudioBufferListPointer(slice.mutableAudioBufferList)
            for i in 0..<min(src.count, dst.count) {
                guard let from = src[i].mData, let to = dst[i].mData else { return nil }
                memcpy(to, from + Int(offset) * bytesPerFrame, Int(n) * bytesPerFrame)
            }
            slice.frameLength = n
            offset += n
            return slice
        }
    }

    var reachedCap: Bool { lock.withLock { frames >= maxFrames } }
    var elapsedMs: Int { lock.withLock { Int(frames * 1000 / AVAudioFramePosition(Self.sampleRate)) } }
    func takeLevel() -> Double { lock.withLock { meter.takeLevel() } }

    /// Closes the file and reports the take.
    func finish() -> TakeResult {
        lock.lock()
        defer { lock.unlock() }
        file?.close()
        file = nil
        return TakeResult(audioId: audioId, durationMs: Int(frames * 1000 / AVAudioFramePosition(Self.sampleRate)),
                          peakDbfs: (meter.peakDbfs * 10).rounded() / 10, silent: !meter.heard, caf: caf)
    }

    var error: String? { lock.withLock { failure } }
}

/// Where buffers go: the current take's writer, or nowhere while the engine is only warm.
final class TakeSink: @unchecked Sendable {
    private let lock = NSLock()
    private var writer: TakeWriter?
    func set(_ w: TakeWriter?) { lock.withLock { writer = w } }
    func append(_ buffer: AVAudioPCMBuffer) {
        let w = lock.withLock { writer }
        w?.append(buffer)
    }
}

/// A source of microphone buffers: the real input (AVAudioEngine) or a file (`--fake-mic`).
@MainActor
protocol AudioSource: AnyObject {
    var isRunning: Bool { get }
    /// The input's name, for "Check the microphone (…)".
    var deviceName: String? { get }
    func start(sink: TakeSink) throws
    func stop()
    /// Called with true when the source restarted on a new route, false when no input is left.
    var onRouteChange: ((Bool) -> Void)? { get set }
}

@MainActor
final class MicSource: AudioSource {
    private var engine = AVAudioEngine()
    private var sink: TakeSink?
    private let observer = SingleObserver()
    var onRouteChange: ((Bool) -> Void)?

    var isRunning: Bool { engine.isRunning }
    /// Looked up when the engine starts (and after a route change), not 20 times a second.
    private(set) var deviceName: String?

    func start(sink: TakeSink) throws {
        self.sink = sink
        try startEngine()
        watchEngine()
    }

    /// Listens for the current engine's configuration changes, replacing any earlier listener: two would restart the
    /// engine twice for one change.
    private func watchEngine() {
        observer.watch(.AVAudioEngineConfigurationChange, object: engine) { [weak self] in self?.routeChanged() }
    }

    private func startEngine() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { throw RecorderError.noMic }
        deviceName = AVCaptureDevice.default(for: .audio)?.localizedName
        input.removeTap(onBus: 0)
        // 1024 frames ≈ 21 ms at 48 kHz: the level meter and the CAF both stay current.
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(into: sink))
        engine.prepare()
        do { try engine.start() } catch { throw RecorderError.noMic }
    }

    /// The tap runs on an audio thread, so it must not belong to the main actor.
    nonisolated private static func tap(into sink: TakeSink?) -> AVAudioNodeTapBlock {
        { buffer, _ in sink?.append(buffer) }
    }

    private func routeChanged() {
        guard sink != nil else { return }
        // The engine stops itself on a configuration change. Start again on whatever input is there now.
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        engine = AVAudioEngine()
        watchEngine()
        do {
            try startEngine()
            onRouteChange?(true)
        } catch {
            onRouteChange?(false)
        }
    }

    func stop() {
        observer.stop()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        sink = nil
    }
}

/// One notification listener at a time: `watch` removes the one before.
@MainActor
final class SingleObserver {
    private let center: NotificationCenter
    private var token: NSObjectProtocol?

    init(center: NotificationCenter = .default) { self.center = center }

    var isWatching: Bool { token != nil }

    func watch(_ name: Notification.Name, object: AnyObject?, _ handler: @escaping @MainActor () -> Void) {
        stop()
        token = center.addObserver(forName: name, object: object, queue: .main) { _ in
            MainActor.assumeIsolated { handler() }
        }
    }

    func stop() {
        if let token { center.removeObserver(token) }
        token = nil
    }
}

/// `--fake-mic <file>`: plays a file into the sink in real time, 20 ms at a time, then silence until stopped.
@MainActor
final class FakeMicSource: AudioSource {
    let url: URL
    private var timer: DispatchSourceTimer?
    var onRouteChange: ((Bool) -> Void)?
    var isRunning: Bool { timer != nil }
    var deviceName: String? { "Test Microphone" }

    init(url: URL) { self.url = url }

    func start(sink: TakeSink) throws {
        guard timer == nil else { return }
        timer = Self.startPump(try FilePump(url: url), into: sink)
    }

    /// Feeds the pump on its own queue; the handler must not belong to the main actor.
    nonisolated private static func startPump(_ pump: FilePump, into sink: TakeSink) -> DispatchSourceTimer {
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "heresay.fake-mic"))
        t.schedule(deadline: .now(), repeating: .milliseconds(20))
        t.setEventHandler { pump.next(into: sink) }
        t.resume()
        return t
    }

    func stop() {
        timer?.cancel()
        timer = nil
    }

    /// Reads the file one 20 ms chunk per tick from the start of each take; after the end it sends silence.
    final class FilePump: @unchecked Sendable {
        private let file: AVAudioFile
        private let chunk: AVAudioFrameCount
        private var atEnd = false

        init(url: URL) throws {
            do { file = try AVAudioFile(forReading: url) } catch { throw RecorderError.noMic }
            chunk = AVAudioFrameCount(file.processingFormat.sampleRate / 50)
        }

        func next(into sink: TakeSink) {
            guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: chunk) else { return }
            if !atEnd {
                do { try file.read(into: buf, frameCount: chunk) } catch { atEnd = true }
                if buf.frameLength < chunk { atEnd = true }
            }
            if buf.frameLength < chunk {
                // Pad with silence: the take keeps going, as a real mic would.
                if let ch = buf.floatChannelData {
                    for c in 0..<Int(buf.format.channelCount) {
                        for i in Int(buf.frameLength)..<Int(chunk) { ch[c][i] = 0 }
                    }
                }
                buf.frameLength = chunk
            }
            sink.append(buf)
        }

    }
}

/// The app's one recorder. Windows ask it to start and stop takes; only one take runs at a time.
@MainActor
final class Recorder {
    static let shared = Recorder()
    static let warmSeconds = 10.0

    /// Set by `--fake-mic`; nil means the real microphone.
    var fakeMic: URL?
    /// Shows the primer before the first macOS microphone prompt. Returns false if the user backs out.
    var primer: (() async -> Bool)?

    private var source: AudioSource?
    private let sink = TakeSink()
    private var writer: TakeWriter?
    private var owner: ObjectIdentifier?
    private var ticker: Timer?
    private var coolDown: Task<Void, Never>?
    private var startedAt = Date()
    private var onLevel: ((Double, String?) -> Void)?
    private var onAutoStop: ((TakeResult, StopReason) -> Void)?

    var isRecording: Bool { writer != nil }
    func isRecording(for o: AnyObject) -> Bool { writer != nil && owner == ObjectIdentifier(o) }
    var currentAudioId: String? { writer?.audioId }
    var elapsedMs: Int { writer?.elapsedMs ?? 0 }
    var isWarm: Bool { source?.isRunning == true }

    /// Starts a take. `onLevel` gets (dBFS, device name) 20 times a second; `onAutoStop` runs when the take stops
    /// by itself (cap, device lost).
    func start(audioId: String, caf: URL, owner o: AnyObject,
               onLevel: @escaping (Double, String?) -> Void,
               onAutoStop: @escaping (TakeResult, StopReason) -> Void) async throws {
        guard writer == nil else { throw RecorderError.busy }
        if fakeMic == nil { try await ensurePermission() }
        guard writer == nil else { throw RecorderError.busy } // another window started while we waited
        coolDown?.cancel()
        coolDown = nil
        let w = try TakeWriter(audioId: audioId, caf: caf)
        if source == nil {
            if let fake = fakeMic { source = FakeMicSource(url: fake) } else { source = MicSource() }
        }
        if let fake = source as? FakeMicSource {
            fake.stop() // every take hears the file from its start
        }
        sink.set(w)
        do {
            if source?.isRunning != true { try source?.start(sink: sink) }
        } catch {
            sink.set(nil)
            _ = w.finish()
            try? FileManager.default.removeItem(at: caf)
            source = nil
            throw (error as? RecorderError) ?? .noMic
        }
        source?.onRouteChange = { [weak self] ok in
            guard let self, !ok else { return }
            self.autoStop(.device)
        }
        writer = w
        owner = ObjectIdentifier(o)
        startedAt = Date()
        self.onLevel = onLevel
        self.onAutoStop = onAutoStop
        let t = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        RunLoop.main.add(t, forMode: .common)
        ticker = t
    }

    private func tick() {
        guard let writer else { return }
        onLevel?(writer.takeLevel(), source?.deviceName)
        if writer.reachedCap { autoStop(.cap) }
        else if writer.error != nil { autoStop(.device) }
    }

    private func autoStop(_ reason: StopReason) {
        guard writer != nil else { return }
        let cb = onAutoStop
        let result = finishTake()
        cb?(result, reason)
    }

    /// Stops the take for this owner and keeps the engine warm.
    func stop(owner o: AnyObject) throws -> TakeResult {
        guard writer != nil, owner == ObjectIdentifier(o) else { throw RecorderError.notRecording }
        return finishTake()
    }

    /// Stops and throws the take away (its CAF is deleted).
    func cancel(owner o: AnyObject) throws {
        guard writer != nil, owner == ObjectIdentifier(o) else { throw RecorderError.notRecording }
        let r = finishTake()
        try? FileManager.default.removeItem(at: r.caf)
    }

    /// Stops a take that is closing with its window or the app; the caller emits `recordingStopped`.
    func stopForClosing(owner o: AnyObject) -> TakeResult? {
        guard writer != nil, owner == ObjectIdentifier(o) else { return nil }
        return finishTake()
    }

    private func finishTake() -> TakeResult {
        ticker?.invalidate()
        ticker = nil
        sink.set(nil)
        let result = writer!.finish()
        writer = nil
        owner = nil
        onLevel = nil
        onAutoStop = nil
        if source is FakeMicSource {
            source?.stop()
        } else {
            coolDown = Task { [weak self] in
                try? await Task.sleep(for: .seconds(Self.warmSeconds))
                guard !Task.isCancelled else { return }
                self?.coolDownNow()
            }
        }
        return result
    }

    /// Stops the warm engine (after the warm period, or when the app quits).
    func coolDownNow() {
        coolDown?.cancel()
        coolDown = nil
        guard writer == nil else { return }
        source?.stop()
        source = nil
    }

    private func ensurePermission() async throws {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return
        case .notDetermined:
            if let primer, !(await primer()) { throw RecorderError.micDenied }
            let ok = await AVCaptureDevice.requestAccess(for: .audio)
            if !ok { throw RecorderError.micDenied }
        default:
            throw RecorderError.micDenied
        }
        if AVCaptureDevice.default(for: .audio) == nil { throw RecorderError.noMic }
    }
}
