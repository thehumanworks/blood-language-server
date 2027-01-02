import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TextDocumentContentChangeEvent } from "vscode-languageserver-protocol";
import {
  enclosingWorkspace,
  type Inventory,
  isSource,
  packageOf,
  physicalRoot,
  safeInput,
  sameInventory,
  scan,
  underRoot,
  within,
} from "./inventory.js";
import { PackageScope } from "./package-scope.js";
import { packageLibrary } from "./packages.js";
import { ParserQueue } from "./parser.js";
import {
  inspectManifest,
  type ProjectManifest,
  type ProjectMembership,
  projectMembership,
} from "./project.js";
import { replay } from "./refactoring.js";
import { type RenameResult, SemanticIndex, type SemanticSymbol } from "./resolve.js";
import { standardLibrary } from "./stdlib.js";
import type { Syntax } from "./syntax.js";
import { type Encoding, lastReplacement, localPath, type Overlay, Text } from "./text.js";

interface Indexed {
  readonly source: Text;
  readonly packageId: string;
  readonly complete: boolean;
  readonly writable: boolean;
}

export interface Document extends Overlay {
  readonly controller: AbortController;
  readonly invalid?: string;
  ready: Promise<void>;
  syntax?: Syntax;
  summary?: Pick<Syntax, "complete" | "diagnostics"> & { packageId: string; writable: boolean };
  loading?: Promise<Syntax | undefined>;
}

interface WorkspaceOptions {
  encoding: Encoding;
  log: (message: string) => void;
  analyzed: (doc: Document) => void;
  reconciled?: () => void;
}

function unavailable(length: number, message: string): Syntax {
  return {
    complete: false,
    root: { type: "source_file", start: 0, end: length, named: true, children: [] },
    diagnostics: [{ code: "syntax.limit", start: 0, end: 0, message }],
    folds: [],
    declarations: [],
    tokens: [],
  };
}

async function waitFor(promise: Promise<unknown>, signal: AbortSignal, milliseconds: number) {
  signal.throwIfAborted();
  const { promise: expired, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, milliseconds);
  const cancel = () => resolve();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([promise, expired]);
    signal.throwIfAborted();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * Open documents are authoritative until closed. Only open documents retain a
 * syntax tree. The semantic index retains declaration and reference records.
 */
export class Workspace {
  readonly index = new SemanticIndex();
  private readonly packageScope = new PackageScope();
  private readonly parser: ParserQueue;
  private readonly openFiles = new Map<string, Document>();
  private readonly hot = new Map<string, number>();
  private hotUnits = 0;
  private openUnits = 0;
  private readonly owners = new Map<string, string>();
  private readonly keys = new Map<string, string>();
  private readonly aliases = new Set<string>();
  private readonly disk = new Map<string, Indexed>();
  private inventory: Inventory = { files: new Map() };
  private manifests = new Map<string, ProjectManifest>();
  private policy: ProjectMembership = { members: new Set(), issue: "Not indexed" };
  private scanning = new AbortController();
  private indexing: Promise<void> = Promise.resolve();
  private settled = false;
  private smallScan = false;
  private complete = false;
  private paths: string[] = [];
  private epoch = 0;

  constructor(private readonly options: WorkspaceOptions) {
    this.parser = new ParserQueue(options.log);
    for (const file of standardLibrary()) this.index.update(file);
  }

  get generation(): number {
    return this.epoch;
  }
  get allValid(): boolean {
    return !this.aliases.size && !Array.from(this.openFiles.values()).some((doc) => doc.invalid);
  }

  /** Recompute canonical ownership; return overlays rejected by the new roots. */
  setRoots(uris: Iterable<string>): string[] {
    this.paths = Array.from(
      new Set(
        Array.from(uris, localPath)
          .filter((p): p is string => !!p)
          .map(physicalRoot),
      ),
    ).sort((a, b) => b.length - a.length);
    this.owners.clear();
    this.keys.clear();
    const rejected: string[] = [];
    for (const doc of this.openFiles.values()) {
      const path = this.key(doc.uri);
      if (!path) continue;
      if (this.owners.has(path)) {
        // Two formerly detached buffers can become aliases when a root is
        // added. Preserve the first accepted overlay exactly as didOpen does.
        this.removeOverlay(doc);
        this.aliases.add(doc.uri);
        rejected.push(doc.uri);
        this.options.log("Ignored a duplicate file URI after workspace folders changed");
        continue;
      }
      this.owners.set(path, doc.uri);
      this.keys.set(doc.uri, path);
      this.removeDisk(path);
    }
    this.refresh();
    return rejected;
  }

  private key(uri: string): string | undefined {
    const known = this.keys.get(uri);
    if (known) return known;
    const path = localPath(uri);
    if (!path) return;
    for (const root of this.paths) {
      const inside = underRoot(root, path);
      if (inside) return inside;
    }
    return path;
  }

  safeForTools(uri: string): boolean {
    const path = this.key(uri);
    return !!path && this.contains(uri) && safeInput(path);
  }

  contains(uri: string): boolean {
    const path = this.key(uri);
    return !!path && this.paths.some((root) => within(root, path));
  }

  document(uri: string): Document | undefined {
    return this.openFiles.get(uri);
  }
  documents(): IterableIterator<Document> {
    return this.openFiles.values();
  }
  source(uri: string): Text | undefined {
    return this.openFiles.get(uri)?.source ?? this.disk.get(uri)?.source;
  }

  open(uri: string, version: number, text: string): boolean {
    const path = this.key(uri);
    if (this.openFiles.has(uri) || this.aliases.has(uri)) return false;
    if (path && this.owners.has(path)) {
      this.aliases.add(uri);
      this.epoch++;
      this.updateCompleteness();
      this.options.log("Ignored a duplicate file URI");
      return false;
    }
    if (path) {
      this.owners.set(path, uri);
      this.keys.set(uri, path);
      this.removeDisk(path);
      this.policy = this.membership();
    }
    if (!this.withinLimits(text.length)) {
      this.replace(
        uri,
        version,
        new Text("", this.options.encoding),
        "Open document size limit reached",
      );
      return true;
    }
    try {
      this.replace(uri, version, new Text(text, this.options.encoding));
    } catch {
      this.replace(
        uri,
        version,
        new Text("", this.options.encoding),
        "Invalid Unicode in the open buffer",
      );
    }
    if (path && basename(path) === "package.blood" && !this.inventory.files.has(path))
      this.refresh();
    return true;
  }

  change(
    uri: string,
    version: number,
    changes: readonly TextDocumentContentChangeEvent[],
  ): boolean {
    const doc = this.openFiles.get(uri);
    if (!doc || version <= doc.version) return false;
    let source: Text;
    try {
      if (doc.invalid && lastReplacement(changes) < 0) throw Error("Unsynchronized");
      source = doc.source.apply(changes, 64 * 1024 * 1024);
    } catch {
      this.replace(
        uri,
        version,
        doc.source,
        "Invalid or oversized edit sequence. Send the full text or reopen this document.",
      );
      return true;
    }
    if (!this.withinLimits(source.text.length, doc)) {
      this.replace(
        uri,
        version,
        new Text("", this.options.encoding),
        "Open document size limit reached",
      );
      return true;
    }
    this.replace(uri, version, source);
    return true;
  }

  private withinLimits(size: number, old?: Document) {
    return (
      size <= 2 * 1024 * 1024 &&
      this.openUnits - (old?.source.text.length ?? 0) + size <= 8 * 1024 * 1024
    );
  }

  private forget(uri: string) {
    this.hotUnits -= this.hot.get(uri) ?? 0;
    this.hot.delete(uri);
  }

  /** Keep analysis records for every open document, but evict older trees. */
  private touch(doc: Document) {
    if (!doc.syntax) return;
    this.forget(doc.uri);
    const size = Math.max(4096, doc.source.text.length);
    this.hot.set(doc.uri, size);
    this.hotUnits += size;
    for (const uri of this.hot.keys()) {
      if (this.hotUnits <= 512 * 1024 || this.hot.size === 1) break;
      this.forget(uri);
      const cold = this.openFiles.get(uri);
      if (cold) delete cold.syntax;
    }
  }

  private async restore(doc: Document): Promise<Syntax | undefined> {
    try {
      const tree = await this.parser.parse(doc.source.text, true, doc.controller.signal);
      if (tree && !doc.controller.signal.aborted) {
        doc.syntax = tree;
        this.touch(doc);
        return tree;
      }
    } finally {
      delete doc.loading;
    }
  }

  private replace(uri: string, version: number, source: Text, invalid?: string) {
    this.epoch++;
    const previous = this.openFiles.get(uri);
    previous?.controller.abort();
    this.openUnits += source.text.length - (previous?.source.text.length ?? 0);
    this.forget(uri);
    this.index.remove(uri);
    const doc: Document = {
      uri,
      version,
      source,
      controller: new AbortController(),
      ready: Promise.resolve(),
      ...(invalid ? { invalid } : {}),
    };
    this.openFiles.set(uri, doc);
    this.updateCompleteness();
    doc.ready = this.analyze(doc);
  }

  private async analyze(doc: Document): Promise<void> {
    const { text } = doc.source;
    try {
      const tree = doc.invalid
        ? await Promise.resolve(undefined)
        : await this.parser.parse(text, true, doc.controller.signal);
      if (doc.controller.signal.aborted) return;
      doc.syntax = tree ?? unavailable(text.length, doc.invalid ?? "Parser worker unavailable");
      if (tree) this.indexOpen(doc, tree);
    } catch (error) {
      this.options.log(`Document analysis failed: ${error}`);
      doc.syntax = unavailable(text.length, "Analysis failed");
    }
    doc.summary = {
      complete: doc.syntax.complete,
      diagnostics: doc.syntax.diagnostics,
      ...this.metadata(doc),
    };
    this.touch(doc);
    this.updateCompleteness();
    this.options.analyzed(doc);
  }

  private owner(path: string): string {
    return packageOf(path, this.paths, (p) => this.inventory.files.has(p) || this.owners.has(p));
  }

  private metadata(doc: Document) {
    const path = this.key(doc.uri);
    return {
      writable: path ? (this.inventory.files.get(path)?.writable ?? true) : true,
      packageId: path ? this.owner(path) : doc.uri,
    };
  }

  private indexOpen(doc: Document, tree: Syntax): void {
    this.index.update({
      uri: doc.uri,
      version: doc.version,
      source: doc.source.text,
      root: tree.root,
      ...this.metadata(doc),
      declarations: tree.declarations,
      complete: tree.complete,
    });
  }

  private removeOverlay(doc: Document): void {
    doc.controller.abort();
    this.openFiles.delete(doc.uri);
    this.forget(doc.uri);
    this.openUnits -= doc.source.text.length;
    this.index.remove(doc.uri);
  }

  close(uri: string, mode: "refresh" | "pause" = "refresh"): boolean {
    if (this.aliases.delete(uri) && !this.openFiles.has(uri)) {
      this.epoch++;
      this.updateCompleteness();
      return true;
    }
    const doc = this.openFiles.get(uri);
    if (!doc) return false;
    this.epoch++;
    this.removeOverlay(doc);
    const path = this.key(uri);
    this.keys.delete(uri);
    if (path) this.owners.delete(path);
    // A one-shot client will rescan on its next request. Do not leave the
    // old scan running or start another while that client is idle.
    if (mode === "pause") {
      this.scanning.abort();
      this.settled = false;
      this.updateCompleteness();
    } else if (this.contains(uri)) this.refresh();
    else this.updateCompleteness();
    return true;
  }

  private removeDisk(path: string): void {
    const uri = pathToFileURL(path).href;
    if (this.disk.delete(uri)) this.index.remove(uri);
  }

  /** Save, close, watcher events and folder changes start a fresh scan. */
  refresh(): void {
    this.epoch++;
    this.scanning.abort();
    this.scanning = new AbortController();
    const { signal } = this.scanning;
    this.settled = false;
    this.smallScan = false;
    this.updateCompleteness();
    this.indexing = this.reconcile(signal).catch((error) => {
      if (!signal.aborted) this.options.log(`Workspace scan failed: ${error}`);
    });
  }

  private membership(): ProjectMembership {
    return projectMembership(
      this.paths,
      [...this.inventory.files.keys(), ...this.owners.keys()],
      this.manifests,
    );
  }

  async assistanceIndex(uri: string, signal: AbortSignal): Promise<SemanticIndex> {
    const path = this.key(uri),
      root = path && this.paths.find((r) => within(r, path));
    if (!path || !root || !isSource(path)) return this.index;
    const pins = await this.packageScope.resolve(
      root,
      path,
      this.parser,
      (p) => {
        const owner = this.owners.get(p);
        const doc = owner ? this.openFiles.get(owner) : undefined;
        return doc?.invalid ? null : doc?.source.text;
      },
      signal,
    );
    return pins.length
      ? this.index.scoped(JSON.stringify(pins), () => pins.flatMap(packageLibrary))
      : this.index;
  }

  private async inspect(next: Inventory, signal: AbortSignal) {
    const manifests = new Map<string, ProjectManifest>();
    for (const [path, file] of next.files) {
      if (!["package.blood", "workspace.blood"].includes(basename(path))) continue;
      const cached = this.manifests.get(path);
      if (cached && file.text === this.inventory.files.get(path)?.text) {
        manifests.set(path, cached);
        continue;
      }
      const syntax = await this.parser.parse(file.text, false, signal);
      signal.throwIfAborted();
      const found = syntax && inspectManifest(path, file.text, syntax);
      if (found) manifests.set(path, found);
    }
    const root = this.paths[0];
    if (
      root &&
      manifests.get(join(root, "workspace.blood"))?.kind !== "workspace" &&
      (await enclosingWorkspace(root))
    )
      next.incomplete ??= "Open the enclosing Blood workspace";
    return manifests;
  }

  private async reconcile(signal: AbortSignal): Promise<void> {
    const next = await scan(this.paths, signal);
    signal.throwIfAborted();
    this.smallScan =
      !next.incomplete &&
      next.files.size <= 24 &&
      Array.from(next.files.values()).reduce((n, file) => n + Buffer.byteLength(file.text), 0) <=
        128 * 1024;
    const manifests = await this.inspect(next, signal);
    signal.throwIfAborted();
    this.inventory = next;
    this.manifests = manifests;
    this.policy = this.membership();
    if (next.incomplete) this.options.log(`${next.incomplete}. Project renames disabled.`);
    // Purge invalidated records before indexing replacements.
    for (const [uri, old] of this.disk) {
      const path = localPath(uri);
      if (!path) continue;
      const file = next.files.get(path);
      if (
        !file ||
        !this.policy.members.has(path) ||
        file.text !== old.source.text ||
        this.owner(path) !== old.packageId ||
        old.writable !== file.writable
      ) {
        this.removeDisk(path);
      }
    }
    for (const doc of this.openFiles.values()) {
      if (doc.invalid || !doc.summary) continue;
      const metadata = this.metadata(doc);
      if (
        doc.summary.packageId === metadata.packageId &&
        doc.summary.writable === metadata.writable
      )
        continue;
      if (doc.syntax) {
        this.indexOpen(doc, doc.syntax);
        Object.assign(doc.summary, metadata);
      } else {
        this.index.remove(doc.uri);
        delete doc.summary;
        doc.ready = this.analyze(doc);
      }
    }

    for (const [path, file] of next.files) {
      const uri = pathToFileURL(path).href;
      if (this.owners.has(path) || this.disk.has(uri) || !this.policy.members.has(path)) continue;
      const tree = await this.parser.parse(file.text, false, signal);
      signal.throwIfAborted();
      if (this.owners.has(path)) continue;
      if (!tree) {
        next.incomplete ??= "Workspace parser unavailable";
        continue;
      }
      const packageId = this.owner(path);
      const source = new Text(file.text, this.options.encoding);
      this.index.update({
        uri,
        packageId,
        source: file.text,
        version: null,
        writable: file.writable,
        root: tree.root,
        declarations: tree.declarations,
        complete: tree.complete,
      });
      this.disk.set(uri, { packageId, source, complete: tree.complete, writable: file.writable });
    }
    this.settled = true;
    this.updateCompleteness();
    this.options.reconciled?.();
  }

  private updateCompleteness(): void {
    this.complete =
      this.settled &&
      !this.policy.issue &&
      !this.inventory.incomplete &&
      this.paths.length > 0 &&
      !this.aliases.size;
    if (this.complete) {
      const stems = new Set<string>();
      for (const path of new Set([...this.owners.keys(), ...this.inventory.files.keys()])) {
        const stem = path.slice(0, path.lastIndexOf("."));
        if (stems.has(stem)) this.complete = false;
        stems.add(stem);
      }
      for (const doc of this.openFiles.values()) {
        const path = this.key(doc.uri);
        if (
          !doc.summary?.complete ||
          !path ||
          !isSource(path) ||
          !this.contains(doc.uri) ||
          !this.policy.members.has(path) ||
          (["package.blood", "workspace.blood"].includes(basename(path)) &&
            this.inventory.files.get(path)?.text !== doc.source.text)
        )
          this.complete = false;
      }
      for (const file of this.disk.values()) if (!file.complete) this.complete = false;
    }
    this.index.setComplete(this.complete);
  }

  /** Wait for the requested overlay, then give other work a bounded head start. */
  async ready(
    doc: Document | undefined,
    signal: AbortSignal,
    waitMs: number | "interactive",
  ): Promise<Syntax | undefined> {
    if (doc) await waitFor(doc.ready, signal, 10000);
    if (signal.aborted || doc?.controller.signal.aborted) return;
    let syntax = doc?.syntax;
    if (doc && !syntax && doc.summary) {
      doc.loading ??= this.restore(doc);
      syntax = await doc.loading;
    }
    if (doc) this.touch(doc);
    if (!waitMs) return syntax;
    const jobs = Array.from(this.openFiles.values(), (file) => file.ready);
    jobs.push(this.indexing);
    const ready = Promise.all(jobs);
    if (waitMs === "interactive") {
      await waitFor(ready, signal, 20);
      // A small project often finishes its initial parse just after the first
      // keystroke. Wait once for siblings without stalling on large trees.
      if (!this.settled && this.smallScan) await waitFor(ready, signal, 730);
    } else await waitFor(ready, signal, waitMs);
    return syntax;
  }

  coverageIssue(uri: string): string | undefined {
    if (!this.settled) return "Project indexing did not finish";
    if (this.inventory.incomplete) return this.inventory.incomplete;
    if (this.policy.issue) return this.policy.issue;
    if (!this.complete) return "Incomplete syntax or unverified project membership";
    if (!this.index.packageComplete(uri)) return "Incomplete semantic index for this package";
  }

  duplicates(uri: string, scope: "document" | "package" = "package"): readonly SemanticSymbol[] {
    const symbols = this.index.duplicateDeclarations(uri);
    if (
      !symbols.length ||
      (scope === "package" && this.settled && !this.policy.issue && !this.inventory.incomplete)
    )
      return symbols;
    // Detached scripts can share global names. Only diagnose local collisions.
    const names = new Map<string, number>();
    for (const s of symbols) names.set(s.qualifiedName, (names.get(s.qualifiedName) ?? 0) + 1);
    return symbols.filter((s) => (names.get(s.qualifiedName) ?? 0) > 1);
  }

  async confirmRename(
    target: SemanticSymbol,
    newName: string,
    plan: RenameResult,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!plan.ok) return false;
    const generation = this.epoch;
    return replay({
      index: this.index,
      target,
      newName,
      edits: plan.edits,
      current: () => generation === this.epoch && !signal.aborted,
      input: (uri) => {
        const source = this.source(uri);
        const path = this.key(uri);
        if (source) return { source: source.text, packageId: path ? this.owner(path) : uri };
      },
      parse: (source) => this.parser.parse(source, true, signal),
    });
  }

  /** A watcher need not report every change. Compare names *and* contents. */
  async verifyInventory(signal: AbortSignal): Promise<boolean> {
    return this.complete && this.verifyIndexedInventory(signal);
  }

  /** A read-only query may use partial syntax, but never an obsolete inventory. */
  async verifyIndexedInventory(signal: AbortSignal): Promise<boolean> {
    if (!this.settled) return false;
    const generation = this.epoch;
    const latest = await scan(this.paths, signal);
    if (generation !== this.epoch) return false;
    const root = this.paths[0];
    const external =
      root &&
      this.manifests.get(join(root, "workspace.blood"))?.kind !== "workspace" &&
      (await enclosingWorkspace(root));
    if (generation !== this.epoch) return false;
    if (external || !sameInventory(this.inventory, latest)) {
      this.refresh();
      return false;
    }
    return true;
  }

  async dispose(): Promise<void> {
    this.epoch++;
    this.scanning.abort();
    for (const doc of this.openFiles.values()) doc.controller.abort();
    this.openFiles.clear();
    await this.parser.dispose();
  }
}
