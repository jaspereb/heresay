// Decodes the protocol fixture with the Swift models, and checks that encoding gives the same JSON back.
import Foundation
import Testing
@testable import HeresayCore

enum Fixture {
    /// protocol/fixtures/riverbend.heresay, found from this file's path (mac/Tests/HeresayCoreTests/…).
    static let folder: URL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("protocol/fixtures/riverbend.heresay", isDirectory: true)

    static func data(_ name: String) throws -> Data { try Data(contentsOf: folder.appendingPathComponent(name)) }

    /// Parsed with JSONSerialization so two JSON documents can be compared regardless of key order.
    static func plain(_ data: Data) throws -> NSObject { try JSONSerialization.jsonObject(with: data) as! NSObject }
}

@Suite struct FixtureDecodeTests {
    @Test func notesJSONDecodes() throws {
        let notes = try JSONDecoder().decode(NotesFile.self, from: Fixture.data("notes.json"))
        #expect(notes.format == ProtocolFormat.current)
        #expect(notes.notes.count == 7)
        #expect(notes.send == SendInfo(seq: 2, next: .answer))
        #expect(notes.decisions["r1-c1"]?.verdict == .accepted)
        let first = try #require(notes.notes.first)
        #expect(first.number == 1)
        #expect(first.anchor?.isBox == false)
        #expect(first.audio?.durationMs == 2000)
        #expect(first.context?.kind == .sentence)
        let wholeDoc = try #require(notes.notes.first { $0.page == nil })
        #expect(wholeDoc.anchor == nil && wholeDoc.context == nil && wholeDoc.crop == nil)
        #expect(notes.notes.contains { $0.deleted })
        for n in notes.notes {
            #expect(ProtocolID.matches(n.id, ProtocolID.note))
            #expect(n.sentRev <= n.rev)
        }
    }

    @Test func agentJSONDecodes() throws {
        let agent = try JSONDecoder().decode(AgentFile.self, from: Fixture.data("agent.json"))
        #expect(agent.round == 1)
        #expect(agent.agent?.name == "Claude Code")
        #expect(agent.changes.count == 3)
        #expect(agent.changes[0].isQuote && agent.changes[0].note == .number(1))
        #expect(agent.changes[1].isDescribe && agent.changes[1].note == .id("n-b0dg3t7r"))
        #expect(agent.messages.map(\.kind) == [.question, .answer, .decline])
        #expect(agent.finished == Finished(send: 2, summary: "1 change"))
        for c in agent.changes { #expect(ProtocolID.matches(c.id, ProtocolID.change)) }
        for m in agent.messages { #expect(ProtocolID.matches(m.id, ProtocolID.message)) }
    }

    @Test func textJSONDecodes() throws {
        let text = try JSONDecoder().decode(TextFile.self, from: Fixture.data("text.json"))
        #expect(text.pages.count == 2)
        #expect(text.extractor.hasPrefix("pdfjs-dist "))
        #expect(text.pages[0].text.contains("Riverbend"))
        let notes = try JSONDecoder().decode(NotesFile.self, from: Fixture.data("notes.json"))
        #expect(text.pdfSha256 == notes.round.pdfSha256)
    }

    @Test(arguments: ["notes.json", "agent.json", "text.json"])
    func encodingRoundTrips(file: String) throws {
        let original = try Fixture.data(file)
        let encoded: Data = switch file {
        case "notes.json": try JSONEncoder().encode(JSONDecoder().decode(NotesFile.self, from: original))
        case "agent.json": try JSONEncoder().encode(JSONDecoder().decode(AgentFile.self, from: original))
        default: try JSONEncoder().encode(JSONDecoder().decode(TextFile.self, from: original))
        }
        #expect(try Fixture.plain(encoded) == Fixture.plain(original))
    }

    @Test func agentFileWithOnlyRequiredKeysDecodes() throws {
        let agent = try JSONDecoder().decode(AgentFile.self, from: Data(#"{"format":1,"round":3,"later":true}"#.utf8))
        #expect(agent.round == 3 && agent.changes.isEmpty && agent.messages.isEmpty && agent.finished == nil)
    }

    @Test func versionMatchesPackageJSON() throws {
        let pkg = Fixture.folder.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("package.json")
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: pkg)) as? [String: Any]
        #expect(json?["version"] as? String == HeresayVersion.string)
    }
}
