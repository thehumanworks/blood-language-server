import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { enclosingWorkspace, isSource, readSource, underRoot } from "../inventory.js";
import { localPath, type Overlay } from "../text.js";

const MAX_FILE = 2 * 1024 * 1024;

export interface Scope {
  readonly canonical: string;
  readonly documents: Map<string, Overlay>;
}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readManifest(path: string) {
  return (await readSource(path, MAX_FILE)).text;
}

// Blood also permits a normal source file named workspace.blood. Recognize
// the manifest prefix accepted by compiler/syntax/parse/lex.blood.
function workspace(text: string) {
  if (text.includes("\0")) return false;
  const skip = (s: string) => s.replace(/^(?:[ \t-\r]|\/\/[^\r\n]*(?:\r\n?|\n|$))*/, "");
  const first = skip(text.replace(/^\uFEFF?(?:#![^\r\n]*)?/, ""));
  const body = first.startsWith(".") ? skip(first.slice(1)) : first;
  return body.startsWith("Workspace") && skip(body.slice(9)).startsWith("{");
}

export async function checkRoot(root: string) {
  const manifest = join(root, "workspace.blood");
  const candidate = await entry(manifest);
  if (candidate && !candidate.isFile()) throw new Error("nonregular workspace manifest");
  if (candidate && workspace(await readManifest(manifest))) return;
  if (!(await entry(join(root, "package.blood")))?.isFile()) {
    throw new Error("open a Blood package or workspace root");
  }
  // Blood walks *above* a package, even past .git, to find member workspaces.
  // Never ask it to decide membership by reading an untrusted parent manifest.
  if (await enclosingWorkspace(root)) {
    throw new Error("open the enclosing Blood workspace to enable the compiler");
  }
}

function relativeFile(root: string, uri: string) {
  const path = localPath(uri);
  if (!path || !isSource(path)) return;
  const local = underRoot(root, path);
  if (local) return relative(root, local);
}

async function regular(scope: Scope, rel: string, allowMissing: boolean) {
  const path = join(scope.canonical, rel);
  const stat = await entry(path);
  if (stat && (!stat.isFile() || stat.nlink !== 1)) return false;
  if (!stat && !allowMissing) return false;
  return (await realpath(dirname(path))) === dirname(path);
}

/** Permit only actual local files beneath the approved root or new buffers there. */
export async function prepare(rootUri: string, overlays: readonly Overlay[]) {
  const path = localPath(rootUri);
  if (!path) throw new Error("a local workspace root is required");
  if (!(await lstat(resolve(path))).isDirectory()) throw new Error("expected a local directory");
  // One spelling on the native wire. The map retains the editor's URI,
  // including an alternate directory prefix or percent-encoding.
  const root = await realpath(path);
  const scope: Scope = { canonical: root, documents: new Map() };
  let total = 0;
  for (const doc of overlays) {
    const rel = relativeFile(root, doc.uri);
    if (!rel) continue;
    if (rel.includes("\\") || rel.includes(":")) throw new Error("ambiguous Blood path");
    const key = pathToFileURL(join(root, rel)).href;
    const size = Buffer.byteLength(doc.source.text);
    total += size;
    if (size > MAX_FILE || total > 8 * 1024 * 1024 || scope.documents.size >= 64) {
      throw new Error("compiler overlay limit reached");
    }
    if (scope.documents.has(key) || !(await regular(scope, rel, true))) {
      throw new Error("ambiguous or nonregular compiler input");
    }
    if (basename(rel) === "package.blood" || basename(rel) === "workspace.blood") {
      // Native discovery reads manifests from disk, bypassing overlays.
      if ((await readManifest(join(root, rel))) !== doc.source.text) {
        throw new Error("save manifest changes before using compiler checks");
      }
    }
    scope.documents.set(key, doc);
  }
  if (scope.documents.size) await checkRoot(scope.canonical);
  return scope;
}

export async function definitionUri(scope: Scope, uri: string) {
  const rel = relativeFile(scope.canonical, uri);
  if (!rel) return;
  const key = pathToFileURL(join(scope.canonical, rel)).href;
  const overlay = scope.documents.get(key);
  if (overlay) return overlay.uri;
  return (await regular(scope, rel, false)) ? key : undefined;
}
