// Connect an agent (SPEC §6, ARCHITECTURE §4 "Connect"): the setup commands and JSON, and the Claude Desktop
// extension (.mcpb) that runs the helper inside the installed app.
//
// The only place in the app allowed to use Process, for /usr/bin/ditto. The bridge reaches this through
// ConnectSupport (`agent.info`, `agent.addToClaudeDesktop`).
import AppKit
import HeresayCore

enum ConnectError: Error, Equatable {
    /// The app runs from a translocated or read-only place, so its helper path would change.
    case translocated
    /// Claude Desktop isn't installed.
    case noClaude
    /// Making or opening the extension failed.
    case failed(String)

    /// The bridge's `"E_CODE: text"` form.
    var bridgeMessage: String {
        switch self {
        case .translocated: "E_TRANSLOCATED: Move Heresay to your Applications folder first, so agents can find it."
        case .noClaude: "E_NO_CLAUDE: Claude Desktop isn't installed."
        case .failed(let why): "E_IO: Couldn't add Heresay to Claude Desktop: \(why)"
        }
    }
}

enum Connect {
    static let claudeDesktopID = "com.anthropic.claudefordesktop"

    // MARK: - What the Connect sheet shows

    /// The `agent.info` reply (host.ts `ConnectInfo`): `{helperPath, canConnect, claudeCode, codex, mcpJson}`.
    static func info(helperPath: String, canConnect: Bool) -> [String: Any] {
        [
            "helperPath": helperPath,
            "canConnect": canConnect,
            "claudeCode": claudeCodeCommand(helperPath),
            "codex": codexCommand(helperPath),
            "mcpJson": mcpJSON(helperPath),
        ]
    }

    /// `claude mcp add --transport stdio --scope user heresay -- "<helper>"` (SPEC §6).
    static func claudeCodeCommand(_ helperPath: String) -> String {
        "claude mcp add --transport stdio --scope user heresay -- \(shellQuoted(helperPath))"
    }

    /// `codex mcp add heresay -- "<helper>"` (SPEC §6; not yet tested with Codex).
    static func codexCommand(_ helperPath: String) -> String {
        "codex mcp add heresay -- \(shellQuoted(helperPath))"
    }

    /// The generic `mcpServers` entry, for any other client and for Claude Desktop's own config file (SPEC §6's
    /// manual steps). No `"type"`: clients take a `command` entry as stdio, and Claude Desktop's config has none.
    static func mcpJSON(_ helperPath: String) -> String {
        let entry: [String: Any] = ["mcpServers": ["heresay": ["command": helperPath, "args": [String]()]]]
        let data = try? JSONSerialization.data(withJSONObject: entry, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        return data.map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    /// Double quotes for a shell, so a path with spaces pastes as one argument. `"`, `$`, `` ` `` and `\` are escaped,
    /// scalar by scalar: as whole characters, `"` followed by a combining mark wouldn't equal `"` and would slip through.
    static func shellQuoted(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        out.append("\"")
        for u in s.unicodeScalars {
            if u == "\"" || u == "$" || u == "`" || u == "\\" { out.append("\\") }
            out.append(u)
        }
        out.append("\"")
        return String(out)
    }

    // MARK: - The Claude Desktop extension

    /// manifest.json (MCPB manifest 0.3: github.com/modelcontextprotocol/mcpb MANIFEST.md, checked 2026-12-18).
    /// `/bin/sh` runs `server/run.sh`, which starts the helper inside the installed app.
    static func manifest(version: String = HeresayVersion.string, withIcon: Bool) -> Data {
        var m: [String: Any] = [
            "manifest_version": "0.3",
            "name": "heresay",
            "display_name": "Heresay",
            "version": version,
            "description": "Read your Heresay voice notes on a PDF and propose changes you accept or reject.",
            "long_description": "Heresay is a Mac app for leaving voice notes on a PDF. This extension lets Claude read the notes you send, propose exact edits you accept or reject, and apply the ones you accept. It runs the helper inside Heresay.app and only reads and writes Heresay review folders.",
            "author": ["name": "jaspereb", "url": "https://github.com/jaspereb"],
            "homepage": "https://jaspereb.github.io/heresay/",
            "repository": ["type": "git", "url": "https://github.com/jaspereb/heresay"],
            "license": "Apache-2.0",
            "keywords": ["pdf", "review", "voice notes", "editing"],
            "server": [
                "type": "binary",
                "entry_point": "server/run.sh",
                "mcp_config": ["command": "/bin/sh", "args": ["${__dirname}/server/run.sh"], "env": [String: String]()],
            ],
            "tools": tools.map { ["name": $0.0, "description": $0.1] },
            "compatibility": ["platforms": ["darwin"]],
        ]
        if withIcon { m["icon"] = "icon.png" }
        return (try? JSONSerialization.data(withJSONObject: m, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])) ?? Data()
    }

    /// The tools heresay-mcp offers, as Claude Desktop lists them before install (names match `tools/list`).
    static let tools: [(String, String)] = [
        ("start", "Open a Heresay review of a PDF and see what to do next."),
        ("get_notes", "Read the voice notes the user sent, with the nearby text and a picture of each spot."),
        ("find_text", "Search the PDF's text, or read a page, to quote it exactly."),
        ("propose_changes", "Propose edits for the user to accept or reject."),
        ("reply", "Answer a note, ask about it, or decline it."),
        ("finish", "Say a step is done, with a result for every accepted change."),
    ]

    /// server/run.sh: runs the helper, or explains what to do if the app moved.
    static func runScript(helperPath: String) -> String {
        let q = "'" + helperPath.replacingOccurrences(of: "'", with: "'\\''", options: .literal) + "'"
        return """
            #!/bin/sh
            # Heresay for Claude Desktop: starts the MCP helper inside the installed Heresay app.
            helper=\(q)
            if [ ! -x "$helper" ]; then
              echo "Heresay isn't at $helper any more. Open Heresay, choose Review > Connect an Agent, and add it to Claude Desktop again." >&2
              exit 1
            fi
            exec "$helper" "$@"

            """
    }

    /// Writes `<paths.appSupport>/heresay.mcpb` and returns its URL. The extension's files are staged in a temporary
    /// folder next to it, zipped with `/usr/bin/ditto -c -k`, then moved into place, so a half-written file is never
    /// left at the final name.
    static func writeExtension(helperPath: String, paths: HeresayPaths, icon: Data? = nil,
                               version: String = HeresayVersion.string) throws -> URL {
        let out = paths.appSupport.appendingPathComponent("heresay.mcpb")
        let stage = paths.appSupport.appendingPathComponent(".heresay-mcpb-\(getpid())-\(UInt32.random(in: 0...UInt32.max))")
        let zip = stage.appendingPathExtension("zip")
        defer {
            try? FileManager.default.removeItem(at: stage)
            try? FileManager.default.removeItem(at: zip)
        }
        do {
            try SafeFile.makeFolders(paths.appSupport)
            try SafeFile.makeFolder(stage)
            try SafeFile.makeFolder(stage.appendingPathComponent("server"))
            try SafeFile.write(manifest(version: version, withIcon: icon != nil), to: stage.appendingPathComponent("manifest.json"), mode: 0o644)
            try SafeFile.write(Data(runScript(helperPath: helperPath).utf8), to: stage.appendingPathComponent("server/run.sh"), mode: 0o755)
            if let icon { try SafeFile.write(icon, to: stage.appendingPathComponent("icon.png"), mode: 0o644) }
            try ditto(["-c", "-k", "--norsrc", "--noextattr", "--noqtn", stage.path, zip.path])
            try SafeFile.move(zip, to: out)
            return out
        } catch let e as ConnectError {
            throw e
        } catch {
            throw ConnectError.failed("\(error)")
        }
    }

    static func ditto(_ args: [String]) throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        p.arguments = args
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        let err = Pipe()
        p.standardError = err
        try p.run()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            let why = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            throw ConnectError.failed("ditto failed (\(p.terminationStatus)): \(why.prefix(200))")
        }
    }

    /// The app's icon as a 512-point PNG, for the extension's install dialog.
    @MainActor
    static func iconPNG(appURL: URL) -> Data? {
        let image = NSWorkspace.shared.icon(forFile: appURL.path)
        let size = NSSize(width: 512, height: 512)
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 512, pixelsHigh: 512, bitsPerSample: 8,
                                         samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                         bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = size
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.current?.flushGraphics()
        return rep.representation(using: .png, properties: [:])
    }

    /// Add to Claude Desktop: writes the extension and opens it with Claude.app, which asks the user to install it.
    @MainActor
    static func addToClaudeDesktop(appURL: URL, helperPath: String, canConnect: Bool, paths: HeresayPaths) async throws {
        guard canConnect else { throw ConnectError.translocated }
        guard let claude = NSWorkspace.shared.urlForApplication(withBundleIdentifier: claudeDesktopID) else {
            throw ConnectError.noClaude
        }
        let icon = iconPNG(appURL: appURL)
        let file = try await Task.detached { try writeExtension(helperPath: helperPath, paths: paths, icon: icon) }.value
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        do {
            _ = try await NSWorkspace.shared.open([file], withApplicationAt: claude, configuration: config)
        } catch {
            throw ConnectError.failed(error.localizedDescription)
        }
    }
}
