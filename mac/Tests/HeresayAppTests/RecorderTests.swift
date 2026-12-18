import AVFoundation
import Foundation
import Testing
@testable import Heresay

/// Recording without audio hardware: the level maths, the take writer, the 5-minute cap, crash recovery, the AAC
/// conversion and a whole take through the recorder with a fake microphone.
@Suite(.serialized) struct RecorderTests {
    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("heresay-rec-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// A buffer of a sine wave (or silence) in any format the tap might deliver.
    private func tone(seconds: Double, rate: Double = 48_000, channels: AVAudioChannelCount = 1,
                      amplitude: Float = 0.3) -> AVAudioPCMBuffer {
        // More than two channels (a MacBook's microphone array) needs a layout.
        let format = channels <= 2 ? AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)!
            : AVAudioFormat(standardFormatWithSampleRate: rate,
                            channelLayout: AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels))!)
        let frames = AVAudioFrameCount(seconds * rate)
        let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
        buf.frameLength = frames
        for c in 0..<Int(channels) {
            for i in 0..<Int(frames) { buf.floatChannelData![c][i] = amplitude * sin(Float(i) * 2 * .pi * 440 / Float(rate)) }
        }
        return buf
    }

    @Test func levelMeterHearsSpeechAndSilence() {
        var quiet = LevelMeter(sampleRate: 48_000)
        let zeros = [Float](repeating: 0, count: 48_000)
        zeros.withUnsafeBufferPointer { quiet.add($0) }
        #expect(!quiet.heard)
        #expect(quiet.takeLevel() == LevelMeter.floorDbfs)
        #expect(quiet.peakDbfs == LevelMeter.floorDbfs)

        // A hum at about -60 dBFS is still silence.
        var hum = LevelMeter(sampleRate: 48_000)
        let low = (0..<48_000).map { Float(0.001 * sin(Double($0) * 0.05)) }
        low.withUnsafeBufferPointer { hum.add($0) }
        #expect(!hum.heard)

        var loud = LevelMeter(sampleRate: 48_000)
        let wave = (0..<48_000).map { Float(0.5 * sin(Double($0) * 0.05)) }
        wave.withUnsafeBufferPointer { loud.add($0) }
        #expect(loud.heard)
        #expect(abs(loud.peakDbfs - (-6.02)) < 0.1)
        #expect(abs(loud.takeLevel() - (-9.03)) < 0.2) // RMS of a sine: peak - 3 dB
        #expect(abs(loud.takeLevel() - (-9.03)) < 0.2) // nothing new: the last level again
    }

    @Test func takeWriterWritesMono48kFromAnyFormat() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let caf = dir.appendingPathComponent("n-abcd1234-1.caf")
        let w = try TakeWriter(audioId: "n-abcd1234-1", caf: caf)
        w.append(tone(seconds: 1, rate: 44_100, channels: 2)) // AirPods-style stereo 44.1 kHz
        w.append(tone(seconds: 0.5, rate: 16_000))            // a headset after a route change
        let r = w.finish()
        #expect(abs(r.durationMs - 1500) <= 30)
        #expect(!r.silent)
        #expect(r.peakDbfs > -12 && r.peakDbfs < 0)
        let f = try AVAudioFile(forReading: caf)
        #expect(f.fileFormat.channelCount == 1)
        #expect(f.fileFormat.sampleRate == 48_000)
        #expect((try FileManager.default.attributesOfItem(atPath: caf.path)[.posixPermissions] as? Int) == 0o600)
    }

    /// Taps on macOS often deliver 100 ms buffers; AirPods run at 16 or 24 kHz. No frame may go missing.
    @Test(arguments: [(44_100.0, AVAudioChannelCount(2), 4410), (24_000, 1, 2400), (16_000, 1, 1600), (48_000, 3, 4800),
                      (44_100, 1, 512)])
    func tapSizedBuffersKeepEveryFrame(rate: Double, channels: AVAudioChannelCount, chunk: Int) throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let w = try TakeWriter(audioId: "n-abcd1234-1", caf: dir.appendingPathComponent("n-abcd1234-1.caf"))
        let seconds = 2.0
        for _ in 0..<Int(seconds * rate) / chunk { w.append(tone(seconds: Double(chunk) / rate, rate: rate, channels: channels)) }
        let r = w.finish()
        #expect(abs(r.durationMs - 2000) <= 20, "\(r.durationMs) ms")
        #expect(!r.silent)
    }

    @Test func silentTakesAreFlagged() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let w = try TakeWriter(audioId: "u-abcd1234", caf: dir.appendingPathComponent("u-abcd1234.caf"))
        w.append(tone(seconds: 2, amplitude: 0))
        let r = w.finish()
        #expect(r.silent)
        #expect(abs(r.durationMs - 2000) <= 30)
    }

    @Test func theCapStopsWriting() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let w = try TakeWriter(audioId: "n-abcd1234-1", caf: dir.appendingPathComponent("n-abcd1234-1.caf"), maxFrames: 48_000)
        w.append(tone(seconds: 0.6))
        #expect(!w.reachedCap)
        w.append(tone(seconds: 0.6))
        #expect(w.reachedCap)
        w.append(tone(seconds: 0.6))
        #expect(w.finish().durationMs == 1000)
        #expect(TakeWriter.capFrames == 48_000 * 300)
    }

    @Test func convertMakesAACAndRemovesTheCAF() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let caf = dir.appendingPathComponent("n-abcd1234-2.caf")
        let w = try TakeWriter(audioId: "n-abcd1234-2", caf: caf)
        w.append(tone(seconds: 3))
        _ = w.finish()
        let ms = try AudioFiles.convert(caf: caf)
        #expect(abs(ms - 3000) <= 30)
        let m4a = dir.appendingPathComponent("n-abcd1234-2.m4a")
        let f = try AVAudioFile(forReading: m4a)
        #expect(f.fileFormat.settings[AVFormatIDKey] as? UInt32 == kAudioFormatMPEG4AAC)
        #expect(f.fileFormat.channelCount == 1)
        #expect(!FileManager.default.fileExists(atPath: caf.path))
        #expect((try FileManager.default.contentsOfDirectory(atPath: dir.path)) == ["n-abcd1234-2.m4a"])
        #expect((try FileManager.default.attributesOfItem(atPath: m4a.path)[.posixPermissions] as? Int) == 0o600)
    }

    /// A take cut off by a crash or `kill -9`: its CAF is never closed. The bytes on disk at that moment still
    /// convert (checked by hand too: a process killed after 3 s left 2.99 s readable).
    @Test func aCAFFromACrashStillConverts() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let live = dir.appendingPathComponent("live.caf")
        let w = try TakeWriter(audioId: "n-abcd1234-3", caf: live)
        for _ in 0..<40 { w.append(tone(seconds: 0.05)) }
        let crashed = dir.appendingPathComponent("n-abcd1234-3.caf")
        try FileManager.default.copyItem(at: live, to: crashed) // what a kill would leave behind
        _ = w.finish()
        try FileManager.default.removeItem(at: live)
        #expect(AudioFiles.leftovers(in: dir) == ["n-abcd1234-3"])
        let ms = try AudioFiles.convert(caf: crashed)
        #expect(ms > 1000 && ms <= 2000)
        #expect(AudioFiles.leftovers(in: dir).isEmpty)
    }

    @Test func unreadableCAFsAreKept() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let caf = dir.appendingPathComponent("n-abcd1234-4.caf")
        try Data("not audio".utf8).write(to: caf)
        #expect(throws: AudioFiles.ConvertError.self) { try AudioFiles.convert(caf: caf) }
        #expect(FileManager.default.fileExists(atPath: caf.path))
        #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent("n-abcd1234-4.m4a").path))
    }

    @Test func leftoversOnlyCountAudioIds() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        for name in ["n-abcd1234-1.caf", "u-abcd1234.caf", "evil.caf", "n-abcd1234-1.m4a", ".n-x.tmp-1-2.m4a"] {
            try Data().write(to: dir.appendingPathComponent(name))
        }
        #expect(AudioFiles.leftovers(in: dir) == ["n-abcd1234-1", "u-abcd1234"])
    }

    @Test(arguments: [("n-abcd1234-1", true), ("n-abcd1234-9999", true), ("u-0a1b2c3d", true), ("n-abcd1234", false),
                      ("n-abcd1234-0", false), ("n-abcd1234-01", false), ("n-ABCD1234-1", false), ("u-abcd123", false),
                      ("../n-abcd1234-1", false), ("n-abcd1234-1/", false)])
    func audioIds(id: String, ok: Bool) {
        #expect(AudioFiles.isAudioId(id) == ok)
    }

    /// A whole take through the shared recorder, from a file instead of the microphone (no permission prompt).
    @Test @MainActor func aTakeFromTheFakeMic() async throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let source = dir.appendingPathComponent("voice.caf")
        let f = try AVAudioFile(forWriting: source, settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 44_100,
                                                              AVNumberOfChannelsKey: 1])
        try f.write(from: tone(seconds: 0.5, rate: 44_100))
        f.close()

        let recorder = Recorder.shared
        recorder.fakeMic = source
        defer { recorder.coolDownNow(); recorder.fakeMic = nil }
        let owner = NSObject()
        var levels: [(Double, String?)] = []
        let caf = dir.appendingPathComponent("n-abcd1234-5.caf")
        try await recorder.start(audioId: "n-abcd1234-5", caf: caf, owner: owner,
                                 onLevel: { levels.append(($0, $1)) }, onAutoStop: { _, _ in })
        #expect(recorder.isRecording(for: owner))
        #expect(recorder.currentAudioId == "n-abcd1234-5")
        // A second take can't start while one runs, and nobody else can stop this one.
        await #expect(throws: RecorderError.busy) {
            try await recorder.start(audioId: "n-abcd1234-6", caf: dir.appendingPathComponent("x.caf"), owner: NSObject(),
                                     onLevel: { _, _ in }, onAutoStop: { _, _ in })
        }
        #expect(throws: RecorderError.notRecording) { try recorder.stop(owner: NSObject()) }
        try await Task.sleep(for: .milliseconds(1200))
        let take = try recorder.stop(owner: owner)
        #expect(!recorder.isRecording)
        #expect(take.audioId == "n-abcd1234-5")
        #expect(!take.silent)
        // Hosted CI Macs start audio late (619 ms and 14 level events seen on GitHub), so only check it ran and stopped on time.
        #expect(take.durationMs > 300 && take.durationMs < 1800, "\(take.durationMs) ms")
        #expect(levels.count >= 5, "\(levels.count) level events")
        #expect(levels.contains { $0.0 > -20 } && levels.last?.1 == "Test Microphone")
        #expect(throws: RecorderError.notRecording) { try recorder.stop(owner: owner) }

        // Cancel throws the take away.
        let caf2 = dir.appendingPathComponent("n-abcd1234-6.caf")
        try await recorder.start(audioId: "n-abcd1234-6", caf: caf2, owner: owner, onLevel: { _, _ in }, onAutoStop: { _, _ in })
        try recorder.cancel(owner: owner)
        #expect(!FileManager.default.fileExists(atPath: caf2.path))
    }
}
