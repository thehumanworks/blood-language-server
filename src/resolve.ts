export type {
  MemberContext,
  Occurrence,
  RenameResult,
  SemanticFile,
  SemanticSymbol,
  SymbolKind,
} from "./resolve/model.js";
export { canUseBareIdentifier } from "./resolve/names.js";

import { collect } from "./resolve/collect.js";
import { elementOf } from "./resolve/infer.js";
import { addressable, testTitle, World } from "./resolve/link.js";
import { typeFor } from "./resolve/lookup.js";
import type {
  Binding,
  MemberContext,
  Occurrence,
  RenameResult,
  SemanticFile,
  SemanticSymbol,
  Unit,
} from "./resolve/model.js";
import { canPrepare, planRename } from "./resolve/refactor.js";

/**
 * Each update replaces a complete file snapshot. Incremental registration
 * preserves unrelated declarations. Linked views are discarded on updates
 * because a new declaration can also change a previously negative lookup.
 */
export class SemanticIndex {
  private readonly files = new Map<string, Unit>();
  private readonly world = new World(this.files);
  private complete = false;

  // Keep at most two editor-assistance views. They share immutable units, follow
  // ordinary edits incrementally, and never participate in the edit/rename index.
  private readonly assistViews = new Map<string, SemanticIndex>();
  scoped(key: string, libraries: () => readonly SemanticFile[]): SemanticIndex {
    const existing = this.assistViews.get(key);
    if (existing) return existing;
    const files = libraries();
    if (!files.length) return this;
    const oldest = this.assistViews.keys().next().value;
    if (this.assistViews.size >= 2 && oldest !== undefined) this.assistViews.delete(oldest);
    const view = this.fork();
    view.setComplete(false);
    for (const file of files) view.update(file);
    this.assistViews.set(key, view);
    return view;
  }
  /** Share immutable analysis records and build an independent set of lookups. */
  fork(): SemanticIndex {
    const copy = new SemanticIndex();
    for (const [uri, file] of this.files) {
      copy.files.set(uri, file);
      copy.world.replace(undefined, file);
    }
    copy.complete = this.complete;
    return copy;
  }

  update(file: SemanticFile): void {
    this.replace(collect(file));
  }

  private replace(next: Unit) {
    const old = this.files.get(next.uri);
    this.files.set(next.uri, next);
    this.world.replace(old, next);
    for (const view of this.assistViews.values()) view.replace(next);
  }

  remove(uri: string): void {
    const old = this.files.get(uri);
    if (this.files.delete(uri)) this.world.replace(old, undefined);
    for (const view of this.assistViews.values()) view.remove(uri);
  }

  /** Only claim completeness after a full scan of the workspace. */
  setComplete(complete: boolean): void {
    this.complete = complete;
  }

  symbols(): readonly SemanticSymbol[] {
    return this.world.symbols;
  }

  namespaces(prefix = ""): readonly string[] {
    return this.world.namespaces(prefix);
  }

  inNamespace(prefix: string): readonly SemanticSymbol[] {
    return this.world.prefixes.get(prefix)?.slice() ?? [];
  }

  visibleAt(uri: string, offset: number): readonly SemanticSymbol[] {
    return this.world.view(uri)?.visibleAt(offset) ?? [];
  }

  membersOf(id: string, uri?: string): readonly SemanticSymbol[] {
    const all = this.world.membersOf(id);
    if (uri === undefined) return all;
    const view = this.world.view(uri);
    return view ? all.filter((b) => view.memberVisible(b)) : [];
  }

  resolveTypeAt(uri: string, offset: number, spelling: string): SemanticSymbol | undefined {
    const view = this.world.view(uri);
    const owner = view?.itemAt(offset);
    if (!view || !owner || view.scopes.at(spelling, offset, true)) return;
    return typeFor(this.world, owner, spelling);
  }

  /** Collection can hit its own limits even when a file has valid syntax. */
  packageComplete(uri: string): boolean {
    const file = this.files.get(uri);
    if (!file) return false;
    for (const other of this.files.values())
      if (other.packageId === file.packageId && !other.complete) return false;
    return true;
  }

  /** Each actual declaration in a same-package collision, including the first. */
  duplicateDeclarations(uri: string): readonly SemanticSymbol[] {
    const file = this.files.get(uri);
    if (!file?.complete) return [];
    return file.globals.filter((b) => {
      if (!addressable(b) && !testTitle(b)) return false;
      const conflicts = (other: Binding) => {
        if (b.id === other.id) return false;
        const origin = this.files.get(other.uri);
        return origin?.complete && origin.packageId === file.packageId;
      };
      return (
        this.world.globals.get(b.qualifiedName)?.some(conflicts) ||
        this.world.titles.get(b.qualifiedName)?.some(conflicts)
      );
    });
  }

  typeOf(id: string): SemanticSymbol | undefined {
    return this.world.typeOf(id);
  }

  elementTypeOf(id: string): SemanticSymbol | undefined {
    const binding = this.world.ids.get(id);
    const view = binding && this.world.view(binding.uri);
    const info = binding && view && elementOf(view, binding);
    if (info) return typeFor(this.world, info.context, info.type);
  }

  parameterType(id: string, position: number): SemanticSymbol | undefined {
    return this.world.parameterType(id, position);
  }

  membersAt(uri: string, offset: number): MemberContext {
    return (
      this.world.view(uri)?.membersAt(offset) ?? { kind: "unknown", members: [], namespaces: [] }
    );
  }

  occurrences(uri: string): readonly Occurrence[] {
    return this.world.view(uri)?.hits() ?? [];
  }

  resolveAt(uri: string, offset: number): Occurrence | undefined {
    return this.world.view(uri)?.at(offset);
  }

  references(id: string, includeDeclaration: boolean): readonly Occurrence[] {
    return this.world.references(id, includeDeclaration);
  }

  prepareRename(uri: string, offset: number): Occurrence | undefined {
    const hit = this.world.view(uri)?.at(offset);
    return hit && canPrepare(this.world, hit, this.complete) ? hit : undefined;
  }

  rename(uri: string, offset: number, newName: string): RenameResult {
    return planRename(this.world, this.world.view(uri)?.at(offset), this.complete, newName);
  }
}
