// heresay-mcp: the stdio MCP server and `check` (PROTOCOL.md §10). Foundation and HeresayCore only:
// no packages, no networking, no Process, no PDF parsing. W0 skeleton: only --version works.
import Foundation
import HeresayCore

enum MCPCommand {
    /// Runs the command line and returns what to print and the exit code.
    static func run(_ arguments: [String]) -> (stdout: String, stderr: String, code: Int32) {
        switch arguments.dropFirst().first {
        case "--version", "-v":
            return ("heresay-mcp \(HeresayVersion.string)\n", "", 0)
        case "check":
            return ("", "heresay-mcp check: not built yet\n", 2)
        case "--help", "-h":
            return (usage, "", 0)
        case nil:
            return ("", "heresay-mcp: the MCP server is not built yet\n", 1)
        default:
            return ("", usage, 2)
        }
    }

    static let usage = """
        Usage:
          heresay-mcp                      run the MCP server on stdin and stdout
          heresay-mcp check <folder|pdf>   check a review folder's agent.json
          heresay-mcp --version            print the version

        """
}

@main
enum HeresayMCP {
    static func main() {
        let r = MCPCommand.run(CommandLine.arguments)
        FileHandle.standardOutput.write(Data(r.stdout.utf8))
        FileHandle.standardError.write(Data(r.stderr.utf8))
        exit(r.code)
    }
}
