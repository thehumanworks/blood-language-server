import type { Range, SemanticTokens, SemanticTokensLegend } from "vscode-languageserver-protocol";
import type { Occurrence, SemanticIndex, SymbolKind } from "./resolve.js";
import { isStandardLibrary } from "./stdlib.js";
import type { Syntax, SyntaxNode } from "./syntax.js";
import type { Overlay, Text } from "./text.js";

export const semanticLegend: SemanticTokensLegend = {
  tokenTypes: [
    "namespace",
    "type",
    "struct",
    "interface",
    "enum",
    "enumMember",
    "typeParameter",
    "parameter",
    "variable",
    "property",
    "function",
    "method",
    "macro",
    "keyword",
    "comment",
    "string",
    "number",
    "operator",
    "decorator",
  ],
  tokenModifiers: ["declaration", "readonly", "modification", "documentation", "defaultLibrary"],
};

const roles: Record<SymbolKind, string> = {
  namespace: "namespace",
  manifest: "struct",
  struct: "struct",
  enum: "enum",
  type: "type",
  trait: "interface",
  service: "interface",
  impl: "type",
  layer: "type",
  bundle: "type",
  field: "property",
  variant: "enumMember",
  fn: "function",
  test: "function",
  prop: "function",
  const: "variable",
  let: "variable",
  local: "variable",
  parameter: "parameter",
  typeParameter: "typeParameter",
};

const fallbacks = new Map([
  ["struct", "type"],
  ["enum", "type"],
  ["interface", "type"],
  ["typeParameter", "type"],
  ["parameter", "variable"],
  ["property", "variable"],
  ["enumMember", "property"],
  ["method", "function"],
  ["decorator", "macro"],
]);

/** Emit wire positions in one pass over disjoint, source-ordered spans. */
class Encoder {
  readonly data: number[] = [];
  private readonly types = new Map<string, number>();
  private readonly flags = new Map<string, number>();
  private lastLine = 0;
  private lastColumn = 0;
  private offset: number;
  private readonly limit: number;

  constructor(
    private readonly source: Text,
    range: Range | undefined,
    legend: SemanticTokensLegend,
  ) {
    const span = range && source.span(range);
    this.offset = span?.start ?? 0;
    this.limit = Math.min(span?.end ?? source.text.length, source.text.length);
    for (const [i, name] of legend.tokenTypes.entries()) if (i < 65536) this.types.set(name, i);
    for (const [i, name] of legend.tokenModifiers.entries())
      if (i < 31) this.flags.set(name, 1 << i);
    for (const [name, fallback] of fallbacks) {
      const value = this.types.get(fallback);
      if (value !== undefined && !this.types.has(name)) this.types.set(name, value);
    }
  }

  intersects(node: SyntaxNode): boolean {
    return node.start < this.limit && node.end > this.offset;
  }

  flag(name: string): number {
    return this.flags.get(name) ?? 0;
  }

  send(from: number, to: number, role: string, modifiers = 0) {
    const type = this.types.get(role);
    if (type === undefined) return;
    let start = Math.max(from, this.offset);
    const end = Math.min(to, this.limit);
    if (start >= end) return;
    this.offset = end;
    const first = this.source.positionAt(start);
    let line = first.line;
    let column = first.character;
    while (start < end) {
      const stop = Math.min(this.source.lineEnd(line), end);
      if (stop > start) {
        const length = this.source.positionAt(stop).character - column;
        if (length > 0) {
          const delta = line - this.lastLine;
          this.data.push(delta, delta ? column : column - this.lastColumn, length, type, modifiers);
          this.lastLine = line;
          this.lastColumn = column;
        }
      }
      if (stop >= end || line + 1 >= this.source.lineCount) break;
      start = this.source.lineStart(++line);
      column = 0;
    }
  }
}

/** Use the surrounding grammar when a path or declaration cannot be linked. */
function syntaxRole(node: SyntaxNode, stack: SyntaxNode[]): string {
  const parent = stack.at(-1);
  const outer = stack.at(-2);
  switch (parent?.type) {
    case "namespace_item":
      return "namespace";
    case "fn_item":
      return "function";
    case "enum_item":
      return "enum";
    case "struct_item":
      return "struct";
    case "trait_item":
    case "service_item":
      return "interface";
    case "layer_item":
    case "type_item":
    case "bundle_item":
      return "type";
    case "type_segment":
      return outer && parent.end < outer.end ? "namespace" : "type";
    case "type_parameter":
      return "typeParameter";
    case "parameter":
    case "closure_type_parameter":
    case "closure_parameter":
    case "block_params":
      return "parameter";
    case "variant":
    case "implicit_variant":
      return "enumMember";
    case "attribute":
      return "decorator";
    case "dollar_hole":
      return "macro";
    case "argument":
    case "attribute_argument":
    case "field":
    case "field_initializer":
      return "property";
    case "member_expr":
    case "applied_member_expr":
      return parent.field === "function" ? "method" : "property";
    case "path_segment": {
      if (outer && parent.end < outer.end) return "namespace";
      if (outer?.field === "tag") return "function";
      if (stack.at(-3)?.type === "construct_expr") return "type";
      if (outer?.field === "function" || stack.at(-3)?.field === "function") return "function";
      if (outer && outer.start < node.start) return "property";
      break;
    }
  }
  return "variable";
}

const operators = new Set(
  (
    "+ - * / % & | ^ ! ~ .. ..= ... -> => == != <= >= << >> && || ?? " +
    "+= -= *= /= %= &= |= ^= <<= >>= = < > ? $ ${"
  ).split(" "),
);

/** Color each leaf once. Resolution may refine an identifier but cannot recolor literal text. */
export function semanticTokens(
  document: Overlay,
  syntax: Syntax,
  index: SemanticIndex,
  range?: Range,
  legend: SemanticTokensLegend = semanticLegend,
): SemanticTokens {
  const { source, uri } = document;
  const out = new Encoder(source, range, legend);
  const hits = index.occurrences(uri);
  let cursor = 0;
  const stack: SyntaxNode[] = [];

  function name(node: SyntaxNode, start = node.start) {
    while (cursor < hits.length && (hits[cursor]?.start ?? Infinity) < start) cursor++;
    let hit: Occurrence | undefined;
    for (let i = cursor; hits[i]?.start === start; ++i) {
      const next = hits[i];
      if (!next?.symbol || next.end !== node.end) continue;
      if (!hit || next.declaration || next.symbol.kind !== "field") hit = next;
    }
    const symbol = hit?.symbol;
    let role = symbol ? roles[symbol.kind] : syntaxRole(node, stack);
    let flags = 0;
    if (hit?.declaration) flags |= out.flag("declaration");
    if (hit?.write) flags |= out.flag("modification");
    if (symbol?.kind === "const" || symbol?.kind === "variant") flags |= out.flag("readonly");
    if (symbol && isStandardLibrary(symbol.uri)) flags |= out.flag("defaultLibrary");
    if (role === "function") {
      // Blood companion functions are free declarations on a qualified type path.
      const previous = hits[cursor - 1];
      const owner = previous?.symbol;
      if (
        symbol?.ownerId ||
        hit?.implicitReceiver ||
        (symbol &&
          previous &&
          owner &&
          ["struct", "type", "enum", "service", "trait"].includes(owner.kind) &&
          symbol.qualifiedName === `${owner.qualifiedName}.${symbol.name}` &&
          /^\s*\.\s*$/.test(source.text.slice(previous.end, start)))
      )
        role = "method";
    }
    if (!symbol && stack.at(-1)?.type === "type_segment") {
      const word = source.text.slice(start, node.end);
      if (word === "buf" || word === "simd") flags |= out.flag("defaultLibrary");
    }
    out.send(start, node.end, role, flags);
  }

  function leaf(node: SyntaxNode) {
    const { type, start, end } = node;
    const parent = stack.at(-1)?.type;
    switch (type) {
      case "self":
        // The keyword can resolve to a type in a refinement such as `where self >= 1`.
        return out.send(start, end, "keyword");
      case "interpolation_name":
        out.send(start, start + 1, "operator");
        return name(node, start + 1);
      case "doc_comment":
        return out.send(start, end, "comment", out.flag("documentation"));
      case "shebang":
      case "line_comment":
        return out.send(start, end, "comment");
      case "number":
      case "tuple_index":
        return out.send(start, end, "number");
      case "char":
      case "raw_string":
      case "unterminated_raw_string":
        return out.send(start, end, "string");
      case "pin":
      case "@":
        return out.send(start, end, "decorator");
      case "Package":
      case "Workspace":
        return out.send(start, end, "struct");
    }
    if (parent === "scalar_type" || parent === "self_type" || type === "self_type") {
      return out.send(start, end, "type", out.flag("defaultLibrary"));
    }
    if (operators.has(type) || (type === "}" && parent === "interpolation_expression")) {
      return out.send(start, end, "operator");
    }
    if (!node.named && /^[a-z_]+$/.test(type)) out.send(start, end, "keyword");
  }

  function visit(node: SyntaxNode) {
    if (node.missing || node.start >= node.end || !out.intersects(node)) return;
    // An identifier can wrap a scalar keyword in a path such as std.u64.MAX.
    if (node.type === "identifier" || node.type === "raw_identifier") return name(node);
    if (node.type === "bytes_string" || node.type === "c_string") {
      return out.send(node.start, node.end, "string");
    }
    if (node.type === "string" || node.type === "block_string") {
      let from = node.start;
      for (const hole of node.children) {
        if (hole.type !== "interpolation_expression" && hole.type !== "interpolation_name")
          continue;
        out.send(from, hole.start, "string");
        visit(hole);
        from = hole.end;
      }
      return out.send(from, node.end, "string");
    }
    if (!node.children.length) return leaf(node);
    stack.push(node);
    for (const child of node.children) visit(child);
    stack.pop();
  }
  visit(syntax.root);
  return { data: out.data };
}
