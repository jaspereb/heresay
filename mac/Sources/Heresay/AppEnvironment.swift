// App-wide facts the bridge and windows share: where things live, whether this is the first launch, what `app.hello`
// says, and the few system hand-offs (System Settings, the browser).
import AppKit
import HeresayCore

@MainActor
final class AppEnvironment {
    static let shared = AppEnvironment()

    /// Application Support paths (overridden by `--support-dir` in tests).
    var paths = HeresayPaths.standard
    /// True on the very first launch (no earlier launch recorded). Stays true for the whole first session.
    var firstRun = false
    /// Self-test and snapshot runs: no prompts, no recent files, no first-run bookkeeping.
    var testMode = false

    static let launchedKey = "HeresayLaunchedBefore"

    /// The page's remembered choices. Made on first use, after `testMode` is set at launch.
    lazy var prefs = PrefStore(defaults: testMode ? nil : .standard)

    /// Records this launch; returns true if it is the first.
    func noteLaunch(defaults: UserDefaults = .standard) -> Bool {
        if defaults.bool(forKey: Self.launchedKey) { return false }
        defaults.set(true, forKey: Self.launchedKey)
        return true
    }

    var bundleURL: URL { Bundle.main.bundleURL }
    /// `<app>/Contents/MacOS/heresay-mcp`.
    var helperPath: String { bundleURL.appendingPathComponent("Contents/MacOS/heresay-mcp").path }
    var instructionsTemplate: String? {
        guard let url = Bundle.main.url(forResource: "AGENT-INSTRUCTIONS", withExtension: "md") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }
    var folderOptions: ReviewFolder.Options {
        ReviewFolder.Options(paths: paths, instructionsTemplate: instructionsTemplate, helperPath: helperPath)
    }
    /// The bundled sample PDF (`Resources/Sample/`), if this build has one.
    var bundledSample: URL? {
        Bundle.main.resourceURL?.appendingPathComponent("Sample/Riverbend grant application.pdf")
    }
    var sampleURL: URL { paths.sample.appendingPathComponent("Riverbend grant application.pdf") }

    var claudeDesktopInstalled: Bool {
        NSWorkspace.shared.urlForApplication(withBundleIdentifier: Connect.claudeDesktopID) != nil
    }

    /// The `app.hello` reply (host.ts `Hello`).
    func hello() async -> [String: Any] {
        await SpeechService.shared.prepare()
        let os = ProcessInfo.processInfo.operatingSystemVersion
        return [
            "version": HeresayVersion.string,
            "macOS": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
            "locale": Locale.current.identifier(.bcp47),
            "speech": SpeechService.shared.status.rawValue,
            "firstRun": firstRun,
            "claudeDesktopInstalled": claudeDesktopInstalled,
            "prefs": prefs.json,
        ]
    }

    /// Opens Privacy & Security at the microphone or speech recognition list.
    static func openPrivacySettings(_ pane: String) {
        let anchor = pane == "speech" ? "Privacy_SpeechRecognition" : "Privacy_Microphone"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            NSWorkspace.shared.open(url)
        }
    }

    static let website = URL(string: "https://jaspereb.github.io/heresay/")!
    static let releases = URL(string: "https://github.com/jaspereb/heresay/releases")!
}
