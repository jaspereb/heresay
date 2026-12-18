// Note status (PROTOCOL.md §6, protocol/vectors/status.json). The TypeScript twin is web/src/core/status.ts.
import Foundation

/// The fields of a note that its status depends on.
public struct NoteFacts: Equatable, Sendable {
    public var id: String
    public var number: Int
    public var rev: Int
    public var sentRev: Int
    public var deleted: Bool

    public init(id: String, number: Int, rev: Int, sentRev: Int, deleted: Bool) {
        self.id = id; self.number = number; self.rev = rev; self.sentRev = sentRev; self.deleted = deleted
    }
    public init(_ n: Note) { self.init(id: n.id, number: n.number, rev: n.rev, sentRev: n.sentRev, deleted: n.deleted) }

    public func isNamed(by ref: NoteRef) -> Bool {
        switch ref {
        case .number(let n): n == number
        case .id(let s): s == id
        }
    }
}

public enum StatusRules {
    /// The status of one note (PROTOCOL.md §6).
    ///
    /// `changes` and `messages` are agent.json's readable items (right shape, first of each id). The caller passes
    /// none when agent.json is missing or names another round. Items for other notes, or with `rev` above the
    /// note's `sentRev`, are skipped here.
    public static func status(of note: NoteFacts, send: SendInfo?, decisions: [String: Decision],
                              changes: [Change], messages: [Message], finished: Finished?) -> NoteStatus {
        if note.deleted { return .hidden }
        if note.sentRev == 0 || note.rev > note.sentRev { return .draft }
        let myChanges = changes.filter { note.isNamed(by: $0.note) && $0.rev <= note.sentRev }
        let myMessages = messages.filter { note.isNamed(by: $0.note) && $0.rev <= note.sentRev }
        let latestChanges = myChanges.filter { $0.rev == note.sentRev }
        let latestMessages = myMessages.filter { $0.rev == note.sentRev }
        if latestChanges.isEmpty && latestMessages.isEmpty {
            guard let finished, let send else { return .waiting }
            return finished.send >= send.seq ? .noReply : .waiting
        }
        if latestMessages.contains(where: { $0.kind == .question }) { return .question }
        if myChanges.contains(where: { decisions[$0.id] == nil }) { return .toReview }
        if !latestChanges.isEmpty { return .decided }
        if latestMessages.contains(where: { $0.kind == .decline }) { return .declined }
        return .answered
    }
}

/// One round's notes.json and agent.json together, with the rules applied: which agent items count, each note's
/// status, and what is still missing. The MCP tools and `check` both work from this.
public struct ReviewSnapshot: Sendable {
    public let notes: NotesFile
    /// nil when there is no agent.json yet.
    public let agent: AgentDocument?
    /// Agent items that count: right shape, first of their id, for a note that exists, `rev` not above its sentRev.
    public private(set) var changes: [Change] = []
    public private(set) var messages: [Message] = []
    /// Why other items don't count, for `check` and the app's [Details].
    public private(set) var itemProblems: [AgentProblem] = []

    public init(notes: NotesFile, agent: AgentDocument?) {
        self.notes = notes
        self.agent = agent
        guard let agent, agentIsForThisRound else { return }
        for e in agent.changes where e.value == nil {
            itemProblems.append(AgentProblem(line: e.line, item: e.label, message: e.problem ?? "can't be read"))
        }
        for e in agent.messages where e.value == nil {
            itemProblems.append(AgentProblem(line: e.line, item: e.label, message: e.problem ?? "can't be read"))
        }
        itemProblems += agent.duplicateProblems
        let lineOf = Dictionary(agent.changes.compactMap { e in e.id.map { ($0, e.line) } }, uniquingKeysWith: { a, _ in a })
            .merging(Dictionary(agent.messages.compactMap { e in e.id.map { ($0, e.line) } }, uniquingKeysWith: { a, _ in a })) { a, _ in a }
        func check(_ id: String, _ kind: String, _ ref: NoteRef, _ rev: Int) -> Bool {
            guard let note = note(ref) else {
                itemProblems.append(AgentProblem(line: lineOf[id] ?? nil, item: "\(kind) \(id)", message: "there is no \(ref.label) in notes.json"))
                return false
            }
            guard rev <= note.sentRev else {
                let why = note.sentRev == 0 ? "note \(note.number) hasn't been sent to you yet"
                    : "\"rev\" is \(rev) but note \(note.number)'s sentRev is \(note.sentRev); use \(note.sentRev)"
                itemProblems.append(AgentProblem(line: lineOf[id] ?? nil, item: "\(kind) \(id)", message: why))
                return false
            }
            return true
        }
        changes = agent.readableChanges.filter { check($0.id, "change", $0.note, $0.rev) }
        messages = agent.readableMessages.filter { check($0.id, "message", $0.note, $0.rev) }
    }

    /// True when agent.json exists and its `round` is this round. Otherwise it is ignored as a whole.
    public var agentIsForThisRound: Bool { agent?.round == notes.round.n }
    public var step: SendInfo.Step? { notes.send?.next }
    public var finished: Finished? { agentIsForThisRound ? agent?.finished : nil }

    /// The note a number or id names (deleted ones too).
    public func note(_ ref: NoteRef) -> Note? { notes.notes.first { NoteFacts($0).isNamed(by: ref) } }

    public func status(_ note: Note) -> NoteStatus {
        StatusRules.status(of: NoteFacts(note), send: notes.send, decisions: notes.decisions,
                           changes: changes, messages: messages, finished: finished)
    }

    /// The counting items for one note, in file order.
    public func items(for note: Note) -> (changes: [Change], messages: [Message]) {
        let f = NoteFacts(note)
        return (changes.filter { f.isNamed(by: $0.note) }, messages.filter { f.isNamed(by: $0.note) })
    }

    /// Sent, not deleted, and nothing yet at its sentRev.
    public func needsReply(_ note: Note) -> Bool {
        guard !note.deleted, note.sentRev > 0 else { return false }
        let (c, m) = items(for: note)
        return !c.contains { $0.rev == note.sentRev } && !m.contains { $0.rev == note.sentRev }
    }

    /// Notes the agent can work on: sent and not deleted, in number order.
    public var sentNotes: [Note] { notes.notes.filter { !$0.deleted && $0.sentRev > 0 }.sorted { $0.number < $1.number } }

    /// Accepted changes that the apply step must handle: accepted, on a note that isn't deleted.
    public var acceptedChanges: [Change] {
        changes.filter { c in notes.decisions[c.id]?.verdict == .accepted && !(note(c.note)?.deleted ?? true) }
    }
}
