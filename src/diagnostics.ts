import type { Diagnostic, PublishDiagnosticsParams, Range } from "vscode-languageserver-protocol";
import type { SemanticSymbol } from "./resolve.js";
import { Text } from "./text.js";
import type { Document, Workspace } from "./workspace.js";

/** Compiler transport always negotiates UTF-16, independently of the client. */
const utf16 = new WeakMap<Text, Text>();
export function compilerText(source: Text): Text {
  if (source.encoding === "utf-16") return source;
  let native = utf16.get(source);
  if (!native) {
    native = new Text(source.text);
    utf16.set(source, native);
  }
  return native;
}
export function fromCompiler(source: Text, range: Range): Range {
  return source.range(compilerText(source).span(range));
}

interface LocalDiagnostic {
  severity: 1 | 2;
  code: string;
  message: string;
  source: "blood-language-server";
  range: Range;
}

export function localDiagnostics(doc: Document, duplicates: readonly SemanticSymbol[]) {
  const local = (doc.summary?.diagnostics ?? []).map(
    (issue): LocalDiagnostic => ({
      severity: issue.code === "syntax.limit" ? 2 : 1,
      message: issue.message,
      source: "blood-language-server",
      code: issue.code,
      range: doc.source.range(issue),
    }),
  );
  for (const symbol of duplicates.slice(0, 100)) {
    // Decoded titles can contain line breaks and trailing whitespace.
    const name =
      symbol.kind === "test" || symbol.kind === "prop"
        ? JSON.stringify(symbol.qualifiedName)
        : symbol.qualifiedName;
    local.push({
      severity: 1,
      code: "duplicate_definition",
      source: "blood-language-server",
      range: doc.source.range(symbol.selection),
      message: `Duplicate definition of ${name} in this package`,
    });
  }
  return local;
}

export class Reports {
  private readonly published = new Map<string, string>();
  private native: ReadonlyMap<string, readonly Diagnostic[]> = new Map();

  constructor(
    private readonly versioned: boolean,
    private readonly duplicates: (uri: string) => readonly SemanticSymbol[],
    private readonly send: (payload: PublishDiagnosticsParams) => void,
  ) {}

  update(workspace: Workspace, reports: ReadonlyMap<string, readonly Diagnostic[]>): void {
    this.native = reports;
    this.refresh(workspace);
  }

  refresh(workspace: Workspace) {
    for (const doc of workspace.documents()) this.publish(doc);
  }

  diagnostics(doc: Document): Diagnostic[] {
    const compiler = (this.native.get(doc.uri) ?? []).map(
      ({ source, severity, code, message, range }): Diagnostic => ({
        source: source ?? "blood",
        severity: severity ?? 1,
        ...(code !== undefined ? { code } : {}),
        message,
        range: fromCompiler(doc.source, range),
      }),
    );
    const local = localDiagnostics(doc, this.duplicates(doc.uri));
    // Prefer the compiler's diagnostic when both parsers flag the same line.
    return compiler.concat(
      local.filter(
        (item) => !compiler.some((other) => other.range.start.line === item.range.start.line),
      ),
    );
  }

  publish(doc: Document) {
    if (doc.controller.signal.aborted) return;
    const diagnostics = this.diagnostics(doc);
    if (!diagnostics.length && !this.published.has(doc.uri)) return;
    const payload = {
      uri: doc.uri,
      diagnostics,
      ...(this.versioned ? { version: doc.version } : {}),
    };
    const key = JSON.stringify(payload);
    if (this.published.get(doc.uri) === key) return;
    if (diagnostics.length) this.published.set(doc.uri, key);
    else this.published.delete(doc.uri);
    this.send(payload);
  }

  close(uri: string) {
    if (this.published.delete(uri)) this.send({ uri, diagnostics: [] });
  }
}
