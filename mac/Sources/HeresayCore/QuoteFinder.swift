// Finding a quote on a page (PROTOCOL.md §9.2, protocol/vectors/anchor.json). The TypeScript twin is
// web/src/core/anchor.ts.
import Foundation

/// The outcome of looking for a quote. Offsets are UTF-16 code units in the page's text.
public enum QuoteResult: Equatable, Sendable {
    case found(tier: Int, start: Int, end: Int)
    /// Several matches, and the hint span didn't settle which.
    case ambiguous(tier: Int, matches: [Range<Int>])
    /// Not on the page. `otherPages` lists the pages where it does occur.
    case notFound(otherPages: [Int])
    /// Fewer than 3 code points after tier-1 normalisation.
    case tooShort
}

/// The text of every page, with each page's normalised forms worked out once and kept.
public final class PageTexts: @unchecked Sendable {
    public let pages: [String]
    private var t1: [Int: NormalizedText] = [:]
    private var t2: [Int: NormalizedText] = [:]
    private let lock = NSLock()

    public init(_ pages: [String]) { self.pages = pages }

    public var count: Int { pages.count }

    /// The text of 1-based `page`, or "" for a page the PDF doesn't have.
    public func text(_ page: Int) -> String { page >= 1 && page <= pages.count ? pages[page - 1] : "" }

    public func tier1(_ page: Int) -> NormalizedText {
        lock.withLock {
            if let t = t1[page] { return t }
            let t = Normalizer.tier1(text(page))
            t1[page] = t
            return t
        }
    }

    public func tier2(_ page: Int) -> NormalizedText {
        lock.withLock {
            if let t = t2[page] { return t }
            let t = Normalizer.tier2(text(page))
            t2[page] = t
            return t
        }
    }

    /// Step 1: every tier-1 match on the page, or if there are none every tier-2 match (source ranges).
    /// `tier` is 0 when there is no match.
    public func matches(of quote: String, page: Int) -> (tier: Int, ranges: [Range<Int>]) {
        matches(Normalizer.tier1(quote), Normalizer.tier2(quote), page: page)
    }

    func matches(_ q1: NormalizedText, _ q2: NormalizedText, page: Int) -> (tier: Int, ranges: [Range<Int>]) {
        let p1 = tier1(page)
        let hits1 = Self.occurrences(of: q1.units, in: p1.units)
        if !hits1.isEmpty { return (1, hits1.map { p1.sourceRange($0, $0 + q1.units.count) }) }
        guard !q2.isEmpty else { return (0, []) }
        let p2 = tier2(page)
        let hits2 = Self.occurrences(of: q2.units, in: p2.units)
        if !hits2.isEmpty { return (2, hits2.map { p2.sourceRange($0, $0 + q2.units.count) }) }
        return (0, [])
    }

    /// Finds `quote` on 1-based `page` (PROTOCOL.md §9.2). `hint` is the note's context span on that page, if any.
    /// A page the PDF doesn't have holds no text, so the quote is not found there.
    public func find(quote: String, page: Int, hint: Range<Int>?) -> QuoteResult {
        let q1 = Normalizer.tier1(quote)
        guard q1.codePointCount >= ProtocolLimits.quoteMinCodePoints else { return .tooShort }
        let q2 = Normalizer.tier2(quote)
        let (tier, ranges) = matches(q1, q2, page: page)
        if ranges.count == 1 { return .found(tier: tier, start: ranges[0].lowerBound, end: ranges[0].upperBound) }
        if ranges.isEmpty {
            let others = (1...max(count, 1)).filter { $0 != page && $0 <= count && !matches(q1, q2, page: $0).ranges.isEmpty }
            return .notFound(otherPages: others)
        }
        if let hint {
            let inside = ranges.filter { hint.lowerBound <= $0.lowerBound && $0.upperBound <= hint.upperBound }
            if inside.count == 1 { return .found(tier: tier, start: inside[0].lowerBound, end: inside[0].upperBound) }
        }
        return .ambiguous(tier: tier, matches: ranges)
    }

    /// Up to `count` passages on the page closest to the quote by tier-2 edit distance, as page text (newlines shown
    /// as spaces). Empty when nothing is reasonably close. A hint for the agent, not part of the vectors.
    public func closestPassages(to quote: String, page: Int, count: Int = 3) -> [String] {
        let q = Normalizer.tier2(quote).units
        guard q.count >= 3, q.count <= 400 else { return [] }
        let p = tier2(page)
        guard !p.isEmpty else { return [] }
        let best = Self.approximateMatches(q, in: p.units)
        let limit = max(2, q.count * 2 / 5)
        var chosen: [Range<Int>] = []
        for c in best where c.dist <= limit {
            let r = c.start..<c.end
            if chosen.contains(where: { $0.overlaps(r) }) { continue }
            chosen.append(r)
            if chosen.count == count { break }
        }
        let text = Array(self.text(page).utf16)
        return chosen.map { r in
            let src = p.sourceRange(r.lowerBound, r.upperBound)
            return Self.clean(Self.string(text, Self.safe(text, src.lowerBound, down: true)..<Self.safe(text, src.upperBound, down: false)))
        }
    }

    /// `…30 characters [match] 30 characters…` around a source range, newlines shown as spaces.
    public func snippet(page: Int, range: Range<Int>, radius: Int = 30) -> String {
        Self.snippet(text(page), range, radius: radius)
    }

    public static func snippet(_ pageText: String, _ range: Range<Int>, radius: Int = 30) -> String {
        let u = Array(pageText.utf16)
        let s = safe(u, max(0, range.lowerBound - radius), down: true)
        let e = safe(u, min(u.count, range.upperBound + radius), down: false)
        let before = string(u, s..<range.lowerBound), match = string(u, range), after = string(u, range.upperBound..<e)
        return clean((s > 0 ? "…" : "") + before + "[" + match + "]" + after + (e < u.count ? "…" : ""))
    }

    // MARK: - Helpers

    /// Every start index where `needle` occurs in `hay` (plain code-unit search; overlapping matches count).
    static func occurrences(of needle: [UInt16], in hay: [UInt16]) -> [Int] {
        guard !needle.isEmpty, needle.count <= hay.count else { return [] }
        var out: [Int] = []
        let first = needle[0], n = needle.count
        hay.withUnsafeBufferPointer { h in
            needle.withUnsafeBufferPointer { q in
                var i = 0
                while i <= h.count - n {
                    if h[i] == first {
                        var j = 1
                        while j < n && h[i + j] == q[j] { j += 1 }
                        if j == n { out.append(i) }
                    }
                    i += 1
                }
            }
        }
        return out
    }

    /// Sellers' approximate substring match: for every end position, the cheapest alignment of the quote ending
    /// there. Sorted by distance, then by how close its length is to the quote's (so "2028" suggests "2027", not
    /// "202"), then position.
    static func approximateMatches(_ q: [UInt16], in t: [UInt16]) -> [(start: Int, end: Int, dist: Int)] {
        let m = q.count
        var prev = Array(0...m), prevStart = Array(repeating: 0, count: m + 1)
        var cur = prev, curStart = prevStart
        var out: [(Int, Int, Int)] = []
        out.reserveCapacity(t.count)
        for j in 1...t.count {
            cur[0] = 0
            curStart[0] = j
            for i in 1...m {
                var best = prev[i - 1] + (q[i - 1] == t[j - 1] ? 0 : 1), start = prevStart[i - 1]
                if cur[i - 1] + 1 < best { best = cur[i - 1] + 1; start = curStart[i - 1] }
                if prev[i] + 1 < best { best = prev[i] + 1; start = prevStart[i] }
                cur[i] = best
                curStart[i] = start
            }
            if curStart[m] < j { out.append((curStart[m], j, cur[m])) }
            swap(&prev, &cur)
            swap(&prevStart, &curStart)
        }
        func key(_ c: (Int, Int, Int)) -> (Int, Int, Int) { (c.2, abs(c.1 - c.0 - m), c.0) }
        return out.sorted { key($0) < key($1) }.map { (start: $0.0, end: $0.1, dist: $0.2) }
    }

    /// Moves an index off the middle of a surrogate pair.
    static func safe(_ u: [UInt16], _ i: Int, down: Bool) -> Int {
        guard i > 0, i < u.count, UTF16.isTrailSurrogate(u[i]) else { return i }
        return down ? i - 1 : i + 1
    }

    static func string(_ u: [UInt16], _ r: Range<Int>) -> String { String(decoding: u[r], as: UTF16.self) }

    static func clean(_ s: String) -> String {
        s.replacingOccurrences(of: "\r\n", with: " ", options: .literal).replacingOccurrences(of: "\n", with: " ", options: .literal)
            .replacingOccurrences(of: "\t", with: " ", options: .literal)
    }
}
