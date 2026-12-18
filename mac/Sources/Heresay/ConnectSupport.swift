// The bridge's seam to Connect (`Connect/`, built by W4): `agent.info` and `agent.addToClaudeDesktop`, with the
// app's own facts (helper path, where the app runs from, the support folder) filled in.
import AppKit
import HeresayCore

@MainActor
enum ConnectSupport {
    /// The `agent.info` reply (host.ts `ConnectInfo`).
    static func info() -> [String: Any] {
        Connect.info(helperPath: AppEnvironment.shared.helperPath, canConnect: AppLocation.current.canConnect)
    }

    static func addToClaudeDesktop() async throws {
        do {
            try await Connect.addToClaudeDesktop(appURL: AppEnvironment.shared.bundleURL, helperPath: AppEnvironment.shared.helperPath,
                                                 canConnect: AppLocation.current.canConnect,
                                                 paths: AppEnvironment.shared.paths)
        } catch let e as ConnectError {
            throw BridgeError(raw: e.bridgeMessage)
        }
    }
}
