import {
  type CompletionItem,
  type CompletionList,
  CompletionItemKind as Kind,
} from "vscode-languageserver-protocol";
import type { AssistContext } from "../assist.js";
import { canUseBareIdentifier, type SemanticSymbol, type SymbolKind } from "../resolve.js";
import { child, identifier, pathAt, type SyntaxNode } from "../syntax.js";
import { before, cursorZone, previous } from "./cursor.js";
import { members } from "./members.js";
import { detail, markup, shorten } from "./render.js";
import { callAt } from "./signature.js";

const kinds: Record<SymbolKind, Kind> = {
  fn: Kind.Function,
  local: Kind.Variable,
  let: Kind.Variable,
  parameter: Kind.Variable,
  typeParameter: Kind.TypeParameter,
  type: Kind.Class,
  struct: Kind.Struct,
  enum: Kind.Enum,
  field: Kind.Field,
  variant: Kind.EnumMember,
  const: Kind.Constant,
  namespace: Kind.Module,
  trait: Kind.Interface,
  service: Kind.Interface,
  layer: Kind.Class,
  bundle: Kind.Module,
  impl: Kind.Reference,
  test: Kind.Event,
  prop: Kind.Event,
  manifest: Kind.Module,
};
const types = new Set<SymbolKind>([
  "typeParameter",
  "type",
  "struct",
  "enum",
  "trait",
  "service",
  "namespace",
]);
const values = new Set<SymbolKind>(["local", "parameter", "const", "let"]);
const builtin = "bool str u8 u16 u32 u64 i8 i16 i32 i64 f16 f32 f64 buf simd";
const items =
  "namespace pub priv fn struct enum type const trait impl service layer bundle test prop linear extern shareable";
const expressions =
  "let if else match is loop while for in break continue return move mut try catch fail provide assert defer errdefer scope fork all race race_ok with_timeout true false";
const attributes = "derive inline align repr overflow target export budget";
const manifest = new Map([
  [
    "Package",
    "name trust version src entry caps test_caps ffi windows batches unloaded deps test_deps grants toolchain",
  ],
  ["Workspace", "members default grants toolchain"],
  ["Batch", "name marks include exclude"],
  ["Dep", "name source caps allow_ffi allow_callbacks"],
  ["Grant", "via source caps allow_ffi allow_callbacks"],
]);

// Replace the entire token, including a suffix beyond the cursor. A partial
// raw identifier can be two error tokens ('r' and '#') during an edit.
function word(text: string, cursor: number) {
  let start = cursor,
    end = cursor;
  while (start > 0 && /[A-Za-z0-9_]/.test(text.charAt(start - 1))) start--;
  if (start >= 2 && text.slice(start - 2, start) === "r#") start -= 2;
  if (text.startsWith("r#", start)) end = Math.max(end, start + 2);
  while (end < text.length && /[A-Za-z0-9_]/.test(text.charAt(end))) end++;
  const raw = text.startsWith("r#", start);
  const prefix = text.slice(start + (raw ? 2 : 0), cursor);
  return { start, end, raw, prefix };
}

function implicitVariants(context: AssistContext, dot: SyntaxNode, path: SyntaxNode[]) {
  const {
    syntax,
    index,
    document: { uri },
  } = context;
  const prev = previous(syntax, before(syntax, dot.start));
  if (!prev) return [];
  let owner: SemanticSymbol | undefined;
  const symbolAt = (start: number) => index.resolveAt(uri, start)?.symbol;
  const bodyIndex = path.findLastIndex((n) => n.type === "block");
  const tail = path[bodyIndex + 1];
  const isTail =
    path[bodyIndex - 1]?.type === "fn_item" &&
    tail?.start === dot.start &&
    !path[bodyIndex]?.children.some((n) => n.start > dot.start && n.type === "statement");
  if (prev.type === "is" || prev.type === "==" || prev.type === "!=") {
    let value = previous(syntax, before(syntax, prev.start));
    if (value?.type === ")") {
      const call = pathAt(syntax, value.start).at(-2);
      const callee = call && child(call, "function");
      if (callee) value = previous(syntax, before(syntax, callee.end));
    }
    const symbol = value && symbolAt(value.start);
    if (symbol) owner = index.typeOf(symbol.id);
  } else if (prev.type === "return" || isTail) {
    const fn = path.findLast((n) => n.type === "fn_item");
    const name = fn?.children.findLast((n) => n.field === "name");
    const symbol = name && symbolAt(name.start);
    if (symbol) owner = index.typeOf(symbol.id);
  } else if (prev.type === "=") {
    const binding = path.findLast((n) => n.type === "let_statement");
    const type = binding && child(binding, "type");
    if (type) {
      const head = type.children.findLast((n) => n.type === "type_segment");
      owner = symbolAt(head?.start ?? type.start);
    }
  } else if (prev.type === "(" || prev.type === ",") {
    const call = callAt(context);
    if (call) owner = index.parameterType(call.symbol.id, call.argument + Number(call.implicit));
  }
  if (!owner && (prev.type === "{" || prev.type === ",")) {
    const match = path.findLast((n) => n.type === "match_expr");
    let value = match && child(match, "value");
    // With an unfinished first arm, a recovery tree can treat the arm
    // block as a trailing closure. Require a real match token immediately
    // before the callee to avoid inferring from an unrelated block.
    if (!value && prev.type === "{") {
      const end = previous(syntax, before(syntax, prev.start));
      const call = end?.type === ")" && pathAt(syntax, end.start).at(-2);
      if (
        call &&
        (call.type === "call_expr" || call.type === "generic_call_expr") &&
        previous(syntax, before(syntax, call.start))?.type === "match"
      )
        value = call;
    }
    const head = value && (child(value, "function") ?? value);
    const name = head && previous(syntax, before(syntax, head.end));
    const symbol = name && symbolAt(name.start);
    if (symbol) owner = index.typeOf(symbol.id);
  }
  if (owner?.kind !== "enum") return [];
  return index
    .membersOf(owner.id)
    .filter((s) => s.kind === "variant" && (!s.private || s.uri === uri));
}

interface Fields {
  names: readonly string[];
  members: readonly SemanticSymbol[];
  used: Set<string>;
}

function fieldsAt(
  context: AssistContext,
  path: SyntaxNode[],
  start: number,
  prev?: SyntaxNode,
): Fields | undefined {
  const {
    index,
    document: {
      uri,
      source: { text },
    },
  } = context;
  if (!prev) return;
  const parent = path.findLast((n) => n.type === "construct_expr" || n.type === "manifest_item");
  const boundary = prev.type === "," || prev.type === "{";
  if (
    parent &&
    parent.start < prev.start &&
    (!boundary || parent.children.includes(prev)) &&
    (boundary || /[\r\n]/.test(text.slice(prev.end, start)))
  ) {
    const used = new Set<string>();
    for (const field of parent.children) {
      const name = field.type === "field_initializer" && child(field, "name");
      if (name && name.start !== start) used.add(identifier(text, name));
    }
    const open = parent.children.find((node) => node.type === "{");
    const name = open && previous(context.syntax, before(context.syntax, open.start));
    if (!name) return;
    if (path.some((n) => n.type === "manifest_item")) {
      const names = manifest.get(identifier(text, name));
      if (names) return { names: names.split(" "), members: [], used };
    }
    const symbol = index.resolveAt(uri, name.start)?.symbol;
    if (symbol?.kind === "struct" || symbol?.kind === "variant") {
      return { names: [], members: index.membersOf(symbol.id), used };
    }
  }
  if (prev.type !== "(" && prev.type !== ",") return;
  const call = callAt(context);
  if (!call) return;
  const type = index.parameterType(call.symbol.id, call.argument + Number(call.implicit));
  if (type?.kind === "struct")
    return { names: [], members: index.membersOf(type.id), used: call.labels };
}

interface Candidate {
  label: string;
  kind: Kind;
  rank: number;
  symbol?: SemanticSymbol;
  suffix?: string;
}

/** Offer only names visible in this snapshot. Dotted completion never falls
 * back to a global search when the receiver cannot be resolved. */
export function completion(context: AssistContext): CompletionList {
  const { offset, index, document, syntax } = context;
  const { text } = document.source;
  const empty = { isIncomplete: false, items: [] };
  const zone = cursorZone(context);
  if (zone === "blocked") return empty;
  const range = word(text, offset);
  const { start, end, raw, prefix } = range;
  let prev = previous(syntax, before(syntax, start));
  // Removing the middle segment of a qualified path can turn its two
  // dots into one range token. Recover only a namespace or type boundary.
  if (
    prev?.type === ".." &&
    prev.start + 1 === offset &&
    /[A-Za-z_]/.test(text.charAt(offset + 1))
  ) {
    const left = index.membersAt(document.uri, offset);
    if (left.kind === "namespace" || left.kind === "type")
      prev = { ...prev, type: ".", end: offset };
  }
  const path = pathAt(syntax, Math.max(0, Math.min(offset - 1, start)));
  const member = prev?.type === ".";
  const type =
    prev?.type === "->" ||
    (prev?.type === ":" &&
      !path.some((n) => n.type === "field_initializer" || n.type === "argument")) ||
    path.some(
      (n) => n.type === "type_path" || n.type === "type_arguments" || n.type === "scalar_type",
    );
  const needs = path.some((n) => n.type === "needs_clause");
  const fails = path.some((n) => n.type === "fails_clause");
  if (!member && /^\d/.test(prefix)) return empty;
  const candidates = new Map<string, Candidate>();
  const folded = prefix.toLowerCase();
  const existing = text.slice(start + (raw ? 2 : 0), end);
  const add = (candidate: Candidate) => {
    const { label } = candidate;
    if (!label.toLowerCase().startsWith(folded)) return;
    if (zone === "name" && !canUseBareIdentifier(label)) return;
    if (!label.startsWith(prefix)) candidate.rank += 10;
    const old = candidates.get(label);
    if (!old || old.rank > candidate.rank) candidates.set(label, candidate);
  };
  let instance = false;
  const suggest = (symbol: SemanticSymbol, rank: number, suffix = "") => {
    if (["test", "prop", "impl", "manifest"].includes(symbol.kind)) return;
    if (needs && symbol.kind !== "service" && symbol.kind !== "namespace") return;
    if (fails && symbol.kind !== "struct" && symbol.kind !== "enum" && symbol.kind !== "namespace")
      return;
    if (type && !types.has(symbol.kind)) return;
    const kind = instance && symbol.kind === "fn" ? Kind.Method : kinds[symbol.kind];
    add({ label: symbol.name, kind, rank, symbol, suffix });
  };
  const keywords = (words: string) => {
    if (!raw) for (const label of words.split(" ")) add({ label, kind: Kind.Keyword, rank: 5 });
  };
  if (prev?.type === ".") {
    const result = members(context, prev);
    instance = result.kind === "value";
    const symbols =
      result.kind === "unknown" ? implicitVariants(context, prev, path) : result.members;
    // Do not attach the documentation of an arbitrary declaration when
    // two visible exports have the same qualified spelling.
    const unique = new Map<string, SemanticSymbol | null>();
    for (const symbol of symbols) unique.set(symbol.name, unique.has(symbol.name) ? null : symbol);
    for (const symbol of unique.values())
      if (symbol) suggest(symbol, types.has(symbol.kind) ? 0 : 1);
    for (const label of result.namespaces) add({ label, kind: Kind.Module, rank: 2 });
  } else if (prev?.type === "@") {
    keywords(attributes);
  } else {
    const inManifest = path.some((n) => n.type === "manifest_item");
    const fields = fieldsAt(context, path, start, prev);
    if (fields) {
      const suffix = /^\s*:/.test(text.slice(end)) ? "" : ": ";
      for (const label of fields.names) {
        if (!fields.used.has(label)) add({ label, kind: Kind.Field, rank: 0, suffix });
      }
      for (const symbol of fields.members) {
        if (
          symbol.kind === "field" &&
          !fields.used.has(symbol.name) &&
          (!symbol.private || symbol.uri === document.uri)
        )
          suggest(symbol, 0, suffix);
      }
    }
    if (!inManifest) {
      for (const symbol of index.visibleAt(document.uri, start)) {
        if (zone === "name" && !values.has(symbol.kind)) continue;
        suggest(symbol, values.has(symbol.kind) ? 1 : 2);
      }
      if (zone === "code") {
        for (const label of index.namespaces()) add({ label, kind: Kind.Module, rank: 4 });
        if (!needs && !fails) {
          const inBlock = path.some((n) => n.type === "block");
          keywords(type ? builtin : inBlock ? expressions : items);
          if (!inBlock && !type && (prev?.type === ")" || path.some((n) => n.type === "fn_item")))
            keywords("needs fails requires ensures");
        }
      }
    }
  }

  // Keep the current word available even in a truncated namespace list.
  const limit = 200;
  if (candidates.size > limit && candidates.has(existing)) {
    for (const item of candidates.values()) if (item.label !== existing) item.rank++;
    const current = candidates.get(existing);
    if (current) current.rank = 0;
  }
  const ordered = [...candidates.values()].sort(
    (a, b) => a.rank - b.rank || (a.label < b.label ? -1 : 1),
  );
  const editRange = document.source.range(range);
  const itemsOut = ordered
    .slice(0, limit)
    .map(({ label, kind, rank, symbol, suffix }): CompletionItem => {
      const requiresEscape = member
        ? label === "mut" || label === "move"
        : !canUseBareIdentifier(label);
      const spelling = kind !== Kind.Keyword && (raw || requiresEscape) ? `r#${label}` : label;
      const item: CompletionItem = {
        label,
        kind,
        sortText: `${String(rank).padStart(2, "0")}${label}`,
        textEdit: { range: editRange, newText: spelling + (suffix ?? "") },
      };
      if (raw) item.filterText = spelling;
      if (symbol) {
        item.detail = shorten(detail(symbol), 512);
        if (symbol.documentation)
          item.documentation = markup(context, shorten(symbol.documentation, 1024));
      }
      return item;
    });
  return { isIncomplete: ordered.length > itemsOut.length, items: itemsOut };
}
