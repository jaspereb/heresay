import Foundation
import Testing
import WebKit
@testable import Heresay

@Suite struct LaunchArgsTests {
    @Test func defaults() {
        #expect(LaunchArgs.parse(["Heresay"]) == LaunchArgs())
        #expect(!LaunchArgs().isTest)
    }

    @Test func snapshotAndOpen() {
        let a = LaunchArgs.parse(["Heresay", "-NSDocumentRevisionsDebugMode", "YES", "--snapshot", "/tmp/x.png",
                                  "--open", "/tmp/a.pdf", "--size", "1280x800", "--settle", "900", "--first-run",
                                  "--timeout", "5"])
        #expect(a.snapshotPath == "/tmp/x.png")
        #expect(a.openPath == "/tmp/a.pdf")
        #expect(a.size == NSSize(width: 1280, height: 800))
        #expect(a.settleMs == 900)
        #expect(a.firstRun)
        #expect(a.timeout == 5)
        #expect(a.isTest)
    }

    @Test func selftest() {
        let a = LaunchArgs.parse(["Heresay", "--selftest", "/tmp/a.pdf", "--fake-mic", "/tmp/v.m4a", "--support-dir", "/tmp/s",
                                  "--expect-text", "hello there"])
        #expect(a.selftestPath == "/tmp/a.pdf")
        #expect(a.fakeMic == "/tmp/v.m4a")
        #expect(a.supportDir == "/tmp/s")
        #expect(a.expectText == "hello there")
        #expect(a.timeout == 300)
        #expect(a.isTest)
    }

    @Test func badValuesAreIgnored() {
        let a = LaunchArgs.parse(["Heresay", "--size", "10x10", "--settle", "soon", "--timeout", "x", "--snapshot"])
        #expect(a.size == nil)
        #expect(a.settleMs == 300)
        #expect(a.timeout == 30)
        #expect(a.snapshotPath == nil)
    }

    @Test func selfTestWordsIgnoreCaseAndPunctuation() {
        #expect(SelfTest.words("Construction starts on the 14th of March, not the 12th.") ==
                ["construction", "starts", "on", "the", "14th", "of", "march", "not", "the", "12th"])
    }
}

@Suite struct AppLocationTests {
    @Test func translocatedAndReadOnlyAppsCantConnect() {
        let url = URL(fileURLWithPath: "/private/var/folders/xy/T/AppTranslocation/1234/d/Heresay.app")
        let moved = AppLocation(bundleURL: url, isTranslocated: true, isReadOnlyVolume: false)
        #expect(!moved.canConnect && moved.shouldOfferMove)
        let dmg = AppLocation(bundleURL: URL(fileURLWithPath: "/Volumes/Heresay/Heresay.app"), isTranslocated: false,
                              isReadOnlyVolume: true)
        #expect(!dmg.canConnect && dmg.shouldOfferMove)
        let installed = AppLocation(bundleURL: URL(fileURLWithPath: "/Applications/Heresay.app"), isTranslocated: false,
                                    isReadOnlyVolume: false)
        #expect(installed.canConnect && !installed.shouldOfferMove)
    }

    @Test func detectsTranslocationFromThePath() {
        #expect(AppLocation.at(URL(fileURLWithPath: "/private/var/folders/AppTranslocation/X/d/Heresay.app")).isTranslocated)
        #expect(!AppLocation.at(URL(fileURLWithPath: NSTemporaryDirectory())).isTranslocated)
        #expect(!AppLocation.at(URL(fileURLWithPath: NSTemporaryDirectory())).isReadOnlyVolume)
    }

    @Test func anUnsignedCopyIsRefused() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("heresay-move-\(UUID().uuidString)")
        let app = dir.appendingPathComponent("Fake.app/Contents/MacOS", isDirectory: true)
        try FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        #expect(!MoveToApplications.signatureIsValid(dir.appendingPathComponent("Fake.app")))
    }
}

@Suite struct MenuTests {
    @Test @MainActor func everyUICommandHasAMenuItem() {
        let menu = MainMenu.make()
        var commands = Set<String>()
        func walk(_ m: NSMenu) {
            for item in m.items {
                if let c = item.representedObject as? String { commands.insert(c) }
                if let sub = item.submenu { walk(sub) }
            }
        }
        walk(menu)
        // undo and redo go through Edit › Undo/Redo, which decide between the text field and the review.
        let viaMenu = Set(MenuCommand.allCases.map(\.rawValue)).subtracting(["undo", "redo"])
        #expect(commands == viaMenu)
        #expect(menu.items.map(\.title) == ["Heresay", "File", "Edit", "View", "Review", "Window", "Help"])
    }

    @Test @MainActor func keyEquivalentsAreUnique() {
        var seen: [String: String] = [:]
        func walk(_ m: NSMenu) {
            for item in m.items {
                if !item.keyEquivalent.isEmpty {
                    let key = "\(item.keyEquivalentModifierMask.rawValue)-\(item.keyEquivalent)"
                    #expect(seen[key] == nil, "\(item.title) and \(seen[key] ?? "") share a shortcut")
                    seen[key] = item.title
                }
                if let sub = item.submenu { walk(sub) }
            }
        }
        walk(MainMenu.make())
        #expect(seen["\(NSEvent.ModifierFlags.command.rawValue)-\r"] == "Send to Agent")
        #expect(seen["\(NSEvent.ModifierFlags([.command, .shift]).rawValue)-\r"] == "Make Next Version")
    }
}

@Suite struct ContentRuleTests {
    @Test @MainActor func blockRulesCompile() async throws {
        let store = WKContentRuleListStore.default()!
        defer { store.removeContentRuleList(forIdentifier: "heresay-test") { _ in } }
        let list = try await store.compileContentRuleList(forIdentifier: "heresay-test",
                                                          encodedContentRuleList: WebWindowController.blockRules)
        #expect(list != nil)
    }

    @Test @MainActor func blockRulesCoverEveryNetworkScheme() {
        for url in ["http://example.com", "https://example.com", "ws://x", "wss://x", "ftp://x", "file:///etc/passwd"] {
            #expect(WebWindowController.blockedSchemes.contains { url.range(of: $0, options: .regularExpression) != nil }, "\(url)")
        }
        #expect(!WebWindowController.blockedSchemes.contains {
            "heresay://local/ui/index.html".range(of: $0, options: .regularExpression) != nil
        })
    }
}
