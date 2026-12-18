import Testing
import HeresayCore
@testable import HeresayMCP

@Suite struct VersionTests {
    @Test func versionFlagPrintsTheVersion() {
        let r = MCPCommand.run(["heresay-mcp", "--version"])
        #expect(r.stdout == "heresay-mcp \(HeresayVersion.string)\n")
        #expect(r.code == 0)
    }

    @Test func unknownArgumentsFail() {
        let r = MCPCommand.run(["heresay-mcp", "--nope"])
        #expect(r.code == 2)
        #expect(r.stdout.isEmpty)
    }
}
