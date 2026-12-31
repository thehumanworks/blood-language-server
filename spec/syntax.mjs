import assert from "node:assert/strict";

// Siblings in a CST are ordered and disjoint. Missing inserts are zero-width,
// possibly at the same code unit as a nonempty sibling. Test every placement
// over eight code units with up to five siblings, including gaps and duplicates.
const size = 8;
let probes = 0,
  mutantHits = 0;
function check(seq) {
  for (let p = 0; p <= size; p++) {
    const owner = seq.find(([a, b]) => a <= p && p < b);
    let lo = 0,
      hi = seq.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[mid][1] <= p) lo = mid + 1;
      else hi = mid;
    }
    const viaSearch = lo < seq.length && seq[lo][0] <= p ? seq[lo] : undefined;
    assert.equal(owner, viaSearch);
    const viaClosed = seq.find(([a, b]) => a <= p && p <= b);
    if (viaClosed !== owner) mutantHits++;
    probes++;
  }
  if (seq.length === 5) return;
  for (let a = seq.at(-1)?.[1] ?? 0; a <= size; a++)
    for (let b = a; b <= size; b++) check([...seq, [a, b]]);
}
check([]);
assert(mutantHits > 0);
console.log({ probes, mutantHits });

// EOF repair appends closers only. Project synthetic descendants to the input
// by monotonically clamping their boundaries. Ancestor containment and sibling
// disjointness survive when a node straddles or lies beyond the input end.
let projected = 0;
for (let end = 0; end <= size; end++) {
  const clip = (i) => Math.min(i, end);
  for (let a = 0; a <= size; a++)
    for (let b = a; b <= size; b++)
      for (let c = b; c <= size; c++)
        for (let d = c; d <= size; d++) {
          // a..d contains b..c, and a..b, c..d are disjoint siblings
          assert(clip(a) <= clip(b) && clip(b) <= clip(c) && clip(c) <= clip(d));
          if (b >= end) assert(clip(b) === end && clip(c) === end);
          if (d <= end) assert(clip(a) === a && clip(d) === d);
          assert(clip(d) <= end);
          projected++;
        }
}
console.log({ projected });
