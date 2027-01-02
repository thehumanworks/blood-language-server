import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import type {
  ClientCapabilities,
  CodeAction,
  CompletionList,
  DocumentHighlight,
  DocumentSymbol,
  FoldingRange,
  Hover,
  Location,
  PublishDiagnosticsParams,
  Range,
  SelectionRange,
  SemanticTokens,
  SemanticTokensLegend,
  SignatureHelp,
  SymbolInformation,
  WorkspaceEdit,
} from "vscode-languageserver-protocol";
import { Peer } from "./peer.js";

const lines = [
  "namespace wire",
  "",
  "/// Keep the original text.",
  "pub fn echo(value: str) -> str {",
  '    "$value"',
  "}",
  "",
  'test "round trip" {',
  '    assert "🌠é" == echo("🌠é")',
  "}",
];
const source = `${lines.join("\r\n").replace("\r\n", "\r")}\n`;
const disk = "namespace wire\npub fn old() -> i64 { 0 }\n";
const diagnostic = "textDocument/publishDiagnostics";

function span(line: number, start: number, end: number) {
  return { start: { line, character: start }, end: { line, character: end } };
}

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "blood #é "));
  const file = join(root, "main.blood");
  writeFileSync(
    join(root, "package.blood"),
    'Package {\n    name: "wire"\n    version: "0.1.0"\n}\n',
  );
  writeFileSync(file, disk);
  const peer = Peer.spawn(process.execPath, ["dist/cli.js", "--stdio"]);
  t.after(() => {
    peer.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const uri = pathToFileURL(file).href;
  const textDocument = { uri };
  const open = (text: string) =>
    peer.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "blood", version: 1, text },
    });
  const change = (version: number, ...contentChanges: { text: string; range?: Range }[]) =>
    peer.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges });
  return { peer, uri, rootUri: pathToFileURL(root).href, file, textDocument, open, change };
}

const tokenTypes = ["function", "string", "comment", "keyword"];
const rich: ClientCapabilities = {
  workspace: { workspaceEdit: { documentChanges: true } },
  textDocument: {
    hover: { contentFormat: ["markdown"] },
    rename: { prepareSupport: true },
    foldingRange: { lineFoldingOnly: true },
    publishDiagnostics: { versionSupport: true },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    codeAction: {
      codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix", "refactor.rewrite"] } },
    },
    semanticTokens: {
      requests: { full: true, range: true },
      tokenTypes,
      tokenModifiers: [],
      formats: ["relative"],
    },
    signatureHelp: { signatureInformation: { parameterInformation: { labelOffsetSupport: true } } },
  },
};

// Decode token deltas independently and compare them to hand-counted source positions.
function tokens({ data }: SemanticTokens, legend: SemanticTokensLegend, column: number) {
  assert.equal(data.length % 5, 0);
  let line = 0;
  let start = 0;
  let end = 0;
  let found = false;
  const widths = lines.map((line) =>
    column === 23 ? Buffer.byteLength(line) : column === 19 ? [...line].length : line.length,
  );
  for (let i = 0; i < data.length; i += 5) {
    const [delta, shift, width, type, modifiers] = data.slice(i, i + 5) as [
      number,
      number,
      number,
      number,
      number,
    ];
    assert(delta >= 0 && shift >= 0 && width > 0);
    line += delta;
    start = delta ? shift : start + shift;
    assert(delta || start >= end);
    end = start + width;
    assert(end <= (widths[line] ?? 0));
    const kind = legend.tokenTypes[type];
    assert(kind && tokenTypes.includes(kind));
    assert.equal(modifiers, 0);
    if (line === 8 && start === column && kind === "function" && width === 4) found = true;
  }
  assert(found, "semantic function token on echo call");
}

const declaration = span(3, 7, 11);
for (const [encoding, column] of [
  ["utf-8", 23],
  ["utf-16", 20],
  ["utf-32", 19],
] as const) {
  test(`${encoding} intelligence and ordered edits on an unsaved overlay`, async (t) => {
    const { peer, uri, rootUri, file, textDocument, open, change } = workspace(t);
    const { capabilities } = await peer.initialize(
      {
        ...rich,
        general: { positionEncodings: ["other", encoding, "utf-8"] },
      },
      rootUri,
    );
    assert.equal(capabilities.positionEncoding, encoding);
    assert(
      typeof capabilities.textDocumentSync === "object" &&
        capabilities.textDocumentSync.change === 2,
    );
    assert(
      typeof capabilities.renameProvider === "object" &&
        capabilities.renameProvider.prepareProvider,
    );
    assert(capabilities.codeActionProvider);
    const provider = capabilities.semanticTokensProvider;
    assert(provider?.full && provider.range);
    assert(provider.legend.tokenTypes.every((type) => tokenTypes.includes(type)));
    assert.deepEqual(provider.legend.tokenModifiers, []);
    open(source);
    const call = span(8, column, column + 4);
    const here = { textDocument, position: call.start };
    const hover = await peer.request<Hover>("textDocument/hover", here);
    assert.deepEqual(hover.range, call);
    assert(typeof hover.contents === "object" && "kind" in hover.contents);
    assert.equal(hover.contents.kind, "markdown");
    assert.match(hover.contents.value, /Keep the original text/);
    const definition = await peer.request<Location | Location[]>("textDocument/definition", here);
    assert.deepEqual([definition].flat(), [{ uri, range: declaration }]);
    const refs = await peer.request<Location[]>("textDocument/references", {
      ...here,
      context: { includeDeclaration: false },
    });
    assert.deepEqual(refs, [{ uri, range: call }]);
    const highlights = await peer.request<DocumentHighlight[]>(
      "textDocument/documentHighlight",
      here,
    );
    assert.deepEqual(
      highlights.map((h) => h.range).sort((a, b) => a.start.line - b.start.line),
      [declaration, call],
    );
    const selections = await peer.request<SelectionRange[]>("textDocument/selectionRange", {
      textDocument,
      positions: [call.start, declaration.start],
    });
    assert.deepEqual(
      selections.map((s) => s.range),
      [call, declaration],
    );
    const symbols = await peer.request<DocumentSymbol[]>("textDocument/documentSymbol", {
      textDocument,
    });
    assert.deepEqual(symbols.find((s) => s.name === "echo")?.selectionRange, declaration);
    const folds = await peer.request<FoldingRange[]>("textDocument/foldingRange", { textDocument });
    assert(folds.some((f) => f.startLine === 3 && f.endLine > 3));
    const completion = await peer.request<CompletionList>("textDocument/completion", {
      textDocument,
      position: { line: 8, character: column + 2 },
    });
    assert(completion.items.some((item) => item.label === "echo"));
    const help = await peer.request<SignatureHelp>("textDocument/signatureHelp", {
      textDocument,
      position: { line: 8, character: column + 5 },
    });
    const signature = help.signatures[0];
    const label = signature?.parameters?.[0]?.label;
    assert(signature && Array.isArray(label));
    assert.equal(signature.label.slice(...label), "value: str");
    tokens(
      await peer.request("textDocument/semanticTokens/full", { textDocument }),
      provider.legend,
      column,
    );
    tokens(
      await peer.request("textDocument/semanticTokens/range", { textDocument, range: call }),
      provider.legend,
      column,
    );
    const actions = await peer.request<CodeAction[]>("textDocument/codeAction", {
      textDocument,
      range: span(4, 5, 11),
      context: { diagnostics: [], only: ["refactor"] },
    });
    assert.deepEqual(actions[0]?.edit?.documentChanges, [
      {
        textDocument: { uri, version: 1 },
        edits: [{ range: span(4, 5, 11), newText: `\${value}` }],
      },
    ]);

    // The third edit addresses the text after the second edit added four spaces.
    change(
      4,
      { range: declaration, text: "repeat" },
      { range: span(8, 0, 0), text: "    " },
      { range: span(8, column + 4, column + 8), text: "repeat" },
    );
    change(3, { text: disk });
    peer.notify("textDocument/didSave", { textDocument });
    const shifted = span(8, column + 4, column + 10);
    const target = { textDocument, position: shifted.start };
    const prepared = await peer.request<Range | { range: Range }>(
      "textDocument/prepareRename",
      target,
    );
    assert.deepEqual("range" in prepared ? prepared.range : prepared, shifted);
    const edit = await peer.request<WorkspaceEdit>("textDocument/rename", {
      ...target,
      newName: "again",
    });
    const changes = edit.documentChanges;
    assert(changes?.length === 1 && changes[0] && "edits" in changes[0]);
    assert.deepEqual(changes[0].textDocument, { uri, version: 4 });
    assert.deepEqual(
      changes[0].edits.sort((a, b) => a.range.start.line - b.range.start.line),
      [
        { range: span(3, 7, 13), newText: "again" },
        { range: shifted, newText: "again" },
      ],
    );
    assert.equal(readFileSync(file, "utf8"), disk);
    await peer.close();
  });
}

test("flat symbols, plain text and plain workspace edits with a minimal client", async (t) => {
  const { peer, uri, rootUri, textDocument, open } = workspace(t);
  await peer.initialize({}, rootUri);
  open(source);
  const list = await peer.request<SymbolInformation[]>("textDocument/documentSymbol", {
    textDocument,
  });
  assert.equal(list.find((s) => s.name === "echo")?.location.uri, uri);
  const here = { textDocument, position: { line: 8, character: 21 } };
  const hover = await peer.request<Hover>("textDocument/hover", here);
  assert(typeof hover.contents === "object" && "kind" in hover.contents);
  assert.equal(hover.contents.kind, "plaintext");
  const edit = await peer.request<WorkspaceEdit>("textDocument/rename", {
    ...here,
    newName: "repeat",
  });
  assert.equal(edit.documentChanges, undefined);
  assert.deepEqual(
    edit.changes?.[uri]?.sort((a, b) => a.range.start.line - b.range.start.line),
    [
      { range: declaration, newText: "repeat" },
      { range: span(8, 20, 24), newText: "repeat" },
    ],
  );
  await peer.close();
});

test("diagnostics clear after repair and on close, then version numbers may restart", async (t) => {
  const { peer, uri, rootUri, textDocument, open, change } = workspace(t);
  await peer.initialize(rich, rootUri);
  const diagnostics = (version: number) =>
    peer.nextNotification<PublishDiagnosticsParams>(
      diagnostic,
      (params) => params.uri === uri && params.version === version,
    );
  const invalid = "namespace wire\npub fn unfinished(\n";
  open(invalid);
  const initial = await diagnostics(1);
  assert(
    initial.diagnostics.some(
      (d) => d.severity === 1 && typeof d.message === "string" && d.message.length > 0,
    ),
  );
  change(2, { text: source });
  assert.deepEqual((await diagnostics(2)).diagnostics, []);
  change(3, { text: invalid });
  assert((await diagnostics(3)).diagnostics.length > 0);
  peer.notify("textDocument/didClose", { textDocument });
  await peer.nextNotification<PublishDiagnosticsParams>(
    diagnostic,
    (params) => params.uri === uri && params.diagnostics.length === 0,
  );
  open(source);
  change(2, { text: disk.replace("old", "reopened") });
  const symbols = await peer.request<DocumentSymbol[]>("textDocument/documentSymbol", {
    textDocument,
  });
  assert(symbols.some((s) => s.name === "reopened"));
  await peer.close();
});

test("a malformed edit invalidates the snapshot until a full replacement", async (t) => {
  const { peer, rootUri, textDocument, open, change } = workspace(t);
  await peer.initialize(rich, rootUri);
  open(source);
  const outline = () =>
    peer.request<DocumentSymbol[] | null>("textDocument/documentSymbol", { textDocument });
  assert((await outline())?.some((s) => s.name === "echo"));
  // The second patch splits the UTF-16 surrogate pair on the assertion line.
  change(2, { range: declaration, text: "partial" }, { range: span(8, 13, 13), text: "!" });
  assert.equal((await outline())?.length ?? 0, 0);
  change(3, { range: declaration, text: "stale" });
  assert.equal((await outline())?.length ?? 0, 0);
  change(4, { text: source }, { range: declaration, text: "restored" });
  assert((await outline())?.some((s) => s.name === "restored"));
  await peer.close();
});

test("cross-file navigation and versioned rename follow open and closed documents", async (t) => {
  const { peer, uri, rootUri, textDocument, file, open } = workspace(t);
  const caller = { uri: `${rootUri}/caller.blood` };
  const text = "namespace wire\npub fn call() -> i64 { old() }\n";
  const start = text.split("\n")[1]?.indexOf("old");
  assert(start !== undefined && start > 0);
  const call = span(1, start, start + 3);
  const target = { textDocument: caller, position: call.start };
  await peer.initialize(rich, rootUri);
  peer.notify("textDocument/didOpen", {
    textDocument: { ...caller, languageId: "blood", version: 7, text },
  });
  const definition = async () => {
    const result = await peer.request<Location | Location[]>("textDocument/definition", target);
    return [result].flat();
  };
  // Closed files use canonical disk identity. When a document opens, its
  // editor URI takes precedence even if TMPDIR traverses a symlink.
  const diskUri = pathToFileURL(realpathSync(file)).href;
  const location = { uri: diskUri, range: span(1, 7, 10) };
  assert.deepEqual(await definition(), [location]);
  const edit = await peer.request<WorkspaceEdit>("textDocument/rename", {
    ...target,
    newName: "fresh",
  });
  const edits = new Map(
    edit.documentChanges?.map((change) => {
      assert("edits" in change);
      return [change.textDocument.uri, change];
    }),
  );
  assert.equal(edits.size, 2);
  assert.deepEqual(edits.get(diskUri), {
    textDocument: { uri: diskUri, version: null },
    edits: [{ newText: "fresh", range: location.range }],
  });
  assert.deepEqual(edits.get(caller.uri), {
    textDocument: { ...caller, version: 7 },
    edits: [{ newText: "fresh", range: call }],
  });
  open(`\n${disk}`);
  assert.deepEqual(await definition(), [{ uri, range: span(2, 7, 10) }]);
  peer.notify("textDocument/didClose", { textDocument });
  assert.deepEqual(await definition(), [location]);
  await peer.close();
});

test("a newer full snapshot recovers an unsynchronized document despite a malformed discarded prefix", async (t) => {
  const { peer, textDocument, rootUri, open } = workspace(t);
  await peer.initialize(rich, rootUri);
  open("pub fn original() {}");
  peer.notify("textDocument/didChange", {
    textDocument: { ...textDocument, version: 2 },
    contentChanges: [{ range: null, text: "?" }],
  });
  assert.equal(await peer.request("textDocument/documentSymbol", { textDocument }), null);
  peer.notify("textDocument/didChange", {
    textDocument: { ...textDocument, version: 3 },
    contentChanges: [null, { range: {}, text: "discarded" }, { text: "pub fn recovered() {}" }],
  });
  const symbols = await peer.request<DocumentSymbol[]>("textDocument/documentSymbol", {
    textDocument,
  });
  assert.deepEqual(
    symbols.map((s) => s.name),
    ["recovered"],
  );
  await peer.close();
});
