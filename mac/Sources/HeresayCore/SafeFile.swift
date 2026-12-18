// File rules from PROTOCOL.md §2: atomic writes with O_CREAT|O_EXCL|O_NOFOLLOW and mode 0600, fsync, rename;
// folders 0700; readers lstat first and take regular files only, with a size cap; no symlinks anywhere.
import CryptoKit
import Foundation

/// A low-level file problem. `ReviewFolder` turns these into bridge error codes.
public enum FileIOError: Error, Equatable, Sendable, CustomStringConvertible {
    /// A symlink, folder or special file where a regular file (or a real folder) belongs.
    case notRegular(String)
    case tooLarge(String, limit: Int)
    case posix(String, path: String, code: Int32)

    public var description: String {
        switch self {
        case .notRegular(let p): "\(p) is not a regular file (symlinks are refused)"
        case .tooLarge(let p, let limit): "\(p) is larger than \(limit) bytes"
        case .posix(let op, let p, let code): "\(op) \(p): \(String(cString: strerror(code)))"
        }
    }
}

/// What the poller compares: a file's size, modification time and inode.
public struct FileStamp: Equatable, Hashable, Sendable {
    public var size: Int64
    public var mtimeNs: Int64
    public var inode: UInt64
    public init(size: Int64, mtimeNs: Int64, inode: UInt64) { self.size = size; self.mtimeNs = mtimeNs; self.inode = inode }
}

public enum SafeFile {
    public enum Kind: Sendable { case missing, file, folder, symlink, other }

    /// What is at `url`, without following a symlink.
    public static func kind(_ url: URL) -> Kind {
        var st = stat()
        guard lstat(url.path, &st) == 0 else { return .missing }
        switch st.st_mode & S_IFMT {
        case S_IFREG: return .file
        case S_IFDIR: return .folder
        case S_IFLNK: return .symlink
        default: return .other
        }
    }

    /// Size, mtime and inode of a regular file, or nil if it is missing or not a regular file.
    public static func stamp(_ url: URL) -> FileStamp? {
        var st = stat()
        guard lstat(url.path, &st) == 0, st.st_mode & S_IFMT == S_IFREG else { return nil }
        return FileStamp(size: Int64(st.st_size),
                         mtimeNs: Int64(st.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(st.st_mtimespec.tv_nsec),
                         inode: UInt64(st.st_ino))
    }

    /// Reads a regular file of at most `maxBytes`. Returns nil when it doesn't exist.
    /// Throws `.notRegular` for a symlink or anything else, `.tooLarge` above the cap.
    public static func read(_ url: URL, maxBytes: Int) throws -> Data? {
        switch kind(url) {
        case .missing: return nil
        case .file: break
        default: throw FileIOError.notRegular(url.lastPathComponent)
        }
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        if fd < 0 {
            if errno == ENOENT { return nil }
            if errno == ELOOP { throw FileIOError.notRegular(url.lastPathComponent) }
            throw FileIOError.posix("open", path: url.lastPathComponent, code: errno)
        }
        defer { close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0 else { throw FileIOError.posix("fstat", path: url.lastPathComponent, code: errno) }
        guard st.st_mode & S_IFMT == S_IFREG else { throw FileIOError.notRegular(url.lastPathComponent) }
        guard st.st_size <= maxBytes else { throw FileIOError.tooLarge(url.lastPathComponent, limit: maxBytes) }
        var data = Data(count: Int(st.st_size))
        var done = 0
        let total = data.count
        try data.withUnsafeMutableBytes { (buf: UnsafeMutableRawBufferPointer) in
            while done < total {
                let n = Darwin.read(fd, buf.baseAddress! + done, total - done)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw FileIOError.posix("read", path: url.lastPathComponent, code: errno)
                }
                if n == 0 { break }
                done += n
            }
        }
        if done < total { data.count = done }
        // The file may have grown since fstat; anything past the cap is refused, not truncated silently.
        var probe: UInt8 = 0
        if Darwin.read(fd, &probe, 1) > 0, done + 1 > maxBytes {
            throw FileIOError.tooLarge(url.lastPathComponent, limit: maxBytes)
        }
        return data
    }

    /// Writes `data` atomically: `.<name>.tmp-<pid>-<rand>` with O_CREAT|O_EXCL|O_NOFOLLOW and `mode`, fsync, rename.
    /// The rename replaces a symlink at `url` rather than following it.
    public static func write(_ data: Data, to url: URL, mode: mode_t = 0o600) throws {
        let tmp = tempURL(for: url)
        let fd = open(tmp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
        guard fd >= 0 else { throw FileIOError.posix("create", path: tmp.lastPathComponent, code: errno) }
        var ok = false
        defer {
            if !ok { unlink(tmp.path) }
        }
        do {
            _ = fchmod(fd, mode)
            try data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
                var done = 0
                while done < buf.count {
                    let n = Darwin.write(fd, buf.baseAddress! + done, buf.count - done)
                    if n < 0 {
                        if errno == EINTR { continue }
                        throw FileIOError.posix("write", path: url.lastPathComponent, code: errno)
                    }
                    done += n
                }
            }
            guard fsync(fd) == 0 else { throw FileIOError.posix("fsync", path: url.lastPathComponent, code: errno) }
        } catch {
            close(fd)
            throw error
        }
        guard close(fd) == 0 else { throw FileIOError.posix("close", path: url.lastPathComponent, code: errno) }
        guard rename(tmp.path, url.path) == 0 else { throw FileIOError.posix("rename", path: url.lastPathComponent, code: errno) }
        ok = true
    }

    /// Copies a regular file atomically, cloning it on APFS. The copy gets `mode` and no file flags: a clone keeps
    /// Finder's Locked flag (`uchg`), which would stop the rename and every later change.
    public static func copy(_ src: URL, to dst: URL, mode: mode_t = 0o600) throws {
        guard kind(src) == .file else { throw FileIOError.notRegular(src.lastPathComponent) }
        let tmp = tempURL(for: dst)
        guard copyfile(src.path, tmp.path, nil, copyfile_flags_t(COPYFILE_CLONE)) == 0 else {
            let code = errno
            lchflags(tmp.path, 0)
            unlink(tmp.path)
            throw FileIOError.posix("copy", path: src.lastPathComponent, code: code)
        }
        lchflags(tmp.path, 0)
        chmod(tmp.path, mode)
        guard rename(tmp.path, dst.path) == 0 else {
            let code = errno
            unlink(tmp.path)
            throw FileIOError.posix("rename", path: dst.lastPathComponent, code: code)
        }
    }

    /// Moves a file or folder with rename(2): same volume only, replaces a file at `dst`.
    public static func move(_ src: URL, to dst: URL) throws {
        guard rename(src.path, dst.path) == 0 else {
            throw FileIOError.posix("move", path: src.lastPathComponent, code: errno)
        }
    }

    /// Makes a folder with mode 0700 if it is missing. Refuses a symlink or a file in its place.
    public static func makeFolder(_ url: URL) throws {
        switch kind(url) {
        case .folder: return
        case .missing:
            if mkdir(url.path, 0o700) != 0 && errno != EEXIST {
                throw FileIOError.posix("mkdir", path: url.lastPathComponent, code: errno)
            }
            guard kind(url) == .folder else { throw FileIOError.notRegular(url.lastPathComponent) }
        default:
            throw FileIOError.notRegular(url.lastPathComponent)
        }
    }

    /// Makes a folder and its missing parents, each 0700.
    public static func makeFolders(_ url: URL) throws {
        if kind(url) == .folder { return }
        let parent = url.deletingLastPathComponent()
        if parent.path != url.path, kind(parent) == .missing { try makeFolders(parent) }
        try makeFolder(url)
    }

    /// SHA-256 of a regular file, as lowercase hex. Reads it in 1 MB pieces.
    public static func sha256(_ url: URL) throws -> String {
        guard kind(url) == .file else { throw FileIOError.notRegular(url.lastPathComponent) }
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw FileIOError.posix("open", path: url.lastPathComponent, code: errno) }
        defer { close(fd) }
        var hasher = SHA256()
        let size = 1 << 20
        let buf = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 16)
        defer { buf.deallocate() }
        while true {
            let n = Darwin.read(fd, buf, size)
            if n < 0 {
                if errno == EINTR { continue }
                throw FileIOError.posix("read", path: url.lastPathComponent, code: errno)
            }
            if n == 0 { break }
            hasher.update(bufferPointer: UnsafeRawBufferPointer(start: buf, count: n))
        }
        return hex(hasher.finalize())
    }

    /// SHA-256 of bytes, as lowercase hex.
    public static func sha256(_ data: Data) -> String { hex(SHA256.hash(data: data)) }

    /// The real path (symlinks and `..` resolved), or nil if it doesn't exist.
    public static func realPath(_ path: String) -> String? {
        guard let p = Darwin.realpath(path, nil) else { return nil }
        defer { free(p) }
        return String(cString: p)
    }

    /// Removes a file, or a folder and everything in it. Missing is fine. Locked files (Finder's Locked, `uchg`) are
    /// unlocked first, so a half-made folder never stays behind.
    public static func remove(_ url: URL) {
        let fm = FileManager.default
        if (try? fm.removeItem(at: url)) != nil || kind(url) == .missing { return }
        lchflags(url.path, 0)
        if kind(url) == .folder, let walker = fm.enumerator(atPath: url.path) {
            for case let rel as String in walker { lchflags(url.appendingPathComponent(rel).path, 0) }
        }
        try? fm.removeItem(at: url)
    }

    static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    static func tempURL(for url: URL) -> URL {
        let rand = String(UInt32.random(in: 0...UInt32.max), radix: 16)
        return url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).tmp-\(getpid())-\(rand)")
    }
}

/// An exclusive `flock` on a lock file, shared by the app and `heresay-mcp` (PROTOCOL.md §2, "Locking").
public final class FileLock {
    private let fd: Int32

    /// Waits up to `timeout` seconds for the lock. Throws `.posix("lock", …, EWOULDBLOCK)` when it can't get it.
    public init(_ url: URL, timeout: TimeInterval = 10) throws {
        let fd = open(url.path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw FileIOError.posix("open", path: url.lastPathComponent, code: errno) }
        let deadline = Date().addingTimeInterval(timeout)
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            let code = errno
            guard code == EWOULDBLOCK || code == EINTR, Date() < deadline else {
                close(fd)
                throw FileIOError.posix("lock", path: url.lastPathComponent, code: code)
            }
            usleep(10_000)
        }
        self.fd = fd
    }

    deinit {
        flock(fd, LOCK_UN)
        close(fd)
    }
}
