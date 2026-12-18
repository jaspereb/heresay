// Turning a take's CAF into the .m4a the protocol keeps (AAC, mono, 64 kb/s), and crash recovery: a CAF left behind
// by a crash or kill is converted the same way when its review opens. Runs off the main thread.
import AVFoundation
import Foundation

enum AudioFiles {
    static let audioIdPattern = #"^(n-[0-9a-z]{8}-[1-9][0-9]{0,3}|u-[0-9a-z]{8})$"#

    static func isAudioId(_ s: String) -> Bool {
        s.utf8.count <= 20 && wholeMatch(s, audioIdPattern)
    }

    /// The pattern matches the whole string. (An ICU `$` also matches before a final newline, so "id\n" would pass
    /// a plain `range(of:)` check.)
    static func wholeMatch(_ s: String, _ pattern: String) -> Bool {
        s.range(of: pattern, options: .regularExpression) == s.startIndex..<s.endIndex
    }

    static func caf(_ dir: URL, _ id: String) -> URL { dir.appendingPathComponent("\(id).caf") }
    static func m4a(_ dir: URL, _ id: String) -> URL { dir.appendingPathComponent("\(id).m4a") }

    enum ConvertError: Error { case unreadable, empty, failed }

    /// Converts `caf` to `<same name>.m4a` beside it: writes a temporary file, checks it reads back with the right
    /// length, renames it into place, then deletes the CAF. Returns the duration in milliseconds.
    @discardableResult
    static func convert(caf: URL) throws -> Int {
        let input: AVAudioFile
        do { input = try AVAudioFile(forReading: caf) } catch { throw ConvertError.unreadable }
        let format = input.processingFormat
        let frames = input.length
        let dir = caf.deletingLastPathComponent()
        let id = caf.deletingPathExtension().lastPathComponent
        let out = m4a(dir, id)
        let rand = String(UInt32.random(in: 0...UInt32.max), radix: 16)
        let tmp = dir.appendingPathComponent(".\(id).tmp-\(getpid())-\(rand).m4a")
        defer { try? FileManager.default.removeItem(at: tmp) }
        do {
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: format.sampleRate,
                AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 64_000,
            ]
            let writer = try AVAudioFile(forWriting: tmp, settings: settings, commonFormat: .pcmFormatFloat32,
                                         interleaved: false)
            guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32_768) else { throw ConvertError.failed }
            while input.framePosition < frames {
                try input.read(into: buf)
                if buf.frameLength == 0 { break }
                try writer.write(from: buf)
            }
            writer.close()
        } catch {
            throw ConvertError.failed
        }
        // Verify: the AAC file opens and is about as long as the PCM (AAC pads up to a packet).
        guard let check = try? AVAudioFile(forReading: tmp) else { throw ConvertError.failed }
        let got = Double(check.length) / check.processingFormat.sampleRate
        let want = Double(frames) / format.sampleRate
        guard abs(got - want) < 0.25 else { throw ConvertError.failed }
        chmod(tmp.path, 0o600)
        guard rename(tmp.path, out.path) == 0 else { throw ConvertError.failed }
        try? FileManager.default.removeItem(at: caf)
        return Int((want * 1000).rounded())
    }

    /// Audio ids of CAFs left in `dir` (crash recovery). Only names that are valid audio ids count.
    static func leftovers(in dir: URL) -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.filter { $0.hasSuffix(".caf") }.map { String($0.dropLast(4)) }.filter(isAudioId).sorted()
    }
}

/// The conversions in flight, so `/audio/<id>.m4a` and `speech.transcribe` can wait for a take that is still being
/// converted. One per review window.
@MainActor
final class AudioJobs {
    private var jobs: [String: Task<Bool, Never>] = [:]

    /// Converts in the background; `done` runs on the main actor with the result.
    func convert(caf: URL, id: String) -> Task<Bool, Never> {
        if let job = jobs[id] { return job }
        let job = Task.detached(priority: .userInitiated) { () -> Bool in
            do {
                try AudioFiles.convert(caf: caf)
                return true
            } catch {
                return false
            }
        }
        jobs[id] = job
        Task { [weak self] in
            _ = await job.value
            self?.jobs[id] = nil
        }
        return job
    }

    /// Waits for a conversion of `id`, if one is running. True if none was running or it worked.
    func wait(_ id: String) async -> Bool {
        guard let job = jobs[id] else { return true }
        return await job.value
    }

    func has(_ id: String) -> Bool { jobs[id] != nil }
    var isIdle: Bool { jobs.isEmpty }
    func waitAll() async { for job in jobs.values { _ = await job.value } }
}
