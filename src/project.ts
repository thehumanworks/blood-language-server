import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { isSource, packageOf, within } from "./inventory.js";
import { child, type Syntax, type SyntaxNode, spelling } from "./syntax.js";

interface Dependency {
  name: string;
  path?: string;
}
interface Package {
  kind: "package";
  name: string;
  src: string;
  dependencies?: readonly Dependency[];
}

export type ProjectManifest =
  | Package
  | { kind: "workspace"; members: readonly string[] }
  | { kind: "module" }
  | { kind: "unsupported"; reason: string };

export interface ProjectMembership {
  /** Active checkout sources and manifests. On failure retain all files for navigation. */
  members: ReadonlySet<string>;
  /** Any issue prevents project-wide edits. */
  issue?: string;
}

const packageFields = new Set([
  "name",
  "trust",
  "version",
  "src",
  "entry",
  "caps",
  "test_caps",
  "ffi",
  "windows",
  "batches",
  "unloaded",
  "deps",
  "test_deps",
  "grants",
  "toolchain",
]);
const workspaceFields = new Set(["members", "default", "grants", "toolchain"]);

function unsupported(reason: string): ProjectManifest {
  return { kind: "unsupported", reason };
}

function literal(text: string, node?: SyntaxNode): string | undefined {
  return node && /^"([^"\\$\p{Cc}]*)"$/u.exec(spelling(text, node))?.[1];
}

function list(value: SyntaxNode): SyntaxNode[] | undefined {
  const items = value.type === "primary" && value.children.find((n) => n.type === "list_expr");
  if (!items) return;
  return items.children.filter(
    (n) => n.named && n.type !== "line_comment" && n.type !== "doc_comment",
  );
}

function validName(name: string): boolean {
  return (
    name.length <= 128 &&
    name
      .split(".")
      .every(
        (part) =>
          /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(part) &&
          part !== "_" &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(part),
      )
  );
}

/** Accept unambiguous relative paths, with wildcards only in the last member segment. */
function directory(value: string, member: boolean): string | undefined {
  if (!value) return member ? undefined : ".";
  if (value.startsWith("/") || value.includes("//") || /[\\:\p{Cc}]/u.test(value)) return;
  const parts = value.split("/");
  const dir = [];
  for (const [i, part] of parts.entries()) {
    if (!part || part === ".") continue;
    if (part.startsWith(".")) return;
    if (
      part.includes("*") &&
      !(member && i === parts.length - 1 && (part === "*" || part === "**"))
    )
      return;
    dir.push(part);
  }
  return dir.join("/") || ".";
}

function fields(text: string, item: SyntaxNode, allowed: ReadonlySet<string>) {
  const values = new Map<string, SyntaxNode>();
  for (const field of item.children) {
    if (field.type !== "field_initializer") continue;
    const key = child(field, "name");
    const name = key && spelling(text, key);
    const value = child(field, "value");
    if (!name || !value || !allowed.has(name) || values.has(name)) {
      return;
    }
    values.set(name, value);
  }
  return values;
}

const depFields = new Set(["name", "source", "caps", "allow_ffi", "allow_callbacks"]);
const pathFields = new Set(["path"]);

function dependency(text: string, item: SyntaxNode): Dependency | undefined {
  const head = item.children[0];
  if (item.type !== "construct_expr" || !head || spelling(text, head) !== "Dep") return;
  const deps = fields(text, item, depFields);
  if (!deps) return;
  const name = literal(text, deps.get("name"));
  if (!name || !validName(name)) return;
  const source = deps.get("source");
  if (!source || spelling(text, source) === ".Workspace") return { name };
  const kind = source.children[0];
  if (source.type !== "construct_expr" || !kind || spelling(text, kind) !== ".Path") return;
  const path = literal(text, fields(text, source, pathFields)?.get("path"));
  if (path && !isAbsolute(path) && !/[\\:*]/u.test(path)) return { name, path };
}

/** Direct production dependencies on the official catalogue only. Not edit authority.
 * A grant or a transitive lock entry does not import a namespace. */
export function officialDependencies(text: string, syntax: Syntax): string[] {
  if (!syntax.complete) return [];
  const item = syntax.root.children.find((n) => n.type === "manifest_item");
  if (item?.children[0]?.type !== "Package") return [];
  const values = fields(text, item, packageFields);
  const ownName = values && literal(text, values.get("name"));
  if (!values || !ownName || !validName(ownName)) return [];
  const value = values.get("deps");
  if (!value) return [];
  const deps = list(value);
  if (!deps || deps.length > 2048) return [];
  const seen = new Set<string>(),
    names: string[] = [];
  for (const dep of deps) {
    if (
      dep.type !== "construct_expr" ||
      !dep.children[0] ||
      spelling(text, dep.children[0]) !== "Dep"
    )
      return [];
    const f = fields(text, dep, depFields);
    const name = literal(text, f?.get("name"));
    if (!f || !name || !validName(name) || seen.has(name)) return [];
    seen.add(name);
    const source = f.get("source");
    if (source && spelling(text, source) === ".Blood") names.push(name);
  }
  return names.sort();
}
/** Never borrow an outer lock for an unselected nested project. Patterns have
 * already been checked by the manifest parser and can occur only at the tail. */
export function selectedForAssist(
  root: string,
  owner: string,
  workspace: ProjectManifest | undefined,
): boolean {
  if (!workspace) return owner === root;
  if (workspace.kind !== "workspace") return false;
  return workspace.members.some((member) => {
    const m = join(root, member),
      tail = basename(member),
      parent = dirname(m);
    if (tail === "*") return owner !== root && dirname(owner) === parent;
    if (tail === "**") return parent !== owner && within(parent, owner);
    return m === owner;
  });
}
export function sourceDirectory(text: string, syntax: Syntax): string | undefined {
  const item = syntax.root.children.find((n) => n.type === "manifest_item");
  const values = item && fields(text, item, packageFields);
  if (!values) return;
  for (const key of ["batches", "unloaded"]) {
    const value = values.get(key);
    if (value && list(value)?.length !== 0) return;
  }
  const src = values.get("src");
  const raw = src ? literal(text, src) : ".";
  return raw === undefined ? undefined : directory(raw, false);
}
export interface OfficialPin {
  name: string;
  path: string;
  hash: string;
  commit: string;
}
const lockFields = new Set(["deps", "schema_version", "root_digest"]);
const lockedFields = new Set([
  "name",
  "url",
  "version",
  "ref",
  "rev",
  "commit",
  "hash",
  "path",
  "deps",
  "test_only",
  "caps",
  "allow_ffi",
  "allow_callbacks",
]);
/** Parse the compiler's canonical Lock data expression by using the same field/list
 * grammar as Package. Only the outer keyword is translated; strings are untouched. */
export function lockForParser(text: string): string | undefined {
  return /^\s*Lock\s*\{/.test(text) ? text.replace(/^(\s*)Lock/, "$1Package") : undefined;
}
export function officialPins(text: string, syntax: Syntax): Map<string, OfficialPin> {
  const empty = () => new Map<string, OfficialPin>();
  if (!syntax.complete) return empty();
  const item = syntax.root.children.find((n) => n.type === "manifest_item");
  const f = item && fields(text, item, lockFields);
  const schema = f?.get("schema_version");
  if (!f || (schema && spelling(text, schema) !== "1")) return empty();
  const value = f.get("deps");
  const items = value && list(value);
  if (!items || items.length > 2048) return empty();
  const seen = new Set<string>(),
    pins = empty();
  for (const dep of items) {
    if (
      dep.type !== "construct_expr" ||
      !dep.children[0] ||
      spelling(text, dep.children[0]) !== "LockedDep"
    )
      return empty();
    const row = fields(text, dep, lockedFields);
    const name = literal(text, row?.get("name"));
    if (!row || !name || !validName(name) || seen.has(name)) return empty();
    seen.add(name);
    const url = literal(text, row.get("url")),
      hash = literal(text, row.get("hash")),
      path = literal(text, row.get("path")),
      commit = literal(text, row.get("commit"));
    const only = row.get("test_only");
    if (
      url === "https://github.com/anomalyco/blood.git" &&
      hash &&
      path &&
      commit &&
      (!only || spelling(text, only) === "false")
    )
      pins.set(name, { name, path, hash, commit });
  }
  return pins;
}

/** Inspect the parsed manifest fields once. The index need not retain a closed file's tree. */
export function inspectManifest(
  path: string,
  text: string,
  syntax: Syntax,
): ProjectManifest | undefined {
  const file = basename(path);
  if (file !== "package.blood" && file !== "workspace.blood") return;
  if (!syntax.complete) return unsupported("Incomplete Blood manifest");
  const item = syntax.root.children.find((n) => n.type === "manifest_item");
  if (!item && file === "workspace.blood") return { kind: "module" };
  const workspace = file === "workspace.blood";
  if (!item || item.children[0]?.type !== (workspace ? "Workspace" : "Package")) {
    return unsupported("Expected a matching Blood manifest");
  }
  const values = fields(text, item, workspace ? workspaceFields : packageFields);
  if (!values) return unsupported("Unknown, repeated or incomplete manifest field");
  if (workspace) {
    const field = values.get("members");
    const items = field && list(field);
    if (!items?.length || items.length > 2048)
      return unsupported("Unsupported workspace member list");
    const members = [];
    for (const item of items) {
      const path = literal(text, item);
      const member = path && directory(path, true);
      if (!member) return unsupported("Unsupported workspace member path");
      members.push(member);
    }
    return { kind: "workspace", members };
  }

  const name = literal(text, values.get("name"));
  if (!name || !validName(name)) return unsupported("Unsupported package name");
  const raw = values.has("src") ? literal(text, values.get("src")) : ".";
  const src = raw !== undefined && directory(raw, false);
  if (!src) return unsupported("Unsupported package source directory");
  for (const key of ["batches", "unloaded"]) {
    const value = values.get(key);
    if (value && list(value)?.length !== 0)
      return unsupported(`Custom ${key} selection requires compiler discovery`);
  }
  const dependencies: Dependency[] = [];
  for (const key of ["deps", "test_deps"]) {
    const value = values.get(key);
    if (!value) continue;
    const items = list(value);
    if (!items) return unsupported("Unsupported dependency list");
    for (const item of items) {
      const dep = dependency(text, item);
      if (!dep) return unsupported("External or unsupported dependency");
      dependencies.push(dep);
    }
  }
  return { kind: "package", name, src, dependencies };
}

/**
 * A workspace glob selects package directories, never individual source files.
 * A nonmember package still fences its entire subtree from a parent package.
 */
export function projectMembership(
  roots: readonly string[],
  paths: Iterable<string>,
  manifests: ReadonlyMap<string, ProjectManifest>,
): ProjectMembership {
  const files = new Set(paths);
  const block = (issue: string): ProjectMembership => ({ members: files, issue });
  const root = roots[0];
  if (!root || roots.length !== 1 || !isAbsolute(root) || resolve(root) !== root)
    return block("Open a single Blood project root");
  const workspaceFile = join(root, "workspace.blood");
  const packageFile = join(root, "package.blood");
  const packages = new Map<string, Package>();
  let workspace: readonly string[] | undefined;
  for (const path of files) {
    const parts = relative(root, path).split(sep);
    if (
      !isAbsolute(path) ||
      !isSource(path) ||
      normalize(path) !== path ||
      !within(root, path) ||
      parts.some((p) => p.startsWith(".") || /[\\:\p{Cc}]/u.test(p))
    ) {
      return block("Unverified checkout path");
    }
    // Blood's editing tools prune target/, but the checker can load files there.
    if (parts[0] === "target") return block("Blood source inside the build output directory");
    const leaf = basename(path);
    if (!/^(package|workspace)\.(blood|🩸)$/iu.test(leaf)) continue;
    const manifest = manifests.get(path);
    if (!manifest || (leaf !== "package.blood" && leaf !== "workspace.blood"))
      return block("Unverified manifest or manifest alias");
    if (manifest.kind === "unsupported") return block(manifest.reason);
    if (manifest.kind === "package") packages.set(dirname(path), manifest);
    else if (manifest.kind === "workspace") {
      if (path !== workspaceFile) return block("Nested Blood workspace");
      workspace = manifest.members;
    } else if (path === workspaceFile) return block("Expected a root workspace manifest");
  }
  if (!workspace && !packages.has(root)) return block("Missing root Blood manifest");
  const selected = new Set<string>();
  const direct = new Set<string>();
  const recursive = new Set<string>();
  for (const member of workspace ?? ["."]) {
    const path = join(root, member);
    const pattern = basename(member);
    if (pattern === "*") direct.add(dirname(path));
    else if (pattern === "**") recursive.add(dirname(path));
    else {
      if (!packages.has(path) || selected.has(path))
        return block("Missing or duplicate workspace member");
      selected.add(path);
    }
  }
  for (const dir of packages.keys()) {
    if (dir === root) continue;
    if (direct.has(dirname(dir))) selected.add(dir);
    for (let p = dirname(dir); ; p = dirname(p)) {
      if (recursive.has(p)) selected.add(dir);
      if (p === root) break;
    }
  }
  if (!selected.size) return block("No workspace members found");

  const members = new Set<string>();
  if (workspace) members.add(workspaceFile);
  // An unlisted root may still provide entry and grant metadata.
  if (files.has(packageFile)) members.add(packageFile);
  const names = new Map<string, string>();
  const sources = new Map<string, string>();
  const owner = (path: string) => packageOf(path, roots, (p) => files.has(p));
  for (const dir of selected) {
    const pkg = packages.get(dir);
    if (!pkg || names.has(pkg.name)) return block("Ambiguous package name");
    names.set(pkg.name, dir);
    const src = join(dir, pkg.src);
    if (!within(dir, src) || files.has(src) || owner(join(src, "package.blood")) !== dir) {
      return block("Package source directory crosses a package boundary");
    }
    sources.set(dir, src);
    members.add(join(dir, "package.blood"));
  }
  for (const [dir, pkg] of packages) {
    if (dir !== root && !selected.has(dir)) continue;
    for (const { name, path } of pkg.dependencies ?? []) {
      if (!path && name === "std") continue;
      const target = names.get(name);
      if (!target) return block("A dependency is outside the selected workspace");
      if (path) {
        const local = join(relative(root, dir), path);
        if (local === ".." || local.startsWith(`..${sep}`) || join(root, local) !== target)
          return block("A path dependency does not identify its declared workspace package");
      }
    }
  }
  const seen = new Set<string>();
  for (const path of files) {
    if (basename(path) === "package.blood" || path === workspaceFile) continue;
    const dir = owner(path);
    const src = sources.get(dir);
    if (src && within(src, path)) {
      members.add(path);
      seen.add(dir);
    }
  }
  if (seen.size !== selected.size) return block("A package has no verified source files");
  return { members };
}
