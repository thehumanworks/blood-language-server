import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

export interface DiskFile {
  text: string;
  writable: boolean;
}
export interface Inventory {
  files: Map<string, DiskFile>;
  incomplete?: string;
}

export function isSource(path: string): boolean {
  const leaf = basename(path);
  return /.+\.(?:blood|🩸)$/u.test(leaf);
}
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
}

export function physicalRoot(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

// macOS clients can use /var for a root and /private/var for a document.
// Resolve only prefixes equal to the selected directory. Following arbitrary
// document symlinks would also admit paths crossing the workspace boundary.
export function underRoot(root: string, path: string): string | undefined {
  if (within(root, path)) return path;
  for (let prefix = dirname(path); prefix !== dirname(prefix); prefix = dirname(prefix)) {
    if (physicalRoot(prefix) === root) return join(root, relative(prefix, path));
  }
}

/** Reject nonregular files or symlink hops below a selected root. */
export function safeInput(path: string): boolean {
  try {
    if (realpathSync.native(dirname(path)) !== dirname(path)) return false;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return !stat || (stat.isFile() && stat.nlink === 1);
  } catch {
    return false;
  }
}

const maxEntries = 50000;
const maxFiles = 2048;
const maxBytes = 8 * 1024 * 1024;
const maxFileBytes = 512 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A child package may have callers outside the roots provided by an editor. */
export async function enclosingWorkspace(root: string): Promise<boolean> {
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    try {
      await lstat(join(dir, "workspace.blood"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    if (dir === dirname(dir)) return false;
  }
}

export async function readSource(path: string, budget: number): Promise<DiskFile> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > Math.min(budget, maxFileBytes) || stat.nlink !== 1) {
      throw Error("Oversized or aliased source");
    }
    // Bound reads even if a writer appends while indexing.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw Error("Source changed while reading");
    return { text: decoder.decode(bytes.subarray(0, count)), writable: Boolean(stat.mode & 0o222) };
  } finally {
    await file.close();
  }
}

/** A bounded inventory of ordinary files in the roots supplied by the client. */
export async function scan(roots: readonly string[], signal: AbortSignal): Promise<Inventory> {
  const result: Inventory = { files: new Map() };
  const queue = roots.map((dir) => ({ dir, root: dir, physical: "" }));
  const visited = new Set<string>();
  const stems = new Set<string>();
  let budget = maxBytes;
  let entries = 0;
  for (const item of queue) {
    signal.throwIfAborted();
    const { dir, root } = item;
    if (visited.has(dir)) continue;
    visited.add(dir);
    try {
      if ((await lstat(dir)).isSymbolicLink()) throw Error("Symlinked directory");
      const resolved = await realpath(dir);
      const physical = item.physical || resolved;
      if (resolved !== join(physical, relative(root, dir))) throw Error("Aliased directory");
      // @types/node 22 only describes the string overload for opendir.
      // Buffer mode lets us reject invalid source names before joining paths.
      const stream = await opendir(dir, { encoding: "buffer" as BufferEncoding });
      const names: string[] = [];
      for await (const entry of stream) {
        signal.throwIfAborted();
        if (++entries > maxEntries || result.files.size >= maxFiles || budget <= 0) {
          result.incomplete = "Workspace inventory reached the indexing limit";
          return result;
        }
        const bytes = entry.name as unknown as Buffer;
        const name = bytes.toString("utf8");
        if (name === ".git" && dir !== root) result.incomplete ??= "Nested Git repository";
        if (!entry.isDirectory() && !entry.isSymbolicLink() && !isSource(name)) continue;
        if (!bytes.equals(Buffer.from(name))) {
          result.incomplete ??= "Directory includes an undecodable source path";
          continue;
        }
        if (name.startsWith(".")) continue;
        const path = join(dir, name);
        if (entry.isDirectory()) {
          queue.push({ dir: path, root, physical });
        } else if (entry.isSymbolicLink()) {
          result.incomplete ??= "Workspace contains symbolic links";
        } else if (entry.isFile()) names.push(path);
        else result.incomplete ??= "Special file with a Blood extension";
      }
      for (const path of names.sort()) {
        signal.throwIfAborted();
        if (result.files.size >= maxFiles || budget <= 0) {
          result.incomplete = "Workspace inventory reached the indexing limit";
          return result;
        }
        try {
          const stem = path.slice(0, path.lastIndexOf("."));
          if (stems.has(stem)) result.incomplete ??= "Two Blood source files share a stem";
          stems.add(stem);
          const file = await readSource(path, budget);
          budget -= Buffer.byteLength(file.text);
          result.files.set(path, file);
        } catch {
          result.incomplete ??= "A Blood source was unreadable, aliased or too large";
        }
      }
    } catch {
      signal.throwIfAborted();
      result.incomplete ??= "Could not safely enumerate a workspace directory";
    }
  }
  return result;
}

export function sameInventory(a: Inventory, b: Inventory): boolean {
  if (a.files.size !== b.files.size || a.incomplete !== b.incomplete) return false;
  for (const [path, file] of a.files) {
    const other = b.files.get(path);
    if (!other || file.text !== other.text || file.writable !== other.writable) return false;
  }
  return true;
}

/** Prefer the innermost package manifest within the containing workspace. */
export function packageOf(
  path: string,
  roots: readonly string[],
  hasFile: (path: string) => boolean,
): string {
  const root = roots.find((r) => within(r, path));
  if (!root) return dirname(path);
  let dir = dirname(path);
  while (dir !== root && within(root, dir)) {
    if (hasFile(join(dir, "package.blood"))) return dir;
    dir = dirname(dir);
  }
  return root;
}
