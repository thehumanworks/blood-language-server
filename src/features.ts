import {
  type ClientCapabilities,
  type DocumentSymbol,
  type FoldingRange,
  type Location,
  type SelectionRange,
  type SemanticTokensOptions,
  type ServerCapabilities,
  type SymbolInformation,
  SymbolKind,
  type TextDocumentEdit,
  type TextEdit,
  type WorkspaceEdit,
} from "vscode-languageserver-protocol";
import { actionKinds } from "./actions.js";
import type { SymbolKind as BloodKind, RenameResult } from "./resolve.js";
import { RpcError } from "./rpc.js";
import { semanticLegend } from "./semantic.js";
import { isStandardLibrary } from "./stdlib.js";
import { type Declaration, type Syntax, selectionSpans } from "./syntax.js";
import type { Encoding, Overlay, Span, Text } from "./text.js";
import type { Workspace } from "./workspace.js";

function supported(tokens: unknown, choices: string[]) {
  return Array.isArray(tokens) ? choices.filter((token) => tokens.includes(token)) : [];
}

function semantic(client: ClientCapabilities): SemanticTokensOptions | undefined {
  const cap = client.textDocument?.semanticTokens;
  if (!cap || !Array.isArray(cap.formats) || !cap.formats.includes("relative")) return;
  const full = !!cap.requests?.full;
  const range = !!cap.requests?.range;
  if (!full && !range) return;
  const tokenTypes = supported(cap.tokenTypes, semanticLegend.tokenTypes);
  if (!tokenTypes.length) return;
  const tokenModifiers = supported(cap.tokenModifiers, semanticLegend.tokenModifiers);
  return { legend: { tokenTypes, tokenModifiers }, full, range };
}

export function negotiate(
  client: ClientCapabilities,
  formatting: boolean,
): ServerCapabilities & { positionEncoding: Encoding } {
  const offered = client.general?.positionEncodings;
  const positionEncoding =
    (Array.isArray(offered) &&
      offered.find(
        (encoding): encoding is Encoding =>
          encoding === "utf-8" || encoding === "utf-16" || encoding === "utf-32",
      )) ||
    "utf-16";
  const document = client.textDocument;
  const semanticTokensProvider = semantic(client);
  const codeActionProvider = document?.codeAction?.codeActionLiteralSupport;
  return {
    positionEncoding,
    textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
    completionProvider: { triggerCharacters: [".", "@"] },
    signatureHelpProvider: { triggerCharacters: ["(", ","], retriggerCharacters: [")"] },
    hoverProvider: true,
    definitionProvider: true,
    referencesProvider: true,
    documentHighlightProvider: true,
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
    foldingRangeProvider: true,
    selectionRangeProvider: true,
    renameProvider: document?.rename?.prepareSupport ? { prepareProvider: true } : true,
    ...(codeActionProvider ? { codeActionProvider: { codeActionKinds: actionKinds } } : {}),
    ...(semanticTokensProvider ? { semanticTokensProvider } : {}),
    ...(formatting ? { documentFormattingProvider: true } : {}),
    workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
  };
}

const kinds: Record<BloodKind, SymbolKind> = {
  namespace: SymbolKind.Namespace,
  manifest: SymbolKind.Package,
  fn: SymbolKind.Function,
  const: SymbolKind.Constant,
  struct: SymbolKind.Struct,
  enum: SymbolKind.Enum,
  variant: SymbolKind.EnumMember,
  field: SymbolKind.Field,
  type: SymbolKind.Class,
  trait: SymbolKind.Interface,
  impl: SymbolKind.Class,
  layer: SymbolKind.Class,
  service: SymbolKind.Interface,
  bundle: SymbolKind.Module,
  let: SymbolKind.Variable,
  test: SymbolKind.Function,
  prop: SymbolKind.Function,
  parameter: SymbolKind.Variable,
  local: SymbolKind.Variable,
  typeParameter: SymbolKind.TypeParameter,
};

function kind(tag: BloodKind, allowed?: SymbolKind[]): SymbolKind {
  const preferred = kinds[tag];
  if (Array.isArray(allowed) && allowed.length) {
    if (allowed.includes(preferred)) return preferred;
    return allowed[0] ?? SymbolKind.Variable;
  }
  if (preferred === SymbolKind.Struct) return SymbolKind.Class;
  if (preferred === SymbolKind.EnumMember) return SymbolKind.Constant;
  return preferred;
}

export function outline(
  doc: Overlay,
  tree: Syntax,
  client: ClientCapabilities,
): DocumentSymbol[] | SymbolInformation[] {
  const caps = client.textDocument?.documentSymbol;
  const allowed = caps?.symbolKind?.valueSet;
  const hierarchical = (declaration: Declaration): DocumentSymbol => ({
    name: declaration.name,
    kind: kind(declaration.kind, allowed),
    detail: declaration.signature,
    range: doc.source.range(declaration),
    selectionRange: doc.source.range(declaration.selection),
    children: declaration.children.map(hierarchical),
  });
  if (caps?.hierarchicalDocumentSymbolSupport) return tree.declarations.map(hierarchical);
  const flat: SymbolInformation[] = [];
  function collect(d: Declaration, parent: string) {
    flat.push({
      name: d.name,
      kind: kind(d.kind, allowed),
      location: { uri: doc.uri, range: doc.source.range(d.selection) },
      ...(parent ? { containerName: parent } : {}),
    });
    for (const child of d.children) collect(child, d.name);
  }
  for (const d of tree.declarations) collect(d, d.namespace);
  return flat;
}

export function location(workspace: Workspace, uri: string, span: Span): Location | undefined {
  const source = workspace.source(uri);
  if (source) return { uri, range: source.range(span) };
}

export function symbols(
  workspace: Workspace,
  query: string,
  client: ClientCapabilities,
): SymbolInformation[] {
  const candidates: SymbolInformation[] = [];
  const filter = query.trim().toLowerCase();
  for (const s of workspace.index.symbols()) {
    if (isStandardLibrary(s.uri) || !s.qualifiedName.toLowerCase().includes(filter)) continue;
    const target = location(workspace, s.uri, s.selection);
    if (!target) continue;
    const containerName = s.qualifiedName.slice(0, Math.max(0, s.qualifiedName.lastIndexOf(".")));
    candidates.push({
      name: s.name,
      kind: kind(s.kind, client.workspace?.symbol?.symbolKind?.valueSet),
      location: target,
      ...(containerName ? { containerName } : {}),
    });
    if (candidates.length >= 1000) break;
  }
  return candidates.sort(
    (a, b) =>
      Number(b.name.toLowerCase() === filter) - Number(a.name.toLowerCase() === filter) ||
      a.name.localeCompare(b.name),
  );
}

export function folds(source: Text, tree: Syntax, client: ClientCapabilities): FoldingRange[] {
  const caps = client.textDocument?.foldingRange;
  const result: FoldingRange[] = [];
  for (const fold of tree.folds) {
    if (result.length >= (caps?.rangeLimit ?? Infinity)) break;
    const { start, end } = source.range(fold);
    const lineOnly = caps?.lineFoldingOnly;
    const endLine = end.line - (lineOnly && !fold.kind ? 1 : 0);
    if (endLine <= start.line) continue;
    const comment =
      fold.kind &&
      (!caps?.foldingRangeKind?.valueSet || caps.foldingRangeKind.valueSet.includes("comment"));
    result.push({
      startLine: start.line,
      endLine,
      ...(lineOnly
        ? {}
        : {
            startCharacter: start.character + (fold.kind ? 0 : 1),
            endCharacter: end.character - (fold.kind ? 0 : 1),
          }),
      ...(comment ? { kind: "comment" } : {}),
    });
  }
  return result;
}

export function selection(source: Text, tree: Syntax, offset: number): SelectionRange {
  let parent: SelectionRange | undefined;
  for (const span of selectionSpans(tree, offset).reverse()) {
    parent = { range: source.range(span), ...(parent ? { parent } : {}) };
  }
  return parent ?? { range: source.range({ start: offset, end: offset }) };
}

/** The versioned representation is opt-in, even when all edits touch one file. */
export function workspaceEdit(
  workspace: Workspace,
  result: RenameResult,
  versioned: boolean,
): WorkspaceEdit {
  if (!result.ok) throw new RpcError(-32803, result.message);
  const changes = new Map<string, TextEdit[]>();
  for (const edit of result.edits) {
    const source = workspace.source(edit.uri);
    if (!source || (workspace.document(edit.uri)?.version ?? null) !== edit.version)
      throw new RpcError(-32803, "A rename target changed");
    const edits = changes.get(edit.uri) ?? [];
    edits.push({ range: source.range(edit), newText: edit.newText });
    changes.set(edit.uri, edits);
  }
  if (!versioned) return { changes: Object.fromEntries(changes) };
  const documentChanges: TextDocumentEdit[] = [];
  for (const [uri, edits] of changes) {
    const version = workspace.document(uri)?.version ?? null;
    documentChanges.push({ textDocument: { uri, version }, edits });
  }
  return { documentChanges };
}
