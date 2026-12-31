import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { FormattingOptions, TextEdit } from "vscode-languageserver-protocol";
import { localPath, type Overlay, type Text } from "./text.js";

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

function run(
  options: BloodierOptions,
  args: string[],
  input: string,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  if (
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 0x7fffffff ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  ) {
    throw new Error("Invalid Bloodier resource limits");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(options.executable, args, { stdio: "pipe", shell: false });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const abort = () => fail(signal?.reason);
    const timer = setTimeout(() => fail(new Error("Bloodier timed out")), timeout);
    function cleanup() {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    function fail(error: unknown) {
      if (done) return;
      cleanup();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      reject(error);
    }
    function collect(parts: Buffer[], chunk: Buffer) {
      bytes += chunk.length;
      if (bytes > maxBytes) fail(new Error("Bloodier exceeded its output limit"));
      else parts.push(chunk);
    }
    child.on("error", fail);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", fail);
    child.stdout.on("data", (chunk) => collect(output, chunk));
    child.stderr.on("data", (chunk) => collect(errors, chunk));
    child.once("close", (code, killedBy) => {
      if (done) return;
      if (code !== 0) {
        const detail = Buffer.concat(errors)
          .toString("utf8", 0, 1024)
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .trim();
        return fail(new Error(`Bloodier failed (${killedBy ?? code}) ${detail}`.trim()));
      }
      try {
        // Keep the BOM in the text. TextDecoder drops it by default.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          Buffer.concat(output),
        );
        cleanup();
        resolve(text);
      } catch {
        fail(new Error("Bloodier returned invalid UTF-8"));
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    child.stdin.end(input, "utf8");
  });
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
  if (!isAbsolute(bloodier.executable))
    throw new Error("Bloodier requires an absolute executable path");
  const input = document.source.text;
  const args = ["--stdin-filepath", path];
  if (Number.isInteger(options.tabSize) && options.tabSize >= 1 && options.tabSize <= 8) {
    args.push("--indent-width", String(options.tabSize));
  }
  if (typeof options.insertSpaces === "boolean") {
    args.push(options.insertSpaces ? "--no-use-tabs" : "--use-tabs");
  }
  const text = await run(bloodier, [...args, "-"], input, signal);
  signal?.throwIfAborted();
  if (input.startsWith("\uFEFF") !== text.startsWith("\uFEFF")) {
    throw new Error("Bloodier unexpectedly changed the byte order mark");
  }
  if (input.trim() && !text.trim()) throw new Error("Bloodier returned an empty document");
  return replacement(document.source, text);
}
