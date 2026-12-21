// Backup and restore (ARCHITECTURE §4 "Backup"): the folder, minus crops/, mirrored to
// ~/Library/Application Support/Heresay/Backups/<review id>-<folder key>/ (the key is the first 8 hex of the SHA-256
// of the folder's path, so two copies of one review keep apart). An agent's build that deletes the folder
// (`rm -rf out/`) loses nothing: the poller puts it back.
import Foundation

extension ReviewFolder {
    /// The backup's own record: where the folder lives, and the stamp of every file it holds.
    static let backupRecord = ".backup.json"

    /// Top-level files that may legitimately disappear (agent.json at a round start). notes.json is never removed
    /// from a backup.
    private static let mirroredTopFiles: Set<String> = ["text.json", "agent.json", "AGENT-INSTRUCTIONS.md", ".gitignore"]

    /// Mirrors the folder (minus `crops/`) into `backupURL`. Call after app writes (debounced about 2 s), after each
    /// new recording and after a round start. Copies only what changed (by size, mtime and inode); `audio/` and
    /// `history/` only grow. Skips silently while notes.json is missing, so a half-deleted folder never wipes the
    /// backup.
    public func backup() throws {
        do {
            guard SafeFile.kind(url(.notes)) == .file else { return }
            guard let dest = backupURL else { throw ReviewError(.invalid, "bad review id") }
            try SafeFile.makeFolders(dest)
            let recordURL = dest.appendingPathComponent(Self.backupRecord)
            var record = Self.readRecord(recordURL)
            var seen = Set<String>()
            for rel in Self.files(in: folderURL, skipTop: ["crops", ".next", ".agent.lock"]) {
                if rel.hasSuffix(".caf") { continue }   // a take still being recorded; its .m4a is backed up when done
                seen.insert(rel)
                let src = folderURL.appendingPathComponent(rel)
                guard let stamp = SafeFile.stamp(src) else { continue }
                let key = "\(stamp.size):\(stamp.mtimeNs):\(stamp.inode)"
                let dst = dest.appendingPathComponent(rel)
                if record.files[rel] == key, SafeFile.kind(dst) == .file { continue }
                try SafeFile.makeFolders(dst.deletingLastPathComponent())
                try SafeFile.copy(src, to: dst)
                record.files[rel] = key
            }
            for name in Self.mirroredTopFiles where !seen.contains(name) {
                SafeFile.remove(dest.appendingPathComponent(name))
                record.files[name] = nil
            }
            record.folder = folderURL.path
            record.pdf = pdfURL.path
            let data = try JSONSerialization.data(withJSONObject: ["format": 1, "folder": record.folder, "pdf": record.pdf,
                                                                   "files": record.files], options: [.sortedKeys])
            try SafeFile.write(data, to: recordURL)
        } catch {
            throw ReviewError.from(error)
        }
    }

    /// Puts back whatever is missing from the folder (all of it, if the folder was deleted) from the backup.
    /// Returns true when it restored anything. Returns false, doing nothing, when there is no backup or when the
    /// PDF's own folder is gone too (a build that deleted `out/`): call again once it is back.
    public func restoreFromBackup() -> Bool {
        let parent = folderURL.deletingLastPathComponent()
        guard SafeFile.kind(parent) == .folder, let backup = backupURL, SafeFile.kind(backup) == .folder else { return false }
        return Self.restoreMissing(folder: folderURL, from: backup)
    }

    /// Copies every file in `backup` that is missing from `folder`. True if anything was copied.
    static func restoreMissing(folder: URL, from backup: URL?) -> Bool {
        guard let backup, SafeFile.kind(backup) == .folder else { return false }
        guard (try? SafeFile.makeFolder(folder)) != nil else { return false }
        var restored = false
        for rel in files(in: backup, skipTop: [backupRecord]) {
            let dst = folder.appendingPathComponent(rel)
            guard SafeFile.kind(dst) == .missing else { continue }
            do {
                try SafeFile.makeFolders(dst.deletingLastPathComponent())
                try SafeFile.copy(backup.appendingPathComponent(rel), to: dst)
                restored = true
            } catch {
                continue
            }
        }
        return restored
    }

    /// The backup made from `folder`: its name ends in the folder's key and its record names the folder.
    static func backupFor(folder: URL, paths: HeresayPaths) -> URL? {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: paths.backups.path)) ?? []
        let key = "-" + HeresayPaths.folderKey(folder)
        for name in names.sorted() where name.hasSuffix(key) {
            let id = String(name.dropLast(key.count))
            guard let dir = paths.backup(reviewID: id, folder: folder), dir.lastPathComponent == name,
                  SafeFile.kind(dir) == .folder else { continue }
            if readRecord(dir.appendingPathComponent(backupRecord)).folder == folder.path { return dir }
        }
        return nil
    }

    private struct Record { var folder = ""; var pdf = ""; var files: [String: String] = [:] }

    private static func readRecord(_ url: URL) -> Record {
        guard let data = try? SafeFile.read(url, maxBytes: 4 << 20),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return Record() }
        return Record(folder: obj["folder"] as? String ?? "", pdf: obj["pdf"] as? String ?? "",
                      files: obj["files"] as? [String: String] ?? [:])
    }

    /// Relative paths of the regular files under `root`, never following a symlink. Skips the named top-level
    /// entries and leftover temporary files.
    static func files(in root: URL, skipTop: Set<String>) -> [String] {
        var out: [String] = []
        func walk(_ dir: URL, _ prefix: String) {
            let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
            for name in names.sorted() {
                if prefix.isEmpty && skipTop.contains(name) { continue }
                if name.hasPrefix(".") && name.contains(".tmp-") { continue }
                let u = dir.appendingPathComponent(name)
                switch SafeFile.kind(u) {
                case .file: out.append(prefix + name)
                case .folder: walk(u, prefix + name + "/")
                default: continue
                }
            }
        }
        walk(root, "")
        return out
    }
}

/// Fills the AGENT-INSTRUCTIONS.md template (PROTOCOL.md §11). The template puts `{{helperPath}}` and
/// `{{folderPath}}` inside single quotes on a shell line, so each `'` in them becomes `'\''`: a file name such as
/// `$(rm -rf ~).pdf` stays a name when the agent runs the line. `{{pdfName}}` sits in a code span, so control
/// characters (a line break could start new instructions) and backticks become spaces.
///
/// Every replacement here is `.literal`: it matches code units, not whole characters. Without it, a `'` or `` ` ``
/// followed by a combining mark (U+0301) is one character that doesn't equal `'`, so it would slip through unescaped
/// and a crafted folder name could run a command when the agent runs the check line.
public enum AgentInstructions {
    public static func fill(_ template: String, pdfName: String, helperPath: String, folderPath: String) -> String {
        template.replacingOccurrences(of: "{{pdfName}}", with: inline(pdfName), options: .literal)
            .replacingOccurrences(of: "{{helperPath}}", with: shellSingleQuoted(oneLine(helperPath)), options: .literal)
            .replacingOccurrences(of: "{{folderPath}}", with: shellSingleQuoted(oneLine(folderPath)), options: .literal)
    }

    /// The inside of a single-quoted shell word: every `'` (even one a combining mark follows) becomes `'\''`.
    public static func shellSingleQuoted(_ s: String) -> String {
        s.replacingOccurrences(of: "'", with: #"'\''"#, options: .literal)
    }

    static func inline(_ s: String) -> String { oneLine(s).replacingOccurrences(of: "`", with: " ", options: .literal) }

    /// Control, line and paragraph separators and format characters (bidi overrides, zero-width) become spaces, so a
    /// file name can't add a line of its own to the instructions. (A path changed this way makes the check line fail.)
    static func oneLine(_ s: String) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.map { u in
            switch u.properties.generalCategory {
            case .control, .lineSeparator, .paragraphSeparator, .format: " "
            default: u
            }
        }))
    }
}
