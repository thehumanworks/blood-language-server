import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeSyntax, parseSyntax, type SyntaxNode } from "../src/syntax.js";
import { packTree, unpackTree } from "../src/transfer.js";

test("worker transfer preserves all distinct syntax and missing token roles", async () => {
  await initializeSyntax();
  const sources = [
    "",
    "fn unfinished(x:i64) { let k = x; name(1,",
    "namespace shop\n/// 💬\npub struct Row { field: u64, name: str }",
    'fn text(x:str) -> str { "hello $x" }',
    "fn f<T>() { let x = f<>; if { ( + }",
    `fn nested(){ ${"(".repeat(90)}123${")".repeat(90)} }`,
    Array.from({ length: 1000 }, (_, i) => `fn f${i}(x:i64) -> i64 { x }`).join("\n"),
  ];
  for (const source of sources) {
    const original = parseSyntax(source);
    const packet = packTree(original);
    const cloned = structuredClone(packet, { transfer: [packet.data.buffer] });
    assert.equal(packet.data.byteLength, 0);
    const restored = unpackTree(cloned);
    assert.deepEqual(restored, original);
    const nodes = new Set<SyntaxNode>();
    function walk(node: SyntaxNode) {
      nodes.add(node);
      for (const child of node.children) walk(child);
    }
    walk(restored.root);
    for (const token of restored.tokens) assert(nodes.has(token));
  }
});
