// Every case in protocol/vectors/validate.json: the checks file.write and round.start run before writing, which the
// browser app's web/src/core/validate.ts ports. Swift is the reference. To regenerate the expectations after a
// deliberate change: HERESAY_VECTOR_ACTUALS=<file> swift test --filter ValidateVectorTests writes what Swift got.
import Foundation
import Testing
@testable import HeresayCore

@Suite struct ValidateVectorTests {
    static let url = Vectors.folder.appendingPathComponent("validate.json")

    /// {ok: true} or {code, message}.
    static func outcome(_ input: [String: Any]) -> [String: Any] {
        let cur = input["current"] as! [String: Any]
        let round = cur["round"] as! Int, id = cur["reviewId"] as! String, sha = cur["pdfSha256"] as! String
        do {
            switch input["file"] as! String {
            case "round":
                _ = try ReviewFolder.validateRoundStart(notes: Data((input["notes"] as! String).utf8),
                                                        text: Data((input["text"] as! String).utf8), from: round, reviewID: id)
            case let name:
                let file = ReviewFile(rawValue: name)!
                try ReviewFolder.validate(file, Data((input["json"] as! String).utf8), round: round, reviewID: id, sha: sha)
            }
            return ["ok": true]
        } catch let e as ReviewError {
            return ["code": e.code.rawValue, "message": e.message]
        } catch {
            return ["code": "?", "message": "\(error)"]
        }
    }

    @Test func everyCase() throws {
        let file = try JSONSerialization.jsonObject(with: Data(contentsOf: Self.url)) as! [String: Any]
        let cases = file["cases"] as! [[String: Any]]
        #expect(cases.count >= 60)
        var actual: [String: Any] = [:]
        for c in cases {
            let id = c["id"] as! String
            let got = Self.outcome(c["input"] as! [String: Any])
            actual[id] = got
            #expect(NSDictionary(dictionary: got).isEqual(to: c["expect"] as? [String: Any] ?? [:]), "\(id): got \(got)")
        }
        if let path = ProcessInfo.processInfo.environment["HERESAY_VECTOR_ACTUALS"] {
            try JSONSerialization.data(withJSONObject: actual, options: [.sortedKeys]).write(to: URL(fileURLWithPath: path))
        }
    }

    /// The vectors run the same checks `write` and `startRound` run on a real folder.
    @Test func writeUsesTheSameChecks() throws {
        let s = try Sandbox()
        let folder = try s.open()
        let bad = #"{"format":1,"extra":true}"#
        #expect { try folder.write(.notes, json: bad) } throws: {
            ($0 as? ReviewError)?.message == (Self.outcome(["file": "notes", "json": bad,
                "current": ["round": 1, "reviewId": folder.reviewID, "pdfSha256": folder.roundPDFSha256]])["message"] as? String)
        }
    }
}
