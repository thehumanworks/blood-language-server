// Recover simple explicit type evidence without constructing compiler types.
// A spelling carries its declaration environment. A projected argument
// must be looked up where it was written, even across file boundaries.
import type { View } from "./link.js";
import type { Binding, Hint, Path } from "./model.js";

interface Evidence {
  type: string;
  context: Binding;
}
const limit = 24;

function clean(type: string) {
  return type
    .trim()
    .replace(/^view\s+/, "")
    .replaceAll(/\s|r#/g, "");
}

// Split only at the outermost commas. Fail closed on malformed source.
function argumentsOf(type: string) {
  const open = type.indexOf("<");
  if (open < 1 || !type.endsWith(">") || type.length > 4096) return [];
  const args: string[] = [];
  let start = open + 1;
  let depth = 0;
  for (let i = start; i < type.length - 1; i++) {
    const c = type.charAt(i);
    if ("<([".includes(c)) depth++;
    if (">)]".includes(c)) depth--;
    if (depth < 0 || depth > limit) return [];
    if (!depth && c === ",") {
      args.push(type.slice(start, i));
      start = i + 1;
    }
  }
  if (depth) return [];
  args.push(type.slice(start, -1));
  return args;
}

function parameters(b: Binding) {
  if (b.generics) return b.generics;
  // The bundled interface inventory has signatures but no expression tree.
  const header = b.signature?.match(/^[^(<]*<([^<>]{1,1024})>/)?.[1];
  return header?.split(",").map((s) => s.split(":", 1)[0]?.trim()) ?? [];
}

function bindingType(view: View, b: Binding, depth: number): Evidence | undefined {
  if (b.type) return { context: b, type: clean(b.type) };
  return b.inferred ? infer(view, b.inferred, b, depth + 1) : undefined;
}

function callType(view: View, path: Path, b: Binding, depth: number): Evidence | undefined {
  if (!b.type || !path.call) return;
  const result = clean(b.type);
  const vars = parameters(b);
  if (path.item && path.typeArgs?.length && vars.length === path.typeArgs.length) {
    // Only project a single generic or a directly applied nominal. Never
    // resolve a callee's unqualified return type in a caller's namespace.
    const arg = path.typeArgs[vars.indexOf(result)];
    if (arg) return { type: clean(arg), context: path.item };
    const args = argumentsOf(result);
    const base = view.world.typeOf(b.id);
    if (base && args.length && args.every((a) => vars.includes(a))) {
      const actual = args.map((a) => path.typeArgs?.[vars.indexOf(a)]);
      return { type: clean(`${base.qualifiedName}<${actual.join(",")}>`), context: path.item };
    }
  }
  if (!vars.includes(result)) return { type: result, context: b };
  return receiverArgument(view, path, b, result, depth);
}

// Match a bare type parameter of the result or trailing closure against
// the receiver's written type arguments. E.g. Vec<T>.sort_by(|T,T|...).
function receiverArgument(
  view: View,
  path: Path,
  b: Binding,
  result: string,
  depth: number,
): Evidence | undefined {
  const formal = b.parameters?.[0]?.type;
  const hits = view.paths(path, depth + 1);
  if (!formal || !hits.at(-1)?.implicitReceiver) return;
  const receiver = hits.at(-2)?.symbol;
  const source = receiver
    ? bindingType(view, receiver, depth + 1)
    : path.receiver && infer(view, path.receiver, path.item, depth + 1);
  if (!source) return;
  const position = argumentsOf(clean(formal)).indexOf(result);
  const type = argumentsOf(source.type)[position];
  if (type) return { type, context: source.context };
}

function elementType(view: View, source: Evidence | undefined): Evidence | undefined {
  if (!source) return;
  const square = /^\[([^;]+?)(?:;\d+)?\]$/.exec(source.type)?.[1];
  if (square) return { type: square, context: source.context };
  if (!/^(?:std\.)?Vec</.test(source.type)) return;
  const spelling = source.type.split("<", 1)[0];
  const nominal = spelling && view.world.view(source.context.uri)?.global(source.context, spelling);
  if (nominal === null || (nominal && nominal.qualifiedName !== "std.Vec")) return;
  const type = argumentsOf(source.type)[0];
  if (type) return { type, context: source.context };
  return;
}

export function elementOf(view: View, b: Binding) {
  return elementType(view, bindingType(view, b, 0));
}

export function infer(
  view: View,
  hint: Hint,
  item: Binding | undefined,
  depth = 0,
): Evidence | undefined {
  if (depth >= limit) return;
  if ("type" in hint) return item && { context: item, type: clean(hint.type) };
  if ("callee" in hint) {
    const hit = view.paths(hint.callee, depth + 1).at(-1);
    const type = hit?.symbol?.parameters?.[hint.argument + Number(!!hit.implicitReceiver)]?.type;
    if (type && hit?.symbol) return { context: hit.symbol, type: clean(type) };
    return;
  }
  if ("callback" in hint) {
    const fn = view.paths(hint.callback, depth + 1).at(-1)?.symbol;
    const last = fn?.parameters?.at(-1)?.type;
    if (!fn || !last) return;
    const header = /^\s*\|([\w.,#\s]{1,1024})\|/.exec(last)?.[1];
    const arg = header
      ?.split(",")
      [hint.position]?.trim()
      .replace(/^(?:move|mut|view)\s+/, "");
    if (!arg || !/^[\w.#]+$/.test(arg)) return;
    const name = clean(arg);
    if (parameters(fn).includes(name))
      return receiverArgument(view, hint.callback, fn, name, depth);
    return { type: name, context: fn };
  }
  if ("element" in hint) {
    return elementType(view, infer(view, hint.element, item, depth + 1));
  }
  if ("variant" in hint) {
    const variant = view.paths(hint.variant, depth + 1).at(-1)?.symbol;
    if (variant?.kind !== "variant" || !variant.ownerId) return;
    const owner = view.world.ids.get(variant.ownerId);
    const fields = view.world.membersOf(variant.id);
    const slot =
      variant.parameters?.[hint.index] ??
      (hint.index === 0 && fields.length === 1 ? fields[0] : undefined);
    if (!owner || !slot?.type) return;
    const type = clean(slot.type);
    const position = parameters(owner).indexOf(type);
    if (position < 0) return { type, context: variant };
    const source = hint.source && infer(view, hint.source, item, depth + 1);
    const arg = source && argumentsOf(source.type)[position];
    if (arg) return { type: arg, context: source.context };
    return;
  }
  const b = view.paths(hint, depth + 1).at(-1)?.symbol;
  if (!b) return;
  if (b.kind === "fn") return callType(view, hint, b, depth + 1);
  return bindingType(view, b, depth + 1);
}
