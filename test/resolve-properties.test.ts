import assert from "node:assert/strict";
import { test } from "node:test";
import { type SemanticFile, SemanticIndex } from "../src/resolve.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";

await initializeSyntax();

function file(uri: string, source: string): SemanticFile {
  const syntax = parseSyntax(source);
  assert(syntax.complete, source.slice(0, 256));
  return { uri, source, ...syntax, packageId: "model", version: 1, writable: true };
}

function build(files: Iterable<SemanticFile>) {
  const index = new SemanticIndex();
  for (const f of files) index.update(f);
  index.setComplete(true);
  return index;
}

// Hand-written simultaneous scope stack. Each column is a token in the
// generated program. Columns 0, 1 and 3 are the declaration sites.
const candidates = [[0], [1], [0], [3], [1, 0], [1, 0], [3, 1, 0], [3, 1, 0], [3, 1, 0]];

function relation(names: string[]) {
  return candidates.map((stack, i) => stack.find((j) => names[j] === names[i]));
}

test("all accepted rewrites of two sequential lets preserve every binding", () => {
  let checked = 0;
  let accepted = 0;
  for (const p of "xyz")
    for (const a of "xyz")
      for (const b of "xyz") {
        const source = `fn f(${p}:u64) -> u64 { let ${a} = ${p}; let ${b} = ${p} + ${a}; ${p} + ${a} + ${b} }`;
        const index = build([file("a", source)]);
        const words = [...source.matchAll(/\b[xyzw]\b/g)];
        const names = words.map((m) => m[0]);
        const expected = relation(names);
        const actual = words.map((m) =>
          words.findIndex(
            (v) => v.index === index.resolveAt("a", m.index)?.symbol?.selection.start,
          ),
        );
        assert.deepEqual(actual, expected, source);
        for (const target of [0, 1, 3])
          for (const name of "xyzw") {
            if (names[target] === name) continue;
            const pos = words[target]?.index;
            assert(pos !== undefined);
            const result = index.rename("a", pos, name);
            checked++;
            if (!result.ok) {
              assert.notEqual(name, "w", "fresh name refused");
              continue;
            }
            accepted++;
            const updated = names.map((word, i) => (expected[i] === target ? name : word));
            assert.deepEqual(relation(updated), expected, JSON.stringify({ source, target, name }));
            const starts = result.edits.map((e) => e.start);
            assert.deepEqual(
              starts,
              words.filter((_, i) => expected[i] === target).map((m) => m.index),
            );
          }
      }
  assert.equal(checked, 243);
  assert(accepted >= 81 && accepted < checked);
});

test("updating and removing definitions is equivalent to a fresh index", () => {
  const alternatives = [
    file("a", "namespace p\nstruct A { field: u64 }\nfn A.get(a: A) -> u64 { a.field }"),
    file("a", "namespace q\nstruct A { label: str }\nfn A.get(a: A) -> str { a.label }"),
    file("b", "namespace p\nfn use(a: A) -> u64 { a.get() + a.field }"),
    file("b", "namespace q\nfn use(a: A) -> str { a.get() }"),
    file("c", "namespace p\npriv fn get() {}"),
    file("c", "namespace q\nenum E { One, Two }"),
  ];
  const live = build([]);
  const current = new Map<string, SemanticFile>();
  let seed = 2026;
  for (let step = 0; step < 96; step++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const choice = alternatives[seed % alternatives.length];
    assert(choice);
    if (seed % 5 === 0) {
      current.delete(choice.uri);
      live.remove(choice.uri);
    } else {
      current.set(choice.uri, choice);
      live.update(choice);
    }
    const fresh = build(current.values());
    function snapshot(index: SemanticIndex) {
      return [
        index.namespaces(),
        index.symbols().map((s) => [
          s.qualifiedName,
          s.id,
          index
            .membersOf(s.id)
            .map((m) => m.id)
            .sort(),
        ]),
        ...["a", "b", "c"].map((uri) =>
          index.occurrences(uri).map((o) => [o.start, o.end, o.symbol?.id]),
        ),
      ];
    }
    assert.deepEqual(snapshot(live), snapshot(fresh), `step ${step}`);
  }
});

test("long shadow chains resolve their own initializer to the previous binder", () => {
  const count = 1024;
  const source = `fn f(x:u64) -> u64 { ${"let x=x+1; ".repeat(count)} x }`;
  const index = build([file("a", source)]);
  const all = index.occurrences("a").filter((o) => o.symbol?.name === "x");
  const defs = all.filter((o) => o.declaration);
  const refs = all.filter((o) => !o.declaration);
  assert.equal(defs.length, count + 1);
  assert.deepEqual(
    refs.map((o) => o.symbol?.id),
    defs.map((o) => o.symbol?.id),
  );
});

test("extreme dotted paths disable edits without recursion in the index", () => {
  const source = `namespace ${"segment.".repeat(400)}tail\nfn f() {}`;
  const index = build([{ ...file("a", "fn f() {}"), source, ...parseSyntax(source) }]);
  assert(!index.rename("a", source.lastIndexOf("f()"), "g").ok);
});

test("wide nominal records and repeated ambiguous definitions", () => {
  const fields = Array.from({ length: 768 }, (_, i) => `n${i}:u64`).join(", ");
  const uses = "let _ = r.n767; ".repeat(400);
  const source = `struct Row { ${fields} }\nfn f(r:Row) { ${uses} }`;
  const index = build([file("a", source)]);
  const field = index.resolveAt("a", source.indexOf("n767"))?.symbol;
  assert(field);
  assert.equal(index.references(field.id, false).length, 400);
  const duplicates = "fn repeated() {}\n".repeat(512);
  const calls = "repeated(); ".repeat(256);
  const other = `${duplicates}fn run() { ${calls} }`;
  index.update(file("b", other));
  assert.equal(index.duplicateDeclarations("b").length, 512);
  for (const hit of index.occurrences("b"))
    if (!hit.declaration) assert.equal(hit.symbol, undefined);
});
