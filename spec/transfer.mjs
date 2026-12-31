// A preorder tree is uniquely decodable from a stream of child counts.
// Each record discharges one outstanding slot and creates its children's slots.
// Generate valid prefixes with an independent slot-counting automaton and
// compare against recursive descent. Counts near the bit limits are checked
// separately because the number of trees grows exponentially with size.
import assert from "node:assert/strict";

let cases = 0;
function walk(sequence = [], slots = 1) {
  if (!slots) {
    let next = 0;
    function descend() {
      const n = sequence[next++];
      assert(n !== undefined);
      return Array.from({ length: n }, descend);
    }
    const tree = descend();
    assert.equal(next, sequence.length);
    const original = [];
    function serialize(nodes) {
      original.push(nodes.length);
      for (const child of nodes) serialize(child);
    }
    serialize(tree);
    assert.deepEqual(original, sequence);
    cases++;
    return;
  }
  for (let n = 0; n + slots + sequence.length <= 10; n++) walk([...sequence, n], slots - 1 + n);
}
walk();
assert.equal(cases, 6918);
for (const n of [0, 1, 127, 256, 120000]) {
  for (let flags = 0; flags < 16; flags++) {
    const [word] = Uint32Array.of((n << 4) | flags);
    assert.equal(word >>> 4, n);
    assert.equal(word & 15, flags);
  }
}
for (const name of [0, 1, 32767, 32768, 65534, 65535]) {
  for (let field = 0; field <= 65535; field++) {
    const word = (name | (field << 16)) >>> 0;
    assert.equal(word & 65535, name);
    assert.equal(word >>> 16, field);
  }
}
console.log(`Verified ${cases} ordered trees and transfer flag boundaries`);
