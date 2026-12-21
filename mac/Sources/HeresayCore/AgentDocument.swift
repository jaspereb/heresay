// agent.json read leniently (PROTOCOL.md §5, §8): a bad item is skipped and reported, never fatal. The MCP server,
// `check` and the status rules all read it through this type, so they agree on what counts.
import Foundation

/// One problem in agent.json, with the line it starts on when known.
public struct AgentProblem: Equatable, Sendable, CustomStringConvertible {
    public var line: Int?
    /// "change r1-c3", "message r1-m2", "changes[4]", or "" for the file itself.
    public var item: String
    public var message: String
    public init(line: Int?, item: String, message: String) { self.line = line; self.item = item; self.message = message }

    /// `agent.json line 14: change r1-c3: quote not found on page 1. …`
    public var description: String {
        let at = line.map { "agent.json line \($0)" } ?? "agent.json"
        return item.isEmpty ? "\(at): \(message)" : "\(at): \(item): \(message)"
    }
}

/// An item from agent.json's `changes` or `messages`, with where it is and whether it could be read.
public struct AgentEntry<T: Sendable>: Sendable {
    public var index: Int
    public var line: Int?
    /// nil when the item's shape is wrong; `problem` then says why.
    public var value: T?
    public var problem: String?
    /// The item's id if it has a readable one, for messages.
    public var id: String?

    public var label: String {
        let kind = T.self == Change.self ? "change" : "message"
        if let id { return "\(kind) \(id)" }
        return "\(kind == "change" ? "changes" : "messages")[\(index)]"
    }
}

/// agent.json's items that count, and why the others don't (`AgentDocument.index(notes:)`).
public struct AgentIndex: Sendable {
    /// In file order.
    public var changes: [Change] = []
    public var messages: [Message] = []
    public var problems: [AgentProblem] = []
}

public struct AgentDocument: Sendable {
    /// The whole file, so it can be rewritten without losing keys the agent added.
    public private(set) var json: JSONObject
    public private(set) var lines: [String: Int]
    public private(set) var changes: [AgentEntry<Change>] = []
    public private(set) var messages: [AgentEntry<Message>] = []
    /// File-level problems (missing or wrong `format`, `round`, `finished`, `applied`).
    public private(set) var fileProblems: [AgentProblem] = []

    public var format: Int? { json["format"]?.int }
    public var round: Int? { json["round"]?.int }
    /// `source` and `build` that are `""` (or only spaces) count as not given.
    public var agent: AgentInfo? {
        guard let o = json["agent"]?.object, let name = o["name"]?.string else { return nil }
        return AgentInfo(name: name, source: Self.given(o["source"]), build: Self.given(o["build"]))
    }

    /// A `source` or `build` string, or nil when it is missing, not text, or blank.
    static func given(_ v: JSON?) -> String? {
        guard let s = v?.string, !isBlank(s) else { return nil }
        return s
    }
    public var finished: Finished? {
        guard let o = json["finished"]?.object, let send = o["send"]?.int else { return nil }
        return Finished(send: send, summary: o["summary"]?.string ?? "")
    }
    public var applied: [String: AppliedResult] {
        var out: [String: AppliedResult] = [:]
        for (k, v) in json["applied"]?.object ?? JSONObject() {
            if let ok = v["ok"]?.bool { out[k] = AppliedResult(ok: ok, reason: v["reason"]?.string) }
        }
        return out
    }

    /// A new, empty agent.json for `round`.
    public init(round: Int) {
        var o = JSONObject()
        o["format"] = JSON(ProtocolFormat.current)
        o["round"] = JSON(round)
        self.init(json: o, lines: [:])
    }

    /// agent.json isn't UTF-8 (PROTOCOL.md §13.4), for example UTF-16 from Windows PowerShell 5.
    public struct NotUTF8: Error, Equatable, Sendable {
        public static let message = "agent.json isn't UTF-8. Write it as UTF-8 (in PowerShell: Set-Content -Encoding utf8)."
        public init() {}
    }

    /// agent.json's text as UTF-8 bytes (PROTOCOL.md §13.4): a UTF-8 byte order mark at the start is skipped. nil when
    /// the bytes aren't UTF-8, or hold a NUL byte (UTF-16 without a byte order mark; JSON never has one).
    public static func utf8Body(_ data: Data) -> Data? {
        let body = data.starts(with: [0xEF, 0xBB, 0xBF]) ? data.dropFirst(3) : data[...]
        guard !body.contains(0), String(validating: body, as: UTF8.self) != nil else { return nil }
        return Data(body)
    }

    /// Parses agent.json. Throws `NotUTF8` when it isn't UTF-8, and `JSONParseError` when it isn't JSON at all.
    public init(data: Data) throws {
        guard let body = Self.utf8Body(data) else { throw NotUTF8() }
        let parsed = try JSONParser.parse(body)
        guard case .object(let o) = parsed.value else {
            throw JSONParseError(line: 1, column: 1, message: "agent.json must be a JSON object: { … }")
        }
        self.init(json: o, lines: parsed.lines)
    }

    public init(json: JSONObject, lines: [String: Int]) {
        self.json = json
        self.lines = lines
        reread()
    }

    /// The file as Heresay writes it: one item per line.
    public var data: Data { Data(JSON.object(json).lines.utf8) }

    // MARK: Changing it (the MCP tools)

    public mutating func setAgent(_ info: AgentInfo) {
        var o = json["agent"]?.object ?? JSONObject()
        o["name"] = JSON(info.name)
        for (key, value) in [("source", info.source), ("build", info.build)] {
            if let value {
                o[key] = JSON(value)
            } else if let s = o[key]?.string, Self.isBlank(s) {
                o[key] = nil // "" is not a command: don't keep it
            }
        }
        json["agent"] = .object(o)
        reorder()
    }

    public mutating func append(_ change: Change) {
        var a = json["changes"]?.array ?? []
        a.append(Self.encode(change))
        json["changes"] = .array(a)
        reorder()
        reread()
    }

    public mutating func append(_ message: Message) {
        var a = json["messages"]?.array ?? []
        a.append(Self.encode(message))
        json["messages"] = .array(a)
        reorder()
        reread()
    }

    public mutating func setFinished(_ f: Finished) {
        json["finished"] = JSON(["send": JSON(f.send), "summary": JSON(f.summary)])
        reorder()
    }

    public mutating func setApplied(_ id: String, _ r: AppliedResult) {
        var o = json["applied"]?.object ?? JSONObject()
        var v = JSONObject()
        v["ok"] = JSON(r.ok)
        if let reason = r.reason { v["reason"] = JSON(reason) }
        o[id] = .object(v)
        json["applied"] = .object(o)
        reorder()
    }

    /// The next free id `r<round>-c<k>` or `r<round>-m<k>`: one above the highest k used in this round.
    /// `avoiding` adds ids used elsewhere, such as the user's decisions, so a deleted agent.json can't hand an old
    /// verdict to a new change.
    public func nextID(kind: Character, round: Int, avoiding: some Sequence<String> = [String]()) -> String {
        let prefix = "r\(round)-\(kind)"
        let used = ((kind == "c" ? (json["changes"]?.array ?? []) : (json["messages"]?.array ?? []))
            .compactMap { $0["id"]?.string } + Array(avoiding))
            .filter { $0.hasPrefix(prefix) }
            .compactMap { Int($0.dropFirst(prefix.count)) }
        return "\(prefix)\((used.max() ?? 0) + 1)"
    }

    // MARK: Reading

    /// The items that count for these notes, and why the others don't (PROTOCOL.md §6, §8). The same rules, in the
    /// same order, as `indexAgent` in web/src/core/status.ts, tested by protocol/vectors/status.json:
    /// 1. an item that isn't an object, or has a bad id, is skipped;
    /// 2. the first item with an id claims it, even if it is bad for another reason; later ones are skipped;
    /// 3. then the note must exist and `rev` must be 1 to its `sentRev`;
    /// 4. then the item's own fields (blank text, an empty quote, limits);
    /// 5. changes after the round's first 500 that count are skipped.
    public func index(notes: [NoteFacts]) -> AgentIndex {
        var out = AgentIndex()
        var seen = Set<String>()
        // As in TypeScript, a later note with the same number or id wins.
        let byNumber = Dictionary(notes.map { ($0.number, $0) }, uniquingKeysWith: { _, last in last })
        let byID = Dictionary(notes.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        func claim<T>(_ e: AgentEntry<T>, _ kind: String, _ value: JSON) -> NoteFacts? {
            guard let id = e.id else {
                out.problems.append(AgentProblem(line: e.line, item: e.label, message: e.problem ?? "can't be read"))
                return nil
            }
            guard seen.insert(id).inserted else {
                out.problems.append(AgentProblem(line: e.line, item: "\(kind) \(id)", message: "this id is used twice; give it a new one (only the first is used)"))
                return nil
            }
            guard let ref = Self.readNoteRef(value["note"]) else {
                out.problems.append(AgentProblem(line: e.line, item: "\(kind) \(id)", message: "\"note\" must be the note's number or its id"))
                return nil
            }
            let named: NoteFacts? = switch ref {
            case .number(let n): byNumber[n]
            case .id(let id): byID[id]
            }
            guard let note = named else {
                out.problems.append(AgentProblem(line: e.line, item: "\(kind) \(id)", message: "there is no \(ref.label) in notes.json"))
                return nil
            }
            guard let rev = value["rev"]?.int, rev >= 1, rev <= note.sentRev else {
                let why = note.sentRev == 0 ? "note \(note.number) hasn't been sent to you yet"
                    : "\"rev\" is \(value["rev"]?.int.map(String.init) ?? "not a whole number") but note \(note.number)'s sentRev is \(note.sentRev); use \(note.sentRev)"
                out.problems.append(AgentProblem(line: e.line, item: "\(kind) \(id)", message: why))
                return nil
            }
            guard e.value != nil else {
                out.problems.append(AgentProblem(line: e.line, item: "\(kind) \(id)", message: e.problem ?? "can't be read"))
                return nil
            }
            return note
        }
        let changeItems = json["changes"]?.array ?? []
        for e in changes {
            guard claim(e, "change", changeItems[e.index]) != nil, let c = e.value else { continue }
            guard out.changes.count < ProtocolLimits.changesPerRound else {
                out.problems.append(AgentProblem(line: e.line, item: "change \(c.id)", message: "this round already has \(ProtocolLimits.changesPerRound) changes, the most it can hold"))
                continue
            }
            out.changes.append(c)
        }
        let messageItems = json["messages"]?.array ?? []
        for e in messages {
            guard claim(e, "message", messageItems[e.index]) != nil, let m = e.value else { continue }
            out.messages.append(m)
        }
        return out
    }

    private mutating func reread() {
        fileProblems = []
        if json["format"] == nil {
            fileProblems.append(AgentProblem(line: lines[""], item: "", message: "add \"format\": 1"))
        } else if format != ProtocolFormat.current {
            fileProblems.append(AgentProblem(line: lines["/format"], item: "", message: "\"format\" must be 1"))
        }
        if json["round"] == nil {
            fileProblems.append(AgentProblem(line: lines[""], item: "", message: "add \"round\" (notes.json → round.n)"))
        } else if (round ?? 0) < 1 {
            fileProblems.append(AgentProblem(line: lines["/round"], item: "", message: "\"round\" must be a whole number, 1 or more"))
        }
        if let a = json["agent"], !a.isNull {
            if a.object == nil || a["name"]?.string == nil {
                fileProblems.append(AgentProblem(line: lines["/agent"], item: "", message: "\"agent\" must be {\"name\": \"…\"} with optional \"source\" and \"build\""))
            } else if let name = a["name"]?.string, name.isEmpty || name.utf16.count > 100 || !ProtocolValidation.isCleanText(name) || name.contains("\n") || name.contains("\t") {
                fileProblems.append(AgentProblem(line: lines["/agent"], item: "", message: "agent.name must be 1 to 100 characters on one line"))
            }
        }
        if let f = json["finished"], !f.isNull {
            if f.object == nil || (f["send"]?.int ?? 0) < 1 || f["summary"]?.string == nil {
                fileProblems.append(AgentProblem(line: lines["/finished"], item: "", message: "\"finished\" must be {\"send\": <send.seq>, \"summary\": \"…\"}"))
            } else if let s = f["summary"]?.string, let p = Self.textProblem(s, "summary", ProtocolLimits.text) {
                fileProblems.append(AgentProblem(line: lines["/finished"], item: "", message: p))
            }
        }
        if let ap = json["applied"], !ap.isNull {
            if let o = ap.object {
                for (k, v) in o {
                    let line = lines["/applied/\(k)"]
                    if !ProtocolID.matches(k, ProtocolID.change) {
                        fileProblems.append(AgentProblem(line: line, item: "applied", message: "a key in \"applied\" is not a change id (like \"r1-c1\"); remove it"))
                    } else if v["ok"]?.bool == nil {
                        fileProblems.append(AgentProblem(line: line, item: "applied \(k)", message: "needs \"ok\": true or false"))
                    } else if let r = v["reason"], r.string.flatMap({ Self.textProblem($0, "reason", ProtocolLimits.text) }) != nil || r.string == nil {
                        fileProblems.append(AgentProblem(line: line, item: "applied \(k)", message: "\"reason\" must be text without control characters"))
                    }
                }
            } else {
                fileProblems.append(AgentProblem(line: lines["/applied"], item: "", message: "\"applied\" must be an object: {\"r1-c1\": {\"ok\": true}}"))
            }
        }
        for key in ["changes", "messages"] {
            if let v = json[key], !v.isNull, v.array == nil {
                fileProblems.append(AgentProblem(line: lines["/\(key)"], item: "", message: "\"\(key)\" must be a list: [ … ]"))
            }
        }
        changes = (json["changes"]?.array ?? []).enumerated().map { i, v in
            let (value, problem) = Self.readChange(v)
            return AgentEntry(index: i, line: lines["/changes/\(i)"], value: value, problem: problem,
                              id: v["id"]?.string.flatMap { ProtocolID.matches($0, ProtocolID.change) ? $0 : nil })
        }
        messages = (json["messages"]?.array ?? []).enumerated().map { i, v in
            let (value, problem) = Self.readMessage(v)
            return AgentEntry(index: i, line: lines["/messages/\(i)"], value: value, problem: problem,
                              id: v["id"]?.string.flatMap { ProtocolID.matches($0, ProtocolID.message) ? $0 : nil })
        }
    }

    /// Keeps the protocol's keys in the protocol's order, followed by any of the agent's own.
    private mutating func reorder() {
        let order = ["format", "round", "agent", "changes", "messages", "finished", "applied"]
        var o = JSONObject()
        for k in order { if let v = json[k] { o[k] = v } }
        for (k, v) in json where o[k] == nil { o[k] = v }
        json = o
    }

    static func textProblem(_ s: String, _ what: String, _ limit: Int) -> String? {
        if !ProtocolValidation.isCleanText(s) { return "\(what) has a control character (only \\n and \\t are allowed)" }
        if s.utf16.count > limit { return "\(what) is longer than \(limit) characters" }
        return nil
    }

    static func readNoteRef(_ v: JSON?) -> NoteRef? {
        if let n = v?.int, n >= 1 { return .number(n) }
        if let s = v?.string, ProtocolID.matches(s, ProtocolID.note) { return .id(s) }
        return nil
    }

    static func readChange(_ v: JSON) -> (Change?, String?) {
        guard let o = v.object else { return (nil, "each change must be an object { … }") }
        guard let id = o["id"]?.string, ProtocolID.matches(id, ProtocolID.change) else {
            return (nil, "\"id\" must look like \"r1-c1\" (r<round>-c<number>)")
        }
        guard let note = readNoteRef(o["note"]) else { return (nil, "\"note\" must be the note's number or its id") }
        guard let rev = o["rev"]?.int, rev >= 1 else { return (nil, "\"rev\" must be the note's sentRev (a whole number)") }
        var page: Int?
        if let p = o["page"], !p.isNull {
            guard let n = p.int, n >= 1 else { return (nil, "\"page\" must be a page number, 1 or more") }
            page = n
        }
        let quote = o["quote"], replacement = o["replacement"], describe = o["describe"]
        var why: String?
        if let w = o["why"], !w.isNull {
            guard let s = w.string else { return (nil, "\"why\" must be text") }
            if let p = textProblem(s, "why", ProtocolLimits.text) { return (nil, p) }
            why = s
        }
        if let q = quote {
            guard describe == nil else { return (nil, "give either quote and replacement, or describe, not both") }
            guard let qs = q.string, let rs = replacement?.string else {
                return (nil, "a text change needs both \"quote\" and \"replacement\" as text (\"\" deletes)")
            }
            guard page != nil else { return (nil, "a text change needs \"page\"") }
            guard !qs.isEmpty else { return (nil, "\"quote\" must not be empty") }
            if let p = textProblem(qs, "quote", ProtocolLimits.text) { return (nil, p) }
            if let p = textProblem(rs, "replacement", ProtocolLimits.replacement) { return (nil, p) }
            return (Change(id: id, note: note, rev: rev, page: page, quote: qs, replacement: rs, why: why), nil)
        }
        if let d = describe {
            // A stray "replacement" is ignored, as web/src/core/status.ts does.
            guard let ds = d.string, !isBlank(ds) else {
                return (nil, "\"describe\" must say what to change")
            }
            if let p = textProblem(ds, "describe", ProtocolLimits.text) { return (nil, p) }
            var area: Area?
            if let a = o["area"], !a.isNull {
                guard let x = a["x"]?.number, let y = a["y"]?.number, let w = a["w"]?.number, let h = a["h"]?.number,
                      [x, y, w, h].allSatisfy({ $0 >= 0 && $0 <= 1 }) else {
                    return (nil, "\"area\" must be {\"x\", \"y\", \"w\", \"h\"} as page fractions from 0 to 1")
                }
                area = Area(x: x, y: y, w: w, h: h)
            }
            return (Change(id: id, note: note, rev: rev, page: page, describe: ds, area: area, why: why), nil)
        }
        if replacement != nil { return (nil, "\"replacement\" needs a \"quote\" (the exact text it replaces)") }
        return (nil, "a change needs \"quote\" and \"replacement\", or \"describe\"")
    }

    static func readMessage(_ v: JSON) -> (Message?, String?) {
        guard let o = v.object else { return (nil, "each message must be an object { … }") }
        guard let id = o["id"]?.string, ProtocolID.matches(id, ProtocolID.message) else {
            return (nil, "\"id\" must look like \"r1-m1\" (r<round>-m<number>)")
        }
        guard let note = readNoteRef(o["note"]) else { return (nil, "\"note\" must be the note's number or its id") }
        guard let rev = o["rev"]?.int, rev >= 1 else { return (nil, "\"rev\" must be the note's sentRev (a whole number)") }
        guard let k = o["kind"]?.string, let kind = Message.Kind(rawValue: k) else {
            return (nil, "\"kind\" must be \"answer\", \"question\" or \"decline\"")
        }
        guard let text = o["text"]?.string, !isBlank(text) else {
            return (nil, "\"text\" must not be empty")
        }
        if let p = textProblem(text, "text", ProtocolLimits.text) { return (nil, p) }
        return (Message(id: id, note: note, rev: rev, kind: kind, text: text), nil)
    }

    /// True when `s` is empty after JavaScript's `trim()`: its White_Space and line terminators, and U+FEFF.
    static func isBlank(_ s: String) -> Bool {
        s.unicodeScalars.allSatisfy { u in
            switch u.value {
            case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
            default: false
            }
        }
    }

    static func encode(_ c: Change) -> JSON {
        var o = JSONObject()
        o["id"] = JSON(c.id)
        o["note"] = c.note.json
        o["rev"] = JSON(c.rev)
        if let p = c.page { o["page"] = JSON(p) }
        if let q = c.quote { o["quote"] = JSON(q) }
        if let r = c.replacement { o["replacement"] = JSON(r) }
        if let d = c.describe { o["describe"] = JSON(d) }
        if let a = c.area { o["area"] = JSON(["x": .number(a.x), "y": .number(a.y), "w": .number(a.w), "h": .number(a.h)]) }
        if let w = c.why { o["why"] = JSON(w) }
        return .object(o)
    }

    static func encode(_ m: Message) -> JSON {
        JSON(["id": JSON(m.id), "note": m.note.json, "rev": JSON(m.rev), "kind": JSON(m.kind.rawValue), "text": JSON(m.text)])
    }
}

extension NoteRef {
    var json: JSON {
        switch self {
        case .number(let n): JSON(n)
        case .id(let s): JSON(s)
        }
    }

    /// "note 3" or "note n-d4te1c2m".
    public var label: String {
        switch self {
        case .number(let n): "note \(n)"
        case .id(let s): "note \(s)"
        }
    }
}
