// Gaps an end-to-end run with Claude Code found: no build command at apply time, a rebuild the helper couldn't see,
// area notes without their box, a misleading `page` description, and questions sent as answers.
import Foundation
import Testing
import HeresayCore
@testable import HeresayMCP

/// A review in the apply step: r1-c1 (note 1) proposed and accepted.
private func applyStep(source: String? = nil, build: String? = nil) throws -> ReviewCopy {
    let r = try ReviewCopy()
    var args = JSONObject.from(["document": JSON(r.pdf.path), "agent": JSON("Test Agent")])
    if let source { args["source"] = JSON(source) }
    if let build { args["build"] = JSON(build) }
    #expect(r.tools.call("start", args).error == nil)
    let proposed = r.call("propose_changes", ["changes": .array([
        JSON(["note": JSON(1), "quote": JSON("Construction starts on 12 March 2027"), "replacement": JSON("Construction starts on 14 March 2027")]),
    ])])
    #expect(proposed["results"]?[0]?["change"]?.string == "r1-c1")
    try r.editNotes { o in
        o["send"] = ["seq": 3, "next": "apply"]
        o["decisions"] = ["r1-c1": ["verdict": "accepted"]]
    }
    return r
}

private func rebuild(_ r: ReviewCopy) throws {
    var bytes = try Data(contentsOf: r.pdf)
    bytes.append(contentsOf: Array("\n% rebuilt\n".utf8))
    try bytes.write(to: r.pdf)
}

private let applyResult: JSON = .array([JSON(["change": JSON("r1-c1"), "ok": JSON(true)])])

@Suite struct BuildCommandTests {
    @Test func applyWithoutABuildCommandSaysWhereToFindOne() throws {
        let r = try applyStep()
        let start = r.call("start", ["agent": JSON("Test Agent")])
        let next = try #require(start["next"]?.string)
        #expect(start["agent"]?["build"] == .null)
        for words in ["package.json scripts", "a Makefile", "the README", "not by printing the PDF some other way", "call start again with source and build"] {
            #expect(next.contains(words), "\(words)")
        }
        #expect(next.hasPrefix("Apply the 1 accepted change below, in this order:\n1. Find how this PDF is built"))
    }

    @Test func aKnownBuildCommandIsNeitherAskedForNorRepeated() throws {
        let r = try applyStep(source: "riverbend.html", build: "npm run pdf")
        let next = try #require(r.call("start", ["agent": JSON("Test Agent")])["next"]?.string)
        #expect(!next.contains("Find how this PDF is built"))
        #expect(!next.contains("npm run pdf"))
        #expect(next.hasPrefix("Apply the 1 accepted change below, in this order:\n1. Edit the file"))
    }

    @Test func blankSourceAndBuildCountAsNotGiven() throws {
        let r = try ReviewCopy()
        try Data(#"{"format":1,"round":1,"agent":{"name":"A","source":"","build":"  "}}"#.utf8)
            .write(to: r.folder.appendingPathComponent("agent.json"))
        let start = r.call("start", ["agent": JSON("A"), "source": JSON(""), "build": JSON("")])
        #expect(start.error == nil)
        #expect(start["agent"]?["source"] == .null && start["agent"]?["build"] == .null)
        #expect(start["agent"]?["about"] == nil)
        let written = try r.agent()["agent"]
        #expect(written?["source"] == nil && written?["build"] == nil, "\(String(describing: written))")
        #expect(!r.check().lines.joined().contains("build"))

        // An empty build never replaces one already recorded.
        _ = r.call("start", ["agent": JSON("A"), "build": JSON("npm run pdf")])
        _ = r.call("start", ["agent": JSON("A"), "build": JSON("")])
        #expect(try r.agent()["agent"]?["build"]?.string == "npm run pdf")
    }

    @Test func blankBuildInAgentJSONStillAsksForTheBuildCommand() throws {
        let r = try applyStep()
        var doc = try #require(try r.agent().object)
        doc["agent"] = JSON(["name": JSON("A"), "source": JSON(""), "build": JSON("")])
        try Data(JSON.object(doc).lines.utf8).write(to: r.folder.appendingPathComponent("agent.json"))
        #expect(try AgentDocument(data: Data(contentsOf: r.folder.appendingPathComponent("agent.json"))).agent?.build == nil)
        #expect(r.call("start", ["agent": JSON("A")])["next"]?.string?.contains("Find how this PDF is built") == true)
    }

    @Test func startSaysWhereToLookForTheBuildCommand() throws {
        let start = try #require(ToolDefinitions.all.first { $0["name"]?.string == "start" })
        let build = try #require(start["inputSchema"]?["properties"]?["build"]?["description"]?.string)
        #expect(build.contains("shell command that rebuilds this PDF from its source"))
        #expect(build.contains("package.json scripts, a Makefile or the README"))
        #expect(start["inputSchema"]?["properties"]?["source"]?["description"]?.string?.contains("build command reads") == true)
    }
}

@Suite struct RebuildStateTests {
    @Test func applyOrderPutsFinishBeforeTheRebuild() throws {
        let r = try applyStep(build: "npm run pdf")
        let next = try #require(r.call("start", ["agent": JSON("A")])["next"]?.string)
        let edit = try #require(next.range(of: "Edit the file"))
        let saved = try #require(next.range(of: "every edit is saved"))
        let finish = try #require(next.range(of: "Call finish"))
        let rebuild = try #require(next.range(of: "Only then rebuild the PDF once"))
        #expect(edit.lowerBound < saved.lowerBound && saved.lowerBound < finish.lowerBound && finish.lowerBound < rebuild.lowerBound)
    }

    @Test func finishAndCheckSayWhenThePDFHasntBeenRebuilt() throws {
        let r = try applyStep(build: "npm run pdf")
        #expect(r.call("start", ["agent": JSON("A")])["pdf"]?.string == "unchanged")
        let done = r.call("finish", ["summary": JSON("1 applied"), "applied": applyResult])
        #expect(done.error == nil)
        #expect(done["pdf"]?.string == "unchanged")
        #expect(done["next"]?.string?.contains("hasn't been rebuilt yet") == true)
        #expect(done["next"]?.string?.contains("rebuild the PDF once") == true)
        let check = r.check()
        #expect(check.code == 0)
        #expect(check.lines == ["agent.json is fine: every accepted change has a result. The PDF hasn't been rebuilt yet: rebuild the PDF once, at the same path, with the command that builds it."])
        #expect(r.call("start", ["agent": JSON("A")])["next"]?.string?.contains("hasn't been rebuilt yet") == true)
    }

    @Test func afterTheRebuildNothingAsksForAnother() throws {
        let r = try applyStep(build: "npm run pdf")
        #expect(r.call("finish", ["summary": JSON("1 applied"), "applied": applyResult]).error == nil)
        try rebuild(r)
        let check = r.check()
        #expect(check.code == 0)
        #expect(check.lines == ["agent.json is fine: every accepted change has a result, and the PDF has been rebuilt. Nothing else to do."])
        let start = r.call("start", ["agent": JSON("A")])
        #expect(start["pdf"]?.string == "rebuilt")
        #expect(start["next"]?.string?.contains("don't rebuild it again") == true)
        let again = r.call("finish", ["summary": JSON("1 applied")])
        #expect(again["pdf"]?.string == "rebuilt")
        #expect(again["next"]?.string?.contains("don't rebuild it again") == true)
        #expect(again["next"]?.string?.contains("now rebuild") == false)
    }

    @Test func aRebuildBeforeFinishIsNoticed() throws {
        let r = try applyStep(build: "npm run pdf")
        try rebuild(r)
        let line = r.check().lines.joined()
        #expect(line.contains("set \"finished\""))
        #expect(line.contains("the PDF has already been rebuilt, so rebuild it again only if you changed the source after that"))
        let done = r.call("finish", ["summary": JSON("1 applied"), "applied": applyResult])
        #expect(done["pdf"]?.string == "rebuilt" && done["next"]?.string?.contains("unless you changed the source") == true)
    }

    @Test func aMissingPDFIsSaidPlainly() throws {
        let r = try applyStep(build: "npm run pdf")
        try FileManager.default.removeItem(at: r.pdf)
        let done = r.call("finish", ["summary": JSON("1 applied"), "applied": applyResult])
        #expect(done.error == nil && done["pdf"]?.string == "missing")
        #expect(done["next"]?.string?.contains("isn't at its path") == true)
        #expect(r.check().lines.joined().contains("The PDF isn't at its path"))
    }

    @Test func theAnswerStepNeverReportsThePDF() throws {
        let r = try ReviewCopy()
        #expect(r.call("start", ["agent": JSON("A")])["pdf"] == nil)
    }
}

@Suite struct AreaNoteTests {
    static let box = JSON(["x": .number(0.1081), "y": .number(0.1168), "w": .number(0.7848), "h": .number(0.1827)])

    @Test func getNotesGivesAnAreaNotesBox() throws {
        let r = try ReviewCopy()
        let notes = try #require(r.call("get_notes", ["notes": .array([JSON(1), JSON(4), JSON(5)]), "images": JSON(false)])["notes"]?.array)
        #expect(notes[1]["page"]?.int == 2)
        #expect(notes[1]["area"] == Self.box)
        #expect(notes[1]["where"]?.string?.contains("area the user marked on page 2") == true)
        #expect(notes[0]["area"] == nil) // a pin
        #expect(notes[2]["area"] == nil && notes[2]["where"]?.string?.contains("give page") == true) // the whole document
    }

    @Test func aDescribedChangeOnAnAreaNoteDefaultsToItsBox() throws {
        let r = try ReviewCopy()
        let own = JSON(["x": .number(0.2), "y": .number(0.3), "w": .number(0.4), "h": .number(0.1)])
        let res = r.call("propose_changes", ["changes": .array([
            JSON(["note": JSON(4), "describe": JSON("Add an insurance row above Total.")]),
            JSON(["note": JSON(4), "describe": JSON("Shade the Total row."), "area": own]),
            JSON(["note": JSON(4), "page": JSON(1), "describe": JSON("Repeat the total on page 1.")]),
            JSON(["note": JSON(1), "describe": JSON("Make the date bold.")]),
        ])])
        let results = try #require(res["results"]?.array)
        #expect(results.allSatisfy { $0["ok"]?.bool == true })
        #expect(results[0]["area"] == Self.box && results[0]["areaFrom"] != nil)
        #expect(results[1]["area"] == nil && results[1]["areaFrom"] == nil)
        let saved = try #require(try r.agent()["changes"]?.array)
        #expect(saved[0]["area"] == Self.box && saved[0]["page"]?.int == 2)
        #expect(saved[1]["area"] == own)
        #expect(saved[2]["area"] == nil) // another page: the note's box would be in the wrong place
        #expect(saved[3]["area"] == nil) // a pin has no box
        #expect(r.check().lines.joined().contains("change r1-c") == false)
    }
}

@Suite struct ErrorListTests {
    @Test func pageSaysWhenItIsRequired() throws {
        let propose = try #require(ToolDefinitions.all.first { $0["name"]?.string == "propose_changes" })
        let page = try #require(propose["inputSchema"]?["properties"]?["changes"]?["items"]?["properties"]?["page"]?["description"]?.string)
        #expect(page.contains("Required for a quote when the note is on the whole document; otherwise defaults to the note's page."))
    }

    @Test func aQuoteOnAWholeDocumentNoteNeedsAPage() throws {
        let r = try ReviewCopy()
        let change = JSON(["note": JSON(5), "quote": JSON("We ask the fund for"), "replacement": JSON("We ask the Millbrook Neighbourhood Fund for")])
        let res = r.call("propose_changes", ["changes": .array([change])])
        #expect(res["results"]?[0]?["error"]?.string == "BAD_CHANGE")
        #expect(res["results"]?[0]?["message"]?.string?.contains("give page") == true)
        var withPage = try #require(change.object)
        withPage["page"] = JSON(1)
        #expect(r.call("propose_changes", ["changes": .array([.object(withPage)])])["results"]?[0]?["ok"]?.bool == true)
    }

    /// Every error code the helper can return is listed in PROTOCOL.md §10.
    @Test func protocolListsEveryErrorCode() throws {
        let protocolText = try String(contentsOf: Repo.root.appendingPathComponent("protocol/PROTOCOL.md"), encoding: .utf8)
        let start = try #require(protocolText.range(of: "## 10. MCP server"))
        let end = try #require(protocolText.range(of: "## 11. "))
        let section = String(protocolText[start.upperBound..<end.lowerBound])
        let sources = Repo.root.appendingPathComponent("mac/Sources/HeresayMCP")
        var codes = Set<String>()
        for name in try FileManager.default.contentsOfDirectory(atPath: sources.path) where name.hasSuffix(".swift") {
            let text = try String(contentsOf: sources.appendingPathComponent(name), encoding: .utf8)
            for m in text.matches(of: #/ToolError\("([A-Z_]+)"/#) { codes.insert(String(m.1)) }
        }
        // tools/call refuses an unknown tool name itself (-32602), so Tools never returns UNKNOWN_TOOL to a client.
        codes.remove("UNKNOWN_TOOL")
        #expect(codes.count >= 20)
        for code in codes.sorted() { #expect(section.contains(code), "PROTOCOL.md §10 doesn't list \(code)") }
    }
}

@Suite struct QuestionKindTests {
    @Test func askingTheUserIsAQuestionEverywhere() throws {
        let instructions = try String(contentsOf: Repo.root.appendingPathComponent("protocol/AGENT-INSTRUCTIONS.md"), encoding: .utf8)
        #expect(instructions.contains("If you need something back from the user (a fact, a choice), reply with kind `\"question\"`, not `\"answer\"`"))
        #expect(Tools.rules.contains(Tools.askRule))
        #expect(MCPServer.instructions.contains("reply with kind \"question\", not \"answer\""))
        let reply = try #require(ToolDefinitions.all.first { $0["name"]?.string == "reply" })
        #expect(reply["description"]?.string?.contains("use \"question\", not \"answer\"") == true)
        #expect(reply["inputSchema"]?["properties"]?["kind"]?["description"]?.string?.contains("you need something back from the user") == true)
    }
}
