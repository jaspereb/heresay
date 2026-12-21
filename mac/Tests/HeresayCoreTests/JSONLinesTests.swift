// JSONParser's line paths on hostile agent.json files (SECURITY-2 finding 1: a 2.5 MB key over a long list once took
// gigabytes). web/test/core/jsonlines.test.ts parses the same files and checks the same facts, so check.json and
// heresay-mcp keep agreeing.
import Foundation
import Testing
import HeresayCore

@Suite struct JSONLinesTests {
    static func zeros(_ n: Int) -> String { Array(repeating: "0", count: n).joined(separator: ",") }

    @Test func aLongKeyOverALongListParsesAtOnce() throws {
        let text = "{\"\(String(repeating: "a", count: 2_500_000))\": [\(Self.zeros(2000))]}"
        let start = Date()
        let parsed = try JSONParser.parse(text)
        #expect(Date().timeIntervalSince(start) < 5, "parsed in under 5 s")
        #expect(Array(parsed.lines.keys) == [""])
    }

    @Test func aPathIsKeptUpTo256UTF16Units() throws {
        let fits = String(repeating: "\u{e9}", count: 255), over = String(repeating: "\u{e9}", count: 256)
        let wide = "\u{1F600}" + String(repeating: "k", count: 253)
        let parsed = try JSONParser.parse("{\"\(fits)\": [1], \"\(over)\": {\"a\": 1}, \"\(wide)\": 1, \"round\": 1}")
        #expect(Set(parsed.lines.keys) == ["", "/\(fits)", "/\(wide)", "/round"])
    }

    @Test func aFileOfTinyValuesKeepsOnlyTheFirst100000Paths() throws {
        let key = String(repeating: "k", count: 240)
        let text = "{\"\(key)\": [\(Self.zeros(2_499_000))], \"round\": 1}"
        let start = Date()
        let parsed = try JSONParser.parse(text)
        #expect(Date().timeIntervalSince(start) < 5, "parsed in under 5 s")
        #expect(JSONParser.lineCount == 100_000)
        #expect(parsed.lines.count == 100_000)
        #expect(parsed.lines["/\(key)/99997"] == 1)
        #expect(parsed.lines["/\(key)/99998"] == nil)
        #expect(parsed.lines["/round"] == nil)
    }
}
