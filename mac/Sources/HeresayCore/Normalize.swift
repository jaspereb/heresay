// Text normalisation (PROTOCOL.md §9.1, protocol/vectors/normalize.json). The TypeScript twin is
// web/src/core/normalize.ts; both must pass every vector, and where they disagree the vectors win.
import Foundation

/// Normalised text as UTF-16 code units, each mapped back to the source range `[start, end)` (UTF-16) of the
/// grapheme cluster it came from.
public struct NormalizedText: Equatable, Sendable {
    public var units: [UInt16]
    public var starts: [Int]
    public var ends: [Int]

    public var string: String { String(decoding: units, as: UTF16.self) }
    public var isEmpty: Bool { units.isEmpty }
    /// Code points (a surrogate pair counts once).
    public var codePointCount: Int { units.reduce(0) { $0 + (UTF16.isTrailSurrogate($1) ? 0 : 1) } }

    /// The source range covered by normalised `[a, b)`: from the start of `a`'s cluster to the end of `b − 1`'s.
    public func sourceRange(_ a: Int, _ b: Int) -> Range<Int> { starts[a]..<ends[b - 1] }
}

public enum Normalizer {
    /// Tier 1: per-cluster NFKC, quotes and dashes made plain, invisible characters dropped, line-end hyphens
    /// rejoined, whitespace collapsed and trimmed. Case-sensitive.
    public static func tier1(_ text: String) -> NormalizedText { flatten(tier1Elements(text)) }

    /// Tier 2: each tier-1 cluster lowercased (default mapping, no locale), keeping only letters and digits.
    public static func tier2(_ text: String) -> NormalizedText {
        var out = NormalizedText(units: [], starts: [], ends: [])
        for e in tier1Elements(text) where !e.isSpace {
            let lowered = String(String.UnicodeScalarView(e.scalars)).lowercased()
            for s in lowered.unicodeScalars where isLetterOrNumber(s) {
                for u in String(s).utf16 { out.units.append(u); out.starts.append(e.start); out.ends.append(e.end) }
            }
        }
        return out
    }

    // MARK: - Steps

    /// One source cluster after steps 1–3, or a collapsed whitespace run after step 5.
    struct Element {
        var scalars: [Unicode.Scalar]
        var start: Int
        var end: Int
        var isSpace = false
    }

    static func tier1Elements(_ text: String) -> [Element] {
        // Steps 1–3, per cluster.
        var elements: [Element] = []
        elements.reserveCapacity(text.utf16.count)
        var offset = 0
        for ch in text {
            let len = ch.utf16.count
            let start = offset
            offset += len
            var scalars: [Unicode.Scalar] = []
            if ch.isASCII {
                scalars.append(contentsOf: ch.unicodeScalars)
            } else {
                for s in String(ch).precomposedStringWithCompatibilityMapping.unicodeScalars {
                    let m = plain(s)
                    if !isDropped(m) { scalars.append(m) }
                }
            }
            if !scalars.isEmpty { elements.append(Element(scalars: scalars, start: start, end: start + len)) }
        }

        // Step 4: a "-" then "\n" between two clusters that start with a letter go.
        var joined: [Element] = []
        joined.reserveCapacity(elements.count)
        var i = 0
        while i < elements.count {
            if i + 2 < elements.count, elements[i].scalars == ["-"], elements[i + 1].scalars == ["\n"],
               let prev = joined.last, startsWithLetter(prev), startsWithLetter(elements[i + 2]) {
                i += 2
                continue
            }
            joined.append(elements[i])
            i += 1
        }

        // Step 5: whitespace runs become one space mapped to the whole run; both ends trimmed.
        var out: [Element] = []
        out.reserveCapacity(joined.count)
        var run: (start: Int, end: Int)?
        for e in joined {
            if e.scalars.allSatisfy({ $0.properties.isWhitespace }) {
                run = run.map { ($0.start, e.end) } ?? (e.start, e.end)
                continue
            }
            if let r = run, !out.isEmpty { out.append(Element(scalars: [" "], start: r.start, end: r.end, isSpace: true)) }
            run = nil
            out.append(e)
        }
        return out
    }

    static func flatten(_ elements: [Element]) -> NormalizedText {
        var out = NormalizedText(units: [], starts: [], ends: [])
        for e in elements {
            for s in e.scalars {
                for u in String(s).utf16 { out.units.append(u); out.starts.append(e.start); out.ends.append(e.end) }
            }
        }
        return out
    }

    /// Step 2: curly quotes, primes and dashes become `'`, `"` and `-`.
    static func plain(_ s: Unicode.Scalar) -> Unicode.Scalar {
        switch s.value {
        case 0x2018, 0x2019, 0x201A, 0x201B, 0x2032: "'"
        case 0x201C, 0x201D, 0x201E, 0x201F, 0x2033: "\""
        case 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212: "-"
        default: s
        }
    }

    /// Step 3: soft hyphen, zero-width space, ZWNJ, ZWJ, word joiner, byte order mark.
    static func isDropped(_ s: Unicode.Scalar) -> Bool {
        switch s.value {
        case 0x00AD, 0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF: true
        default: false
        }
    }

    static func isLetter(_ s: Unicode.Scalar) -> Bool {
        switch s.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: true
        default: false
        }
    }

    static func isLetterOrNumber(_ s: Unicode.Scalar) -> Bool {
        if isLetter(s) { return true }
        switch s.properties.generalCategory {
        case .decimalNumber, .letterNumber, .otherNumber: return true
        default: return false
        }
    }

    static func startsWithLetter(_ e: Element) -> Bool { e.scalars.first.map(isLetter) ?? false }
}
