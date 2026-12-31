import type { Declaration, Parameter, Span, SyntaxNode } from "../syntax.js";
export type SymbolKind = Declaration["kind"] | "local" | "parameter" | "typeParameter";

export interface SemanticFile {
  readonly uri: string;
  readonly packageId: string; // same package id across sibling files, distinct for std
  readonly version: number | null;
  readonly writable: boolean; // false for std, dependencies, etc.
  readonly declarations: readonly Declaration[];
  readonly source?: string;
  readonly root?: SyntaxNode; // absent for stdlib or partially indexed files
  readonly defaultNamespace?: string;
  readonly complete?: boolean; // false if parsing truncated or syntax errors
}
export interface SemanticSymbol extends Span {
  readonly uri: string;
  readonly id: string; // unique in current snapshot, stable across lookup
  readonly name: string; // leaf, normalized, no r#
  readonly qualifiedName: string;
  readonly kind: SymbolKind;
  readonly selection: Span; // declaration leaf incl. r# if written
  readonly private: boolean; // true for priv
  readonly ownerId?: string;
  readonly parameters?: readonly Parameter[];
  readonly signature?: string;
  readonly documentation?: string;
  readonly type?: string; // type of a local, field, or return of a function if known
}
export interface Occurrence extends Span {
  readonly uri: string;
  readonly symbol?: SemanticSymbol;
  readonly declaration: boolean;
  readonly write?: boolean;
  readonly implicitReceiver?: boolean; // v.method(...), not T.method(...)
}
export interface MemberContext {
  readonly kind: "namespace" | "type" | "value" | "unknown";
  readonly members: readonly SemanticSymbol[];
  readonly receiver?: SemanticSymbol;
  readonly namespaces: readonly string[]; // direct child segments
}
export type RenameResult =
  | { ok: false; message: string }
  | {
      ok: true;
      edits: readonly (Span & { uri: string; version: number | null; newText: string })[];
    };

// All records retained by the index are independent of the parse tree.
// One binding per declaration, one path per use. A shorthand has both a
// field path and a separate value use or declaration at the same span.
export interface Word extends Span {
  name: string;
}
export interface Binding extends SemanticSymbol {
  namespace: string;
  declared: string;
  prelude?: boolean;
  // A lexical binding can have several disjoint visibility intervals.
  scopes?: Span[];
  group?: number;
  alternateDeclarations?: Span[];
  generics?: string[];
  bound?: string;
  external?: boolean;
  derivedNames?: boolean;
  pattern?: boolean;
  shorthand?: boolean;
  inferred?: Hint;
  implType?: string;
}
export type Hint =
  | Path
  | { type: string }
  | { callee: Path; argument: number }
  | { callback: Path; position: number }
  | { element: Hint }
  | { variant: Path; source: Hint | undefined; index: number };
export type Role = "value" | "type" | "owner" | "member" | "field" | "variant" | "pattern" | "from";
export interface Path {
  role: Role;
  parts: Word[];
  item: Binding | undefined;
  receiver?: Hint | undefined;
  call?: boolean;
  explicitTypes?: boolean;
  typeArgs?: string[];
  write?: boolean;
  shorthand?: boolean;
  patternShorthand?: boolean;
  interpolation?: boolean;
}
export interface Unit {
  uri: string;
  packageId: string;
  version: number | null;
  complete: boolean;
  writable: boolean;
  source: string;
  globals: Binding[];
  locals: Binding[];
  paths: Path[];
  // Identifiers in syntax that cannot be assigned a unique semantic role.
  opaque: Word[];
  entries: string[];
}
export interface Hit extends Occurrence {
  write?: boolean;
  implicitReceiver?: boolean;
  symbol?: Binding;
  path?: Path;
  ambiguous?: boolean;
  alias?: boolean;
}

export function join(prefix: string, suffix: string) {
  return prefix ? `${prefix}.${suffix}` : suffix;
}

export function parent(name: string) {
  return name.slice(0, Math.max(0, name.lastIndexOf(".")));
}

export function leaf(name: string) {
  return name.slice(name.lastIndexOf(".") + 1);
}

export function span({ start, end }: Span): Span {
  return { start, end };
}

export function local(symbol: SemanticSymbol) {
  return (
    symbol.kind === "let" ||
    symbol.kind === "local" ||
    symbol.kind === "parameter" ||
    symbol.kind === "typeParameter"
  );
}

export function nominal(binding: Pick<SemanticSymbol, "kind">) {
  return ["type", "struct", "enum", "trait", "service"].includes(binding.kind);
}

export function compare(a: Span, b: Span) {
  return a.start - b.start || a.end - b.end;
}
