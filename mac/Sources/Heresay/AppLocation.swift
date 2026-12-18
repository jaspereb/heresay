// Where the app is running from, and "Move to Applications" (SPEC §5): an app run straight from the disk image (or
// translocated by Gatekeeper) has a path that changes every launch, so agents can't find its helper.
import AppKit
import Security

struct AppLocation: Equatable {
    var bundleURL: URL
    /// Gatekeeper runs quarantined apps that weren't moved from a random read-only path (App Translocation).
    var isTranslocated: Bool
    /// A disk image or other read-only volume.
    var isReadOnlyVolume: Bool

    /// Agents need a stable helper path.
    var canConnect: Bool { !isTranslocated && !isReadOnlyVolume }
    var shouldOfferMove: Bool { !canConnect }

    static var current: AppLocation { at(Bundle.main.bundleURL) }

    static func at(_ url: URL) -> AppLocation {
        let ro = (try? url.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly ?? false
        return AppLocation(bundleURL: url, isTranslocated: url.path.contains("/AppTranslocation/"), isReadOnlyVolume: ro)
    }
}

enum MoveError: Error, Equatable { case copyFailed(String), invalidCopy, newerInstalled }

enum MoveToApplications {
    static var applicationFolders: [URL] {
        [URL(fileURLWithPath: "/Applications", isDirectory: true),
         URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Applications", isDirectory: true)]
    }

    /// Copies the app into /Applications (or ~/Applications when /Applications can't be written), replacing an older
    /// copy (moved to the Trash), and returns the new app's URL. A newer copy already there is never replaced
    /// (`MoveError.newerInstalled`): a stale disk image must not downgrade the app.
    ///
    /// The copy is checked against its code signature, strictly and with everything nested in it. Its quarantine
    /// flag is then removed: the user has already approved this exact app, and without that the copy would be
    /// blocked a second time right after the move.
    static func install(from source: URL, into folders: [URL] = applicationFolders,
                        fileManager fm: FileManager = .default) throws -> URL {
        let name = source.lastPathComponent
        var errors: [String] = []
        let mine = version(of: source)
        for dir in folders {
            let dest = dir.appendingPathComponent(name)
            if fm.fileExists(atPath: dest.path), let theirs = version(of: dest), let mine,
               theirs.compare(mine, options: .numeric) == .orderedDescending {
                throw MoveError.newerInstalled
            }
        }
        for (i, dir) in folders.enumerated() {
            do {
                if i > 0 { try fm.createDirectory(at: dir, withIntermediateDirectories: true) }
                let dest = dir.appendingPathComponent(name)
                let tmp = dir.appendingPathComponent(".\(name).tmp-\(getpid())-\(UInt32.random(in: 0...UInt32.max))")
                try fm.copyItem(at: source, to: tmp)
                guard signatureIsValid(tmp) else {
                    try? fm.removeItem(at: tmp)
                    throw MoveError.invalidCopy
                }
                removeQuarantine(tmp)
                if fm.fileExists(atPath: dest.path) { try fm.trashItem(at: dest, resultingItemURL: nil) }
                try fm.moveItem(at: tmp, to: dest)
                return dest
            } catch {
                errors.append("\(dir.path): \(error.localizedDescription)")
            }
        }
        throw MoveError.copyFailed(errors.joined(separator: "; "))
    }

    /// `CFBundleShortVersionString` of the app at `url`.
    static func version(of url: URL) -> String? {
        let plist = url.appendingPathComponent("Contents/Info.plist")
        guard let data = try? Data(contentsOf: plist),
              let info = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return info["CFBundleShortVersionString"] as? String
    }

    /// Every architecture, strict validation (no extra files or broken resource seals) and nested code (the helper).
    static let signatureFlags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode)

    static func signatureIsValid(_ app: URL) -> Bool {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else { return false }
        return SecStaticCodeCheckValidity(code, signatureFlags, nil) == errSecSuccess
    }

    static func removeQuarantine(_ root: URL) {
        let attr = "com.apple.quarantine"
        removexattr(root.path, attr, XATTR_NOFOLLOW)
        guard let walker = FileManager.default.enumerator(atPath: root.path) else { return }
        for case let rel as String in walker {
            removexattr(root.appendingPathComponent(rel).path, attr, XATTR_NOFOLLOW)
        }
    }

    /// Opens the new copy (with the PDFs that were open), as a new instance; the caller then quits.
    @MainActor
    static func relaunch(_ app: URL, opening docs: [URL]) async throws {
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = true
        if docs.isEmpty {
            _ = try await NSWorkspace.shared.openApplication(at: app, configuration: config)
        } else {
            _ = try await NSWorkspace.shared.open(docs, withApplicationAt: app, configuration: config)
        }
    }
}
