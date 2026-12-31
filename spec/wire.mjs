// Finite model of chunk boundaries, independent of the server and test peer.
import assert from "node:assert/strict";

// Latin-1 is a bijection between byte sequences and strings with codes 0..255.
const bytes = (value) => Buffer.from(JSON.stringify(value)).toString("latin1");
const bodies = [
  bytes({ jsonrpc: "2.0", method: "a", id: 1, params: { name: "🌠é" } }),
  bytes({ jsonrpc: "2.0", method: "b", id: "1" }),
  bytes({ jsonrpc: "2.0", method: "exit" }),
];
const frames = bodies.map(
  (body) => `Content-Length: ${body.length}\r\n\r\n${body}`,
);
const wire = frames.join("");

// Reference state after consuming n bytes, computed using known frame sizes
// without reading any header. No prefix of an incomplete frame is emitted.
function expected(n) {
  let start = 0;
  let count = 0;
  for (const frame of frames) {
    if (start + frame.length > n) break;
    start += frame.length;
    count++;
  }
  return { emitted: bodies.slice(0, count), pending: wire.slice(start, n) };
}

// Transition in the abstract machine. A complete header provides the exact
// byte count to consume. Retain an incomplete record in its entirety.
function advance({ emitted, pending }, chunk) {
  const next = [...emitted];
  let tail = pending + chunk;
  while (true) {
    const header = /^Content-Length: ([0-9]+)\r\n\r\n/.exec(tail);
    if (!header) break;
    const length = header[0].length + Number(header[1]);
    if (tail.length < length) break;
    next.push(tail.slice(header[0].length, length));
    tail = tail.slice(length);
  }
  return { emitted: next, pending: tail };
}

// Each possible partition of the stream follows a path from 0 to wire.length.
// Check all edges between prefix lengths. Equality includes residual bytes,
// so the inductive hypothesis also covers subsequent non-aligned reads.
let edges = 0;
const states = Array.from({ length: wire.length + 1 }, (_, n) => expected(n));
assert.deepEqual(states[0], { emitted: [], pending: "" });
for (let from = 0; from < wire.length; from++) {
  for (let to = from + 1; to <= wire.length; to++) {
    assert.deepEqual(advance(states[from], wire.slice(from, to)), states[to]);
    edges++;
  }
}
assert.deepEqual(states.at(-1), { emitted: bodies, pending: "" });

// Check sensitivity to two mistakes that could lose a request.
const utf16Length = Buffer.from(bodies[0], "latin1").toString("utf8").length;
const short = wire.replace(String(bodies[0].length), String(utf16Length));
assert.notDeepEqual(advance(states[0], short), states.at(-1));
const ids = bodies.slice(0, 2).map((body) => JSON.parse(body).id);
assert.equal(new Set(ids).size, 2);
assert.equal(new Set(ids.map(String)).size, 1);
console.log(`Wire model checked ${edges} edges covering 2^${wire.length - 1} chunkings`);
