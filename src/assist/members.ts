import type { AssistContext } from "../assist.js";
import type { MemberContext, SemanticSymbol } from "../resolve.js";
import { isStandardLibrary } from "../stdlib.js";
import { child, identifier, pathAt, type SyntaxNode, spelling } from "../syntax.js";
import { before, previous, trivia, typeArgumentsStart } from "./cursor.js";

function normalized(type = "") {
  return type
    .trim()
    .replace(/^view\s+/, "")
    .replaceAll(/r#|\s/g, "");
}

function companion(type: string): string[] {
  if (type === "str") return ["std.text"];
  if (type === "[u8]") return ["std.bytes", "std.slice"];
  if (type.startsWith("[")) return ["std.slice"];
  if (type.startsWith("buf<")) return ["std.buf"];
  if (/^(?:bool|[ui](8|16|32|64)|f(16|32|64))$/.test(type)) return [`std.${type}`];
  const simd = /^simd<(\w+),(\d+)>$/.exec(type);
  return simd ? [`std.simd.${simd[1]}x${simd[2]}`] : [];
}

// Compare concrete specializations only when all arguments are simple.
// Nested types need full substitution, which the compiler performs.
function compatible(context: AssistContext, actual: string, declared: string) {
  const list = /<([\w.,]+)>$/;
  const args = list.exec(actual)?.[1]?.split(",");
  const expected = list.exec(declared)?.[1]?.split(",");
  if (!args || !expected) return true;
  return expected.every((type, i) => {
    const arg = args[i];
    if (!arg || arg === type || /^[A-Z]$/.test(type)) return true;
    // An inferred Map.new() retains the return type Map<K,V> until
    // checking. K can still specialize to str. A real nominal K cannot.
    return (
      /^[A-Z]$/.test(arg) && !context.index.resolveTypeAt(context.document.uri, context.offset, arg)
    );
  });
}

function acceptsBuiltin(context: AssistContext, actual: string, fn: SemanticSymbol) {
  const first = normalized(fn.parameters?.[0]?.type);
  if (!first) return false;
  if (actual.startsWith("[")) {
    const slice = actual.replace(/;[^;\]]+\]$/, "]");
    return first === "[T]" || first === slice;
  }
  if (actual.startsWith("buf<"))
    return first.startsWith("buf<") && compatible(context, actual, first);
  return first === actual;
}

function element(context: AssistContext, at: number, type: string) {
  const array = /^\[([\w.]+)(?:;\d+)?\]$/.exec(type);
  if (array) return array[1];
  const vector = /^(std\.Vec|Vec)<([\w.]+)>$/.exec(type);
  if (!vector?.[1]) return;
  const owner = context.index.resolveTypeAt(context.document.uri, at, vector[1]);
  if (owner?.qualifiedName === "std.Vec" && isStandardLibrary(owner.uri)) return vector[2];
}

// Follow simple expression shapes which have no declaration of their own.
// A shared budget also bounds repeated visits through array elements and aliases.
function expressionType(
  context: AssistContext,
  node: SyntaxNode,
  budget = { remaining: 256 },
  depth = 0,
): string | undefined {
  if (depth >= 24 || --budget.remaining < 0) return;
  const {
    syntax,
    index,
    document: {
      uri,
      source: { text },
    },
  } = context;
  const infer = (part?: SyntaxNode) => part && expressionType(context, part, budget, depth + 1);
  switch (node.type) {
    case "string":
    case "raw_string":
    case "block_string":
      return "str";
    case "boolean":
    case "true":
    case "false":
      return "bool";
    case "number":
      return /(?:[ui](?:8|16|32|64)|f(?:16|32|64))$/.exec(text.slice(node.start, node.end))?.[0];
    case "primary":
    case "tuple_expr":
    case "unary_expr":
    case "question_expr": {
      const inner = node.children.filter((n) => n.named && !trivia(n));
      if (inner.length === 1) return infer(inner[0]);
      return;
    }
    case "construct_expr": {
      const name = node.children.find((n) => n.type === "path");
      const owner = name && index.resolveAt(uri, name.end)?.symbol;
      if (owner?.kind === "struct") return owner.qualifiedName;
      return;
    }
    case "list_expr":
    case "repeat_expr": {
      // A list without a target type is a fixed-size array. Require a
      // single confirmed element type, including later elements.
      if (node.children.length > 132) return;
      const items = node.children.filter((n) => n.named && !trivia(n) && n.field !== "count");
      if (!items.length || items.length > 64) return;
      let type: string | undefined;
      for (const item of items) {
        const raw = normalized(infer(item));
        const inferred =
          /^[\w.]+$/.test(raw) && !companion(raw).length
            ? index.resolveTypeAt(uri, item.start, raw)?.qualifiedName
            : raw;
        if (!inferred || (type && type !== inferred)) return;
        type = inferred;
      }
      const count = child(node, "count");
      const length = count ? text.slice(count.start, count.end) : String(items.length);
      if (type && /^\d+$/.test(length)) return `[${type};${length}]`;
      return;
    }
    case "index_expr": {
      if (node.children.some((n) => n.type === ".." || n.type === "spread")) return;
      return element(context, node.start, normalized(infer(child(node, "object"))));
    }
    case "call_expr":
    case "generic_call_expr": {
      const head = child(node, "function");
      if (!head) return;
      const name = previous(syntax, before(syntax, head.end));
      if (!name) return;
      const decl = index.resolveAt(uri, name.start)?.symbol;
      if (
        decl &&
        node.type === "generic_call_expr" &&
        isStandardLibrary(decl.uri) &&
        (decl.qualifiedName === "std.Vec.new" || decl.qualifiedName === "std.Vec.with_capacity")
      ) {
        const args = node.children
          .find((n) => n.type === "type_arguments")
          ?.children.filter((n) => n.named && !trivia(n));
        const arg = args?.[0];
        if (!arg || args?.length !== 1) return;
        const raw = normalized(text.slice(arg.start, arg.end));
        const target = companion(raw).length
          ? raw
          : index.resolveTypeAt(uri, arg.start, raw)?.qualifiedName;
        if (target && /^[\w.]+$/.test(raw)) return `std.Vec<${target}>`;
        return;
      }
      if (decl?.type && decl.type !== "T") {
        const owner = index.typeOf(decl.id);
        if (owner && !decl.type.includes("<")) return owner.qualifiedName;
        if (companion(normalized(decl.type)).length || (decl.uri === uri && owner))
          return decl.type;
        return;
      }
      const receiver = normalized(infer(child(head, "object")));
      if (!receiver) return;
      if (
        decl?.type === "T" &&
        isStandardLibrary(decl.uri) &&
        decl.qualifiedName.startsWith("std.Vec.") &&
        decl.parameters?.[0]?.type.endsWith("Vec<T>")
      )
        return element(context, node.start, receiver);
      const method = identifier(text, name);
      if (method === "clone") return receiver;
      for (const group of companion(receiver)) {
        const target = index
          .inNamespace(group)
          .find(
            (s) =>
              s.kind === "fn" &&
              s.name === method &&
              !s.private &&
              acceptsBuiltin(context, receiver, s),
          );
        if (target) return target.type;
      }
      return;
    }
    case "member_expr":
    case "path":
    case "identifier":
    case "raw_identifier": {
      const symbol = index.resolveAt(uri, node.end)?.symbol;
      if (!symbol || symbol.type || symbol.kind !== "local") return symbol?.type;
      const binding = pathAt(syntax, symbol.selection.start).findLast(
        (n) => n.type === "let_statement" || n.type === "for_expr" || n.type === "comprehension",
      );
      const pattern = binding && child(binding, "pattern");
      if (
        !binding ||
        pattern?.start !== symbol.selection.start ||
        pattern.end !== symbol.selection.end
      )
        return;
      if (binding.type === "let_statement") {
        if (binding.end <= node.start) return infer(child(binding, "value"));
        return;
      }
      const source = child(binding, "iterable") ?? child(binding, "source");
      if (source) return element(context, source.start, normalized(infer(source)));
    }
  }
}

function receiverType(context: AssistContext, dot: SyntaxNode, depth = 0): string | undefined {
  const token = previous(context.syntax, before(context.syntax, dot.start));
  if (!token) return;
  const path = pathAt(context.syntax, token.start);
  const expr = path.find(
    (n) =>
      n.end === token.end &&
      (n.type.endsWith("_expr") || n.type === "primary" || n.type === "path"),
  );
  if (!expr) {
    // In [row. for row in rows] the incomplete dot consumes "for" as a
    // member. Recover only the exact same-line shape with a repeated binder.
    const list = path.findLast((n) => n.type === "list_expr");
    if (list?.children.length === 6 && list.start < token.start) {
      const [, item, binder, keyword, source] = list.children;
      const { text } = context.document.source;
      if (
        item &&
        binder &&
        keyword &&
        source &&
        item.start === token.start &&
        /^\s+for$/.test(text.slice(dot.end, item.end)) &&
        spelling(text, keyword) === "in" &&
        spelling(text, token) === spelling(text, binder) &&
        !/[\r\n]/.test(text.slice(item.start, source.start))
      ) {
        return element(context, source.start, normalized(expressionType(context, source)));
      }
    }
  }
  const known = expressionType(context, expr ?? token);
  if (known || depth >= 4 || !["identifier", "raw_identifier"].includes(token.type)) return known;
  // A primitive operation can return a record whose fields are absent
  // from the nominal index for this local, such as split_once().after.
  const {
    index,
    syntax,
    document: {
      uri,
      source: { text },
    },
  } = context;
  const inner = previous(syntax, before(syntax, token.start));
  if (inner?.type !== ".") return;
  const type = receiverType(context, inner, depth + 1);
  const owner = type && index.resolveTypeAt(uri, inner.start, type);
  if (!owner) return;
  const label = identifier(text, token);
  const fields = index
    .membersOf(owner.id, uri)
    .filter((s) => s.kind === "field" && s.name === label);
  const field = fields[0];
  if (fields.length === 1 && field?.type)
    return index.typeOf(field.id)?.qualifiedName ?? field.type;
}

// Resolve an indexed expression in the collection's declaration environment.
// A function returning Vec<Line> may live in a different package which owns
// its own Line, including when the caller defines a second Line.
function indexedOwner(context: AssistContext, dot: SyntaxNode) {
  const {
    syntax,
    index,
    document: { uri },
  } = context;
  const token = previous(syntax, before(syntax, dot.start));
  if (token?.type !== "]") return;
  const subscript = pathAt(syntax, token.start).at(-2);
  if (
    subscript?.type !== "index_expr" ||
    subscript.children.some((n) => n.type === ".." || n.type === "spread")
  )
    return;
  const object = child(subscript, "object");
  if (!object) return;
  const name = child(object, "function") ?? object;
  const selected = index.resolveAt(uri, name.end)?.symbol;
  if (selected) return index.elementTypeOf(selected.id);
}

/** Keep qualified functions on their type. A dot call on a value additionally
 * requires a compatible first parameter. Fields belong to values alone. */
export function members(context: AssistContext, dot: SyntaxNode): MemberContext {
  const { index, document } = context;
  let result = index.membersAt(document.uri, dot.end);
  if (result.kind === "unknown") {
    // An applied enum path ends in a generic delimiter, e.g. Option<u64>.Some.
    const last = previous(context.syntax, before(context.syntax, dot.start));
    const angle = last && typeArgumentsStart(context, last);
    if (angle !== undefined) {
      const name = previous(context.syntax, before(context.syntax, angle));
      const owner = name && index.resolveAt(document.uri, name.start)?.symbol;
      if (owner && (owner.kind === "enum" || owner.kind === "struct")) {
        result = {
          kind: "type",
          namespaces: [],
          members: index.membersOf(owner.id).filter((m) => !m.private || m.uri === document.uri),
        };
      }
    }
  }
  if (result.kind === "type") {
    return {
      ...result,
      members: result.members.filter((s) => s.kind !== "field" && s.kind !== "let"),
    };
  }
  if (result.kind === "namespace") return result;
  const declared = result.receiver?.type;
  const fallback = !declared || declared === "T" ? receiverType(context, dot) : undefined;
  const type = normalized(fallback ?? declared);
  const direct = result.receiver && index.typeOf(result.receiver.id);
  const owner =
    direct ??
    indexedOwner(context, dot) ??
    (fallback && /^[\w.]+$/.test(type)
      ? index.resolveTypeAt(document.uri, dot.start, type)
      : undefined);
  if (owner) {
    const available = direct ? result.members : index.membersOf(owner.id, document.uri);
    return {
      ...result,
      kind: "value",
      members: available.filter((s) => {
        if (s.kind === "field") return true;
        const first = s.parameters?.[0]?.type;
        if (s.kind !== "fn" || !first) return false;
        return (
          (first === "Self" || index.parameterType(s.id, 0)?.id === owner.id) &&
          compatible(context, type, normalized(first))
        );
      }),
    };
  }
  const groups = companion(type);
  if (!groups.length) return result;
  const methods = new Map<string, SemanticSymbol>();
  // On [u8], an applicable byte-specific operation takes precedence over
  // the generic slice operation of the same name.
  for (const group of groups) {
    for (const symbol of index.inNamespace(group)) {
      if (
        symbol.kind === "fn" &&
        !symbol.private &&
        !methods.has(symbol.name) &&
        acceptsBuiltin(context, type, symbol)
      ) {
        methods.set(symbol.name, symbol);
      }
    }
  }
  return { ...result, kind: "value", members: [...methods.values()] };
}

// Projected values can have no declaration of their own. Use the same
// typed candidates as completion and require a unique exact name.
export function projectedMemberAt(context: AssistContext) {
  const { syntax, offset } = context;
  let word = syntax.tokens[before(syntax, offset + 1)];
  if (word?.type !== "identifier" && word?.type !== "raw_identifier")
    word = syntax.tokens[before(syntax, offset)];
  if (!word || word.end < offset || (word.type !== "identifier" && word.type !== "raw_identifier"))
    return;
  const dot = previous(syntax, before(syntax, word.start));
  if (dot?.type !== ".") return;
  const group = members(context, dot);
  if (group.kind !== "value" || (group.receiver && context.index.typeOf(group.receiver.id))) return;
  const name = identifier(context.document.source.text, word);
  const matches = group.members.filter((s) => s.name === name);
  const symbol = matches[0];
  if (symbol && matches.length === 1) return { start: word.start, end: word.end, symbol };
}
