import type { MarkupContent } from "vscode-languageserver-protocol";
import type { AssistContext } from "../assist.js";
import type { SemanticSymbol } from "../resolve.js";

export function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const boundary = text.charCodeAt(limit);
  return `${text.slice(0, boundary >= 0xdc00 && boundary <= 0xdfff ? limit - 1 : limit)}…`;
}

export function detail(symbol: SemanticSymbol): string {
  if (symbol.signature) return symbol.signature;
  const prefix = symbol.kind === "local" ? "let " : "";
  return prefix + symbol.name + (symbol.type ? `: ${symbol.type}` : "");
}

// Treat project docs as untrusted plain text. Keep code spans but do not
// forward inline HTML, images, links, or command URIs as active Markdown.
export function markup(context: AssistContext, docs: string, code = ""): MarkupContent {
  if (!context.markdown)
    return { kind: "plaintext", value: [code, docs].filter(Boolean).join("\n\n") };
  const text = docs
    .replace(/[\\!#*+\-=[\]{}()|~&]/g, "\\$&")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  if (!code) return { kind: "markdown", value: text };
  let width = 3;
  for (const [run] of code.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = "`".repeat(width);
  const block = `${fence}blood\n${code}\n${fence}`;
  return { kind: "markdown", value: text ? `${block}\n\n${text}` : block };
}
