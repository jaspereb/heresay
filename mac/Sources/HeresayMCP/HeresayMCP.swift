// heresay-mcp: the stdio MCP server and `check` (PROTOCOL.md §10). Foundation and HeresayCore only:
// no packages, no networking, no Process, no PDF parsing.
import Foundation
import HeresayCore

enum MCPCommand {
    /// Runs a one-shot command and returns what to print and the exit code. nil arguments mean "run the server".
    static func run(_ arguments: [String]) -> (stdout: String, stderr: String, code: Int32) {
        let args = Array(arguments.dropFirst())
        switch args.first {
        case "--version", "-v":
            return ("heresay-mcp \(HeresayVersion.string)\n", "", 0)
        case "check":
            guard args.count == 2 else { return ("", "Usage: heresay-mcp check <folder or pdf>\n", 2) }
            let outcome = Check.run(args[1])
            return (outcome.lines.map(Check.printable).joined(separator: "\n") + "\n", "", outcome.code)
        case "--help", "-h":
            return (usage, "", 0)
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
        if CommandLine.arguments.count == 1 {
            let server = MCPServer()
            server.log = { FileHandle.standardError.write(Data("heresay-mcp: \($0)\n".utf8)) }
            server.run()
            exit(0)
        }
        let r = MCPCommand.run(CommandLine.arguments)
        FileHandle.standardOutput.write(Data(r.stdout.utf8))
        FileHandle.standardError.write(Data(r.stderr.utf8))
        exit(r.code)
    }
}
