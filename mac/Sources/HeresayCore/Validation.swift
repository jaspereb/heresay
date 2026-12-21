// Strict checks for the files the app writes itself (notes.json, text.json): their schemas are closed, so unknown and
// missing keys are refused (PROTOCOL.md §2), and the rules a schema can type are checked here too.
import Foundation

public struct ValidationError: Error, Equatable, Sendable, CustomStringConvertible {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

public enum ProtocolValidation {
    /// Decodes notes.json strictly. Throws a `ValidationError` naming the first problem.
    public static func notes(_ data: Data) throws -> NotesFile {
        let file: NotesFile = try strictDecode(data, "notes.json")
        try check(file)
        return file
    }

    /// Decodes text.json strictly. Throws a `ValidationError` naming the first problem.
    public static func text(_ data: Data) throws -> TextFile {
        let file: TextFile = try strictDecode(data, "text.json")
        try check(file)
        return file
    }

    /// True when `s` has no control characters (Unicode Cc) other than `\n` and `\t`.
    public static func isCleanText(_ s: String) -> Bool {
        for u in s.unicodeScalars {
            let v = u.value
            if v == 0x0A || v == 0x09 { continue }
            if v < 0x20 || (v >= 0x7F && v <= 0x9F) { return false }
        }
        return true
    }

    /// Free text: clean and at most `limit` characters (counted as JavaScript does, in UTF-16 code units).
    static func text(_ s: String, _ what: String, limit: Int = ProtocolLimits.text) throws {
        guard isCleanText(s) else { throw ValidationError("\(what) has a control character") }
        guard s.utf16.count <= limit else { throw ValidationError("\(what) is longer than \(limit) characters") }
    }

    // MARK: - Strict decoding

    /// Decodes, then encodes again and compares: any key the models don't know, or a required key that is missing,
    /// shows up as a difference.
    static func strictDecode<T: Codable>(_ data: Data, _ name: String) throws -> T {
        let parsed: Any
        do {
            parsed = try JSONSerialization.jsonObject(with: data, options: [])
        } catch {
            throw ValidationError("\(name) is not valid JSON")
        }
        guard let object = parsed as? [String: Any] else { throw ValidationError("\(name) is not a JSON object") }
        if let f = object["format"] as? Int, f != ProtocolFormat.current, !(object["format"] is Bool) {
            throw ValidationError("\(name) has format \(f); this Heresay writes format \(ProtocolFormat.current)")
        }
        let value: T
        do {
            value = try JSONDecoder().decode(T.self, from: data)
        } catch let DecodingError.keyNotFound(key, ctx) {
            throw ValidationError("\(name): \(path(ctx.codingPath + [key])) is missing")
        } catch let DecodingError.typeMismatch(_, ctx) {
            throw ValidationError("\(name): \(path(ctx.codingPath)) has the wrong type")
        } catch let DecodingError.valueNotFound(_, ctx) {
            throw ValidationError("\(name): \(path(ctx.codingPath)) is null")
        } catch let DecodingError.dataCorrupted(ctx) {
            throw ValidationError("\(name): \(path(ctx.codingPath)) is not valid")
        } catch {
            throw ValidationError("\(name) could not be read")
        }
        let again = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
        if let diff = firstDifference(object, again, "") {
            throw ValidationError("\(name): \(diff)")
        }
        return value
    }

    static func path(_ keys: [any CodingKey]) -> String {
        keys.isEmpty ? "the file" : keys.map { $0.intValue.map { "[\($0)]" } ?? ".\($0.stringValue)" }.joined()
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    }

    /// The first place where the input and the re-encoded value differ, described for a person.
    static func firstDifference(_ a: Any, _ b: Any, _ at: String) -> String? {
        switch (a, b) {
        case let (x as [String: Any], y as [String: Any]):
            for k in x.keys.sorted() where y[k] == nil {
                return "unknown key \(at.isEmpty ? k : at + "." + k)"
            }
            for k in y.keys.sorted() where x[k] == nil {
                return "\(at.isEmpty ? k : at + "." + k) is missing"
            }
            for k in x.keys.sorted() {
                if let d = firstDifference(x[k]!, y[k]!, at.isEmpty ? k : at + "." + k) { return d }
            }
            return nil
        case let (x as [Any], y as [Any]):
            guard x.count == y.count else { return "\(at) is not valid" }
            for i in x.indices {
                if let d = firstDifference(x[i], y[i], "\(at)[\(i)]") { return d }
            }
            return nil
        case (is NSNull, is NSNull):
            return nil
        default:
            let isBoolA = (a as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
            let isBoolB = (b as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
            if isBoolA != isBoolB { return "\(at) has the wrong type" }
            return (a as? NSObject) == (b as? NSObject) ? nil : "\(at) is not valid"
        }
    }

    // MARK: - Rules for notes.json

    static func check(_ f: NotesFile) throws {
        guard f.format == ProtocolFormat.current else { throw ValidationError("notes.json: format must be 1") }
        guard f.app.range(of: #"^Heresay [0-9A-Za-z.+-]+$"#, options: .regularExpression) != nil, f.app.count <= 64 else {
            throw ValidationError("notes.json: app must be \"Heresay <version>\"")
        }
        guard ProtocolID.matches(f.review.id, ProtocolID.review) else { throw ValidationError("notes.json: bad review id") }
        guard !f.review.pdf.isEmpty, f.review.pdf.utf16.count <= 4096, isCleanText(f.review.pdf) else {
            throw ValidationError("notes.json: bad review.pdf")
        }
        guard f.round.n >= 1 else { throw ValidationError("notes.json: round.n must be at least 1") }
        guard isSha256(f.round.pdfSha256) else { throw ValidationError("notes.json: bad round.pdfSha256") }
        if let s = f.send, s.seq < 1 { throw ValidationError("notes.json: send.seq must be at least 1") }
        guard f.nextNumber >= 1 else { throw ValidationError("notes.json: nextNumber must be at least 1") }
        guard f.notes.count <= ProtocolLimits.notes else { throw ValidationError("notes.json: more than 2,000 notes") }
        var ids = Set<String>(), numbers = Set<Int>()
        for (i, n) in f.notes.enumerated() {
            let at = "notes.json: notes[\(i)]"
            guard ProtocolID.matches(n.id, ProtocolID.note) else { throw ValidationError("\(at): bad id") }
            guard ids.insert(n.id).inserted else { throw ValidationError("\(at): id \(n.id) is repeated") }
            guard n.number >= 1, numbers.insert(n.number).inserted else { throw ValidationError("\(at): bad or repeated number") }
            guard n.number < f.nextNumber else { throw ValidationError("\(at): number must be below nextNumber") }
            guard n.rev >= 1, n.sentRev >= 0, n.sentRev <= n.rev else { throw ValidationError("\(at): bad rev or sentRev") }
            if let p = n.page, p < 1 { throw ValidationError("\(at): bad page") }
            if let a = n.anchor {
                let parts = [a.x, a.y] + (a.w.map { [$0] } ?? []) + (a.h.map { [$0] } ?? [])
                guard (a.w == nil) == (a.h == nil), parts.allSatisfy({ $0 >= 0 && $0 <= 1 }) else {
                    throw ValidationError("\(at): anchor must be page fractions from 0 to 1")
                }
            }
            if let c = n.context {
                guard c.start >= 0, c.end >= c.start else { throw ValidationError("\(at): bad context offsets") }
                try text(c.text, "\(at).context.text")
                try text(c.before, "\(at).context.before", limit: 300)
                try text(c.after, "\(at).context.after", limit: 300)
            }
            try text(n.transcript.text, "\(at).transcript.text")
            if let e = n.transcript.engine, e.utf16.count > 64 || !isCleanText(e) { throw ValidationError("\(at): bad engine") }
            if let l = n.transcript.locale, l.utf16.count > 35 || !isCleanText(l) { throw ValidationError("\(at): bad locale") }
            if let a = n.audio {
                guard ProtocolID.matches(a.id, ProtocolID.noteAudio), a.id.hasPrefix(n.id + "-") else {
                    throw ValidationError("\(at): bad audio id")
                }
                guard (0...300_000).contains(a.durationMs) else { throw ValidationError("\(at): bad audio duration") }
            }
            if let c = n.crop, c != "crops/\(n.id).png" { throw ValidationError("\(at): crop must be crops/\(n.id).png") }
            for (j, r) in n.replies.enumerated() {
                guard ProtocolID.matches(r.id, ProtocolID.reply) else { throw ValidationError("\(at).replies[\(j)]: bad id") }
                guard r.rev >= 2, r.rev <= n.rev else { throw ValidationError("\(at).replies[\(j)]: bad rev") }
                if let a = r.audio, a != r.id { throw ValidationError("\(at).replies[\(j)]: audio must be the reply's id") }
                try text(r.text, "\(at).replies[\(j)].text")
            }
            for (j, e) in n.earlier.enumerated() {
                guard e.round >= 1 else { throw ValidationError("\(at).earlier[\(j)]: bad round") }
                try text(e.text, "\(at).earlier[\(j)].text")
            }
        }
        for key in f.decisions.keys where !ProtocolID.matches(key, ProtocolID.change) {
            throw ValidationError("notes.json: decisions has a bad change id \(key)")
        }
        for (i, c) in f.check.enumerated() {
            guard ProtocolID.matches(c.change, ProtocolID.change), c.page >= 1 else {
                throw ValidationError("notes.json: check[\(i)] is not valid")
            }
            try text(c.quote, "notes.json: check[\(i)].quote")
            try text(c.replacement, "notes.json: check[\(i)].replacement", limit: ProtocolLimits.replacement)
        }
    }

    // MARK: - Rules for text.json

    static func check(_ f: TextFile) throws {
        guard f.format == ProtocolFormat.current else { throw ValidationError("text.json: format must be 1") }
        guard isSha256(f.pdfSha256) else { throw ValidationError("text.json: bad pdfSha256") }
        guard !f.extractor.isEmpty, f.extractor.utf16.count <= 64, isCleanText(f.extractor) else {
            throw ValidationError("text.json: bad extractor")
        }
        for (i, p) in f.pages.enumerated() {
            guard p.n == i + 1 else { throw ValidationError("text.json: pages[\(i)].n must be \(i + 1)") }
            guard p.w > 0, p.h > 0 else { throw ValidationError("text.json: pages[\(i)] has a bad size") }
            guard isCleanText(p.text) else { throw ValidationError("text.json: pages[\(i)].text has a control character") }
        }
    }

    static func isSha256(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }
}
