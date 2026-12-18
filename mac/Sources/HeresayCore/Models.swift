// Heresay protocol, format 1: the files in a review folder as Codable models.
// Source of truth: protocol/PROTOCOL.md and protocol/schema/*.schema.json. Keep this file in step with them.
//
// Decoding ignores unknown keys (PROTOCOL.md §2). Decoding is strict about the keys it knows: one malformed agent item
// fails the whole AgentFile. Code that must skip bad items one by one (PROTOCOL.md §8) reads them individually.
// Encoding writes `null` for the nullable fields the schemas require, so encoded files validate.

import Foundation

public enum ProtocolFormat {
    public static let current = 1
}

/// Limits from PROTOCOL.md §2.
public enum ProtocolLimits {
    public static let jsonBytes = 5 * 1024 * 1024
    public static let textJsonBytes = 20 * 1024 * 1024
    public static let cropBytes = 2 * 1024 * 1024
    public static let notes = 2000
    public static let changesPerRound = 500
    public static let text = 20_000
    public static let replacement = 10_000
    public static let quoteMinCodePoints = 3
}

/// Id patterns from PROTOCOL.md §2.
public enum ProtocolID {
    public static let review = #"^h-[0-9a-z]{8}$"#
    public static let note = #"^n-[0-9a-z]{8}$"#
    public static let reply = #"^u-[0-9a-z]{8}$"#
    public static let noteAudio = #"^n-[0-9a-z]{8}-[1-9][0-9]{0,3}$"#
    public static let change = #"^r[1-9][0-9]{0,5}-c[1-9][0-9]{0,5}$"#
    public static let message = #"^r[1-9][0-9]{0,5}-m[1-9][0-9]{0,5}$"#

    public static func matches(_ value: String, _ pattern: String) -> Bool {
        // The match must cover the whole string: ICU's `$` also matches before a final newline.
        guard let r = value.range(of: pattern, options: .regularExpression) else { return false }
        return r.lowerBound == value.startIndex && r.upperBound == value.endIndex
    }
}

// MARK: - Shared shapes

/// A pin's tip `{x, y}` or a box `{x, y, w, h}`, as page fractions from the top-left.
public struct Anchor: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var w: Double?
    public var h: Double?
    public var isBox: Bool { w != nil && h != nil }
    public init(x: Double, y: Double, w: Double? = nil, h: Double? = nil) {
        self.x = x; self.y = y; self.w = w; self.h = h
    }
}

/// A box as page fractions (an agent change's `area`).
public struct Area: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double
    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x; self.y = y; self.w = w; self.h = h
    }
}

/// A note's number or its id.
public enum NoteRef: Codable, Equatable, Hashable, Sendable {
    case number(Int)
    case id(String)

    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let n = try? c.decode(Int.self) { self = .number(n); return }
        self = .id(try c.decode(String.self))
    }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .number(let n): try c.encode(n)
        case .id(let s): try c.encode(s)
        }
    }
    public func refers(to note: Note) -> Bool {
        switch self {
        case .number(let n): n == note.number
        case .id(let s): s == note.id
        }
    }
}

// MARK: - notes.json (PROTOCOL.md §3)

public struct NotesFile: Codable, Equatable, Sendable {
    public var format: Int
    public var app: String
    public var review: Review
    public var round: Round
    public var send: SendInfo?
    public var nextNumber: Int
    public var notes: [Note]
    public var decisions: [String: Decision]
    public var check: [CheckItem]

    public struct Review: Codable, Equatable, Sendable {
        public var id: String
        /// "../<name>.pdf" beside the PDF, or its absolute path in the fallback folder.
        public var pdf: String
        public init(id: String, pdf: String) { self.id = id; self.pdf = pdf }
    }
    public struct Round: Codable, Equatable, Sendable {
        public var n: Int
        public var pdfSha256: String
        public init(n: Int, pdfSha256: String) { self.n = n; self.pdfSha256 = pdfSha256 }
    }

    public init(format: Int = ProtocolFormat.current, app: String, review: Review, round: Round, send: SendInfo?,
                nextNumber: Int, notes: [Note], decisions: [String: Decision] = [:], check: [CheckItem] = []) {
        self.format = format; self.app = app; self.review = review; self.round = round; self.send = send
        self.nextNumber = nextNumber; self.notes = notes; self.decisions = decisions; self.check = check
    }

    enum CodingKeys: String, CodingKey { case format, app, review, round, send, nextNumber, notes, decisions, check }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(format, forKey: .format)
        try c.encode(app, forKey: .app)
        try c.encode(review, forKey: .review)
        try c.encode(round, forKey: .round)
        try c.encode(send, forKey: .send) // null before the first Send
        try c.encode(nextNumber, forKey: .nextNumber)
        try c.encode(notes, forKey: .notes)
        try c.encode(decisions, forKey: .decisions)
        try c.encode(check, forKey: .check)
    }
}

public struct SendInfo: Codable, Equatable, Sendable {
    public enum Step: String, Codable, Sendable { case answer, apply }
    public var seq: Int
    public var next: Step
    public init(seq: Int, next: Step) { self.seq = seq; self.next = next }
}

public struct Note: Codable, Equatable, Sendable {
    public var id: String
    public var number: Int
    public var rev: Int
    public var sentRev: Int
    public var deleted: Bool
    /// nil for a whole-document note (then anchor, context and crop are nil too).
    public var page: Int?
    public var anchor: Anchor?
    /// Set on a carried note whose text wasn't found in the new version.
    public var anchorStale: Bool?
    public var context: NoteContext?
    public var transcript: Transcript
    public var audio: NoteAudio?
    public var crop: String?
    public var replies: [Reply]
    public var earlier: [EarlierItem]

    public init(id: String, number: Int, rev: Int = 1, sentRev: Int = 0, deleted: Bool = false, page: Int?,
                anchor: Anchor?, anchorStale: Bool? = nil, context: NoteContext?, transcript: Transcript,
                audio: NoteAudio? = nil, crop: String? = nil, replies: [Reply] = [], earlier: [EarlierItem] = []) {
        self.id = id; self.number = number; self.rev = rev; self.sentRev = sentRev; self.deleted = deleted
        self.page = page; self.anchor = anchor; self.anchorStale = anchorStale; self.context = context
        self.transcript = transcript; self.audio = audio; self.crop = crop; self.replies = replies; self.earlier = earlier
    }

    enum CodingKeys: String, CodingKey {
        case id, number, rev, sentRev, deleted, page, anchor, anchorStale, context, transcript, audio, crop, replies, earlier
    }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(number, forKey: .number)
        try c.encode(rev, forKey: .rev)
        try c.encode(sentRev, forKey: .sentRev)
        try c.encode(deleted, forKey: .deleted)
        try c.encode(page, forKey: .page)
        try c.encode(anchor, forKey: .anchor)
        try c.encodeIfPresent(anchorStale, forKey: .anchorStale)
        try c.encode(context, forKey: .context)
        try c.encode(transcript, forKey: .transcript)
        try c.encode(audio, forKey: .audio)
        try c.encode(crop, forKey: .crop)
        try c.encode(replies, forKey: .replies)
        try c.encode(earlier, forKey: .earlier)
    }
}

/// The nearby text saved with a note (PROTOCOL.md §9.4).
public struct NoteContext: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case row, sentence, box, none }
    public var kind: Kind
    /// sentence and box: the page text from start to end; row: the cells joined by " | "; none: "".
    public var text: String
    public var start: Int
    public var end: Int
    public var before: String
    public var after: String
    public init(kind: Kind, text: String, start: Int, end: Int, before: String, after: String) {
        self.kind = kind; self.text = text; self.start = start; self.end = end; self.before = before; self.after = after
    }
}

public enum TranscriptState: String, Codable, Sendable { case pending, done, failed }

public struct Transcript: Codable, Equatable, Sendable {
    public var text: String
    public var state: TranscriptState
    /// True once the user changed the words, and for typed notes.
    public var edited: Bool
    public var engine: String?
    public var locale: String?
    public init(text: String, state: TranscriptState, edited: Bool, engine: String? = nil, locale: String? = nil) {
        self.text = text; self.state = state; self.edited = edited; self.engine = engine; self.locale = locale
    }
    enum CodingKeys: String, CodingKey { case text, state, edited, engine, locale }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(text, forKey: .text)
        try c.encode(state, forKey: .state)
        try c.encode(edited, forKey: .edited)
        try c.encode(engine, forKey: .engine)
        try c.encode(locale, forKey: .locale)
    }
}

public struct NoteAudio: Codable, Equatable, Sendable {
    public var id: String
    public var durationMs: Int
    public var silent: Bool
    public init(id: String, durationMs: Int, silent: Bool) { self.id = id; self.durationMs = durationMs; self.silent = silent }
}

public struct Reply: Codable, Equatable, Sendable {
    public var id: String
    /// The note's rev after this reply was added.
    public var rev: Int
    public var text: String
    /// The reply's own id when it was spoken, else nil.
    public var audio: String?
    /// Transcription state of a spoken reply; nil means done.
    public var state: TranscriptState?
    public init(id: String, rev: Int, text: String, audio: String? = nil, state: TranscriptState? = nil) {
        self.id = id; self.rev = rev; self.text = text; self.audio = audio; self.state = state
    }
    enum CodingKeys: String, CodingKey { case id, rev, text, audio, state }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(rev, forKey: .rev)
        try c.encode(text, forKey: .text)
        try c.encode(audio, forKey: .audio)
        try c.encodeIfPresent(state, forKey: .state)
    }
}

public struct EarlierItem: Codable, Equatable, Sendable {
    public enum From: String, Codable, Sendable { case agent, you }
    public enum Kind: String, Codable, Sendable { case answer, question, decline, change }
    public var round: Int
    public var from: From
    public var kind: Kind?
    public var text: String
    public init(round: Int, from: From, kind: Kind? = nil, text: String) {
        self.round = round; self.from = from; self.kind = kind; self.text = text
    }
}

public struct Decision: Codable, Equatable, Sendable {
    public enum Verdict: String, Codable, Sendable { case accepted, rejected }
    public var verdict: Verdict
    public init(verdict: Verdict) { self.verdict = verdict }
}

public struct CheckItem: Codable, Equatable, Sendable {
    public var change: String
    public var page: Int
    public var quote: String
    public var replacement: String
    public var found: Bool
    public init(change: String, page: Int, quote: String, replacement: String, found: Bool) {
        self.change = change; self.page = page; self.quote = quote; self.replacement = replacement; self.found = found
    }
}

// MARK: - text.json (PROTOCOL.md §4)

public struct TextFile: Codable, Equatable, Sendable {
    public var format: Int
    public var pdfSha256: String
    public var extractor: String
    public var pages: [TextPage]
    public init(format: Int = ProtocolFormat.current, pdfSha256: String, extractor: String, pages: [TextPage]) {
        self.format = format; self.pdfSha256 = pdfSha256; self.extractor = extractor; self.pages = pages
    }
}

public struct TextPage: Codable, Equatable, Sendable {
    public var n: Int
    public var w: Double
    public var h: Double
    /// getTextContent() item strs joined, with "\n" after each hasEOL. Offsets into it are UTF-16 code units.
    public var text: String
    public init(n: Int, w: Double, h: Double, text: String) { self.n = n; self.w = w; self.h = h; self.text = text }
}

// MARK: - agent.json (PROTOCOL.md §5)

public struct AgentFile: Codable, Equatable, Sendable {
    public var format: Int
    public var round: Int
    public var agent: AgentInfo?
    public var changes: [Change]
    public var messages: [Message]
    public var finished: Finished?
    public var applied: [String: AppliedResult]

    public init(format: Int = ProtocolFormat.current, round: Int, agent: AgentInfo? = nil, changes: [Change] = [],
                messages: [Message] = [], finished: Finished? = nil, applied: [String: AppliedResult] = [:]) {
        self.format = format; self.round = round; self.agent = agent; self.changes = changes
        self.messages = messages; self.finished = finished; self.applied = applied
    }

    enum CodingKeys: String, CodingKey { case format, round, agent, changes, messages, finished, applied }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        format = try c.decode(Int.self, forKey: .format)
        round = try c.decode(Int.self, forKey: .round)
        agent = try c.decodeIfPresent(AgentInfo.self, forKey: .agent)
        changes = try c.decodeIfPresent([Change].self, forKey: .changes) ?? []
        messages = try c.decodeIfPresent([Message].self, forKey: .messages) ?? []
        finished = try c.decodeIfPresent(Finished.self, forKey: .finished)
        applied = try c.decodeIfPresent([String: AppliedResult].self, forKey: .applied) ?? [:]
    }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(format, forKey: .format)
        try c.encode(round, forKey: .round)
        try c.encodeIfPresent(agent, forKey: .agent)
        try c.encode(changes, forKey: .changes)
        try c.encode(messages, forKey: .messages)
        try c.encode(finished, forKey: .finished)
        try c.encode(applied, forKey: .applied)
    }
}

public struct AgentInfo: Codable, Equatable, Sendable {
    public var name: String
    public var source: String?
    public var build: String?
    public init(name: String, source: String? = nil, build: String? = nil) { self.name = name; self.source = source; self.build = build }
}

/// A change: either `quote` + `replacement` (`""` deletes), or `describe` with an optional `area`.
public struct Change: Codable, Equatable, Sendable {
    public var id: String
    public var note: NoteRef
    public var rev: Int
    public var page: Int?
    public var quote: String?
    public var replacement: String?
    public var describe: String?
    public var area: Area?
    public var why: String?

    public var isQuote: Bool { quote != nil && replacement != nil && describe == nil }
    public var isDescribe: Bool { describe != nil && quote == nil && replacement == nil }

    public init(id: String, note: NoteRef, rev: Int, page: Int?, quote: String? = nil, replacement: String? = nil,
                describe: String? = nil, area: Area? = nil, why: String? = nil) {
        self.id = id; self.note = note; self.rev = rev; self.page = page; self.quote = quote
        self.replacement = replacement; self.describe = describe; self.area = area; self.why = why
    }
}

public struct Message: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case answer, question, decline }
    public var id: String
    public var note: NoteRef
    public var rev: Int
    public var kind: Kind
    public var text: String
    public init(id: String, note: NoteRef, rev: Int, kind: Kind, text: String) {
        self.id = id; self.note = note; self.rev = rev; self.kind = kind; self.text = text
    }
}

public struct Finished: Codable, Equatable, Sendable {
    public var send: Int
    public var summary: String
    public init(send: Int, summary: String) { self.send = send; self.summary = summary }
}

public struct AppliedResult: Codable, Equatable, Sendable {
    public var ok: Bool
    public var reason: String?
    public init(ok: Bool, reason: String? = nil) { self.ok = ok; self.reason = reason }
}

// MARK: - Status (PROTOCOL.md §6)

public enum NoteStatus: String, Codable, Sendable, CaseIterable {
    case hidden, draft, waiting
    case noReply = "no-reply"
    case question
    case toReview = "to-review"
    case decided, declined, answered

    /// The statuses whose notes carry over to the next round (PROTOCOL.md §7).
    public var carries: Bool { [.draft, .waiting, .noReply, .question, .toReview].contains(self) }
}
