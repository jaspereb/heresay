// The page's few remembered choices (`app.hello` prefs, `app.setPref`): kept in UserDefaults, or in memory for
// self-test and snapshot runs so they never touch the user's own.
import Foundation

enum Pref: String, CaseIterable, Sendable {
    case copiedSheetHidden, agentChoice, sidebarHidden, primerShown

    /// Everything but agentChoice is a yes/no flag.
    var isFlag: Bool { self != .agentChoice }
    var defaultsKey: String { "pref.\(rawValue)" }

    /// agentChoice: 1 to 40 of a-z, 0-9 and "-".
    static func isChoice(_ s: String) -> Bool {
        !s.isEmpty && s.utf8.count <= 40 && s.utf8.allSatisfy { (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D }
    }
}

enum PrefValue: Equatable, Sendable {
    case flag(Bool), text(String)
}

@MainActor
final class PrefStore {
    private let defaults: UserDefaults?
    private var memory: [String: Any] = [:]

    /// `defaults` nil: keep them in `memory` only.
    init(defaults: UserDefaults?, memory: [String: Any] = [:]) {
        self.defaults = defaults
        self.memory = memory
    }

    func set(_ pref: Pref, _ value: PrefValue) {
        let v: Any = switch value {
        case .flag(let b): b
        case .text(let s): s
        }
        if let defaults { defaults.set(v, forKey: pref.defaultsKey) } else { memory[pref.defaultsKey] = v }
    }

    /// The `prefs` object of `app.hello`: only prefs that are set, and only values that pass the same checks as
    /// `app.setPref` (a hand-edited default of the wrong kind is left out).
    var json: [String: Any] {
        var out: [String: Any] = [:]
        for p in Pref.allCases {
            let raw = defaults?.object(forKey: p.defaultsKey) ?? memory[p.defaultsKey]
            if p.isFlag {
                if let n = raw as? NSNumber, BridgeCommand.isBool(n) { out[p.rawValue] = n.boolValue }
            } else if let s = raw as? String, Pref.isChoice(s) {
                out[p.rawValue] = s
            }
        }
        return out
    }
}
