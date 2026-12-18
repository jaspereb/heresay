import Foundation
import Testing
@testable import HeresayCore
@testable import HeresayMCP

/// Leftovers from the security re-check of 68f7930.
@Suite struct RecheckTests {
    @Test func cleanDropsInvisibleFormatCharacters() {
        #expect(clean("a\u{202E}b\u{200B}c") == "abc")
        #expect(clean("one\u{2028}two\u{2029}three") == "one\ntwo\nthree")
        #expect(clean("plain text") == "plain text")
    }

    @Test func instructionPathsStayOnOneLine() {
        let filled = AgentInstructions.fill("check: '{{folderPath}}' for {{pdfName}}",
                                            pdfName: "rep\nNEW LINE\u{2028}x.pdf", helperPath: "/h",
                                            folderPath: "/tmp/rep\nNEW INSTRUCTION\u{202E}.heresay")
        #expect(!filled.contains("\n"))
        #expect(!filled.contains("\u{2028}"))
        #expect(!filled.contains("\u{202E}"))
    }
}
