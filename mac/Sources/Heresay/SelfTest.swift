// `Heresay --selftest <pdf> [--fake-mic <audio>] [--expect-text <words>]` (ARCHITECTURE §10): opens a copy of the PDF
// (and its notes folder, if it has one) in a temporary folder, then drives the real bridge from the page: hello,
// session, the PDF through the scheme, refused requests, a recorded note, its transcript, saving notes.json, playing
// the audio back, a cancelled take, a new PDF version, an agent reply and closing the window mid-note. It checks the
// files on disk and the backup, prints one line per check and quits with 0 (all passed) or 1. CI runs it on macOS 26
// and macOS 15.
import AVFoundation
import Foundation
import HeresayCore

@MainActor
final class SelfTest {
    let app: AppDelegate
    let pdf: URL
    let expect: String?
    private var results: [(String, Bool, String)] = []
    private var work: URL?

    init(app: AppDelegate, pdf: URL, expect: String?) {
        self.app = app
        self.pdf = pdf
        self.expect = expect
    }

    private func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        results.append((name, ok, detail))
        print("selftest: \(ok ? "ok  " : "FAIL") \(name)\(detail.isEmpty ? "" : " · \(detail)")")
        fflush(stdout)
    }

    func run() async {
        let code: Int32
        do {
            try await steps()
            code = results.allSatisfy(\.1) ? 0 : 1
        } catch {
            check("self-test ran to the end", false, "\(error)")
            code = 1
        }
        print("selftest: \(code == 0 ? "PASSED" : "FAILED") (\(results.filter(\.1).count)/\(results.count) checks)")
        fflush(stdout)
        for w in app.windows { w.session?.close(terminating: true) }
        if let work { try? FileManager.default.removeItem(at: work) }
        app.cleanUpTemp()
        exit(code)
    }

    private func steps() async throws {
        // 1. A private copy of the PDF and its notes folder, so the test never changes the originals.
        let fm = FileManager.default
        let copy = try Self.privateCopy(of: pdf)
        work = copy.deletingLastPathComponent()

        // 2. Open it in a window and wait for the page and its host to load.
        guard let w = await app.open(copy).value, let session = w.session else {
            check("opens the PDF", false)
            return
        }
        check("opens the PDF", true, session.folder.folderURL.lastPathComponent)
        // Recordings the review came with, from either app: AAC from a Mac or a browser, Opus (WebM) from a browser.
        let existing = ((try? fm.contentsOfDirectory(atPath: session.folder.folderURL.appendingPathComponent("audio").path)) ?? [])
            .filter { $0.hasSuffix(".m4a") || $0.hasSuffix(".webm") }.sorted()
        var loaded = false
        for _ in 0..<200 {
            loaded = (try? await w.webView.callAsyncJavaScript(
                "return document.readyState === 'complete' && !!window.__heresay && !!window.webkit?.messageHandlers?.heresay",
                contentWorld: .page)) as? Bool ?? false
            if loaded { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        check("the page and its host load", loaded)
        guard loaded else { return }

        // 3. Drive the bridge from the page.
        let noteId = "n-" + ReviewFolder.randomBase36(8)
        let audioId = noteId + "-1"
        let fakeSeconds = Recorder.shared.fakeMic.flatMap { try? AVAudioFile(forReading: $0) }
            .map { Double($0.length) / $0.processingFormat.sampleRate } ?? 2
        let recordMs = Int((min(max(fakeSeconds, 1), 20) + 0.4) * 1000)
        let raw = try await w.webView.callAsyncJavaScript(Self.script, arguments: [
            "noteId": noteId, "audioId": audioId, "cancelId": noteId + "-2", "recordMs": recordMs,
        ], in: nil, contentWorld: .page)
        guard let r = raw as? [String: Any] else {
            check("the page script returns a result", false, String(describing: raw))
            return
        }
        if let err = r["error"] as? String { check("the page script runs", false, err) }

        let hello = r["hello"] as? [String: Any] ?? [:]
        check("app.hello answers", hello["version"] as? String == HeresayVersion.string,
              "speech \(hello["speech"] ?? "?"), macOS \(hello["macOS"] ?? "?")")
        let s = r["session"] as? [String: Any] ?? [:]
        check("doc.session describes the review", s["pdfName"] as? String == copy.lastPathComponent
              && s["round"] as? Int == session.folder.round && s["pdfSha256"] as? String == session.folder.roundPDFSha256)
        check("/doc/current.pdf serves the round's copy", r["pdfMagic"] as? String == "%PDF-"
              && (r["pdfBytes"] as? Int ?? 0) > 1000, "\(r["pdfBytes"] ?? 0) bytes")
        check("/doc/incoming.pdf is 404 with no new version", r["incomingStatus"] as? Int == 404)
        let refused = r["refused"] as? [String] ?? []
        check("bad requests are refused", refused == ["E_INVALID", "E_INVALID", "E_UNKNOWN", "E_INVALID", "E_INVALID", "E_NO_AUDIO"],
              refused.joined(separator: " "))
        check("unlisted UI files are 404", r["unlistedStatus"] as? Int == 404 && r["traversalOK"] as? Bool == true)
        check("a check.json left by the browser app is gone", !fm.fileExists(atPath: session.folder.folderURL.appendingPathComponent(ReviewFolder.checkFile).path))
        try await playRecordings(already: existing, in: w)

        let startMs = r["startMs"] as? Double ?? -1
        check("rec.start answers quickly", startMs >= 0 && startMs < 1000, "\(Int(startMs)) ms")
        let rec = r["recording"] as? [String: Any] ?? [:]
        let duration = rec["durationMs"] as? Int ?? 0
        check("rec.stop reports the take", rec["audioId"] as? String == audioId
              && duration >= recordMs / 2 && duration < recordMs + 1000, "\(duration) ms, peak \(rec["peakDbfs"] ?? "?") dBFS, silent \(rec["silent"] ?? "?")")
        let levels = r["levels"] as? Int ?? 0
        check("level events keep arriving while recording", Double(levels) >= Double(recordMs) / 1000 * 6,
              "\(levels) events, \(Int(Double(levels) / (Double(recordMs) / 1000))) a second")
        if Recorder.shared.fakeMic != nil {
            check("the device name comes with the level", r["device"] as? String == "Test Microphone")
        }

        let t = r["transcript"] as? [String: Any]
        let text = t?["text"] as? String
        check("a transcript event arrives", t != nil,
              t.map { "engine \($0["engine"] ?? "?"), \(text.map { "\"\($0)\"" } ?? "no text: \($0["error"] ?? "?")")" } ?? "none")
        if let expect {
            let words = Self.words(expect)
            let got = Set(Self.words(text ?? ""))
            let missing = words.filter { !got.contains($0) }
            check("the transcript has the expected words", missing.isEmpty, missing.isEmpty ? "" : "missing: \(missing.joined(separator: " "))")
        }
        check("file.write saves notes.json", r["written"] as? Bool == true, r["writeError"] as? String ?? "")
        check("/audio/<id> serves the take", r["audioStatus"] as? Int == 200 && r["audioType"] as? String == "audio/mp4"
              && (r["audioBytes"] as? Int ?? 0) > 500, "\(r["audioBytes"] ?? 0) bytes")
        check("byte ranges work", r["rangeStatus"] as? Int == 206 && r["rangeBytes"] as? Int == 10)
        check("/audio/<id>.m4a still works", r["aliasStatus"] as? Int == 200 && r["aliasBytes"] as? Int == r["audioBytes"] as? Int)
        check("rec.cancel throws the take away", r["cancelled"] as? Bool == true)

        // 4. The files on disk.
        let folder = session.folder.folderURL
        let notes = (try? session.folder.read(.notes)).flatMap { $0 }.flatMap { try? JSONDecoder().decode(NotesFile.self, from: Data($0.utf8)) }
        let note = notes?.notes.first { $0.id == noteId }
        check("notes.json on disk has the note", note?.audio?.id == audioId)
        let m4a = folder.appendingPathComponent("audio/\(audioId).m4a")
        let audioFile = try? AVAudioFile(forReading: m4a)
        let fileMs = audioFile.map { Int(Double($0.length) / $0.processingFormat.sampleRate * 1000) } ?? 0
        check("the take is an AAC .m4a of the right length", audioFile?.fileFormat.settings[AVFormatIDKey] as? UInt32 == kAudioFormatMPEG4AAC
              && abs(fileMs - duration) < 300, "\(fileMs) ms")
        let leftovers = ((try? fm.contentsOfDirectory(atPath: folder.appendingPathComponent("audio").path)) ?? [])
            .filter { $0.hasSuffix(".caf") || $0.contains(".tmp-") || $0.hasPrefix(noteId + "-2") }
        check("no working files are left", leftovers.isEmpty, leftovers.joined(separator: " "))
        let ignore = try? String(contentsOf: folder.appendingPathComponent(".gitignore"), encoding: .utf8)
        let instructions = (try? String(contentsOf: folder.appendingPathComponent("AGENT-INSTRUCTIONS.md"), encoding: .utf8)) ?? ""
        check("the folder has .gitignore and AGENT-INSTRUCTIONS.md", ignore == "*\n" && instructions.contains(folder.path)
              && !instructions.contains("{{"))
        let mode = (try? fm.attributesOfItem(atPath: m4a.path)[.posixPermissions] as? Int) ?? 0
        check("the recording is private (0600)", mode == 0o600, String(mode, radix: 8))

        // 5. The backup catches up (debounced 2 s).
        let backup = session.folder.backupURL ?? URL(fileURLWithPath: "/nonexistent")
        let backupNotes = backup.appendingPathComponent("notes.json")
        var backedUp = false
        for _ in 0..<60 {
            if let d = try? Data(contentsOf: backupNotes), String(decoding: d, as: UTF8.self).contains(noteId),
               fm.fileExists(atPath: backup.appendingPathComponent("audio/\(audioId).m4a").path) {
                backedUp = true
                break
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        check("the backup has the note and its audio", backedUp)

        // 6. The poller: an agent writes agent.json, then a new version of the PDF appears.
        let events = "return (window.__selftest?.events ?? []).filter(e => e[0] === kind).length"
        try Data(#"{"format": 1, "round": \#(session.folder.round), "changes": [], "messages": []}"#.utf8)
            .write(to: folder.appendingPathComponent("agent.json"))
        var agentSeen = false
        for _ in 0..<50 {
            agentSeen = ((try? await w.webView.callAsyncJavaScript(events, arguments: ["kind": "agentChanged"], in: nil,
                                                                    contentWorld: .page)) as? Int ?? 0) > 0
            if agentSeen { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        check("agentChanged arrives when agent.json changes", agentSeen)
        let handle = try FileHandle(forWritingTo: copy)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("\n% a new version\n".utf8))
        try handle.close()
        var pdfSeen = false
        for _ in 0..<80 {
            pdfSeen = ((try? await w.webView.callAsyncJavaScript(events, arguments: ["kind": "pdfChanged"], in: nil,
                                                                  contentWorld: .page)) as? Int ?? 0) > 0
            if pdfSeen { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        check("pdfChanged arrives when the PDF changes", pdfSeen)
        let incoming = try? await w.webView.callAsyncJavaScript(
            "const r = await fetch('heresay://local/doc/incoming.pdf'); return r.status", contentWorld: .page) as? Int
        check("/doc/incoming.pdf serves the new version", incoming == 200)

        // 7. Closing the window while a note records stops the take and keeps it.
        let closeId = noteId + "-3"
        _ = try? await w.webView.callAsyncJavaScript(
            "await window.webkit.messageHandlers.heresay.postMessage({ v: 1, cmd: 'rec.start', args: { audioId: id } }); return true",
            arguments: ["id": closeId], in: nil, contentWorld: .page)
        check("a note is recording before the window closes", Recorder.shared.currentAudioId == closeId)
        // Hosted CI Macs deliver fake-mic audio late and slowly (419 ms kept from 800 ms, 479 ms from 1500 ms), so
        // this and the other timing checks here prove each part works, not how fast a real Mac is.
        try? await Task.sleep(for: .milliseconds(1500))
        w.window?.performClose(nil)
        for _ in 0..<100 where app.windows.contains(where: { $0 === w }) { try? await Task.sleep(for: .milliseconds(50)) }
        check("the window closes", !app.windows.contains { $0 === w } && !Recorder.shared.isRecording)
        await session.audioJobs.waitAll()
        let kept = (try? AVAudioFile(forReading: folder.appendingPathComponent("audio/\(closeId).m4a")))
            .map { Int(Double($0.length) / $0.processingFormat.sampleRate * 1000) } ?? 0
        check("the take survives the close as an .m4a", kept > 200
              && !fm.fileExists(atPath: folder.appendingPathComponent("audio/\(closeId).caf").path), "\(kept) ms")
    }

    /// Each recording the review came with plays in the page as the UI plays it: served with its own type, opened by
    /// an <audio> element (its length known and enough loaded to play through) and decoded by Web Audio. Browser-made
    /// recordings (Opus .webm, Chrome's fragmented-MP4 AAC) are what this proves (ARCH-2 §10.7).
    private func playRecordings(already files: [String], in w: WebWindowController) async throws {
        guard !files.isEmpty else { return }
        let ids = files.map { ($0 as NSString).deletingPathExtension }
        let raw = try await w.webView.callAsyncJavaScript(Self.playScript, arguments: ["ids": ids], in: nil, contentWorld: .page)
        let results = raw as? [String: Any] ?? [:]
        for (file, id) in zip(files, ids) {
            let r = results[id] as? [String: Any] ?? [:]
            let type = r["type"] as? String ?? "?"
            let duration = r["duration"] as? Double ?? 0, decoded = r["decoded"] as? Double ?? 0
            let played = r["played"] as? Double
            let webm = file.hasSuffix(".webm")
            // A browser's WebM has no length in its header (the media element says NaN); the UI never asks for it.
            let ok = r["status"] as? Int == 200 && type == (webm ? "audio/webm" : "audio/mp4")
                && r["canPlay"] as? Bool == true && decoded > 0.2 && (played ?? 1) > 0
                && (webm || abs(decoded - duration) < 0.5)
            let length = duration.isFinite ? String(format: "%.2f s", duration) : "length not in the file"
            let detail = "\(type), \(length), decoded \(String(format: "%.2f", decoded)) s, "
                + (played.map { "played to \(String(format: "%.2f", $0)) s" } ?? "play() \(r["playError"] ?? "not tried")")
                + ((r["error"] as? String).map { ", \($0)" } ?? "")
            check("the recording \(file) plays", ok, detail)
            if webm {
                // Apple's speech can't read WebM, so asking for its words fails cleanly and the UI asks the user to type.
                check("transcribing \(file) reports failed", r["transcriptError"] as? String == "failed",
                      "\(r["transcriptError"] ?? "no transcript event")")
            }
        }
    }

    static let playScript = """
    const out = {};
    for (const id of ids) {
      const r = {};
      try {
        const res = await fetch('heresay://local/audio/' + id);
        r.status = res.status;
        r.type = res.headers.get('Content-Type');
        const bytes = await res.arrayBuffer();
        const ctx = new AudioContext();
        r.decoded = (await ctx.decodeAudioData(bytes)).duration;
        await ctx.close();
        const a = new Audio();
        a.muted = true;
        a.preload = 'auto';
        await new Promise((resolve) => {
          const t = setTimeout(() => { r.error = 'timed out at readyState ' + a.readyState; resolve(); }, 10000);
          a.onerror = () => { clearTimeout(t); r.error = 'media error ' + (a.error && a.error.code); resolve(); };
          a.oncanplaythrough = () => { clearTimeout(t); r.canPlay = true; resolve(); };
          a.src = 'heresay://local/audio/' + id;
        });
        r.duration = a.duration;
        if (r.canPlay) {
          try { await a.play(); await new Promise(s => setTimeout(s, 500)); r.played = a.currentTime; a.pause(); }
          catch (e) { r.playError = String(e && e.name || e); }
        }
        a.removeAttribute('src');
        a.load();
        if (r.type === 'audio/webm') {
          await window.webkit.messageHandlers.heresay.postMessage({ v: 1, cmd: 'speech.transcribe', args: { audioId: id } });
          for (let i = 0; i < 100; i++) {
            const t = (window.__selftest?.events ?? []).find(e => e[0] === 'transcript' && e[1].audioId === id);
            if (t) { r.transcriptError = t[1].error ?? 'none'; break; }
            await new Promise(s => setTimeout(s, 50));
          }
        }
      } catch (e) {
        r.error = String(e && e.message || e);
      }
      out[id] = r;
    }
    return out;
    """

    /// Copies a PDF and its notes folder (if any) into a new temporary folder, for test runs that must not change
    /// the originals. Returns the copy's PDF.
    nonisolated static func privateCopy(of pdf: URL) throws -> URL {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("heresay-test-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let copy = dir.appendingPathComponent(pdf.lastPathComponent)
        try fm.copyItem(at: pdf, to: copy)
        let notesFolder = ReviewFolder.besideFolder(for: pdf)
        if fm.fileExists(atPath: notesFolder.path) {
            try fm.copyItem(at: notesFolder, to: ReviewFolder.besideFolder(for: copy))
        }
        return copy
    }

    nonisolated static func words(_ s: String) -> [String] {
        s.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    /// Runs in the page, through the same bridge and scheme as the UI.
    static let script = """
    const out = {};
    try {
      const call = (cmd, args = {}) => window.webkit.messageHandlers.heresay.postMessage({ v: 1, cmd, args });
      const code = (e) => String(e && e.message ? e.message : e).split(':')[0];
      window.__selftest = { events: [] };
      const emit = window.__heresay.emit;
      window.__heresay.emit = (name, data) => { window.__selftest.events.push([name, data]); emit(name, data); };
      const ev = (kind) => window.__selftest.events.filter(e => e[0] === kind);
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));

      out.hello = await call('app.hello');
      out.session = await call('doc.session');
      const pdf = await fetch('heresay://local/doc/current.pdf');
      const bytes = new Uint8Array(await pdf.arrayBuffer());
      out.pdfBytes = bytes.length;
      out.pdfMagic = String.fromCharCode(...bytes.slice(0, 5));
      out.incomingStatus = (await fetch('heresay://local/doc/incoming.pdf')).status;
      out.unlistedStatus = (await fetch('heresay://local/ui/ui-files.json')).status;
      out.traversalOK = await fetch('heresay://local/ui/%2e%2e/%2e%2e/Info.plist').then(r => r.status >= 400, () => true);

      out.refused = [];
      for (const [cmd, args] of [['file.read', { name: '../notes' }], ['rec.start', { audioId: '../../x' }],
                                 ['app.nope', {}], ['file.write', { name: 'agent', json: '{}' }],
                                 ['ui.openSettings', { pane: 'x', extra: 1 }], ['speech.transcribe', { audioId: 'u-00000000' }]]) {
        try { await call(cmd, args); out.refused.push('accepted ' + cmd); } catch (e) { out.refused.push(code(e)); }
      }

      const t0 = performance.now();
      await call('rec.start', { audioId });
      out.startMs = performance.now() - t0;
      await sleep(recordMs);
      out.recording = await call('rec.stop');
      out.levels = ev('level').length;
      out.device = ev('level').map(e => e[1].device).find(Boolean) ?? null;

      for (let i = 0; i < 1500 && !ev('transcript').some(e => e[1].audioId === audioId); i++) await sleep(100);
      const t = ev('transcript').find(e => e[1].audioId === audioId);
      out.transcript = t ? t[1] : null;

      const notes = JSON.parse(await call('file.read', { name: 'notes' }));
      notes.notes.push({ id: noteId, number: notes.nextNumber, rev: 1, sentRev: 0, deleted: false, page: 1,
        anchor: { x: 0.5, y: 0.3 }, context: { kind: 'none', text: '', start: 0, end: 0, before: '', after: '' },
        transcript: { text: out.transcript?.text ?? '', state: out.transcript?.text == null ? 'failed' : 'done',
                      edited: false, engine: out.transcript?.engine ?? null, locale: out.transcript?.locale ?? null },
        audio: { id: audioId, durationMs: out.recording.durationMs, silent: out.recording.silent },
        crop: null, replies: [], earlier: [] });
      notes.nextNumber += 1;
      try { await call('file.write', { name: 'notes', json: JSON.stringify(notes) }); out.written = true; }
      catch (e) { out.written = false; out.writeError = String(e.message ?? e); }

      const audio = await fetch('heresay://local/audio/' + audioId);
      out.audioStatus = audio.status;
      out.audioType = audio.headers.get('Content-Type');
      out.audioBytes = (await audio.arrayBuffer()).byteLength;
      const alias = await fetch('heresay://local/audio/' + audioId + '.m4a');
      out.aliasStatus = alias.status;
      out.aliasBytes = (await alias.arrayBuffer()).byteLength;
      const part = await fetch('heresay://local/audio/' + audioId, { headers: { Range: 'bytes=0-9' } });
      out.rangeStatus = part.status;
      out.rangeBytes = (await part.arrayBuffer()).byteLength;

      await call('rec.start', { audioId: cancelId });
      await sleep(300);
      await call('rec.cancel');
      try { await call('rec.cancel'); out.cancelled = false; } catch (e) { out.cancelled = code(e) === 'E_NOT_RECORDING'; }
      try { await call('speech.transcribe', { audioId: cancelId }); out.cancelled = false; } catch (e) { }
    } catch (e) {
      out.error = String(e && e.message ? e.message : e);
    }
    return out;
    """
}
