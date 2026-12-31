import type { Hover } from "vscode-languageserver-protocol";
import { cursorZone } from "./assist/cursor.js";
import { projectedMemberAt } from "./assist/members.js";
import { detail, markup, shorten } from "./assist/render.js";
import type { SemanticIndex } from "./resolve.js";
import type { Syntax } from "./syntax.js";
import type { Overlay } from "./text.js";

export { completion } from "./assist/completion.js";
export { signatureHelp } from "./assist/signature.js";

export interface AssistContext {
  readonly document: Overlay;
  readonly syntax: Syntax;
  readonly index: SemanticIndex;
  /** UTF-16 code units from the start of the snapshot. */
  readonly offset: number;
  readonly markdown?: boolean;
  readonly labelOffsetSupport?: boolean;
}

export function hover(context: AssistContext): Hover | null {
  const { document, index, offset } = context;
  if (cursorZone(context) === "blocked") return null;
  const resolved = index.resolveAt(document.uri, offset);
  const hit = resolved?.symbol ? resolved : projectedMemberAt(context);
  if (!hit?.symbol) return null;
  const symbol = hit.symbol;
  const inferred = symbol.kind === "local" && !symbol.type ? index.typeOf(symbol.id) : undefined;
  const signature = shorten(
    inferred ? `let ${symbol.name}: ${inferred.qualifiedName}` : detail(symbol),
    4096,
  );
  const location =
    symbol.qualifiedName.includes(".") && !signature.includes(symbol.qualifiedName)
      ? `// ${symbol.qualifiedName}\n`
      : "";
  return {
    range: document.source.range(hit),
    contents: markup(context, shorten(symbol.documentation ?? "", 8192), location + signature),
  };
}
