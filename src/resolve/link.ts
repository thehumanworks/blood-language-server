import { infer } from "./infer.js";
import { resolvePath, typeFor, typeFromHint } from "./lookup.js";
import {
  type Binding,
  compare,
  type Hit,
  join,
  leaf,
  local,
  type MemberContext,
  nominal,
  type Path,
  parent,
  type Unit,
} from "./model.js";
import { before, Scopes } from "./scope.js";

export type Result = Binding | undefined | null; // null denotes an ambiguous lookup

export function unique(items: Binding[]): Result {
  return items.length > 1 ? null : items[0];
}

export function hidden(name: string) {
  return name === "std.rt" || name.startsWith("std.rt.");
}

export function testTitle(b: Binding) {
  return b.kind === "test" || b.kind === "prop";
}

export function addressable(b: Binding) {
  return !b.ownerId && !testTitle(b) && !["namespace", "manifest", "impl"].includes(b.kind);
}

function add<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// An alternative index used only while validating a prospective rename.
// Occurrences are indexed by path and segment, including dual shorthand uses.
export interface Swap {
  original: World;
  target: Binding;
  name: string;
  changed: Map<Path, Set<number>>;
}

export class World {
  private all: Binding[] | undefined;
  private spacesDirty = true;
  readonly ids = new Map<string, Binding>();
  readonly globals = new Map<string, Binding[]>();
  // Titles reserve a declaration key but never participate in name lookup.
  readonly titles = new Map<string, Binding[]>();
  readonly prefixes = new Map<string, Binding[]>();
  readonly prelude = new Map<string, string>();
  private readonly owned = new Map<string, Binding[]>();
  private readonly memberTables = new Map<string, Map<string, Binding[]>>();
  private readonly spaces = new Map<string, Set<string>>();
  private readonly variants = new Map<string, number>();
  private readonly views = new Map<string, View>();
  private readonly types = new Map<string, Binding | undefined>();

  constructor(
    readonly files: ReadonlyMap<string, Unit>,
    readonly swap?: Swap,
  ) {
    for (const file of files.values()) this.register(file);
    this.prelude.set("dbg", "std.dbg");
  }

  get symbols() {
    this.all ??= Array.from(this.files.values()).flatMap((f) =>
      f.globals.map((b) => this.ids.get(b.id) ?? b),
    );
    return this.all;
  }

  private register(file: Unit) {
    for (const original of file.globals) {
      const b = this.project(original);
      this.ids.set(b.id, b);
      if (b.ownerId) add(this.owned, b.ownerId, b);
      if (b.kind === "variant") this.variants.set(b.name, (this.variants.get(b.name) ?? 0) + 1);
      if (testTitle(b)) add(this.titles, b.qualifiedName, b);
      if (!addressable(b)) continue;
      add(this.globals, b.qualifiedName, b);
      add(this.prefixes, parent(b.qualifiedName), b);
      if (b.prelude && file.packageId === "blood-stdlib") this.prelude.set(b.name, b.qualifiedName);
    }
    for (const b of file.locals) this.ids.set(b.id, this.project(b));
  }

  replace(old: Unit | undefined, next: Unit | undefined) {
    this.views.clear();
    this.memberTables.clear();
    this.types.clear();
    this.spacesDirty = true;
    this.all = undefined;
    if (old) {
      const names = new Set<string>();
      const titles = new Set<string>();
      const prefixes = new Set<string>();
      for (const b of old.globals) {
        this.ids.delete(b.id);
        this.owned.delete(b.id);
        if (b.kind === "variant") {
          const remaining = (this.variants.get(b.name) ?? 1) - 1;
          if (remaining) this.variants.set(b.name, remaining);
          else this.variants.delete(b.name);
        }
        if (testTitle(b)) titles.add(b.qualifiedName);
        if (!addressable(b)) continue;
        names.add(b.qualifiedName);
        prefixes.add(parent(b.qualifiedName));
        if (b.prelude && old.packageId === "blood-stdlib") this.prelude.delete(b.name);
      }
      for (const b of old.locals) this.ids.delete(b.id);
      for (const [keys, table] of [
        [names, this.globals],
        [titles, this.titles],
        [prefixes, this.prefixes],
      ] as const) {
        for (const key of keys) {
          const kept = table.get(key)?.filter((b) => b.uri !== old.uri);
          if (kept?.length) table.set(key, kept);
          else table.delete(key);
        }
      }
    }
    if (next) this.register(next);
  }

  hasVariant(name: string) {
    return this.variants.has(name);
  }

  private project(b: Binding): Binding {
    if (!this.swap || b.id !== this.swap.target.id) return b;
    const name = this.swap.name;
    return {
      ...b,
      name,
      declared: join(parent(b.declared), name),
      qualifiedName: join(parent(b.qualifiedName), name),
    };
  }

  private space(prefix: string) {
    if (hidden(prefix)) return;
    let key = prefix;
    while (key) {
      const upper = parent(key);
      const segments = this.spaces.get(upper) ?? new Set<string>();
      if (segments.has(leaf(key))) break;
      segments.add(leaf(key));
      this.spaces.set(upper, segments);
      key = upper;
    }
  }

  namespaces(prefix: string) {
    if (this.spacesDirty) {
      this.spaces.clear();
      for (const b of this.symbols) if (b.kind === "namespace") this.space(b.qualifiedName);
      for (const key of this.prefixes.keys()) this.space(key);
      this.spacesDirty = false;
    }
    return [...(this.spaces.get(prefix) ?? [])]
      .filter((name) => !this.globals.get(join(prefix, name))?.some(nominal))
      .sort();
  }

  view(uri: string) {
    const file = this.files.get(uri);
    if (!file) return;
    let view = this.views.get(uri);
    if (!view) {
      view = new View(this, file);
      this.views.set(uri, view);
    }
    return view;
  }

  membersOf(id: string): Binding[] {
    const b = this.ids.get(id);
    if (!b) return [];
    const members = this.owned.get(id) ?? [];
    if (!nominal(b)) return members;
    return members.concat(this.prefixes.get(b.qualifiedName) ?? []);
  }

  // Index a receiver once, even for long runs of projections on a wide
  // record. This table also includes companions added by other files.
  namedMembers(id: string, name: string): readonly Binding[] {
    let table = this.memberTables.get(id);
    if (!table) {
      table = new Map();
      for (const member of this.membersOf(id)) add(table, member.name, member);
      this.memberTables.set(id, table);
    }
    return table.get(name) ?? [];
  }

  parameterType(id: string, position: number) {
    const callable = this.ids.get(id);
    const parameter = callable?.parameters?.[position];
    if (callable && parameter) return typeFor(this, callable, parameter.type);
  }

  typeOf(id: string, depth = 0): Binding | undefined {
    if (depth >= 48) return;
    const b = this.ids.get(id);
    if (!b) return;
    if (this.types.has(id)) return this.types.get(id);
    this.types.set(id, undefined);
    // Source annotations keep their old spelling in a simulation. Their
    // individual path sites are checked separately against the new index.
    let result: Binding | undefined;
    if (this.swap) {
      const before = this.swap.original.typeOf(id);
      if (before) result = this.ids.get(before.id);
    } else if (nominal(b)) result = b;
    else if (b.kind === "variant" && b.ownerId) result = this.ids.get(b.ownerId);
    else if (b.bound) result = typeFor(this, b, b.bound);
    else if (b.type) result = typeFor(this, b, b.type);
    else if (b.inferred) {
      const view = this.view(b.uri);
      if (view) result = typeFromHint(view, b.inferred, b, depth + 1);
    }
    this.types.set(id, result);
    return result;
  }

  references(id: string, includeDeclaration: boolean): Hit[] {
    const binding = this.ids.get(id);
    if (!binding) return [];
    const results: Hit[] = [];
    for (const file of this.files.values()) {
      if (local(binding) && file.uri !== binding.uri) continue;
      if (
        file.uri !== binding.uri &&
        !file.source.includes(binding.name) &&
        !file.source.includes("Self")
      )
        continue;
      const view = this.view(file.uri);
      if (!view) continue;
      for (const hit of view.hits()) {
        if (hit.symbol?.id === id && (includeDeclaration || !hit.declaration)) results.push(hit);
      }
    }
    return results.sort((a, b) => (a.uri === b.uri ? compare(a, b) : a.uri < b.uri ? -1 : 1));
  }
}

const noMembers: MemberContext = { kind: "unknown", members: [], namespaces: [] };

export class View {
  readonly scopes: Scopes;
  private readonly linked = new Map<Path, Hit[]>();
  private readonly collisions = new Map<string, Result>();
  private sorted: Hit[] | undefined;

  constructor(
    readonly world: World,
    readonly file: Unit,
  ) {
    this.scopes = new Scopes(
      [...file.locals, ...file.globals.filter((b) => b.kind === "let")].map(
        (b) => world.ids.get(b.id) ?? b,
      ),
    );
  }

  current(b: Binding | undefined): Binding | undefined {
    return b && this.world.ids.get(b.id);
  }

  itemAt(offset: number) {
    let owner: Binding | undefined;
    for (const b of this.file.globals) {
      if (b.start > offset) break;
      if (b.kind === "namespace" || offset <= b.end) owner = b;
    }
    return this.current(owner);
  }

  // A public spelling wins qualified lookup. Only a bare name in the same
  // package and namespace sees a sibling file's private definitions.
  probe(key: string, bare = false): Result {
    if (hidden(key)) return;
    const list = this.world.globals.get(key);
    if (!list) return;
    const only = list[0];
    if (list.length === 1 && only) {
      if (!only.private || only.uri === this.file.uri) return only;
      if (
        bare &&
        !only.declared.includes(".") &&
        this.world.files.get(only.uri)?.packageId === this.file.packageId
      )
        return only;
      return;
    }
    const cacheKey = bare ? `:${key}` : key;
    if (!this.collisions.has(cacheKey)) this.collisions.set(cacheKey, this.choose(list, bare));
    return this.collisions.get(cacheKey);
  }

  private choose(list: Binding[], bare: boolean) {
    if (bare) {
      const privateMatches = list.filter(
        (b) =>
          b.private &&
          !b.declared.includes(".") &&
          this.world.files.get(b.uri)?.packageId === this.file.packageId,
      );
      if (privateMatches.length) return unique(privateMatches);
    }
    const publicMatches = list.filter((b) => !b.private);
    return unique(
      publicMatches.length ? publicMatches : list.filter((b) => b.uri === this.file.uri),
    );
  }

  namespace(item?: Binding) {
    return item?.kind === "namespace" ? item.qualifiedName : (item?.namespace ?? "");
  }

  bindingNamespace(item?: Binding) {
    if (!item || item.private || item.kind === "namespace" || item.ownerId) return "";
    return parent(item.qualifiedName);
  }

  global(item: Binding | undefined, name: string): Result {
    if (name.startsWith("std.")) {
      const full = name.replace(/^std\.testing(?=\.|$)/, "std.test");
      return this.probe(full);
    }
    const ns = this.namespace(item);
    const bind = this.bindingNamespace(item);
    const bare = !name.includes(".");
    const here = this.probe(join(ns, name), bare);
    if (here !== undefined) return here;
    if (bind && bind !== ns) {
      const there = this.probe(join(bind, name));
      if (there !== undefined) return there;
    }
    if (ns) {
      const root = this.probe(name);
      if (root !== undefined) return root;
    }
    const first = name.split(".", 1)[0] ?? "";
    const prelude = this.world.prelude.get(first);
    if (prelude && (bare || this.global(item, first)?.qualifiedName === prelude)) {
      return this.probe(prelude + name.slice(first.length));
    }
  }

  memberVisible(b: Binding) {
    if (!b.private || b.uri === this.file.uri) return true;
    return b.kind === "field" && this.world.files.get(b.uri)?.packageId === this.file.packageId;
  }

  paths(path: Path, depth = 0): Hit[] {
    const cached = this.linked.get(path);
    if (cached) return cached;
    if (depth >= 48) return [];
    this.linked.set(path, []);
    const hits = resolvePath(this, path, depth);
    this.linked.set(path, hits);
    return hits;
  }

  hits(): Hit[] {
    if (this.sorted) return this.sorted;
    const hits: Hit[] = [];
    for (const list of [this.file.globals, this.file.locals]) {
      for (const b of list) {
        if (b.kind === "impl") continue;
        const symbol = this.current(b) ?? b;
        hits.push({ ...b.selection, uri: b.uri, symbol, declaration: true });
        for (const alt of b.alternateDeclarations ?? [])
          hits.push({ ...alt, uri: b.uri, symbol, declaration: true });
      }
    }
    for (const path of this.file.paths) hits.push(...this.paths(path));
    // A shorthand has two meanings. Prefer the local when interacting with
    // its token, and still return the field from references on the field.
    hits.sort(
      (a, b) =>
        compare(a, b) ||
        Number(a.declaration) - Number(b.declaration) ||
        Number(a.path?.role !== "field") - Number(b.path?.role !== "field"),
    );
    this.sorted = hits;
    return hits;
  }

  at(offset: number) {
    const hit = before(this.hits(), offset);
    return hit && offset <= hit.end ? hit : undefined;
  }

  visibleAt(offset: number) {
    const item = this.itemAt(offset);
    const visible = this.scopes.visible(offset);
    const names = new Set(visible.map((b) => b.name));
    for (const scope of [this.namespace(item), this.bindingNamespace(item), ""]) {
      for (const b of this.world.prefixes.get(scope) ?? []) {
        if (!names.has(b.name) && this.global(item, b.name)?.id === b.id) {
          names.add(b.name);
          visible.push(b);
        }
      }
    }
    for (const [name, key] of this.world.prelude) {
      const b = this.probe(key);
      if (b && !names.has(name)) visible.push(b);
    }
    return visible;
  }

  // Alias chains may end in a primitive without a nominal declaration.
  // Preserve the spelling of an explicit type for member completion.
  private receiver(b: Binding): Binding {
    const info = !b.type && b.inferred && infer(this, b.inferred, b);
    return info ? { ...b, type: info.type } : b;
  }

  private namespaceMembers(prefix: string): MemberContext {
    if (!prefix || hidden(prefix)) return noMembers;
    const members = (this.world.prefixes.get(prefix) ?? []).filter(
      (b) => this.probe(b.qualifiedName)?.id === b.id,
    );
    const namespaces = this.world.namespaces(prefix);
    return members.length || namespaces.length
      ? { kind: "namespace", members, namespaces }
      : noMembers;
  }

  membersAt(offset: number): MemberContext {
    const text = this.file.source;
    let dot = offset;
    while (dot > 0 && /[A-Za-z0-9_#]/.test(text.charAt(dot - 1))) dot--;
    while (dot > 0 && /\s/.test(text.charAt(dot - 1))) dot--;
    if (dot < 1 || text[dot - 1] !== "." || text[dot - 2] === ".") return noMembers;
    let end = dot - 1;
    while (end > 0 && /\s/.test(text.charAt(end - 1))) end--;
    let start = end;
    while (start > 0 && /[.A-Za-z0-9_#]/.test(text.charAt(start - 1))) {
      // In 0..p.f the double dot belongs to the range operator.
      if (text[start - 1] === "." && text[start - 2] === ".") break;
      start--;
    }
    const prefix = text.slice(start, end).replaceAll("r#", "");
    const item = this.itemAt(start);
    const use = this.at(end);
    let b = use?.symbol ?? this.scopes.at(prefix, start) ?? this.global(item, prefix);
    if (!b && text[end - 1] === ")") {
      let balance = 1;
      for (let i = end - 2; i >= 0 && end - i < 4096; i--) {
        if (text[i] === ")") balance++;
        if (text[i] === "(" && --balance === 0) {
          b = this.at(i)?.symbol;
          break;
        }
      }
    }
    // A layer's namespace can export ordinary helper functions. Its
    // internal state and service implementations are not members to call.
    if (b?.kind === "layer") return this.namespaceMembers(b.qualifiedName);
    if (b) {
      const isType = nominal(b);
      const owner = isType ? b : this.world.typeOf(b.id);
      const members = owner
        ? this.world.membersOf(owner.id).filter((m) => this.memberVisible(m))
        : [];
      return {
        kind: isType ? "type" : "value",
        members,
        namespaces: [],
        receiver: this.receiver(b),
      };
    }
    if (!prefix || hidden(prefix)) return noMembers;
    if (prefix !== "std" && !prefix.startsWith("std.")) {
      const relative = this.namespaceMembers(join(this.namespace(item), prefix));
      if (relative.kind === "namespace") return relative;
    }
    return this.namespaceMembers(prefix);
  }
}
