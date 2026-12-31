import { addressable, World } from "./link.js";
import {
  type Binding,
  compare,
  type Hit,
  join,
  local,
  nominal,
  type Path,
  parent,
  type RenameResult,
  type Unit,
} from "./model.js";
import { canUseBareIdentifier, validIdentifier } from "./names.js";

function blocked(message: string): RenameResult {
  return { ok: false, message };
}

function entry(world: World, key: string) {
  for (const unit of world.files.values()) {
    for (const name of unit.entries) {
      if (name === "*" || name === key || key.endsWith(`.${name}`)) return true;
    }
  }
  return false;
}

function companion(world: World, b: Binding) {
  return !!parent(b.qualifiedName) && world.globals.get(parent(b.qualifiedName))?.some(nominal);
}

export function canPrepare(world: World, hit: Hit, complete: boolean) {
  const b = hit.symbol;
  if (!b || hit.ambiguous || hit.alias) return false;
  const unit = world.files.get(b.uri);
  if (!unit?.writable || !unit.complete || b.name === "self" || b.name === "Self") return false;
  if (local(b)) {
    return !unit.locals.some(
      (other) =>
        other.id !== b.id && other.name === b.name && other.group === b.group && b.kind !== "local",
    );
  }
  if (!complete || (!addressable(b) && b.kind !== "field" && b.kind !== "variant")) return false;
  if (b.external || b.name === "main" || conflict(world, b, b.name)) return false;
  let ancestor = b.ownerId && world.ids.get(b.ownerId);
  while (ancestor) {
    if (ancestor.derivedNames) return false;
    ancestor = ancestor.ownerId && world.ids.get(ancestor.ownerId);
  }
  for (const f of world.files.values()) if (!f.complete) return false;
  return true;
}

function conflict(world: World, b: Binding, name: string) {
  const file = world.files.get(b.uri);
  if (!file) return true;
  if (local(b)) {
    if (
      b.kind === "let" &&
      file.globals.some(
        (other) => other.id !== b.id && other.ownerId === b.ownerId && other.name === name,
      )
    )
      return true;
    return file.locals.some(
      (other) =>
        other.id !== b.id &&
        other.name === name &&
        (other.group === b.group ||
          (other.kind === "local" &&
            b.kind === "local" &&
            other.scopes?.some((a) => b.scopes?.some((s) => a.end === s.end)))),
    );
  }
  const destination = join(parent(b.qualifiedName), name);
  // Enum cases and service or trait operations reserve qualified keys.
  // Struct fields and a layer's internal operation names do not.
  const claimsMembers = (owner: Binding) => ["enum", "service", "trait"].includes(owner.kind);
  const keys = new Set<string>();
  if (b.kind !== "field") keys.add(destination);
  if (claimsMembers(b)) {
    for (const m of world.membersOf(b.id))
      if (m.ownerId === b.id) keys.add(join(destination, m.name));
  }
  if (
    keys.size &&
    world.symbols.some(
      (other) => (other.kind === "test" || other.kind === "prop") && keys.has(other.qualifiedName),
    )
  )
    return true;
  if (b.ownerId) {
    return world
      .namedMembers(b.ownerId, name)
      .some((m) => m.id !== b.id && (b.kind !== "field" || m.kind === "field"));
  }
  const owners = world.globals.get(parent(destination));
  if (
    owners?.some(
      (owner) =>
        claimsMembers(owner) &&
        world.namedMembers(owner.id, name).some((m) => m.ownerId === owner.id),
    )
  )
    return true;
  // Explicit and derived impl markers share the ordinary definition table.
  // The compiler joins trait and target slugs with this reserved infix.
  if (name !== b.name && name.includes("_for_")) return true;
  if (
    entry(world, destination) ||
    world.globals
      .get(destination)
      ?.some(
        (other) =>
          other.id !== b.id &&
          ((!other.private && !b.private) ||
            world.files.get(other.uri)?.packageId === file.packageId),
      )
  )
    return true;
  if (nominal(b)) {
    if (world.prefixes.has(destination)) return true;
    // Renaming a type or trait can manufacture a marker matching a
    // previously unrelated explicit definition or quoted test title.
    if (
      name !== b.name &&
      world.symbols.some((other) => other.name.includes("_for_") && other.name.includes(name))
    )
      return true;
    // A new lowercase same-file owner can move a previously absolute item.
    if (
      file.globals.some(
        (other) =>
          other.namespace === b.namespace &&
          parent(other.declared) === join(parent(b.declared), name),
      )
    )
      return true;
  }
  return false;
}

function affected(unit: Unit, b: Binding, name: string) {
  return (
    unit.uri === b.uri ||
    (!local(b) && (unit.source.includes(b.name) || unit.source.includes(name)))
  );
}

function unknownUse(world: World, hit: Hit, b: Binding) {
  if (hit.symbol || !hit.path) return false;
  if (local(b)) return false;
  if (hit.ambiguous || b.kind === "field" || b.kind === "variant" || companion(world, b))
    return true;
  if (hit.path.role === "field" || hit.path.role === "member") return false;
  return hit.start === hit.path.parts[0]?.start || hit.path.role !== "variant";
}

// Recompute the relation at every site, including old names left alone,
// destination spellings, and previous misses. Stable declaration IDs let
// simulation compare identities without applying edits to the live index.
function preserves(before: World, after: World, unit: Unit, b: Binding, name: string) {
  const old = before.view(unit.uri);
  const next = after.view(unit.uri);
  if (!old || !next) return false;
  const owner = b.ownerId && before.ids.get(b.ownerId);
  for (const token of unit.opaque) {
    if (owner && local(b) && (token.start < owner.start || token.end > owner.end)) continue;
    if (token.name === b.name || token.name === name) return false;
  }
  for (const path of unit.paths) {
    if (b.kind === "typeParameter" && path.role === "value" && path.parts.length > 1) {
      const head = path.parts[0];
      if (
        head &&
        (head.name === b.name || head.name === name) &&
        b.scopes?.some((scope) => scope.start <= head.start && head.start < scope.end) &&
        (path.explicitTypes || !path.call || path.parts.length !== 2)
      )
        return false;
    }
    const prior = old.paths(path);
    const following = next.paths(path);
    if (prior.length !== following.length || prior.length !== path.parts.length) return false;
    for (let i = 0; i < prior.length; i++) {
      const a = prior[i];
      const z = following[i];
      if (
        !a ||
        !z ||
        a.symbol?.id !== z.symbol?.id ||
        a.ambiguous !== z.ambiguous ||
        a.implicitReceiver !== z.implicitReceiver ||
        a.alias !== z.alias
      )
        return false;
      const word = path.parts[i]?.name;
      if ((word === b.name || word === name) && unknownUse(before, a, b)) return false;
    }
  }
  return true;
}

export function planRename(
  world: World,
  hit: Hit | undefined,
  complete: boolean,
  newName: string,
): RenameResult {
  if (!hit?.symbol || !canPrepare(world, hit, complete)) {
    return blocked(
      "Rename requires a writable, unambiguous declaration and complete source coverage.",
    );
  }
  const b = hit.symbol;
  const name = newName.replace(/^r#/, "");
  if (
    !validIdentifier(name) ||
    (!newName.startsWith("r#") && !canUseBareIdentifier(name)) ||
    ["_", "self", "Self"].includes(name)
  ) {
    return blocked("Use a Blood identifier of 1 to 128 ASCII characters. Use r# for a keyword.");
  }
  if (name === b.name) return { ok: true, edits: [] };
  if (
    ((b.pattern || b.shorthand) && /^[A-Z]/.test(name)) ||
    (!local(b) &&
      ([
        "main",
        "clone",
        "copy",
        "dbg",
        "std",
        "String",
        "Substring",
        "simd",
        "dyn",
        "buf",
      ].includes(name) ||
        /^(?:str|bool|[uif](?:8|16|32|64))$/.test(name) ||
        (/^[A-Z]/.test(name) !== /^[A-Z]/.test(b.name) &&
          (nominal(b) || b.kind === "const" || b.kind === "variant"))))
  ) {
    return blocked("This spelling can change the role of a pattern, type, or built-in.");
  }
  if (conflict(world, b, name))
    return blocked("The destination conflicts with another declaration or package entry.");
  const changed = new Map<Path, Set<number>>();
  const edits: Extract<RenameResult, { ok: true }>["edits"][number][] = [];
  const uses = world.references(b.id, true);
  if (!uses.some((u) => u.declaration)) return blocked("Declaration unavailable.");
  for (const use of uses) {
    if (use.alias) continue;
    const file = world.files.get(use.uri);
    if (!file?.writable) return blocked("A reference is read-only.");
    const raw = file.source.slice(use.start, use.end);
    if (raw.replace(/^r#/, "") !== b.name)
      return blocked("The source no longer matches the index.");
    let newText = newName;
    const path = use.path;
    if (path) {
      const starts = changed.get(path) ?? new Set<number>();
      starts.add(use.start);
      changed.set(path, starts);
      if (path.interpolation && newName.startsWith("r#")) newText = `{${newName}}`;
      if (path.patternShorthand && /^[A-Z]/.test(b.name)) {
        return blocked("Expanding this shorthand would turn a binding into a variant test.");
      }
      if (path.shorthand)
        newText = path.role === "field" ? `${newName}: ${raw}` : `${raw}: ${newName}`;
      if (file.source[use.end] === '"' && ["r", "c", "b"].includes(newName)) {
        return blocked("This spelling could turn a tagged string into a literal.");
      }
    } else if (b.shorthand) {
      newText = `${raw}: ${newName}`;
    }
    const last = edits.at(-1);
    if (last && last.uri === use.uri && (compare(last, use) >= 0 || last.end > use.start)) {
      return blocked("Two edits would overlap.");
    }
    edits.push({ uri: use.uri, version: file.version, start: use.start, end: use.end, newText });
  }
  const after = new World(world.files, { original: world, target: b, name, changed });
  for (const unit of world.files.values()) {
    if (affected(unit, b, name) && !preserves(world, after, unit, b, name)) {
      return blocked(
        "This rename would capture a name or affect a reference that cannot be verified.",
      );
    }
  }
  return { ok: true, edits };
}
