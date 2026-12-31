// After npm run build, pass the root of a local Blood checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { codeActions } from "../dist/actions.js";
import { SemanticIndex } from "../dist/resolve.js";
import { semanticLegend, semanticTokens } from "../dist/semantic.js";
import { initializeSyntax, parseSyntax } from "../dist/syntax.js";
import { Text } from "../dist/text.js";

const root = process.argv[2];
assert(root, "Pass the root of a local Blood checkout");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const files = git(
  "ls-files",
  "-z",
  "--",
  "skills/blood/examples/*.blood",
  "compiler/syntax/*.blood",
)
  .split("\0")
  .filter(Boolean);
assert(files.length > 0, "No tracked examples found");
const report = {
  revision: git("rev-parse", "HEAD").trim(),
  files: files.length,
  bytes: 0,
  tokens: 0,
  rewrites: 0,
};

function normalize(source, data) {
  assert.equal(data.length % 5, 0);
  const tokens = [];
  let row = 0,
    column = 0,
    previous = 0;
  for (let i = 0; i < data.length; i += 5) {
    const dr = data[i],
      dc = data[i + 1],
      width = data[i + 2];
    assert(dr >= 0 && dc >= 0 && width > 0);
    row += dr;
    column = dr ? dc : column + dc;
    const start = source.offsetAt({ line: row, character: column });
    const end = source.offsetAt({ line: row, character: column + width });
    assert(start >= previous && end > start && end <= source.lineEnd(row));
    assert.equal(source.positionAt(start).character, column);
    assert.equal(source.positionAt(end).character, column + width);
    assert(semanticLegend.tokenTypes[data[i + 3]]);
    assert(data[i + 4] >= 0 && data[i + 4] < 2 ** semanticLegend.tokenModifiers.length);
    tokens.push(start, end, data[i + 3], data[i + 4]);
    previous = end;
  }
  return tokens;
}

// No source is written. Apply all offered interpolation edits to a copy.
// This sample consists of checked programs, so a quick fix deserves investigation.
function rewrites(doc, syntax) {
  const { uri, source } = doc;
  const range = source.range({ start: 0, end: source.text.length });
  const actions = codeActions(
    doc,
    syntax,
    { textDocument: { uri }, range, context: { diagnostics: [] } },
    [],
    true,
  );
  let text = source.text,
    previous = text.length;
  for (const action of actions.reverse()) {
    assert.equal(action.kind, "refactor.rewrite", uri);
    const edit = action.edit.documentChanges[0].edits[0];
    const { start, end } = source.span(edit.range);
    assert(start < end && end <= previous);
    const before = text.slice(start, end);
    assert.equal(before.replace(/[{}]/g, ""), edit.newText.replace(/[{}]/g, ""));
    text = text.slice(0, start) + edit.newText + text.slice(end);
    previous = start;
  }
  if (actions.length) assert(parseSyntax(text).complete, uri);
  return actions.length;
}

await initializeSyntax();
for (const file of files) {
  const path = resolve(root, file);
  const uri = pathToFileURL(path).href;
  const text = readFileSync(path, "utf8");
  const syntax = parseSyntax(text);
  assert(syntax.complete, uri);
  report.bytes += Buffer.byteLength(text);
  const index = new SemanticIndex();
  index.update({
    uri,
    version: 1,
    writable: true,
    packageId: "survey",
    source: text,
    declarations: syntax.declarations,
    root: syntax.root,
    complete: syntax.complete,
  });
  let reference;
  for (const encoding of ["utf-16", "utf-8", "utf-32"]) {
    const source = new Text(text, encoding);
    const doc = { uri, version: 1, source };
    const { data } = semanticTokens(doc, syntax, index);
    const tokens = normalize(source, data);
    if (!reference) {
      reference = tokens;
      report.tokens += data.length / 5;
      report.rewrites += rewrites(doc, syntax);
    } else assert.deepEqual(tokens, reference, uri);
  }
}
console.log(JSON.stringify(report, null, 2));
