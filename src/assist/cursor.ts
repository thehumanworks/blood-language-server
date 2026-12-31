import type { AssistContext } from "../assist.js";
import { pathAt, type Syntax, type SyntaxNode } from "../syntax.js";

/** Last token whose start is strictly before the cursor. */
export function before(syntax: Syntax, offset: number): number {
  let lo = 0,
    hi = syntax.tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((syntax.tokens[mid]?.start ?? Infinity) >= offset) hi = mid;
    else lo = mid + 1;
  }
  return lo - 1;
}

export function trivia(token: SyntaxNode): boolean {
  return token.type === "line_comment" || token.type === "doc_comment" || token.type === "shebang";
}

export function previous(syntax: Syntax, index: number): SyntaxNode | undefined {
  let at = index;
  let node = syntax.tokens[at];
  while (node && trivia(node)) node = syntax.tokens[--at];
  return node;
}

const literal = new Set([
  "string",
  "raw_string",
  "bytes_string",
  "block_string",
  "char",
  "c_string",
]);

/** Interpolation holes reopen code inside a string. A bare $name ends before a dot. */
export function cursorZone({ syntax, offset }: AssistContext): "code" | "name" | "blocked" {
  const left = syntax.tokens[before(syntax, offset)];
  if (left && offset <= left.end) {
    if (trivia(left) || left.type === "unterminated_raw_string") return "blocked";
    if (left.type === "interpolation_name") return "name";
    if (left.type === "string_dollar_raw") {
      const owner = pathAt(syntax, left.start).at(-2);
      return (owner?.type === "string" || owner?.type === "block_string") && owner.field !== "name"
        ? "name"
        : "blocked";
    }
    if (
      left.type === "string_content" ||
      left.type === "escape_sequence" ||
      left.type === "string_dollar"
    )
      return "blocked";
  }
  for (const node of pathAt(syntax, offset).reverse()) {
    if (node.type === "interpolation_expression") return "code";
    if (node.type === "interpolation_name") return "name";
    if (trivia(node) || (literal.has(node.type) && offset > node.start)) return "blocked";
  }
  // In an unclosed quote the lexer can still emit an opening token without a string parent.
  if (left && ['"', '"""', 'b"', 'c"'].includes(left.type) && offset === left.end) {
    const string = pathAt(syntax, left.start).findLast((node) => literal.has(node.type));
    if (!string || left.start === string.start) return "blocked";
  }
  return "code";
}

export function typeArgumentsStart(context: AssistContext, token: SyntaxNode): number | undefined {
  if (token.type !== ">") return;
  return pathAt(context.syntax, token.start).findLast(
    (node) => node.type === "type_arguments" && node.end === token.end,
  )?.start;
}
