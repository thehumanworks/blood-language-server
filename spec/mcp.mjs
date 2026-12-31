// Finite counterexamples for the formatter preview contract. Use exact values,
// abstracting away digest representation, I/O failures and client transport.
import assert from "node:assert/strict";

const texts = ["f()", "f( )", "f(  )", "g( )"];
const settings = ["", " "];
const format = (text, space) => text.replace(/\( *\)/, `(${space})`);
let traces = 0;
let sourceOnly = 0;
let outputOnly = 0;
let applied = 0;
for (const enabled of [false, true]) {
  for (const original of texts) {
    for (const before of settings) {
      const preview = format(original, before);
      for (const current of texts) {
        for (const now of settings) {
          const output = format(current, now);
          const sourceMatches = current === original;
          const outputMatches = output === preview;
          if (enabled && sourceMatches && !outputMatches) ++sourceOnly;
          if (enabled && outputMatches && !sourceMatches) ++outputOnly;
          const commit = enabled && sourceMatches && outputMatches;
          const disk = commit ? output : current;
          if (disk !== current) {
            assert(enabled);
            assert.equal(current, original);
            assert.equal(disk, preview);
            assert.equal(format(disk, now), disk);
            ++applied;
          }
          ++traces;
        }
      }
    }
  }
}
assert.equal(traces, 128);
assert(sourceOnly && outputOnly && applied);
console.log(
  `MCP preview: ${traces} traces, ${applied} changes, ${sourceOnly} source-only and ${outputOnly} output-only counterexamples`,
);
