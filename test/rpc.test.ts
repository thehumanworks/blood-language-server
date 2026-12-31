import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameReader, frame } from "../src/rpc.js";

test("every two-chunk split and one byte per chunk preserve a stream", () => {
  const bodies = [
    { jsonrpc: "2.0", id: "1", method: "🐈" },
    { jsonrpc: "2.0", method: "doc", params: { text: "ö" } },
    { jsonrpc: "2.0", id: 1, method: "next" },
  ];
  const bytes = Buffer.concat(bodies.map(frame));
  function check(chunks: Buffer[]) {
    const reader = new FrameReader();
    const seen = chunks.flatMap((chunk) =>
      [...reader.push(chunk)].map((b) => JSON.parse(b.toString("utf8"))),
    );
    assert.deepEqual(seen, bodies);
    assert.equal(reader.partial, false);
  }
  check(Array.from(bytes, (byte) => Buffer.from([byte])));
  for (let i = 0; i <= bytes.length; i++) check([bytes.subarray(0, i), bytes.subarray(i)]);
});

test("reject ambiguous or oversized framing before allocating a body", () => {
  for (const header of [
    "A".repeat(9000),
    "Content-Length: -2",
    "Content-Length: 41xyz",
    "Content-Length: 1\r\nContent-Length: 1",
    "X: y",
    "Content-Length: 42",
    "Content-Type: application/json; charset=latin1\r\nContent-Length: 1",
  ]) {
    assert.throws(() => [...new FrameReader(41).push(Buffer.from(`${header}\r\n\r\n`))]);
  }
});
