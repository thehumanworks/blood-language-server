import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import type {
  CompletionList,
  PublishDiagnosticsParams,
  SymbolInformation,
} from "vscode-languageserver-protocol";
import { Peer } from "./peer.js";

function project(t: TestContext, ...flags: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blood stat #")));
  const peer = Peer.spawn(process.execPath, ["dist/cli.js", "--stdio", ...flags]);
  t.after(() => {
    peer.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const write = (name: string, text: string) => writeFileSync(join(root, name), text);
  write("package.blood", 'Package { name:"demo" }');
  const uri = (name: string) => pathToFileURL(join(root, name)).href;
  const textDocument = { uri: uri("main.blood") };
  const open = (text: string) =>
    peer.notify("textDocument/didOpen", {
      textDocument: { ...textDocument, languageId: "blood", version: 1, text },
    });
  const change = (version: number, text: string) =>
    peer.notify("textDocument/didChange", {
      textDocument: { ...textDocument, version },
      contentChanges: [{ text }],
    });
  const reports = (filter: (p: PublishDiagnosticsParams) => boolean) =>
    peer.nextNotification<PublishDiagnosticsParams>(
      "textDocument/publishDiagnostics",
      (p) => p.uri === textDocument.uri && filter(p),
    );
  return {
    peer,
    rootUri: pathToFileURL(root).href,
    uri,
    textDocument,
    write,
    open,
    change,
    reports,
  };
}

for (const extended of [true, false]) {
  test(`completion follows the ${extended ? "negotiated" : "legacy"} kind vocabulary`, async (t) => {
    const { peer, rootUri, textDocument, open } = project(t);
    await peer.initialize(
      extended ? { textDocument: { completion: { completionItemKind: { valueSet: [22] } } } } : {},
      rootUri,
    );
    const source = "namespace demo\npub struct Row { num: u64 }\npub fn main() { Row }";
    open(source);
    const list = await peer.request<CompletionList>("textDocument/completion", {
      textDocument,
      position: { line: 2, character: 18 },
    });
    assert.equal(list.items.find((item) => item.label === "Row")?.kind, extended ? 22 : 7);
    assert(
      list.items.every((item) => !item.kind || (extended ? item.kind === 22 : item.kind <= 18)),
    );
    await peer.close();
  });
}

test("duplicate declarations are refreshed on disk changes and cleared on repair", async (t) => {
  const { peer, rootUri, write, open, reports, uri } = project(t);
  const same = "namespace demo\npub fn same() {}";
  write("lib.blood", same);
  await peer.initialize(
    { textDocument: { publishDiagnostics: { versionSupport: true } } },
    rootUri,
  );
  open(same);
  const errors = await reports((p) => p.diagnostics.some((d) => d.code === "duplicate_definition"));
  assert.equal(errors.version, 1);
  assert.deepEqual(errors.diagnostics[0]?.range, {
    start: { line: 1, character: 7 },
    end: { line: 1, character: 11 },
  });
  const editSibling = (source: string) => {
    write("lib.blood", source);
    peer.notify("workspace/didChangeWatchedFiles", {
      changes: [{ type: 2, uri: uri("lib.blood") }],
    });
  };
  editSibling(same.replace("same", "other"));
  await reports((p) => p.version === 1 && !p.diagnostics.length);
  const list = await peer.request<SymbolInformation[]>("workspace/symbol", { query: "other" });
  assert.deepEqual(
    list.map((s) => s.location.uri),
    [uri("lib.blood")],
  );
  editSibling('namespace demo\ntest "same" { assert true }');
  const collision = await reports((p) =>
    p.diagnostics.some((d) => d.code === "duplicate_definition"),
  );
  assert.deepEqual(collision.diagnostics[0]?.range, errors.diagnostics[0]?.range);
  editSibling('namespace demo\ntest "other" { assert true }');
  await reports((p) => p.version === 1 && !p.diagnostics.length);
  await peer.close();
});

test("project rename refuses unreported new files until rescanned", async (t) => {
  const { peer, rootUri, textDocument, write, open, uri } = project(t);
  await peer.initialize({}, rootUri);
  open("namespace demo\npub fn first() {}");
  const here = { textDocument, position: { line: 1, character: 8 } };
  await peer.request("textDocument/definition", here);
  write("other.🩸", "namespace demo\nfn caller() { first() }");
  const rename = () =>
    peer.request<{ changes: Record<string, unknown[]> }>("textDocument/rename", {
      ...here,
      newName: "second",
    });
  await assert.rejects(rename(), { code: -32803 });
  const result = await rename();
  assert.deepEqual(Object.keys(result.changes).sort(), [uri("main.blood"), uri("other.🩸")].sort());
  await peer.close();
});

test("superseded and oversized buffers recover on full replacement", async (t) => {
  const { peer, rootUri, textDocument, open, change, reports } = project(t);
  await peer.initialize(
    { textDocument: { publishDiagnostics: { versionSupport: true } } },
    rootUri,
  );
  open(" ".repeat(2 * 1024 * 1024 + 1));
  await reports((p) => p.version === 1 && p.diagnostics[0]?.code === "syntax.limit");
  change(2, "fn trial(){".repeat(30000));
  for (let version = 3; version < 24; version++) change(version, `pub fn before${version}(`);
  change(24, "pub fn recovered() {}");
  const result = await peer.request<SymbolInformation[]>("textDocument/documentSymbol", {
    textDocument,
  });
  assert.deepEqual(
    result.map((s) => s.name),
    ["recovered"],
  );
  await reports((p) => p.version === 24 && !p.diagnostics.length);
  await peer.close();
});

test("native diagnostics use client encoding, source version and clear on valid edits", {
  skip: !process.env.BLOOD_BIN,
}, async (t) => {
  const { peer, rootUri, open, change, reports } = project(
    t,
    "--blood",
    process.env.BLOOD_BIN as string,
  );
  await peer.initialize(
    {
      general: { positionEncodings: ["utf-8"] },
      textDocument: { publishDiagnostics: { versionSupport: true } },
    },
    rootUri,
  );
  const prefix = 'pub fn main() -> i64 { let _ = "😀点"; ';
  open(`namespace demo\r\n${prefix}greeting() }`);
  const initial = await reports((p) =>
    p.diagnostics.some((d) => d.source === "blood" && d.code === "unbound_name"),
  );
  assert.equal(initial.version, 1);
  const start = Buffer.byteLength(prefix);
  assert.deepEqual(initial.diagnostics[0]?.range, {
    start: { line: 1, character: start },
    end: { line: 1, character: start + 10 },
  });
  change(2, `namespace demo\r\n${prefix}3 }`);
  await reports((p) => p.version === 2 && !p.diagnostics.length);
  await peer.close();
});

test("the first interactive requests resolve sibling declarations during startup", async (t) => {
  const { peer, rootUri, textDocument, write, open } = project(t);
  for (let i = 0; i < 6; i++) {
    const functions = Array.from(
      { length: 64 },
      (_, n) => `fn filler_${i}_${n}(x:u64)->u64 { x + ${n} }`,
    );
    write(`module_${i}.blood`, ["namespace shop.cart", ...functions].join("\n"));
  }
  write("z-last.blood", "namespace shop.cart\n/// Total.\npub fn add(x:u64,y:u64)->u64 { x+y }");
  await peer.initialize({}, rootUri);
  const line = "fn main() -> u64 { shop.cart.add(1, 2) }";
  open(`namespace demo\n${line}`);
  const position = { line: 1, character: line.indexOf("add") };
  const here = { textDocument, position };
  const [hover, list, help] = await Promise.all([
    peer.request("textDocument/hover", here),
    peer.request<CompletionList>("textDocument/completion", here),
    peer.request("textDocument/signatureHelp", {
      textDocument,
      position: { ...position, character: position.character + 4 },
    }),
  ]);
  assert(hover);
  assert(list.items.some((item) => item.label === "add"));
  assert(help);
  await peer.close();
});
