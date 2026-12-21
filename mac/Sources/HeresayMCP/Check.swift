// `heresay-mcp check <folder or pdf>` (PROTOCOL.md §10): one line per problem in agent.json, each with its fix. In
// the apply step it also says whether the PDF has been rebuilt yet (not a problem: the rebuild comes last).
// Exit 0: fine. 1: problems. 2: the folder can't be read.
//
// `run` reads the folder; `report` is the pure part: the same files in, the same lines out. The browser app's
// check.json (PROTOCOL.md §13.2) carries exactly these lines, and protocol/vectors/check.json pins them for both
// (web/src/core/check.ts is the TypeScript twin).
import Foundation
import HeresayCore

enum Check {
    struct Outcome: Equatable {
        /// Printable lines (no control characters), at most `maxLines`.
        var lines: [String]
        var code: Int32
    }

    /// check.json holds at most this many lines (PROTOCOL.md §13.2); the last then says how many more there were.
    static let maxLines = 1000

    /// The most work one check spends on "Closest:" hints (SECURITY-2 §2): quote length × page length, in UTF-16 units,
    /// taken in order for each quote not found. A quote that costs more than is left gets no hint; a later, cheaper one
    /// still can. check.ts's CLOSEST_BUDGET is the same rule, so check.json and this stay identical.
    static let closestBudget = 25_000_000

    static func run(_ document: String, paths: HeresayPaths = .standard, cwd: String = FileManager.default.currentDirectoryPath) -> Outcome {
        let review: Review
        do {
            review = try Access.open(document, paths: paths, cwd: cwd)
        } catch let e as ToolError {
            return finish(["\(e.code): \(e.message)"], code: 2)
        } catch {
            return finish(["\(error)"], code: 2)
        }
        let bytes: Data?
        do {
            bytes = try review.agentBytes()
        } catch let e as ToolError {
            return finish([e.message], code: 1)
        } catch {
            return finish(["\(error)"], code: 2)
        }
        let text = try? review.text()
        // Hashing the PDF can take a moment, so only the apply step, which reports it, does it.
        let pdf: Review.PDFState = review.notes.send?.next == .apply ? review.pdfState : .unchanged
        return report(notes: review.notes, text: text, agent: bytes, pdf: pdf)
    }

    /// The check of one review's files: notes.json (as Heresay reads it), text.json (nil when missing or unreadable),
    /// agent.json's exact bytes (nil when there is none) and the live PDF's state.
    static func report(notes: NotesFile, text: TextFile?, agent bytes: Data?, pdf: Review.PDFState) -> Outcome {
        let doc: AgentDocument?
        do {
            doc = try bytes.map(Review.parseAgent)
        } catch let e as ToolError {
            return finish([e.message], code: 1)
        } catch {
            return finish(["\(error)"], code: 1)
        }
        let round = notes.round.n
        guard let send = notes.send else {
            if doc == nil { return finish(["Nothing to do yet: the user hasn't sent any notes."], code: 0) }
            return finish(["The user hasn't sent any notes yet, so agent.json isn't needed."], code: 0)
        }
        guard let doc else {
            return finish(["agent.json doesn't exist yet. Write it as AGENT-INSTRUCTIONS.md says, with \"format\": 1 and \"round\": \(round)."], code: 1)
        }
        var problems: [AgentProblem] = doc.fileProblems
        if let r = doc.round, r != round {
            problems.append(AgentProblem(line: doc.lines["/round"], item: "",
                                         message: "\"round\" is \(r) but this is round \(round) (notes.json → round.n). Heresay ignores the whole file until it says \(round)."))
            return finish(problems.map(\.description), code: 1)
        }
        let snap = ReviewSnapshot(notes: notes, agent: doc)
        problems += snap.itemProblems

        // Ids belong to this round.
        for e in doc.changes {
            if let id = e.id, !id.hasPrefix("r\(round)-") {
                problems.append(AgentProblem(line: e.line, item: "change \(id)", message: "ids this round start with r\(round)-, such as r\(round)-c1"))
            }
        }
        for e in doc.messages {
            if let id = e.id, !id.hasPrefix("r\(round)-") {
                problems.append(AgentProblem(line: e.line, item: "message \(id)", message: "ids this round start with r\(round)-, such as r\(round)-m1"))
            }
        }

        // Quotes are found on their page, using the same code as propose_changes. text.json counts only when it
        // belongs to this round's PDF.
        let pages = text.flatMap { $0.pdfSha256 == notes.round.pdfSha256 ? PageTexts($0.pages.map(\.text)) : nil }
        let lineOf = Dictionary(doc.changes.compactMap { e in e.id.map { ($0, e.line) } }, uniquingKeysWith: { a, _ in a })
        var closestLeft = closestBudget
        for c in snap.changes {
            guard let quote = c.quote, let page = c.page else { continue }
            let at = AgentProblem(line: lineOf[c.id] ?? nil, item: "change \(c.id)", message: "")
            guard let pages else {
                problems.append(with(at, "can't check quotes: text.json is missing or out of date. Ask the user to open the PDF in Heresay."))
                break
            }
            guard page <= pages.count else {
                problems.append(with(at, "there is no page \(page); the PDF has \(pages.count)"))
                continue
            }
            let note = snap.note(c.note)
            let hint = note?.page == page ? note?.context.map { $0.start..<max($0.start, $0.end) } : nil
            switch pages.find(quote: quote, page: page, hint: hint) {
            case .found:
                if c.replacement == quote { problems.append(with(at, "replacement is the same as the quote; give the full new text")) }
            case .tooShort:
                problems.append(with(at, "the quote needs at least 3 characters; quote the words around the spot too"))
            case .ambiguous(_, let m):
                problems.append(with(at, "the quote occurs \(m.count) times on page \(page). Quote more words so it occurs once."))
            case .notFound(let others):
                var msg = "quote not found on page \(page)."
                let cost = quote.utf16.count * pages.text(page).utf16.count
                var near: String?
                if cost <= closestLeft {
                    closestLeft -= cost
                    near = pages.closestPassages(to: quote, page: page, count: 1).first
                }
                if let near { msg += " Closest: \"\(near)\"." }
                if !others.isEmpty { msg += " It occurs on page \(others.map(String.init).joined(separator: ", "))." }
                msg += " Copy the text from text.json exactly (not your source file)."
                problems.append(with(at, msg))
            }
        }

        let finished = snap.finished
        switch send.next {
        case .answer:
            let open = snap.sentNotes.filter(snap.needsReply)
            for n in open {
                problems.append(AgentProblem(line: nil, item: "note \(n.number)",
                                             message: "no reply yet. Add a change or a message with \"note\": \(n.number), \"rev\": \(n.sentRev)."))
            }
            if open.isEmpty, (finished?.send ?? 0) < send.seq {
                problems.append(AgentProblem(line: doc.lines["/finished"], item: "",
                                             message: "every sent note has a reply: set \"finished\": {\"send\": \(send.seq), \"summary\": \"<counts>\"}"))
            }
        case .apply:
            let applied = doc.applied
            let accepted = snap.acceptedChanges
            for c in accepted where applied[c.id] == nil {
                problems.append(AgentProblem(line: doc.lines["/applied"], item: "change \(c.id)",
                                             message: "accepted but has no result: add \"\(c.id)\": {\"ok\": true} (or {\"ok\": false, \"reason\": \"…\"}) to \"applied\""))
            }
            let acceptedIDs = Set(accepted.map(\.id))
            for id in applied.keys.sorted() where !acceptedIDs.contains(id) && ProtocolID.matches(id, ProtocolID.change) {
                problems.append(AgentProblem(line: doc.lines["/applied/\(id)"], item: "applied \(id)",
                                             message: "the user didn't accept \(id); remove it from \"applied\" and leave that change alone"))
            }
            if (finished?.send ?? 0) < send.seq {
                let then = pdf == .rebuilt
                    ? "the PDF has already been rebuilt, so rebuild it again only if you changed the source after that"
                    : "then rebuild the PDF once"
                problems.append(AgentProblem(line: doc.lines["/finished"], item: "",
                                             message: "when every accepted change has a result, set \"finished\": {\"send\": \(send.seq), \"summary\": \"…\"}; \(then)"))
            }
        }

        if problems.isEmpty {
            let what: String
            switch send.next {
            case .answer:
                what = "\(snap.changes.count) change\(snap.changes.count == 1 ? "" : "s"), \(snap.messages.count) message\(snap.messages.count == 1 ? "" : "s"); every sent note has a reply."
            case .apply:
                switch pdf {
                case .unchanged:
                    what = "every accepted change has a result. The PDF hasn't been rebuilt yet: rebuild the PDF once, at the same path, with the command that builds it."
                case .rebuilt:
                    what = "every accepted change has a result, and the PDF has been rebuilt. Nothing else to do."
                case .missing:
                    what = "every accepted change has a result. The PDF isn't at its path: if a build is running, wait for it, then check the PDF is there."
                }
            }
            return finish(["agent.json is fine: \(what)"], code: 0)
        }
        let sorted = problems.enumerated().sorted { a, b in
            ((a.element.line ?? Int.max), a.offset) < ((b.element.line ?? Int.max), b.offset)
        }.map(\.element.description)
        return finish(sorted, code: 1)
    }

    /// Makes every line printable, then keeps at most `maxLines`: past that, the last line says how many more.
    static func finish(_ lines: [String], code: Int32) -> Outcome {
        var out = lines.map(printable)
        if out.count > maxLines {
            let more = out.count - (maxLines - 1)
            out = Array(out.prefix(maxLines - 1)) + ["…and \(more) more."]
        }
        return Outcome(lines: out, code: code)
    }

    /// One line, safe for a terminal and for check.json: lines quote agent.json and the PDF, so control characters
    /// (an escape sequence, a line break, a tab) become spaces, and invisible format characters go.
    static func printable(_ line: String) -> String {
        clean(line).replacingOccurrences(of: "\n", with: " ", options: .literal).replacingOccurrences(of: "\t", with: " ", options: .literal)
    }

    static func with(_ p: AgentProblem, _ message: String) -> AgentProblem {
        var q = p
        q.message = message
        return q
    }
}
