import type { FormattingOptions, TextEdit } from "vscode-languageserver-protocol";
import { localPath, type Overlay, type Text } from "./text.js";
import { runTool } from "./tool-process.js";

export interface BloodierOptions {
  /** Absolute path supplied by the launcher. */
  readonly executable: string;
  readonly timeoutMs?: number;
  /** Combined standard output and error limit. */
  readonly maxBytes?: number;
}

function insideAtom(text: string, index: number): boolean {
  const next = text.charCodeAt(index);
  return (next >= 0xdc00 && next <= 0xdfff) || (next === 10 && text.charCodeAt(index - 1) === 13);
}

/** Leave the common prefix and suffix untouched, treating CRLF and scalars as atoms. */
export function replacement(source: Text, formatted: string): TextEdit[] {
  if (!formatted.isWellFormed()) throw new Error("Malformed formatter output");
  const original = source.text;
  if (original === formatted) return [];
  let start = 0;
  let end = original.length;
  let to = formatted.length;
  while (start < end && original[start] === formatted[start]) ++start;
  if (insideAtom(original, start) || insideAtom(formatted, start)) --start;
  while (end > start && to > start && original[end - 1] === formatted[to - 1]) {
    --end;
    --to;
  }
  if (insideAtom(original, end) || insideAtom(formatted, to)) {
    ++end;
    ++to;
  }
  return [{ range: source.range({ start, end }), newText: formatted.slice(start, to) }];
}

/** Shared formatter invocation for LSP buffers and MCP previews. */
export async function formatSource(
  options: BloodierOptions,
  args: string[],
  input: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runTool(options.executable, [...args, "-"], {
    ...options,
    input,
    ...(signal ? { signal } : {}),
    label: "Bloodier",
  });
  signal?.throwIfAborted();
  if (result.code !== 0) throw formatterError(result.code, result.stderr);
  const text = result.stdout;
  if (input.startsWith("\uFEFF") !== text.startsWith("\uFEFF")) {
    throw new Error("Bloodier unexpectedly changed the byte order mark");
  }
  if (input.trim() && !text.trim()) throw new Error("Bloodier returned an empty document");
  return text;
}

export function formatterError(code: number, stderr: string) {
  const detail = stderr
    .slice(0, 1024)
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim();
  return new Error(`Bloodier failed (${code}) ${detail}`.trim());
}

/** Formats the editor snapshot. The caller checks freshness after awaiting the result. */
export async function formatDocument(
  document: Overlay,
  options: FormattingOptions,
  bloodier: BloodierOptions,
  signal?: AbortSignal,
): Promise<TextEdit[]> {
  signal?.throwIfAborted();
  const path = localPath(document.uri);
  if (!path) throw new Error("Bloodier requires a local file URI");
  const input = document.source.text;
  const args = ["--stdin-filepath", path];
  if (Number.isInteger(options.tabSize) && options.tabSize >= 1 && options.tabSize <= 8) {
    args.push("--indent-width", String(options.tabSize));
  }
  if (typeof options.insertSpaces === "boolean") {
    args.push(options.insertSpaces ? "--no-use-tabs" : "--use-tabs");
  }
  const text = await formatSource(bloodier, args, input, signal);
  return replacement(document.source, text);
}
