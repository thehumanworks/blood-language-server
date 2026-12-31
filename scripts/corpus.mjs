// Exercise the production Wasm adapter over a tracked upstream checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initializeSyntax, parseSyntax, selectionSpans } from "../dist/syntax.js";

const [root, prefix = ""] = process.argv.slice(2);
assert(root, "Pass a Blood checkout and optionally a relative path prefix");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const revision = git("rev-parse", "HEAD").trim();
const files = git("ls-files", "-z", "--", "*.blood")
  .split("\0")
  .filter((file) => file.length > 0 && file.startsWith(prefix));
assert(files.length > 0, "No tracked .blood files");

await initializeSyntax();
const start = performance.now();
const durations = [];
const totals = {
  files: files.length,
  bytes: 0,
  complete: 0,
  invalid: 0,
  nodes: 0,
  tokens: 0,
  declarations: 0,
  maxDepth: 0,
};
let largest = { file: "", bytes: 0, ms: 0 };
let slowest = largest;
let maxSampledRSS = process.memoryUsage.rss();
for (const file of files) {
  const raw = readFileSync(join(root, file));
  const text = raw.toString("utf8");
  const t0 = performance.now();
  const syntax = parseSyntax(text, { timeoutMs: 30_000 });
  const ms = performance.now() - t0;
  const sample = { file, bytes: raw.length, ms };
  if (ms > slowest.ms) slowest = sample;
  if (raw.length > largest.bytes) largest = sample;
  durations.push(ms);
  maxSampledRSS = Math.max(maxSampledRSS, process.memoryUsage.rss());
  if (durations.length % 250 === 0) {
    console.error(
      `Parsed ${durations.length}/${files.length}, max sampled RSS ${Math.ceil(maxSampledRSS / 1048576)} MiB`,
    );
  }
  totals.bytes += raw.length;
  totals.tokens += syntax.tokens.length;
  if (syntax.complete) totals.complete++;
  else console.error(file, syntax.diagnostics.slice(0, 2));
  try {
    const boundary = (n) => {
      const before = text.charCodeAt(n - 1);
      const after = text.charCodeAt(n);
      return (
        !(before === 13 && after === 10) &&
        !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
      );
    };
    function within(parent, child) {
      assert(parent.start <= child.start && child.start <= child.end && child.end <= parent.end);
      assert(boundary(child.start) && boundary(child.end));
    }
    function verify(node, depth) {
      totals.nodes++;
      totals.maxDepth = Math.max(totals.maxDepth, depth);
      let end = node.start;
      for (const child of node.children) {
        within(node, child);
        assert(end <= child.start);
        verify(child, depth + 1);
        end = child.end;
      }
    }
    function outline(parent, declarations) {
      for (const decl of declarations) {
        totals.declarations++;
        within(parent, decl);
        within(decl, decl.selection);
        assert(decl.name.length > 0);
        for (const param of decl.parameters ?? []) {
          within(decl, param);
          within(param, param.selection);
          assert.equal(text.slice(param.start, param.end), param.label);
        }
        outline(decl, decl.children);
      }
    }
    assert.equal(syntax.root.start, 0);
    assert.equal(syntax.root.end, text.length);
    verify(syntax.root, 0);
    outline(syntax.root, syntax.declarations);
    for (const fold of syntax.folds) within(syntax.root, fold);
    let previous = 0;
    for (const token of syntax.tokens) {
      assert(previous <= token.start && token.start < token.end);
      if (syntax.complete) assert(!/[^\s\u200B\u2060]/u.test(text.slice(previous, token.start)));
      previous = token.end;
    }
    if (syntax.complete) assert(!/[^\s\u200B\u2060]/u.test(text.slice(previous)));
    for (const offset of [0, text.length >>> 1, text.length]) {
      let span = { start: offset, end: offset };
      for (const selected of selectionSpans(syntax, offset)) {
        assert(selected.start <= span.start && selected.end >= span.end);
        span = selected;
      }
      assert.deepEqual(span, { start: 0, end: text.length });
    }
  } catch (error) {
    totals.invalid++;
    console.error(file, error.message);
  }
}
durations.sort((a, b) => a - b);
const quantile = (p) => durations[Math.floor((durations.length - 1) * p)];
console.log(
  JSON.stringify(
    {
      revision,
      ...totals,
      largest,
      slowest,
      medianMs: quantile(0.5),
      p95Ms: quantile(0.95),
      elapsedMs: performance.now() - start,
      maxSampledRSS,
    },
    null,
    2,
  ),
);
if (totals.invalid || totals.complete !== totals.files) process.exitCode = 1;
