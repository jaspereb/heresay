// Connect (mac/Sources/Heresay/Connect/Connect.swift): the setup commands, the generic JSON, and the .mcpb file.
import Foundation
import Testing
import HeresayCore
@testable import Heresay

@Suite struct ConnectTests {
    let helper = "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"

    @Test func commandsMatchTheSpec() {
        #expect(Connect.claudeCodeCommand(helper) ==
                #"claude mcp add --transport stdio --scope user heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp""#)
        #expect(Connect.codexCommand(helper) == #"codex mcp add heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp""#)
        #expect(Connect.shellQuoted(#"/A b/"$x`\.app"#) == #""/A b/\"\$x\`\\.app""#)
    }

    /// A `"`, `` ` `` or `$` followed by a combining mark (U+0301) is one Character but still a quote to the shell, so it
    /// must be escaped too, or a crafted app path would run a command when the user pastes the setup line.
    @Test func quotesFollowedByACombiningMarkAreEscaped() {
        #expect(Connect.shellQuoted("/a\"\u{301}$(touch x)\"\u{301}/b") == "\"/a\\\"\u{301}\\$(touch x)\\\"\u{301}/b\"")
        #expect(Connect.shellQuoted("/a`\u{301}id`\u{301}") == "\"/a\\`\u{301}id\\`\u{301}\"")
        #expect(Connect.shellQuoted("/a$\u{301}(id)") == "\"/a\\$\u{301}(id)\"")
        #expect(Connect.runScript(helperPath: "/a'\u{301}b").contains("helper='/a'\\''\u{301}b'"))
    }

    @Test func genericJSON() throws {
        let json = try JSONSerialization.jsonObject(with: Data(Connect.mcpJSON(helper).utf8)) as! [String: Any]
        let entry = (json["mcpServers"] as! [String: Any])["heresay"] as! [String: Any]
        #expect(entry["command"] as? String == helper)
        #expect((entry["args"] as? [String])?.isEmpty == true)
        #expect(!Connect.mcpJSON(helper).contains("\\/"))
    }

    @Test func info() {
        let i = Connect.info(helperPath: helper, canConnect: false)
        #expect(Set(i.keys) == ["helperPath", "canConnect", "claudeCode", "codex", "mcpJson"])
        #expect(i["canConnect"] as? Bool == false)
    }

    @Test func manifest() throws {
        let m = try JSONSerialization.jsonObject(with: Connect.manifest(version: "1.2.3", withIcon: true)) as! [String: Any]
        for key in ["manifest_version", "name", "version", "description", "author", "server"] { #expect(m[key] != nil, "\(key)") }
        #expect(m["manifest_version"] as? String == "0.3")
        #expect(m["name"] as? String == "heresay" && m["version"] as? String == "1.2.3" && m["icon"] as? String == "icon.png")
        let server = m["server"] as! [String: Any]
        #expect(server["type"] as? String == "binary" && server["entry_point"] as? String == "server/run.sh")
        let config = server["mcp_config"] as! [String: Any]
        #expect(config["command"] as? String == "/bin/sh")
        #expect(config["args"] as? [String] == ["${__dirname}/server/run.sh"])
        #expect((m["compatibility"] as! [String: Any])["platforms"] as? [String] == ["darwin"])
        #expect((m["tools"] as! [[String: String]]).map { $0["name"]! } == ["start", "get_notes", "find_text", "propose_changes", "reply", "finish"])
        let plain = try JSONSerialization.jsonObject(with: Connect.manifest(withIcon: false)) as! [String: Any]
        #expect(plain["icon"] == nil && plain["version"] as? String == HeresayVersion.string)
    }

    func run(_ script: String, _ args: [String] = []) throws -> (Int32, String, String) {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("connect-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("run.sh")
        try script.write(to: file, atomically: true, encoding: .utf8)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = [file.path] + args
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        try p.run()
        p.waitUntilExit()
        return (p.terminationStatus, String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self),
                String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self))
    }

    @Test func runScriptStartsTheHelperOrExplains() throws {
        // A stand-in helper at a path with a space and a quote.
        let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("Heresay it's \(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let fake = dir.appendingPathComponent("heresay-mcp")
        try "#!/bin/sh\necho \"helper $*\"\n".write(to: fake, atomically: true, encoding: .utf8)
        chmod(fake.path, 0o755)
        let ok = try run(Connect.runScript(helperPath: fake.path), ["--version"])
        #expect(ok.0 == 0 && ok.1 == "helper --version\n")
        let moved = try run(Connect.runScript(helperPath: dir.appendingPathComponent("gone").path))
        #expect(moved.0 == 1 && moved.2.contains("Connect an Agent"))
    }

    @Test func writesTheExtension() throws {
        let root = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("connect-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let paths = HeresayPaths(appSupport: root.appendingPathComponent("Heresay"))
        let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let file = try Connect.writeExtension(helperPath: helper, paths: paths, icon: png)
        #expect(file.lastPathComponent == "heresay.mcpb" && file.deletingLastPathComponent().path == paths.appSupport.path)
        // Twice is fine (it replaces the file), and nothing is left behind.
        _ = try Connect.writeExtension(helperPath: helper, paths: paths, icon: png)
        #expect(try FileManager.default.contentsOfDirectory(atPath: paths.appSupport.path) == ["heresay.mcpb"])
        // Unzip and look.
        let out = root.appendingPathComponent("unzipped")
        try Connect.ditto(["-x", "-k", file.path, out.path])
        let names = Set(try FileManager.default.subpathsOfDirectory(atPath: out.path))
        #expect(names == ["manifest.json", "server", "server/run.sh", "icon.png"])
        var st = stat()
        stat(out.appendingPathComponent("server/run.sh").path, &st)
        #expect(st.st_mode & 0o111 != 0)
        #expect(try Data(contentsOf: out.appendingPathComponent("manifest.json")) == Connect.manifest(withIcon: true))
        #expect(try String(contentsOf: out.appendingPathComponent("server/run.sh"), encoding: .utf8).contains("helper='\(helper)'"))
    }

    @Test func errorsHaveBridgeCodes() {
        #expect(ConnectError.translocated.bridgeMessage.hasPrefix("E_TRANSLOCATED: "))
        #expect(ConnectError.noClaude.bridgeMessage.hasPrefix("E_NO_CLAUDE: "))
        #expect(ConnectError.failed("x").bridgeMessage.hasPrefix("E_IO: "))
    }
}
