import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Language, Parser } from "web-tree-sitter";
import type { Span } from "./text.js";

export type { Span } from "./text.js";

/** All ranges are half-open JavaScript string offsets in the original document. */
export interface SyntaxNode extends Span {
  type: string; // tree-sitter-blood node type, including anonymous tokens
  named: boolean;
  field?: string; // e.g. 'name', 'parameters', 'body'
  children: SyntaxNode[]; // all children, anonymous and named
  error?: boolean; // ERROR node
  missing?: boolean; // inserted token
}
export type DeclarationKind =
  | "namespace"
  | "manifest"
  | "fn"
  | "const"
  | "struct"
  | "enum"
  | "variant"
  | "field"
  | "type"
  | "trait"
  | "impl"
  | "layer"
  | "service"
  | "bundle"
  | "let"
  | "test"
  | "prop";
export interface Parameter extends Span {
  name: string; // r# removed
  selection: Span;
  type: string;
  label: string; // exact source, whole parameter
  optional: boolean; // default value
}
export interface Declaration extends Span {
  kind: DeclarationKind;
  name: string; // declared dotted name, r# removed from each segment
  selection: Span; // terminal identifier including r# if present
  namespace: string; // current namespace, or '' at file root
  private: boolean; // explicit priv
  prelude?: boolean; // @prelude
  documentation?: string;
  signature: string; // exact declaration head, omits leading attributes, body and semicolon
  type?: string; // return / const / field / let type or alias RHS
  parameters?: Parameter[];
  children: Declaration[];
}
export interface SyntaxIssue extends Span {
  code: "syntax.error" | "syntax.missing" | "syntax.limit" | "syntax.doc";
  message: string;
}
export interface SyntaxFold extends Span {
  kind?: "comment";
}
export interface Syntax {
  root: SyntaxNode;
  declarations: Declaration[];
  diagnostics: SyntaxIssue[];
  folds: SyntaxFold[]; // span of opening through closing tokens, end exclusive
  tokens: SyntaxNode[]; // leaf nodes incl comments, excludes missing and whitespace
  complete: boolean; // false if error or aborted
}
export interface ParseOptions {
  maxNodes?: number;
  maxDepth?: number;
  timeoutMs?: number;
  cancelled?: () => boolean;
}

let language: Language | undefined;
let loading: Promise<void> | undefined;

/** Call once per thread. Concurrent clients share the same initialization. */
export function initializeSyntax(): Promise<void> {
  loading ??= loadLanguage();
  return loading;
}

async function loadLanguage(): Promise<void> {
  let dir = import.meta.dirname;
  while (!existsSync(join(dir, "package.json")) && dirname(dir) !== dir) dir = dirname(dir);
  await Parser.init();
  language = await Language.load(await readFile(join(dir, "vendor/tree-sitter-blood/blood.wasm")));
}

function span({ start, end }: Span): Span {
  return { start, end };
}

export function spelling(text: string, node: Span): string {
  return text.slice(node.start, node.end);
}

export function identifier(text: string, node: Span): string {
  return spelling(text, node).replace(/^r#/, "");
}

export function child(node: SyntaxNode, field: string): SyntaxNode | undefined {
  return node.children.find((n) => n.field === field);
}

/** Return containing nodes from the document down. Skip zero-width recovery tokens. */
export function pathAt(syntax: Syntax, offset: number): SyntaxNode[] {
  let node = syntax.root;
  const path = [node];
  while (node.children.length) {
    let lo = 0;
    let hi = node.children.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = node.children[mid];
      if (candidate && candidate.end <= offset) lo = mid + 1;
      else hi = mid;
    }
    const next = node.children[lo];
    if (!next || next.start > offset) break;
    path.push(next);
    node = next;
  }
  return path;
}

/** Collapse grammar wrappers that share a range, then return innermost first. */
export function selectionSpans(syntax: Syntax, offset: number): Span[] {
  const result: Span[] = [];
  for (const node of pathAt(syntax, offset).reverse()) {
    const previous = result.at(-1);
    if (previous?.start !== node.start || previous.end !== node.end) result.push(span(node));
  }
  return result;
}

const maxIssues = 100;
const maxLength = 2 * 1024 * 1024;

function empty(length: number): Syntax {
  return {
    root: { type: "source_file", start: 0, end: length, named: true, children: [] },
    declarations: [],
    diagnostics: [],
    tokens: [],
    folds: [],
    complete: true,
  };
}

class Limit extends Error {}

function issue(result: Syntax, node: Span, code: SyntaxIssue["code"], message: string) {
  result.complete = false;
  if (result.diagnostics.length < maxIssues) {
    result.diagnostics.push({ ...span(node), code, message });
  }
}

// web-tree-sitter shares callbacks per thread. Never enter another parse from a
// cancellation callback, and always discard the state of interrupted parses.
let parsing = false;
export function parseSyntax(text: string, options: ParseOptions = {}): Syntax {
  if (!language) throw Error("Call initializeSyntax() before parseSyntax()");
  if (parsing) throw Error("A parse is already running");
  for (const value of [options.maxNodes, options.maxDepth, options.timeoutMs]) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0))
      throw RangeError("Invalid syntax analysis budget");
  }
  const deadline = performance.now() + (options.timeoutMs ?? 5000);
  const stop = () => performance.now() >= deadline || Boolean(options.cancelled?.());
  parsing = true;
  try {
    if (text.length > maxLength) throw new Limit("Source exceeds the syntax analysis size limit");
    if (stop()) throw new Limit("Syntax analysis cancelled or timed out");
    const input = text.replace(/\r(?!\n)/g, "\n");
    const parser = new Parser().setLanguage(language);
    try {
      let result = readTree(parser, input, text, options, stop);
      if (!result.complete) {
        const suffix = repairSuffix(result.tokens);
        if (suffix) {
          const repaired = readTree(parser, input + suffix, text, options, stop);
          // A missing closer before trailing whitespace leaves an editor at
          // EOF outside the lexical scope, even when there are no ERROR nodes.
          const trailing = result.diagnostics.some(
            (d) =>
              d.code === "syntax.missing" &&
              d.end < input.length &&
              /^\s*$/.test(input.slice(d.end)),
          );
          if (
            errorWeight(repaired) < errorWeight(result) ||
            (trailing && errorWeight(repaired) === errorWeight(result))
          )
            result = repaired;
        }
      }
      indexDeclarations(result, text);
      result.folds = folds(result.tokens, text);
      if (stop()) throw new Limit("Syntax analysis cancelled or timed out");
      result.diagnostics.sort((a, b) => a.start - b.start || a.end - b.end);
      return result;
    } finally {
      parser.delete();
    }
  } catch (error) {
    if (!(error instanceof Limit)) throw error;
    const result = empty(text.length);
    issue(result, { start: 0, end: 0 }, "syntax.limit", error.message);
    return result;
  } finally {
    parsing = false;
  }
}

function syntaxError(text: string, node: Span): string {
  if (node.end - node.start > 48) return "Unexpected or incomplete Blood syntax";
  const fragment = spelling(text, node).trim();
  if (fragment === ".") return "Expected a member or variant name after the dot";
  if (fragment && !/[\r\n]/.test(fragment))
    return `Unexpected or incomplete syntax near ${JSON.stringify(fragment)}`;
  return "Unexpected or incomplete Blood syntax";
}

function errorWeight(result: Syntax): number {
  return result.diagnostics.reduce(
    (sum, d) => sum + (d.code === "syntax.error" ? 1 + d.end - d.start : 0),
    0,
  );
}

// The stock error tree can put the body of an unfinished call outside its
// function. Try closing a short suffix once. Do not balance angle operators.
const closer = new Map([
  ["(", ")"],
  ["{", "}"],
  ["[", "]"],
  ["${", "}"],
]);
function repairSuffix(tokens: SyntaxNode[]): string {
  const stack: string[] = [];
  for (const { type } of tokens) {
    const close = closer.get(type);
    if (close) stack.push(close);
    else if (type === ")" || type === "]" || type === "}") {
      if (stack.pop() !== type) return "";
    }
  }
  return stack.length && stack.length <= 32 ? `\n${stack.reverse().join("")}` : "";
}

/** Copy the CST and free every Wasm handle before returning to the caller. */
function readTree(
  parser: Parser,
  input: string,
  text: string,
  options: ParseOptions,
  stop: () => boolean,
): Syntax {
  const length = text.length;
  const tree = parser.parse(input, null, { progressCallback: stop });
  if (!tree) throw new Limit("Syntax analysis cancelled or timed out");
  const cursor = tree.walk();
  const result = empty(length);
  const stack: SyntaxNode[] = [];
  const maxNodes = options.maxNodes ?? 550_000;
  const maxDepth = Math.min(512, options.maxDepth ?? 256);
  let count = 0;
  try {
    for (;;) {
      if (++count > maxNodes || stack.length > maxDepth)
        throw new Limit("Source exceeds the syntax tree size or nesting limit");
      if ((count & 1023) === 0 && stop()) throw new Limit("Syntax analysis cancelled or timed out");
      const type = cursor.nodeType;
      const start = Math.min(cursor.startIndex, length);
      const end = Math.min(cursor.endIndex, length);
      const parent = stack.at(-1);
      const node: SyntaxNode = { type, start, end, named: cursor.nodeIsNamed, children: [] };
      const field = cursor.currentFieldName;
      if (field) node.field = field;
      if (parent) parent.children.push(node);
      else {
        node.start = 0;
        node.end = length;
        result.root = node;
      }
      if (type === "block_string" && !/^[ \t]*[\r\n]/.test(input.slice(start + 3, end))) {
        issue(
          result,
          { start, end: Math.min(start + 3, end) },
          "syntax.error",
          "Start the block string on the next line",
        );
      }
      // A hidden recovery token may leave an invalid numeric word under a
      // regular expression node rather than ERROR. Its spelling is still invalid.
      if (type === "invalid_number" && !parent?.error) {
        issue(result, node, "syntax.error", "Malformed numeric literal");
      }
      if (type === "ERROR") {
        node.error = true;
        if (!parent?.error) issue(result, node, "syntax.error", syntaxError(text, node));
      }
      if (cursor.nodeIsMissing || (input.length > length && start === length && parent)) {
        node.missing = true;
        issue(result, node, "syntax.missing", `Expected ${type.replaceAll("_", " ")}`);
      }
      if (cursor.gotoFirstChild()) {
        stack.push(node);
        continue;
      }
      if (!node.missing && node.end > node.start && type !== "source_file")
        result.tokens.push(node);
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) {
          if (input.length > length && result.complete)
            issue(result, { start: length, end: length }, "syntax.missing", "Unclosed delimiter");
          return result;
        }
        stack.pop();
      }
    }
  } finally {
    cursor.delete();
    tree.delete();
  }
}

function isComment(n: SyntaxNode): boolean {
  return n.type === "line_comment" || n.type === "doc_comment";
}

// Track line breaks once, even in long lines with deeply nested delimiters.
// Emit only closed pairs and uninterrupted runs of whole-line comments.
function folds(tokens: SyntaxNode[], text: string): SyntaxFold[] {
  const found: SyntaxFold[] = [];
  const stack: { token: SyntaxNode; line: number }[] = [];
  let line = 0;
  let lineStart = 0;
  let cursor = 0;
  let comment: { line: number; span: SyntaxFold } | undefined;
  for (const token of tokens) {
    while (cursor < token.start) {
      const c = text[cursor++];
      if (c === "\r" || c === "\n") {
        if (c === "\r" && text[cursor] === "\n") cursor++;
        line++;
        lineStart = cursor;
      }
    }
    if (isComment(token) && /^[ \t\uFEFF]*$/.test(text.slice(lineStart, token.start))) {
      if (comment && line === comment.line + 1) {
        if (comment.span.kind === undefined) {
          comment.span.kind = "comment";
          found.push(comment.span);
        }
        comment.span.end = token.end;
        comment.line = line;
      } else comment = { line, span: span(token) };
    }
    if (closer.has(token.type)) stack.push({ token, line });
    else if (token.type === "}" || token.type === "]" || token.type === ")") {
      const open = stack.pop();
      if (open && closer.get(open.token.type) === token.type && line > open.line)
        found.push({ start: open.token.start, end: token.end });
    }
  }
  return found.sort((a, b) => a.start - b.start || b.end - a.end);
}

interface DocBlock {
  first: SyntaxNode;
  lines: string[];
}

// The compiler associates each doc line with the next significant token.
// A blank line severs that association. A regular comment does not.
function checkTokens(result: Syntax, text: string): Map<number, DocBlock> {
  const byOffset = new Map<number, DocBlock>();
  let pending: DocBlock | undefined;
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  let previous = bom;
  const checkGap = (end: number) => {
    if (end <= previous) return;
    const gap = text.slice(previous, end);
    const bad = gap.search(/[^ \t\n\v\f\r]/u);
    if (bad >= 0) {
      const start = previous + bad;
      const width = (gap.codePointAt(bad) ?? 0) > 0xffff ? 2 : 1;
      issue(
        result,
        { start, end: start + width },
        "syntax.error",
        "Unexpected character between tokens",
      );
    }
  };
  for (const token of result.tokens) {
    checkGap(token.start);
    if (token.type === "shebang" && token.start !== bom)
      issue(result, token, "syntax.error", "A shebang must begin the file");
    if (
      (token.type === "identifier" || token.type === "raw_identifier") &&
      token.end - token.start > 128 &&
      identifier(text, token).length > 128
    ) {
      issue(
        result,
        token,
        "syntax.error",
        "An identifier can contain at most 128 ASCII characters",
      );
    }
    if (
      pending &&
      /\n[ \t\v\f]*\n/.test(text.slice(previous, token.start).replace(/\r\n?/g, "\n"))
    ) {
      issue(
        result,
        pending.first,
        "syntax.doc",
        "Remove the blank line after the documentation comment",
      );
      pending = undefined;
    }
    if (token.type === "doc_comment") {
      if (previous > bom && !/[\r\n]/.test(text.slice(previous, token.start))) {
        issue(result, token, "syntax.doc", "Start the documentation comment on its own line");
      } else {
        pending ??= { first: token, lines: [] };
        pending.lines.push(spelling(text, token).replace(/^\/\/\/ ?/, ""));
      }
    } else if (pending && !isComment(token)) {
      byOffset.set(token.start, pending);
      pending = undefined;
    }
    previous = token.end;
  }
  checkGap(text.length);
  if (pending)
    issue(
      result,
      pending.first,
      "syntax.doc",
      "Documentation comment has no following declaration",
    );
  return byOffset;
}

const kinds = new Map<string, DeclarationKind>([
  ["namespace_item", "namespace"],
  ["manifest_item", "manifest"],
  ["fn_item", "fn"],
  ["const_item", "const"],
  ["struct_item", "struct"],
  ["enum_item", "enum"],
  ["type_item", "type"],
  ["trait_item", "trait"],
  ["impl_item", "impl"],
  ["layer_item", "layer"],
  ["service_item", "service"],
  ["bundle_item", "bundle"],
  ["test_item", "test"],
  ["let_member", "let"],
  ["field", "field"],
  ["variant", "variant"],
]);

function parameters(text: string, node: SyntaxNode): Parameter[] {
  const out: Parameter[] = [];
  for (const param of node.children) {
    if (param.type !== "parameter") continue;
    const name = child(param, "name");
    const type = child(param, "type");
    if (!name || name.missing) continue;
    out.push({
      ...span(param),
      name: identifier(text, name),
      selection: span(name),
      type: type ? spelling(text, type) : "",
      label: spelling(text, param),
      optional: Boolean(child(param, "default")),
    });
  }
  return out;
}

function variantParameters(text: string, node: SyntaxNode): Parameter[] | undefined {
  const open = node.children.findIndex((n) => n.type === "(");
  if (open < 0) return;
  return node.children
    .slice(open + 1)
    .filter((n) => n.named && !isComment(n) && !n.error && !n.missing)
    .map((n, i) => {
      const type = spelling(text, n);
      return {
        ...span(n),
        name: String(i),
        selection: span(n),
        label: type,
        type,
        optional: false,
      };
    });
}

function decodeEscape(raw: string, result: Syntax, at: Span): string {
  if (raw[1] === "x" || raw[1] === "u") {
    const scalar = Number.parseInt(raw.slice(raw[1] === "x" ? 2 : 3), 16);
    if (raw[1] === "x" && scalar > 0x7f)
      issue(result, at, "syntax.error", "Hex escapes in titles must be ASCII");
    else if (
      !Number.isFinite(scalar) ||
      scalar > 0x10ffff ||
      (scalar >= 0xd800 && scalar <= 0xdfff)
    )
      issue(result, at, "syntax.error", "Invalid Unicode scalar in title");
    else return String.fromCodePoint(scalar);
    return raw;
  }
  return (
    ({ "\\n": "\n", "\\r": "\r", "\\t": "\t", "\\0": "\0" } as Record<string, string>)[raw] ??
    raw.slice(1)
  );
}

// Only decode escape tokens. The grammar intentionally frames dollar holes in
// test names as literal content, even if a hole contains another quoted string.
function testName(text: string, token: SyntaxNode, result: Syntax): string {
  const raw = spelling(text, token);
  if (token.type === "raw_string") {
    const quote = raw.indexOf('"');
    return raw.slice(quote + 1, -quote);
  }
  const block = token.type === "block_string";
  const lines: string[] = [];
  let line = "";
  for (const part of token.children) {
    if (!part.named) continue;
    const value = spelling(text, part);
    if (part.type === "escape_sequence") line += decodeEscape(value, result, part);
    else if (part.type === "string_dollar") line += "$";
    else if (block && !value.startsWith("$")) {
      const chunks = value.split(/\r\n?|\n/);
      line += chunks[0];
      for (let i = 1; i < chunks.length; i++) {
        lines.push(line);
        line = chunks[i] ?? "";
      }
    } else line += value;
  }
  if (block && lines.length) {
    const margin = line;
    line = lines
      .slice(1)
      .map((s) => (s.startsWith(margin) ? s.slice(margin.length) : s))
      .join("\n");
  }
  return line;
}

function declaredName(
  text: string,
  node: SyntaxNode,
  kind: DeclarationKind,
  result: Syntax,
): { name: string; selection: Span } | undefined {
  if (kind === "impl") {
    const trait = child(node, "trait");
    const type = child(node, "type");
    if (!trait || !type) return;
    return { name: `${spelling(text, trait)} for ${spelling(text, type)}`, selection: span(trait) };
  }
  const words = node.children.filter((n) => {
    if (n.missing) return false;
    if (kind === "namespace") return n.type === "identifier" || n.type === "raw_identifier";
    if (kind === "manifest")
      return n.type === "Package" || n.type === "Workspace" || n.type === "Migration";
    return n.field === "name" && n.named && !isComment(n) && !n.error;
  });
  const last = words.at(-1);
  if (!last) return;
  const name =
    kind === "test" || kind === "prop"
      ? testName(text, last, result)
      : words.map((n) => identifier(text, n)).join(".");
  return { name, selection: span(last) };
}

function declaration(
  text: string,
  node: SyntaxNode,
  kind: DeclarationKind,
  namespace: string,
  docs: Map<number, DocBlock>,
  result: Syntax,
): Declaration | undefined {
  const named = declaredName(text, node, kind, result);
  if (!named) return;
  const lines: string[] = [];
  let prelude = false;
  let head = node.start;
  for (const part of node.children) {
    if (isComment(part)) continue;
    const doc = docs.get(part.start);
    if (doc) {
      for (const line of doc.lines) lines.push(line);
      docs.delete(part.start);
    }
    if (part.type === "attribute") {
      if (spelling(text, part) === "@prelude") prelude = true;
    } else if (part.type !== "pin") {
      head = part.start;
      break;
    }
  }
  const end =
    node.children.find(
      (n) =>
        n.field === "body" ||
        n.type === ";" ||
        n.type === "{" ||
        (n.type === "=" && kind !== "type"),
    )?.start ?? node.end;
  const visibility = node.children.find((n) => n.type === "visibility");
  const out: Declaration = {
    ...span(node),
    ...named,
    kind,
    namespace: kind === "namespace" ? "" : namespace,
    private: Boolean(visibility && spelling(text, visibility) === "priv"),
    signature: text.slice(head, end).trimEnd(),
    children: [],
  };
  if (prelude) out.prelude = true;
  const doc = lines.join("\n");
  if (doc) out.documentation = doc;
  const type = child(node, kind === "type" ? "value" : kind === "fn" ? "return" : "type");
  if (type) out.type = spelling(text, type);
  const params = node.children.find((n) => n.type === "parameters");
  if (params) out.parameters = parameters(text, params);
  else if (kind === "variant") {
    const tuple = variantParameters(text, node);
    if (tuple) out.parameters = tuple;
  }
  return out;
}

function indexDeclarations(result: Syntax, text: string): void {
  const docs = checkTokens(result, text);
  function visit(parent: SyntaxNode, out: Declaration[], namespace: string) {
    for (const node of parent.children) {
      let kind = kinds.get(node.type);
      if (!kind) {
        if (node.error) visit(node, out, namespace);
        continue;
      }
      if (kind === "test" && node.children.some((n) => n.type === "prop")) kind = "prop";
      const decl = declaration(text, node, kind, namespace, docs, result);
      if (!decl) continue;
      // Only members can stop at a signature. A contract may otherwise
      // absorb the body and turn a return value into a shorthand field.
      if (parent === result.root && kind === "fn" && !child(node, "body") && result.complete) {
        issue(
          result,
          { start: node.end, end: node.end },
          "syntax.missing",
          "Expected a function body",
        );
      }
      if (!decl.name && (kind === "test" || kind === "prop")) {
        issue(result, decl.selection, "syntax.error", "A test or property name cannot be empty");
        decl.name = spelling(text, decl.selection);
      }
      out.push(decl);
      if (kind === "namespace") {
        if (decl.name.length > 1024)
          issue(
            result,
            node,
            "syntax.error",
            "A namespace can contain at most 1024 ASCII characters",
          );
        if (
          !text.slice(decl.start, decl.end).endsWith(";") &&
          !/^[ \t\v\f]*(?=$|[\r\n]|\/\/)/.test(text.slice(decl.end))
        )
          issue(
            result,
            { start: decl.end, end: decl.end },
            "syntax.error",
            "End the namespace declaration with a semicolon or line break",
          );
        namespace = decl.name;
      } else visit(node, decl.children, namespace);
    }
  }
  visit(result.root, result.declarations, "");
  for (const doc of docs.values())
    issue(result, doc.first, "syntax.doc", "Use // for comments outside declaration headers");
}
