// A small JSON value with ordered keys, a strict parser that remembers line numbers (so `heresay-mcp check` can say
// "agent.json line 14"), and a writer. Used for agent.json, which is rewritten without losing the agent's own keys,
// and for JSON-RPC.
import Foundation

public indirect enum JSON: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object(JSONObject)

    public subscript(key: String) -> JSON? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    public subscript(index: Int) -> JSON? {
        if case .array(let a) = self, a.indices.contains(index) { return a[index] }
        return nil
    }

    public var string: String? { if case .string(let s) = self { s } else { nil } }
    public var bool: Bool? { if case .bool(let b) = self { b } else { nil } }
    public var number: Double? { if case .number(let n) = self { n } else { nil } }
    public var array: [JSON]? { if case .array(let a) = self { a } else { nil } }
    public var object: JSONObject? { if case .object(let o) = self { o } else { nil } }
    public var isNull: Bool { self == .null }
    /// A whole number (1 and 1.0 alike, as in JavaScript), within ±2^53.
    public var int: Int? {
        guard case .number(let n) = self, n.rounded() == n, abs(n) <= 9_007_199_254_740_992 else { return nil }
        return Int(n)
    }

    public init(_ s: String) { self = .string(s) }
    public init(_ n: Int) { self = .number(Double(n)) }
    public init(_ b: Bool) { self = .bool(b) }
    public init(_ pairs: KeyValuePairs<String, JSON>) {
        var o = JSONObject()
        for (k, v) in pairs { o[k] = v }
        self = .object(o)
    }
}

/// A JSON object that keeps its keys in order. Equality ignores the order.
public struct JSONObject: Equatable, Sendable, Sequence {
    public private(set) var keys: [String] = []
    private var values: [String: JSON] = [:]

    public init() {}

    public subscript(key: String) -> JSON? {
        get { values[key] }
        set {
            if let newValue {
                if values.updateValue(newValue, forKey: key) == nil { keys.append(key) }
            } else if values.removeValue(forKey: key) != nil {
                keys.removeAll { $0 == key }
            }
        }
    }

    public var count: Int { keys.count }
    public var isEmpty: Bool { keys.isEmpty }

    public func makeIterator() -> AnyIterator<(key: String, value: JSON)> {
        var i = 0
        return AnyIterator {
            guard i < keys.count else { return nil }
            defer { i += 1 }
            return (keys[i], values[keys[i]]!)
        }
    }

    public static func == (a: JSONObject, b: JSONObject) -> Bool { a.values == b.values }
}

// MARK: - Parsing

public struct JSONParseError: Error, Equatable, Sendable, CustomStringConvertible {
    public var line: Int
    public var column: Int
    public var message: String
    public var description: String { "line \(line), column \(column): \(message)" }
}

/// A parsed document and the line where each value starts, by path: "" for the root, "/changes/2" for an array
/// item, "/changes/2/quote" for a member. Only the first `lineDepth` levels below the root are recorded, only paths
/// of up to `linePathLength` UTF-16 units (the TypeScript twin counts the same way), and only the first `lineCount`
/// paths in the file.
public struct ParsedJSON: Sendable {
    public var value: JSON
    public var lines: [String: Int]
}

public enum JSONParser {
    public static let maxDepth = 64
    /// Every path a check looks up (/round, /changes/2, /applied/<id>…) is short and near the top. Without these
    /// limits one long key over a long list costs key × items (a 2.5 MB agent.json ran out of memory), and a 5 MB file
    /// of tiny values keeps 2.5 million paths. TypeScript's are the same, so check.json still matches heresay-mcp.
    public static let lineDepth = 4
    public static let linePathLength = 256
    public static let lineCount = 100_000

    public static func parse(_ data: Data) throws -> ParsedJSON {
        var p = Parser(bytes: [UInt8](data))
        return try p.document()
    }

    public static func parse(_ text: String) throws -> ParsedJSON { try parse(Data(text.utf8)) }

    struct Parser {
        let bytes: [UInt8]
        var i = 0
        var line = 1
        var lineStart = 0
        var lines: [String: Int] = [:]

        init(bytes: [UInt8]) { self.bytes = bytes }

        mutating func document() throws -> ParsedJSON {
            if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { throw fail("the file starts with a byte order mark; save it as plain UTF-8") }
            skipSpace()
            let v = try value(path: "", depth: 0)
            skipSpace()
            if i < bytes.count { throw fail("unexpected text after the end of the JSON") }
            return ParsedJSON(value: v, lines: lines)
        }

        func fail(_ message: String) -> JSONParseError {
            JSONParseError(line: line, column: i - lineStart + 1, message: message)
        }

        mutating func skipSpace() {
            while i < bytes.count {
                switch bytes[i] {
                case 0x20, 0x09, 0x0D: i += 1
                case 0x0A: i += 1; line += 1; lineStart = i
                default: return
                }
            }
        }

        /// The path of a member or item, or nil when its line isn't kept (then none of its children's are either).
        func childPath(_ path: String?, depth: Int, _ name: String) -> String? {
            guard let path, depth + 1 <= JSONParser.lineDepth, lines.count < JSONParser.lineCount,
                  path.utf16.count + 1 + name.utf16.count <= JSONParser.linePathLength else { return nil }
            return path + "/" + name
        }

        mutating func value(path: String?, depth: Int) throws -> JSON {
            guard depth < JSONParser.maxDepth else { throw fail("the JSON is nested too deeply") }
            if let path { lines[path] = line }
            guard i < bytes.count else { throw fail("the JSON ends too early") }
            switch bytes[i] {
            case UInt8(ascii: "{"): return try object(path: path, depth: depth)
            case UInt8(ascii: "["): return try array(path: path, depth: depth)
            case UInt8(ascii: "\""): return .string(try string())
            case UInt8(ascii: "t"): try literal("true"); return .bool(true)
            case UInt8(ascii: "f"): try literal("false"); return .bool(false)
            case UInt8(ascii: "n"): try literal("null"); return .null
            case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"): return try number()
            case UInt8(ascii: "'"): throw fail("strings need double quotes (\"), not single quotes")
            default: throw fail("expected a value (a string, number, object, array, true, false or null)")
            }
        }

        mutating func literal(_ word: String) throws {
            let w = Array(word.utf8)
            guard i + w.count <= bytes.count, Array(bytes[i..<i + w.count]) == w else {
                throw fail("expected a value (a string, number, object, array, true, false or null)")
            }
            i += w.count
        }

        mutating func object(path: String?, depth: Int) throws -> JSON {
            i += 1
            var o = JSONObject()
            skipSpace()
            if i < bytes.count && bytes[i] == UInt8(ascii: "}") { i += 1; return .object(o) }
            while true {
                skipSpace()
                guard i < bytes.count else { throw fail("the JSON ends inside an object; a } is missing") }
                guard bytes[i] == UInt8(ascii: "\"") else {
                    if bytes[i] == UInt8(ascii: "}") { throw fail("remove the comma before }") }
                    throw fail("expected a key in double quotes")
                }
                let key = try string()
                skipSpace()
                guard i < bytes.count, bytes[i] == UInt8(ascii: ":") else { throw fail("expected : after the key \"\(key)\"") }
                i += 1
                skipSpace()
                o[key] = try value(path: childPath(path, depth: depth, key), depth: depth + 1)
                skipSpace()
                guard i < bytes.count else { throw fail("the JSON ends inside an object; a } is missing") }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "}") { i += 1; return .object(o) }
                throw fail("expected , or } after the value of \"\(key)\"")
            }
        }

        mutating func array(path: String?, depth: Int) throws -> JSON {
            i += 1
            var a: [JSON] = []
            skipSpace()
            if i < bytes.count && bytes[i] == UInt8(ascii: "]") { i += 1; return .array(a) }
            while true {
                skipSpace()
                if i < bytes.count && bytes[i] == UInt8(ascii: "]") { throw fail("remove the comma before ]") }
                a.append(try value(path: childPath(path, depth: depth, String(a.count)), depth: depth + 1))
                skipSpace()
                guard i < bytes.count else { throw fail("the JSON ends inside a list; a ] is missing") }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "]") { i += 1; return .array(a) }
                throw fail("expected , or ] in the list")
            }
        }

        mutating func string() throws -> String {
            i += 1
            var out: [UInt8] = []
            var runStart = i
            while true {
                guard i < bytes.count else { throw fail("a string has no closing \"") }
                let b = bytes[i]
                if b == UInt8(ascii: "\"") {
                    out.append(contentsOf: bytes[runStart..<i])
                    i += 1
                    return String(decoding: out, as: UTF8.self)
                }
                if b < 0x20 {
                    throw fail(b == 0x0A ? "a string has a raw line break; write \\n instead" : "a string has a raw control character; escape it")
                }
                if b == UInt8(ascii: "\\") {
                    out.append(contentsOf: bytes[runStart..<i])
                    i += 1
                    guard i < bytes.count else { throw fail("a string has no closing \"") }
                    let e = bytes[i]
                    i += 1
                    switch e {
                    case UInt8(ascii: "\""): out.append(0x22)
                    case UInt8(ascii: "\\"): out.append(0x5C)
                    case UInt8(ascii: "/"): out.append(0x2F)
                    case UInt8(ascii: "b"): out.append(0x08)
                    case UInt8(ascii: "f"): out.append(0x0C)
                    case UInt8(ascii: "n"): out.append(0x0A)
                    case UInt8(ascii: "r"): out.append(0x0D)
                    case UInt8(ascii: "t"): out.append(0x09)
                    case UInt8(ascii: "u"):
                        var code = try hex4()
                        if UTF16.isLeadSurrogate(UInt16(code)), i + 1 < bytes.count, bytes[i] == UInt8(ascii: "\\"),
                           bytes[i + 1] == UInt8(ascii: "u") {
                            let save = i
                            i += 2
                            let low = try hex4()
                            if UTF16.isTrailSurrogate(UInt16(low)) {
                                code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                            } else {
                                i = save
                            }
                        }
                        let scalar = Unicode.Scalar(code) ?? "\u{FFFD}"
                        out.append(contentsOf: Array(String(scalar).utf8))
                    default:
                        i -= 1
                        throw fail("\\\(Character(Unicode.Scalar(e))) is not a JSON escape")
                    }
                    runStart = i
                    continue
                }
                i += 1
            }
        }

        mutating func hex4() throws -> UInt32 {
            guard i + 4 <= bytes.count else { throw fail("\\u needs four hex digits") }
            var v: UInt32 = 0
            for _ in 0..<4 {
                let c = bytes[i]
                let d: UInt32
                switch c {
                case UInt8(ascii: "0")...UInt8(ascii: "9"): d = UInt32(c - 48)
                case UInt8(ascii: "a")...UInt8(ascii: "f"): d = UInt32(c - 87)
                case UInt8(ascii: "A")...UInt8(ascii: "F"): d = UInt32(c - 55)
                default: throw fail("\\u needs four hex digits")
                }
                v = v * 16 + d
                i += 1
            }
            return v
        }

        mutating func number() throws -> JSON {
            let start = i
            if bytes[i] == UInt8(ascii: "-") { i += 1 }
            guard i < bytes.count, isDigit(bytes[i]) else { throw fail("a number needs a digit") }
            if bytes[i] == UInt8(ascii: "0") {
                i += 1
                if i < bytes.count, isDigit(bytes[i]) { throw fail("numbers can't start with 0") }
            } else {
                while i < bytes.count, isDigit(bytes[i]) { i += 1 }
            }
            if i < bytes.count, bytes[i] == UInt8(ascii: ".") {
                i += 1
                guard i < bytes.count, isDigit(bytes[i]) else { throw fail("a number needs digits after the .") }
                while i < bytes.count, isDigit(bytes[i]) { i += 1 }
            }
            if i < bytes.count, bytes[i] == UInt8(ascii: "e") || bytes[i] == UInt8(ascii: "E") {
                i += 1
                if i < bytes.count, bytes[i] == UInt8(ascii: "+") || bytes[i] == UInt8(ascii: "-") { i += 1 }
                guard i < bytes.count, isDigit(bytes[i]) else { throw fail("a number's exponent needs digits") }
                while i < bytes.count, isDigit(bytes[i]) { i += 1 }
            }
            guard let d = Double(String(decoding: bytes[start..<i], as: UTF8.self)), d.isFinite else {
                throw fail("the number is too large")
            }
            return .number(d)
        }

        func isDigit(_ b: UInt8) -> Bool { b >= 0x30 && b <= 0x39 }
    }
}

// MARK: - Writing

extension JSON {
    /// One line, with a space after `:` and `,` (the style of the protocol's examples).
    public var compact: String {
        var s = ""
        write(&s, spaced: true)
        return s
    }

    /// One line with no spaces: for JSON-RPC.
    public var wire: String {
        var s = ""
        write(&s, spaced: false)
        return s
    }

    /// The top-level object with one member per line and one array item per line; everything deeper on one line.
    /// Easy for a person or an agent to read and edit, and `check` can name the line of each item.
    public var lines: String {
        guard case .object(let o) = self, !o.isEmpty else { return compact + "\n" }
        var s = "{\n"
        for (n, (k, v)) in o.enumerated() {
            s += "  " + JSON.quote(k) + ": "
            switch v {
            case .array(let a) where !a.isEmpty:
                s += "[\n" + a.map { "    " + $0.compact }.joined(separator: ",\n") + "\n  ]"
            case .object(let inner) where inner.count > 0 && v.compact.count > 100:
                s += "{\n" + inner.map { "    " + JSON.quote($0.key) + ": " + $0.value.compact }.joined(separator: ",\n") + "\n  }"
            default:
                s += v.compact
            }
            s += n == o.count - 1 ? "\n" : ",\n"
        }
        return s + "}\n"
    }

    func write(_ s: inout String, spaced: Bool) {
        switch self {
        case .null: s += "null"
        case .bool(let b): s += b ? "true" : "false"
        case .number(let n): s += JSON.format(n)
        case .string(let str): s += JSON.quote(str)
        case .array(let a):
            s += "["
            for (n, v) in a.enumerated() {
                if n > 0 { s += spaced ? ", " : "," }
                v.write(&s, spaced: spaced)
            }
            s += "]"
        case .object(let o):
            s += "{"
            for (n, (k, v)) in o.enumerated() {
                if n > 0 { s += spaced ? ", " : "," }
                s += JSON.quote(k) + (spaced ? ": " : ":")
                v.write(&s, spaced: spaced)
            }
            s += "}"
        }
    }

    static func format(_ n: Double) -> String {
        if n.rounded() == n, abs(n) < 1e15 { return String(Int64(n)) }
        return "\(n)"
    }

    /// A JSON string literal. Non-ASCII stays as UTF-8; control characters and U+2028/2029 are escaped.
    public static func quote(_ str: String) -> String {
        var s = "\""
        for u in str.unicodeScalars {
            switch u {
            case "\"": s += "\\\""
            case "\\": s += "\\\\"
            case "\n": s += "\\n"
            case "\r": s += "\\r"
            case "\t": s += "\\t"
            default:
                if u.value < 0x20 || u.value == 0x2028 || u.value == 0x2029 || (u.value >= 0x7F && u.value <= 0x9F) {
                    s += String(format: "\\u%04x", u.value)
                } else {
                    s.unicodeScalars.append(u)
                }
            }
        }
        return s + "\""
    }
}
