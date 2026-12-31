import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { TextEdit } from "vscode-languageserver-protocol";
import { formatDocument, formatterError, replacement } from "../src/format.js";
import { type Overlay, Text } from "../src/text.js";

const runner = { executable: resolve("test/fixtures/format.mjs") };
const options = { insertSpaces: true, tabSize: 2 };

test("formatter errors preserve well-formed Unicode when clipping long messages", () => {
  const error = formatterError(2, `x${"🩸".repeat(600)}`);
  assert(error.message.isWellFormed());
  assert(error.message.length < 1100);
});

function document(name: string, text = 'fn f(){ "🎹" }'): Overlay {
  const uri = pathToFileURL(resolve(`${name}.blood`)).href;
  return { uri, version: 1, source: new Text(text) };
}

function apply(source: Text, edits: TextEdit[]): string {
  return source.apply(edits.map(({ range, newText }) => ({ range, text: newText }))).text;
}

function* strings(depth: number, prefix = ""): Generator<string> {
  yield prefix;
  if (depth > 0) {
    for (const c of ["a", "é", "🌱", "🌲", "\r", "\n"]) yield* strings(depth - 1, prefix + c);
  }
}

test("one edit matches the independent scalar and CRLF model", () => {
  const texts = [...strings(3)].map((text) => ({ text, atoms: text.match(/\r\n|./gsu) ?? [] }));
  for (const a of texts) {
    const source = new Text(a.text);
    for (const b of texts) {
      const edits = replacement(source, b.text);
      assert.equal(apply(source, edits), b.text);
      if (a.text === b.text) {
        assert.deepEqual(edits, []);
        continue;
      }
      let left = 0,
        right = 0;
      while (left < a.atoms.length && a.atoms[left] === b.atoms[left]) ++left;
      while (
        left + right < Math.min(a.atoms.length, b.atoms.length) &&
        a.atoms.at(-right - 1) === b.atoms.at(-right - 1)
      )
        ++right;
      assert.equal(edits.length, 1);
      const edit = edits[0];
      assert(edit);
      assert.equal(edit.newText, b.atoms.slice(left, b.atoms.length - right).join(""));
      const { start, end } = source.span(edit.range);
      assert.equal(start, a.atoms.slice(0, left).join("").length);
      assert.equal(end, a.atoms.slice(0, a.atoms.length - right).join("").length);
    }
  }
});

test("edits use the selected wire encoding", () => {
  assert.throws(() => replacement(new Text(""), "\udc00"), /Malformed/);
  for (const encoding of ["utf-8", "utf-16", "utf-32"] as const) {
    const source = new Text("🩸π🌱\r\nx", encoding);
    const next = "🩸π🌲\nx";
    const edits = replacement(source, next);
    assert.equal(apply(source, edits), next);
    assert.equal(edits[0]?.newText, "🌲\n");
  }
});

test("the formatter gets the unsaved buffer and exact virtual path as separate arguments", async () => {
  const name = "space # $PATH ; (hi) Ω";
  const overlay = document(name);
  const formatted = await formatDocument(overlay, options, runner);
  assert.deepEqual(JSON.parse(apply(overlay.source, formatted)), {
    args: [
      "--stdin-filepath",
      resolve(`${name}.blood`),
      "--indent-width",
      "2",
      "--no-use-tabs",
      "-",
    ],
    input: overlay.source.text,
  });
  const tabs = await formatDocument(overlay, { tabSize: 12, insertSpaces: false }, runner);
  assert.deepEqual(JSON.parse(apply(overlay.source, tabs)).args, [
    "--stdin-filepath",
    resolve(`${name}.blood`),
    "--use-tabs",
    "-",
  ]);
});

test("unchanged buffers keep the BOM and emptying a whitespace-only buffer is valid", async () => {
  assert.deepEqual(await formatDocument(document("echo", "\uFEFF🎹\r\n"), options, runner), []);
  const whitespace = document("empty", "\r\n  \t ");
  const edits = await formatDocument(whitespace, options, runner);
  assert.equal(apply(whitespace.source, edits), "");
});

test("failed processes, corrupt output, invalid locations and limits yield no edits", async () => {
  await assert.rejects(formatDocument(document("rejected"), options, runner), /Bad input/);
  await assert.rejects(formatDocument(document("binary"), options, runner), /UTF-8/);
  await assert.rejects(formatDocument(document("empty"), options, runner), /empty/);
  await assert.rejects(
    formatDocument(document("trim", "\uFEFFfn f() {}"), options, runner),
    /byte order mark/,
  );
  await assert.rejects(
    formatDocument(document("verbose"), options, { ...runner, maxBytes: 200 }),
    /output limit/,
  );
  await assert.rejects(
    formatDocument(document("echo"), options, { ...runner, maxBytes: 1 }),
    /output limit/,
  );
  await assert.rejects(
    formatDocument(document("echo"), options, { ...runner, timeoutMs: 0 }),
    /limits/,
  );
  await assert.rejects(
    formatDocument({ ...document("echo"), uri: "untitled:test" }, options, runner),
    /local file/,
  );
  await assert.rejects(
    formatDocument(document("echo"), options, { executable: "bloodier" }),
    /absolute/,
  );
  await assert.rejects(
    formatDocument(document("echo"), options, {
      executable: resolve("test/fixtures/no-such-binary"),
    }),
    /ENOENT/,
  );
});

test("timeout and cancellation interrupt a hung formatter", async () => {
  const overlay = document("hang");
  await assert.rejects(
    formatDocument(overlay, options, { ...runner, timeoutMs: 100 }),
    /timed out/,
  );
  const controller = new AbortController();
  const job = formatDocument(overlay, options, runner, controller.signal);
  controller.abort(new Error("cancelled"));
  await assert.rejects(job, /cancelled/);
  await assert.rejects(formatDocument(overlay, options, runner, controller.signal), /cancelled/);
});

const executable = process.env.BLOODIER_EXECUTABLE;
test("real Bloodier formats an unsaved buffer and reaches a fixed point", {
  skip: !executable,
}, async () => {
  assert(executable);
  const overlay = document("not on disk", '\uFEFFfn f(){\r\nlet x="🍁"\r\nx\r\n}\r\n');
  const edits = await formatDocument(overlay, options, { executable });
  const formatted = apply(overlay.source, edits);
  assert.equal(formatted, '\uFEFFfn f() {\r\n  let x = "🍁"\r\n  x\r\n}\r\n');
  const result = { ...overlay, source: new Text(formatted), version: 2 };
  assert.deepEqual(await formatDocument(result, options, { executable }), []);
});
