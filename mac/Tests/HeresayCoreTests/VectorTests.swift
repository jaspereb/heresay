// Every case in protocol/vectors/{normalize,anchor,status}.json, loaded from the files (PROTOCOL.md §9.1, §9.2, §6).
// Where Swift and the vectors disagree, the vectors win.
import Foundation
import Testing
@testable import HeresayCore

enum Vectors {
    static let folder = Fixture.folder.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("vectors")

    static func cases(_ name: String) -> [JSON] {
        let data = try! Data(contentsOf: folder.appendingPathComponent(name))
        return try! JSONParser.parse(data).value["cases"]!.array!
    }

    static func ids(_ name: String) -> [String] { cases(name).map { $0["id"]!.string! } }
    static func named(_ name: String, _ id: String) -> JSON { cases(name).first { $0["id"]?.string == id }! }
}

@Suite struct NormalizeVectorTests {
    @Test(arguments: Vectors.ids("normalize.json"))
    func normalize(id: String) {
        let c = Vectors.named("normalize.json", id)
        let input = c["input"]!.string!
        let t1 = Normalizer.tier1(input), t2 = Normalizer.tier2(input)
        #expect(t1.string == c["tier1"]!.string!, "\(id) tier 1")
        #expect(t2.string == c["tier2"]!.string!, "\(id) tier 2")
        #expect(t1.units.count == t1.starts.count && t1.starts.count == t1.ends.count)
        for span in c["spans"]?.array ?? [] {
            let t = span["tier"]!.int! == 1 ? t1 : t2
            let out = span["out"]!.array!.map { $0.int! }, raw = span["raw"]!.array!.map { $0.int! }
            let r = t.sourceRange(out[0], out[1])
            #expect([r.lowerBound, r.upperBound] == raw, "\(id) span \(out)")
        }
    }
}

@Suite struct AnchorVectorTests {
    @Test(arguments: Vectors.ids("anchor.json"))
    func anchor(id: String) {
        let c = Vectors.named("anchor.json", id)
        let pages = PageTexts(c["pages"]!.array!.map { $0.string! })
        let hint = c["hint"]?.array.map { $0[0].int!..<$0[1].int! }
        let result = pages.find(quote: c["quote"]!.string!, page: c["page"]!.int!, hint: hint)
        let e = c["expect"]!
        let expected: QuoteResult = switch e["result"]!.string! {
        case "found": .found(tier: e["tier"]!.int!, start: e["start"]!.int!, end: e["end"]!.int!)
        case "QUOTE_AMBIGUOUS": .ambiguous(tier: e["tier"]!.int!, matches: e["matches"]!.array!.map { $0[0]!.int!..<$0[1]!.int! })
        case "QUOTE_NOT_FOUND": .notFound(otherPages: e["otherPages"]!.array!.map { $0.int! })
        default: .tooShort
        }
        #expect(result == expected, "\(id)")
    }
}

@Suite struct StatusVectorTests {
    @Test(arguments: Vectors.ids("status.json"))
    func status(id: String) throws {
        let c = Vectors.named("status.json", id)
        let input = c["input"]!
        let n = input["note"]!
        let note = NoteFacts(id: n["id"]!.string!, number: n["number"]!.int!, rev: n["rev"]!.int!,
                             sentRev: n["sentRev"]!.int!, deleted: n["deleted"]!.bool!)
        let send = input["send"]!.object.map { SendInfo(seq: $0["seq"]!.int!, next: .init(rawValue: $0["next"]!.string!)!) }
        var decisions: [String: Decision] = [:]
        for (k, v) in input["decisions"]!.object! { decisions[k] = Decision(verdict: .init(rawValue: v["verdict"]!.string!)!) }
        var changes: [Change] = [], messages: [Message] = [], finished: Finished?
        if let a = input["agent"]?.object {
            let doc = AgentDocument(json: a, lines: [:])
            if doc.round == input["round"]!.int! {
                let index = doc.index(notes: [note])
                changes = index.changes
                messages = index.messages
                finished = doc.finished
            }
        }
        let got = StatusRules.status(of: note, send: send, decisions: decisions, changes: changes, messages: messages, finished: finished)
        #expect(got.rawValue == c["expect"]!.string!, "\(id)")
    }
}

@Suite struct QuoteHelperTests {
    @Test func snippetMarksTheMatchAndTrims() {
        let text = String(repeating: "a", count: 40) + "MATCH" + String(repeating: "b", count: 40)
        let s = PageTexts.snippet(text, 40..<45)
        #expect(s == "…" + String(repeating: "a", count: 30) + "[MATCH]" + String(repeating: "b", count: 30) + "…")
    }

    @Test func snippetNeverSplitsASurrogatePair() {
        let text = "😀" + String(repeating: "x", count: 29) + "hit"
        let s = PageTexts.snippet(text, 31..<34)
        #expect(s == "😀" + String(repeating: "x", count: 29) + "[hit]")
    }

    @Test func closestPassagesFindTheNearMiss() {
        let pages = PageTexts(["Our 85 volunteers gave 3,400 hours last year. The garden opened in 2019."])
        let near = pages.closestPassages(to: "Our 58 volunteers gave 3400 hours", page: 1)
        #expect(near.first?.contains("volunteers gave 3,400 hours") == true)
        #expect(pages.closestPassages(to: "completely unrelated words here", page: 1).count <= 3)
    }
}

/// The `mac` cases of protocol/vectors/instructions.json (PROTOCOL.md §11): the Mac fill of AGENT-INSTRUCTIONS.md.
/// The `browser` cases belong to web/src/core/instructions.ts.
@Suite struct InstructionVectorTests {
    static let macIDs = Vectors.cases("instructions.json").filter { $0["input"]?["variant"]?.string == "mac" }.map { $0["id"]!.string! }

    @Test func thereAreMacCases() { #expect(Self.macIDs.count >= 10) }

    @Test(arguments: macIDs)
    func macFill(id: String) {
        let c = Vectors.named("instructions.json", id)
        let input = c["input"]!
        let got = AgentInstructions.fill(input["template"]!.string!, pdfName: input["pdfName"]!.string!,
                                         helperPath: input["helperPath"]!.string!, folderPath: input["folderPath"]!.string!)
        #expect(got == c["expect"]!["text"]!.string!, "\(id)")
    }

    /// The real template holds the Mac's check paragraph exactly once, so the browser can swap it.
    @Test func theTemplateHoldsTheCheckParagraphOnce() throws {
        let file = try JSONParser.parse(Data(contentsOf: Vectors.folder.appendingPathComponent("instructions.json"))).value
        let paragraph = file["checkParagraph"]!["mac"]!.string!
        let template = try String(contentsOf: Vectors.folder.deletingLastPathComponent().appendingPathComponent("AGENT-INSTRUCTIONS.md"), encoding: .utf8)
        #expect(template.components(separatedBy: paragraph).count == 2)
    }
}
