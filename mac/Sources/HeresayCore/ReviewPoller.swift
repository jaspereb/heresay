// The 1 s poll (ARCHITECTURE §4 "Polling, not FSEvents"): agent.json changed → agentChanged; the live PDF steady for
// two polls with a new hash → pdfChanged; folder deleted → restored from backup → folderRestored.
import Foundation

/// What a poll found. The app turns each into a `HostEvents` event of the same name.
public enum ReviewEvent: Equatable, Sendable {
    /// agent.json was created, changed or removed.
    case agentChanged
    /// The live PDF settled with a hash that differs from the round's copy: a new version is ready.
    case pdfChanged(sha256: String)
    /// The folder (or notes.json) was deleted and has been put back from the backup.
    case folderRestored
}

public final class ReviewPoller: @unchecked Sendable {
    public let folder: ReviewFolder
    private let lock = NSLock()
    private var agentStamp: FileStamp?
    private var pdfStamp: FileStamp?
    private var pdfSteady = 0
    private var hashedStamp: FileStamp?
    private var reported: String?

    /// Starts from the folder as it is now: the PDF's current state counts as seen (the session already reports
    /// `incomingSha256`), and so does agent.json.
    public init(folder: ReviewFolder) {
        self.folder = folder
        agentStamp = SafeFile.stamp(folder.url(.agent))
        pdfStamp = SafeFile.stamp(folder.pdfURL)
        hashedStamp = pdfStamp
        reported = try? folder.incomingSha256()
    }

    /// Call about once a second, off the main thread: it may hash the PDF. Returns what changed since the last call.
    public func poll() -> [ReviewEvent] {
        lock.lock()
        defer { lock.unlock() }
        var events: [ReviewEvent] = []

        let notesMissing = SafeFile.kind(folder.url(.notes)) == .missing
            && SafeFile.kind(folder.folderURL.appendingPathComponent(".next")) == .missing
        if SafeFile.kind(folder.folderURL) != .folder || notesMissing {
            guard folder.restoreFromBackup() else { return [] }
            // The app reloads everything after a restore, so a restored agent.json isn't reported separately.
            agentStamp = SafeFile.stamp(folder.url(.agent))
            return [.folderRestored]
        }

        let agent = SafeFile.stamp(folder.url(.agent))
        if agent != agentStamp {
            agentStamp = agent
            events.append(.agentChanged)
        }

        let pdf = SafeFile.stamp(folder.pdfURL)
        if pdf != pdfStamp {
            pdfStamp = pdf
            pdfSteady = 0
        } else if pdf != nil {
            pdfSteady += 1
        }
        if let pdf, pdfSteady >= 1, pdf != hashedStamp {
            hashedStamp = pdf
            if let sha = try? folder.liveSha256() {
                if sha == folder.roundPDFSha256 {
                    reported = nil
                } else if sha != reported {
                    reported = sha
                    events.append(.pdfChanged(sha256: sha))
                }
            }
        }
        return events
    }
}
