// Every case in protocol/vectors/check.json (PROTOCOL.md §10, §13.2, §13.4): Check.report is the reference the
// browser app's check.json is measured against. Where they disagree, fix the code or, if Swift changed on purpose,
// regenerate the expectations: HERESAY_VECTOR_ACTUALS=<file> swift test --filter CheckVectorTests writes what Swift
// got for every case to <file>.
import Foundation
import Testing
import HeresayCore
@testable import HeresayMCP

@Suite struct CheckVectorTests {
    static let url = Repo.root.appendingPathComponent("protocol/vectors/check.json")

    struct Case {
        var id: String
        var notes: NotesFile
        var text: TextFile?
        var agent: Data?
        var pdf: Review.PDFState
        var expect: [String: Any]?
    }

    static func cases() throws -> [Case] {
        let file = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
        return try (file["cases"] as! [[String: Any]]).map { c in
            let input = c["input"] as! [String: Any]
            let notes = try JSONDecoder().decode(NotesFile.self, from: JSONSerialization.data(withJSONObject: input["notes"]!))
            var text: TextFile?
            if let t = input["text"] as? [String: Any] {
                text = try JSONDecoder().decode(TextFile.self, from: JSONSerialization.data(withJSONObject: t))
            }
            var agent: Data?
            if let b64 = input["agentBase64"] as? String {
                agent = Data(base64Encoded: b64)!
            } else if let s = input["agent"] as? String {
                agent = Data(s.utf8)
            }
            return Case(id: c["id"] as! String, notes: notes, text: text, agent: agent,
                        pdf: Review.PDFState(rawValue: input["pdf"] as! String)!, expect: c["expect"] as? [String: Any])
        }
    }

    @Test func everyCase() throws {
        let all = try Self.cases()
        #expect(all.count >= 60)
        var actual: [String: Any] = [:]
        for c in all {
            let out = Check.report(notes: c.notes, text: c.text, agent: c.agent, pdf: c.pdf)
            actual[c.id] = ["code": Int(out.code), "lines": out.lines]
            #expect(Int(out.code) == c.expect?["code"] as? Int, "\(c.id) code")
            #expect(out.lines == c.expect?["lines"] as? [String], "\(c.id) lines")
            #expect(out.lines.count <= Check.maxLines && out.lines.allSatisfy { line in
                !line.unicodeScalars.contains { $0.value < 0x20 || (0x7F...0x9F).contains($0.value) }
            }, "\(c.id): check.json's lines are printable")
        }
        if let path = ProcessInfo.processInfo.environment["HERESAY_VECTOR_ACTUALS"] {
            try JSONSerialization.data(withJSONObject: actual, options: [.sortedKeys]).write(to: URL(fileURLWithPath: path))
        }
    }

    /// `run` reads the folder and hands its files to `report`: the fixture gives the same lines both ways.
    @Test func runIsReportOnTheFolder() throws {
        let r = try ReviewCopy(agentFile: true)
        let notes = try JSONDecoder().decode(NotesFile.self, from: Data(contentsOf: r.folder.appendingPathComponent("notes.json")))
        let text = try JSONDecoder().decode(TextFile.self, from: Data(contentsOf: r.folder.appendingPathComponent("text.json")))
        let agent = try Data(contentsOf: r.folder.appendingPathComponent("agent.json"))
        #expect(r.check() == Check.report(notes: notes, text: text, agent: agent, pdf: .unchanged))
        // The UTF-8 rule holds on disk too: a byte order mark is fine, UTF-16 isn't.
        try (Data([0xEF, 0xBB, 0xBF]) + agent).write(to: r.folder.appendingPathComponent("agent.json"))
        #expect(r.check().code == 0)
        let utf16 = Data([0xFF, 0xFE]) + String(decoding: agent, as: UTF8.self).data(using: .utf16LittleEndian)!
        try utf16.write(to: r.folder.appendingPathComponent("agent.json"))
        #expect(r.check() == Check.Outcome(lines: [AgentDocument.NotUTF8.message], code: 1))
        #expect(r.call("get_notes", [:]).error == "AGENT_FILE_BROKEN")
    }
}
