// The in-memory File System Access fake: the subset of contracts.ts, with the same swap-file and error behaviour as
// the disk shim (disk.ts), for fast unit tests and as a stand-in for OPFS (backups) in Node.
import type { FsDir, FsEntry, FsFile, FsMode, FsPermission, FsWritable } from '../../src/host/browser/contracts.ts';

interface MemFileNode { kind: 'file'; bytes: Uint8Array; mtime: number }
interface MemDirNode { kind: 'directory'; children: Map<string, MemNode> }
type MemNode = MemFileNode | MemDirNode;

export interface MemControl {
  permission: FsPermission;
  onRequest: FsPermission;
  closeFailures: number;
  revoked: boolean;
  /** The clock for modification times; each write moves it on by at least 1 ms, as a real disk's would. */
  clock: () => number;
}

const dom = (name: string, message = name) => new DOMException(message, name);
let tick = 0;
const nextMtime = (c: MemControl) => { tick = Math.max(tick + 1, c.clock()); return tick; };

function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new TypeError(`Name is not allowed: ${JSON.stringify(name)}`);
  }
}

async function bytesOf(data: Uint8Array | Blob | string): Promise<Uint8Array> {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data.slice();
  return new Uint8Array(await (data as Blob).arrayBuffer());
}

abstract class MemEntry {
  readonly name: string;
  readonly control: MemControl;
  readonly root: MemDirNode;
  /** The names from the root to this entry: [] for the root. Handles are paths, as Chrome's are: a folder deleted
   *  and made again under the same name is the same handle. */
  readonly names: readonly string[];
  constructor(name: string, control: MemControl, root: MemDirNode, names: readonly string[]) {
    this.name = name;
    this.control = control;
    this.root = root;
    this.names = names;
  }
  protected guard(): void { if (this.control.revoked) throw dom('NotAllowedError'); }
  async isSameEntry(other: FsEntry): Promise<boolean> {
    return other instanceof MemEntry && other.root === this.root && other.names.join('/') === this.names.join('/')
      && other.kind === (this as unknown as FsEntry).kind;
  }
  async queryPermission(_o: { mode: FsMode }): Promise<FsPermission> { return this.control.revoked ? 'denied' : this.control.permission; }
  async requestPermission(_o: { mode: FsMode }): Promise<FsPermission> {
    if (this.control.permission !== 'granted') this.control.permission = this.control.onRequest;
    return this.control.permission;
  }
  /** The node at this entry's path now, or null. */
  lookup(): MemNode | null {
    let n: MemNode = this.root;
    for (const p of this.names) {
      if (n.kind !== 'directory') return null;
      const next = n.children.get(p);
      if (!next) return null;
      n = next;
    }
    return n;
  }
  /** The folder holding this entry now, or null. */
  parentNode(): MemDirNode | null {
    let n: MemNode = this.root;
    for (const p of this.names.slice(0, -1)) {
      if (n.kind !== 'directory') return null;
      const next = n.children.get(p);
      if (!next) return null;
      n = next;
    }
    return n.kind === 'directory' ? n : null;
  }
}

class MemWritable implements FsWritable {
  readonly #parent: MemDirNode;
  readonly #name: string;
  readonly #swapName: string;
  readonly #control: MemControl;
  #done = false;
  constructor(parent: MemDirNode, name: string, swapName: string, control: MemControl) {
    this.#parent = parent;
    this.#name = name;
    this.#swapName = swapName;
    this.#control = control;
  }
  #swap(): MemFileNode {
    const n = this.#parent.children.get(this.#swapName);
    if (!n || n.kind !== 'file') throw dom('InvalidStateError', 'the swap file has gone');
    return n;
  }
  async write(data: Uint8Array | Blob | string): Promise<void> {
    if (this.#done) throw new TypeError('The stream is closed.');
    if (this.#control.revoked) throw dom('NotAllowedError');
    const swap = this.#swap();
    const add = await bytesOf(data);
    const joined = new Uint8Array(swap.bytes.length + add.length);
    joined.set(swap.bytes);
    joined.set(add, swap.bytes.length);
    swap.bytes = joined;
  }
  async close(): Promise<void> {
    if (this.#done) throw new TypeError('The stream is closed.');
    if (this.#control.revoked) throw dom('NotAllowedError');
    if (this.#control.closeFailures > 0) {
      this.#control.closeFailures--;
      throw dom('NoModificationAllowedError', 'the file is in use');
    }
    this.#done = true;
    const swap = this.#swap();
    this.#parent.children.delete(this.#swapName);
    const existing = this.#parent.children.get(this.#name);
    if (existing?.kind === 'file') { existing.bytes = swap.bytes; existing.mtime = nextMtime(this.#control); }
    else this.#parent.children.set(this.#name, { kind: 'file', bytes: swap.bytes, mtime: nextMtime(this.#control) });
  }
  async abort(): Promise<void> {
    this.#done = true;
    this.#parent.children.delete(this.#swapName);
  }
}

export class MemFile extends MemEntry implements FsFile {
  readonly kind = 'file' as const;
  async getFile(): Promise<File> {
    this.guard();
    const n = this.lookup();
    if (!n) throw dom('NotFoundError');
    if (n.kind !== 'file') throw dom('TypeMismatchError');
    return new File([n.bytes as Uint8Array<ArrayBuffer>], this.name, { lastModified: n.mtime });
  }
  async createWritable(o?: { keepExistingData?: boolean }): Promise<FsWritable> {
    this.guard();
    const parent = this.parentNode();
    if (!parent) throw dom('NotFoundError');
    let swapName = `${this.name}.crswap`;
    for (let i = 1; parent.children.has(swapName); i++) swapName = `${this.name}.${i}.crswap`;
    const old = parent.children.get(this.name);
    if (old?.kind === 'directory') throw dom('TypeMismatchError');
    const start = o?.keepExistingData && old?.kind === 'file' ? old.bytes.slice() : new Uint8Array(0);
    parent.children.set(swapName, { kind: 'file', bytes: start, mtime: nextMtime(this.control) });
    return new MemWritable(parent, this.name, swapName, this.control);
  }
}

export class MemDir extends MemEntry implements FsDir {
  readonly kind = 'directory' as const;
  #here(): MemDirNode {
    this.guard();
    const n = this.lookup();
    if (!n || n.kind !== 'directory') throw dom('NotFoundError');
    return n;
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFile> {
    checkName(name);
    const here = this.#here();
    const n = here.children.get(name);
    if (n?.kind === 'directory') throw dom('TypeMismatchError');
    if (!n) {
      if (!o?.create) throw dom('NotFoundError');
      here.children.set(name, { kind: 'file', bytes: new Uint8Array(0), mtime: nextMtime(this.control) });
    }
    return new MemFile(name, this.control, this.root, [...this.names, name]);
  }
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDir> {
    checkName(name);
    const here = this.#here();
    const n = here.children.get(name);
    if (n?.kind === 'file') throw dom('TypeMismatchError');
    if (!n) {
      if (!o?.create) throw dom('NotFoundError');
      here.children.set(name, { kind: 'directory', children: new Map() });
    }
    return new MemDir(name, this.control, this.root, [...this.names, name]);
  }
  async removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> {
    checkName(name);
    const here = this.#here();
    const n = here.children.get(name);
    if (!n) throw dom('NotFoundError');
    if (n.kind === 'directory' && n.children.size > 0 && !o?.recursive) throw dom('InvalidModificationError');
    here.children.delete(name);
  }
  async *entries(): AsyncIterableIterator<[string, FsEntry]> {
    const here = this.#here();
    for (const [name, n] of [...here.children].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const names = [...this.names, name];
      yield [name, n.kind === 'file' ? new MemFile(name, this.control, this.root, names) : new MemDir(name, this.control, this.root, names)];
    }
  }
  async resolve(other: FsEntry): Promise<string[] | null> {
    if (!(other instanceof MemEntry) || other.root !== this.root) return null;
    if (other.names.length < this.names.length || this.names.some((n, i) => other.names[i] !== n)) return null;
    return other.lookup() ? other.names.slice(this.names.length) : null;
  }

  // ---- helpers for tests (not part of the contract) ----

  /** Writes a file at a slash path below this folder, making folders. */
  put(rel: string, data: Uint8Array | string): void {
    const parts = rel.split('/');
    const name = parts.pop()!;
    let d = this.#here();
    for (const p of parts) {
      let n = d.children.get(p);
      if (!n) { n = { kind: 'directory', children: new Map() }; d.children.set(p, n); }
      if (n.kind !== 'directory') throw new Error(`${p} is a file`);
      d = n;
    }
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    d.children.set(name, { kind: 'file', bytes, mtime: nextMtime(this.control) });
  }
  /** The bytes at a slash path, or null. */
  get(rel: string): Uint8Array | null {
    let n: MemNode | undefined = this.#here();
    for (const p of rel.split('/')) n = n?.kind === 'directory' ? n.children.get(p) : undefined;
    return n?.kind === 'file' ? n.bytes : null;
  }
  text(rel: string): string | null {
    const b = this.get(rel);
    return b ? new TextDecoder().decode(b) : null;
  }
  /** Every file below this folder, as slash paths, sorted. */
  list(): string[] {
    const out: string[] = [];
    const walk = (d: MemDirNode, prefix: string) => {
      for (const [name, n] of d.children) {
        if (n.kind === 'file') out.push(prefix + name);
        else walk(n, `${prefix}${name}/`);
      }
    };
    walk(this.#here(), '');
    return out.sort();
  }
  /** Removes a slash path (file or folder). */
  drop(rel: string): void {
    const parts = rel.split('/');
    const name = parts.pop()!;
    let n: MemNode | undefined = this.#here();
    for (const p of parts) n = n?.kind === 'directory' ? n.children.get(p) : undefined;
    if (n?.kind === 'directory') n.children.delete(name);
  }
}

/** A new empty in-memory root folder. */
export function memoryRoot(name = 'root', control: Partial<MemControl> = {}): MemDir {
  const c: MemControl = { permission: 'granted', onRequest: 'granted', closeFailures: 0, revoked: false, clock: Date.now, ...control };
  return new MemDir(name, c, { kind: 'directory', children: new Map() }, []);
}

/** A handle on a file at a slash path below a memory folder (as a picker would give). */
export async function memoryFile(root: FsDir, rel: string): Promise<FsFile> {
  const parts = rel.split('/');
  const name = parts.pop()!;
  let d: FsDir = root;
  for (const p of parts) d = await d.getDirectoryHandle(p);
  return d.getFileHandle(name);
}
