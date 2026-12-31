import { infer } from "./infer.js";
import type { Result, View, World } from "./link.js";
import {
  type Binding,
  type Hint,
  type Hit,
  local,
  nominal,
  type Path,
  parent,
  span,
} from "./model.js";

const builtin = /^(?:str|bool|[ui](?:8|16|32|64)|f(?:16|32|64))$/;

function selfType(view: View, item: Binding | undefined): Binding | undefined {
  if (item?.implType && !/^\s*(?:view\s+)?(?:r#)?Self\b/.test(item.implType))
    return typeFor(view.world, item, item.implType);
  if (item && nominal(item)) return item;
  if (item?.ownerId) {
    const parent = view.world.ids.get(item.ownerId);
    if (parent && nominal(parent)) return parent;
  }
}

export function typeFor(world: World, b: Binding, spelling: string): Binding | undefined {
  const view = world.view(b.uri);
  if (!view) return;
  const name = spelling
    .trim()
    .replace(/^view\s+/, "")
    .split("<", 1)[0]
    ?.replaceAll("r#", "")
    .replaceAll(/\s/g, "");
  if (!name || name.length > 16384 || !/^[\w.]+$/.test(name)) return;
  const item = local(b) && b.ownerId ? world.ids.get(b.ownerId) : b;
  if (name === "Self") return selfType(view, item);
  if (view.scopes.at(name, b.selection.start, true)) return;
  const result = view.global(item, name);
  return result && nominal(result) ? result : undefined;
}

export function typeFromHint(
  view: View,
  hint: Hint | undefined,
  item: Binding | undefined,
  depth: number,
  fields = false,
): Binding | undefined {
  if (!hint || depth >= 48) return;
  if ("type" in hint) return item && typeFor(view.world, item, hint.type);
  if ("callee" in hint) {
    const callee = view.paths(hint.callee, depth + 1).at(-1);
    if (!callee?.symbol) return;
    return view.world.parameterType(
      callee.symbol.id,
      hint.argument + Number(!!callee.implicitReceiver),
    );
  }
  if (!("parts" in hint)) {
    const info = infer(view, hint, item, depth + 1);
    return info && typeFor(view.world, info.context, info.type);
  }
  const symbol = view.paths(hint, depth + 1).at(-1)?.symbol;
  if (!symbol) return;
  if (symbol.kind === "variant" && fields) return symbol;
  if (symbol.kind === "fn" && hint.call) {
    const info = infer(view, hint, item, depth + 1);
    if (info) return typeFor(view.world, info.context, info.type);
  }
  return view.world.typeOf(symbol.id, depth + 1);
}

function member(
  view: View,
  owner: Binding | undefined,
  name: string,
  role: Path["role"],
  call: boolean,
): Result {
  if (!owner) return;
  const choices = view.world.namedMembers(owner.id, name).filter((m) => {
    if (!view.memberVisible(m)) return false;
    if (role === "variant") return m.kind === "variant";
    if (role === "field") return m.kind === "field";
    if (call) return m.kind === "fn" || m.kind === "variant";
    return true;
  });
  if (role === "member" && !call && choices.length > 1) {
    const fields = choices.filter((b) => b.kind === "field");
    if (fields.length === 1) return fields[0];
  }
  return choices.length > 1 ? null : choices[0];
}

function head(view: View, path: Path, item: Binding | undefined, names: string[], depth: number) {
  const first = names[0] ?? "";
  const at = path.parts[0]?.start ?? 0;
  const role = path.role;
  if (role === "member" || role === "variant" || role === "field") {
    const owner = typeFromHint(view, path.receiver, item, depth + 1, role === "field");
    return { length: 1, result: member(view, owner, first, role, !!path.call) };
  }
  if (role === "from" && item) {
    const parameter = view.file.locals.find(
      (b) => b.ownerId === item.id && b.kind === "parameter" && view.current(b)?.name === first,
    );
    return { length: 1, result: view.current(parameter) };
  }
  if (role === "value" || (role === "type" && names.length === 1)) {
    const binding = view.scopes.at(first, at, role === "type");
    if (binding) return { length: 1, result: binding };
  }
  // In T.op(), a value shadows T. Otherwise the generic parameter
  // selects its bound's operation ahead of a dotted top-level function.
  if (role === "value" && names.length === 2 && path.call && !path.explicitTypes) {
    const generic = view.scopes.at(first, at, true);
    if (generic) return { length: 1, result: generic };
  }
  if (first === "Self") return { length: 1, result: selfType(view, item) };
  if (role === "type" && builtin.test(first)) return { length: 1, result: undefined };
  if (role === "value" && first === "self" && names.length === 1)
    return { length: 1, result: item };
  // In a test pattern a case of the scrutinee's enum wins even if a
  // same-spelled function, constant or unit struct is also in scope.
  if (role === "pattern" && names.length === 1 && /^[A-Z]/.test(first)) {
    const owner = typeFromHint(view, path.receiver, item, depth + 1);
    const variant = member(view, owner, first, "variant", false);
    if (variant !== undefined) return { length: 1, result: variant };
    if (!owner && view.world.hasVariant(first)) return { length: 1, result: null };
  }
  for (let length = names.length; length > 0; length--) {
    const spelling = names.slice(0, length).join(".");
    const result = view.global(item, spelling);
    if (result !== undefined) return { length, result };
  }
  return { length: 1, result: undefined };
}

export function resolvePath(view: View, path: Path, depth: number): Hit[] {
  const swap = view.world.swap;
  const edited = swap?.changed.get(path);
  const names = path.parts.map((p) => (swap && edited?.has(p.start) ? swap.name : p.name));
  const item = view.current(path.item);
  const { length, result } = head(view, path, item, names, depth);
  const hits: Hit[] = path.parts.map((p) => ({
    ...span(p),
    uri: view.file.uri,
    declaration: false,
    path,
  }));
  function mark(index: number, binding: Result, implicit = false) {
    const hit = hits[index];
    if (!hit) return;
    if (binding === null) hit.ambiguous = true;
    if (!binding) return;
    hit.symbol = binding;
    if (binding.name !== names[index]) hit.alias = true;
    if (index === names.length - 1 && path.write) hit.write = true;
    if (implicit && binding.kind === "fn") hit.implicitReceiver = true;
  }
  mark(length - 1, result, path.role === "member");
  if (!result) return hits;

  // A qualified method name can refer to both a companion and its owner.
  // A namespace prefix is never interchangeable with a local use.
  let prefix = result.qualifiedName;
  for (let i = length - 2; i >= 0; i--) {
    prefix = parent(prefix);
    const owner = view.probe(prefix);
    if (owner && (nominal(owner) || owner.kind === "layer") && owner.name === names[i])
      mark(i, owner);
  }
  let prev: Binding | undefined = result;
  for (let i = length; i < names.length && prev; i++) {
    const owner: Binding | undefined = view.world.typeOf(prev.id, depth + 1);
    const call = i === names.length - 1 && !!path.call;
    const next: Result = member(view, owner, names[i] ?? "", "member", call);
    mark(i, next, !nominal(prev) && prev.kind !== "typeParameter");
    prev = next ?? undefined;
  }
  return hits;
}
