import type {
  ClientCapabilities,
  CodeActionParams,
  FormattingOptions,
  Hover,
  Range,
} from "vscode-languageserver-protocol";
import { codeActions } from "./actions.js";
import { completion, hover, signatureHelp } from "./assist.js";
import type { Compiler } from "./compiler.js";
import { compilerText, fromCompiler, type Reports } from "./diagnostics.js";
import {
  folds,
  location,
  type negotiate,
  outline,
  selection,
  symbols,
  workspaceEdit,
} from "./features.js";
import { formatDocument } from "./format.js";
import { invalid, type Params, RpcError, record } from "./rpc.js";
import { semanticTokens } from "./semantic.js";
import { isPosition } from "./text.js";
import type { Document, Workspace } from "./workspace.js";

const documentMethods = new Set([
  "hover",
  "completion",
  "signatureHelp",
  "definition",
  "references",
  "prepareRename",
  "rename",
  "documentHighlight",
  "documentSymbol",
  "selectionRange",
  "foldingRange",
  "codeAction",
  "semanticTokens/full",
  "semanticTokens/range",
  "formatting",
]);

function unknown(method: string): never {
  throw new RpcError(-32601, `Unsupported method: ${method}`);
}
function range(value: unknown): Range {
  if (!record(value) || !isPosition(value.start) || !isPosition(value.end))
    invalid("Expected a range");
  return { start: value.start, end: value.end };
}
function markdown(formats?: string[]): boolean {
  return (
    Array.isArray(formats) &&
    formats.find((x) => x === "markdown" || x === "plaintext") === "markdown"
  );
}

export function documentUri(params: Params): string {
  const doc = params.textDocument;
  if (!record(doc) || typeof doc.uri !== "string" || !doc.uri) invalid("Missing document URI");
  return doc.uri;
}

function asText(info: Hover): string {
  const contents = Array.isArray(info.contents) ? info.contents : [info.contents];
  return contents.map((item) => (typeof item === "string" ? item : item.value)).join("\n\n");
}

export class Requests {
  private formatting = 0;
  constructor(
    private readonly workspace: Workspace,
    private readonly client: ClientCapabilities,
    private readonly capabilities: ReturnType<typeof negotiate>,
    private readonly reports: Reports,
    private readonly bloodier: string | undefined,
  ) {}

  private async format(doc: Document, options: unknown, signal: AbortSignal) {
    if (!this.bloodier) unknown("textDocument/formatting");
    if (
      !record(options) ||
      !Number.isInteger(options.tabSize) ||
      typeof options.insertSpaces !== "boolean"
    )
      invalid("Missing formatting options");
    if (!this.workspace.safeForTools(doc.uri))
      throw new RpcError(-32803, "Formatting requires a local file in a workspace folder");
    if (this.formatting >= 2) throw new RpcError(-32803, "Bloodier is already busy");
    const generation = this.workspace.generation;
    this.formatting++;
    try {
      const result = await formatDocument(
        doc,
        options as FormattingOptions,
        { executable: this.bloodier },
        AbortSignal.any([signal, doc.controller.signal]),
      );
      return generation === this.workspace.generation ? result : null;
    } catch (error) {
      if (doc.controller.signal.aborted) return null;
      throw new RpcError(-32803, error instanceof Error ? error.message : "Bloodier failed");
    } finally {
      this.formatting--;
    }
  }

  async run(
    method: string,
    params: Params,
    signal: AbortSignal,
    compiler: Compiler | undefined,
  ): Promise<unknown> {
    const workspace = this.workspace;
    const { index } = workspace;
    const client = this.client.textDocument;
    const versioned = !!this.client.workspace?.workspaceEdit?.documentChanges;
    if (method === "workspace/symbol") {
      if (typeof params.query !== "string") invalid("Missing query");
      await workspace.ready(undefined, signal, 1500);
      return symbols(workspace, params.query, this.client);
    }
    if (!method.startsWith("textDocument/")) unknown(method);
    const feature = method.slice("textDocument/".length);
    if (!documentMethods.has(feature)) unknown(method);
    const uri = documentUri(params);
    const doc = workspace.document(uri);
    if (!doc || doc.invalid) return null;
    if (feature === "formatting") return this.format(doc, params.options, signal);
    const generation = workspace.generation;
    const global = ["rename", "prepareRename", "references", "definition"].includes(feature);
    const structural = ["documentSymbol", "foldingRange", "selectionRange"].includes(feature);
    const syntax = await workspace.ready(
      doc,
      signal,
      global ? 1500 : structural ? 0 : "interactive",
    );
    const { source } = doc;
    if (doc.controller.signal.aborted || !syntax) return null;
    const semantic = this.capabilities.semanticTokensProvider;
    switch (feature) {
      case "documentSymbol":
        return outline(doc, syntax, this.client);
      case "foldingRange":
        return folds(source, syntax, this.client);
      case "selectionRange": {
        if (!Array.isArray(params.positions) || !params.positions.every(isPosition))
          invalid("Expected positions");
        return params.positions.map((p) => selection(source, syntax, source.offsetAt(p)));
      }
      case "semanticTokens/full":
        if (!semantic?.full) unknown(method);
        return semanticTokens(doc, syntax, index, undefined, semantic.legend);
      case "semanticTokens/range":
        if (!semantic?.range) unknown(method);
        return semanticTokens(doc, syntax, index, range(params.range), semantic.legend);
      case "codeAction": {
        if (!this.capabilities.codeActionProvider) unknown(method);
        range(params.range);
        if (!record(params.context) || !Array.isArray(params.context.diagnostics))
          invalid("Expected code action context");
        const only = params.context.only;
        if (
          only !== undefined &&
          (!Array.isArray(only) || !only.every((v) => typeof v === "string"))
        )
          invalid();
        const actions = codeActions(
          doc,
          syntax,
          params as unknown as CodeActionParams,
          this.reports.diagnostics(doc),
          versioned,
        );
        if (!client?.codeAction?.isPreferredSupport)
          for (const action of actions) delete action.isPreferred;
        return actions;
      }
    }
    if (!isPosition(params.position)) invalid("Missing position");
    const offset = source.offsetAt(params.position);
    const assist = ["completion", "signatureHelp", "hover"].includes(feature)
      ? await workspace.assistanceIndex(uri, AbortSignal.any([signal, doc.controller.signal]))
      : index;
    if (doc.controller.signal.aborted) return null;
    const context = { document: doc, syntax, index: assist, offset };
    switch (feature) {
      case "completion": {
        const list = completion({
          ...context,
          markdown: markdown(client?.completion?.completionItem?.documentationFormat),
        });
        const supported = client?.completion?.completionItemKind?.valueSet;
        for (const item of list.items) {
          if (item.kind === undefined) continue;
          // Clients omitting valueSet support the original Text..Reference kinds.
          if (Array.isArray(supported)) {
            if (!supported.includes(item.kind)) delete item.kind;
          } else if (item.kind > 18) {
            if (item.kind === 22 || item.kind === 25)
              item.kind = 7; // Struct and TypeParameter as Class
            else item.kind = 12; // EnumMember and Constant as Value
          }
        }
        return list;
      }
      case "signatureHelp":
        return signatureHelp({
          ...context,
          markdown: markdown(client?.signatureHelp?.signatureInformation?.documentationFormat),
          labelOffsetSupport:
            !!client?.signatureHelp?.signatureInformation?.parameterInformation?.labelOffsetSupport,
        });
      case "hover": {
        const info = hover({ ...context, markdown: markdown(client?.hover?.contentFormat) });
        if (info || !compiler) return info;
        const native = await compiler.hover(uri, compilerText(source).positionAt(offset), signal);
        if (!native?.range || generation !== workspace.generation) return null;
        return {
          contents: { kind: "plaintext", value: asText(native) },
          range: fromCompiler(source, native.range),
        };
      }
      case "definition": {
        const symbol = index.resolveAt(uri, offset)?.symbol;
        const found = symbol && location(workspace, symbol.uri, symbol.selection);
        if (found || !compiler) return found ?? null;
        const target = await compiler.definition(
          uri,
          compilerText(source).positionAt(offset),
          signal,
        );
        if (!target || generation !== workspace.generation) return null;
        const dest = workspace.source(target.uri);
        return dest ? { uri: target.uri, range: fromCompiler(dest, target.range) } : null;
      }
      case "references": {
        if (!record(params.context) || typeof params.context.includeDeclaration !== "boolean")
          invalid("Expected reference context");
        const symbol = index.resolveAt(uri, offset)?.symbol;
        if (!symbol) return [];
        return index
          .references(symbol.id, params.context.includeDeclaration)
          .flatMap((ref) => location(workspace, ref.uri, ref) ?? []);
      }
      case "documentHighlight": {
        const symbol = index.resolveAt(uri, offset)?.symbol;
        if (!symbol) return [];
        return index
          .occurrences(uri)
          .filter((ref) => ref.symbol?.id === symbol.id)
          .map((ref) => ({ range: source.range(ref), kind: ref.declaration || ref.write ? 3 : 2 }));
      }
      case "prepareRename": {
        const hit = index.prepareRename(uri, offset);
        return hit ? source.range(hit) : null;
      }
      case "rename": {
        if (typeof params.newName !== "string") invalid("Missing newName");
        const symbol = index.resolveAt(uri, offset)?.symbol;
        if (!symbol) throw new RpcError(-32803, "No unique declaration here");
        if (generation !== workspace.generation) return null;
        const plan = index.rename(uri, offset, params.newName);
        if (!plan.ok) throw new RpcError(-32803, plan.message);
        const verified = await workspace.confirmRename(
          symbol,
          params.newName,
          plan,
          AbortSignal.any([signal, doc.controller.signal]),
        );
        if (generation !== workspace.generation) return null;
        if (!verified) throw new RpcError(-32803, "The edited source could not be verified");
        if (!["local", "parameter", "typeParameter"].includes(symbol.kind)) {
          if (!(await workspace.verifyInventory(signal)))
            throw new RpcError(-32803, "The project index is incomplete or out of date");
          if (generation !== workspace.generation) return null;
        }
        return workspaceEdit(workspace, plan, versioned);
      }
      default:
        return unknown(method);
    }
  }
}
