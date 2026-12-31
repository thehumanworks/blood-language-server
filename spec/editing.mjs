// Executable specification. No code or data imported from the implementation.
import assert from "node:assert/strict";

function* words(alphabet, bound, prefix = "") {
  yield prefix;
  if (bound > 0) for (const letter of alphabet) yield* words(alphabet, bound - 1, prefix + letter);
}

// A replacement cuts only between scalar values and never inside CRLF. Treat each as
// one indivisible atom, and choose the largest matching prefix and then suffix.
function atoms(text) {
  return text.match(/\r\n|./gsu) ?? [];
}

function replacements(before, after) {
  const a = atoms(before);
  const b = atoms(after);
  let prefix = 0;
  while (prefix < a.length && a[prefix] === b[prefix]) ++prefix;
  let suffix = 0;
  while (suffix + prefix < Math.min(a.length, b.length) && a.at(-suffix - 1) === b.at(-suffix - 1))
    ++suffix;
  const start = a.slice(0, prefix).join("").length;
  const end = before.length - a.slice(a.length - suffix).join("").length;
  const replacement = b.slice(prefix, b.length - suffix).join("");
  assert.equal(before.slice(0, start) + replacement + before.slice(end), after);
  // Independent oracle enumerates all legal original/new cuts. This also proves
  // no one contiguous replacement leaves more UTF-16 code units untouched.
  const legal = (s, i) =>
    s.slice(0, i).isWellFormed() &&
    s.slice(i).isWellFormed() &&
    !(s[i - 1] === "\r" && s[i] === "\n");
  const valid = (i, j) =>
    legal(before, i) &&
    legal(before, j) &&
    legal(after, i) &&
    legal(after, after.length - (before.length - j));
  assert(valid(start, end));
  for (let i = 0; i <= Math.min(before.length, after.length); i++) {
    if (before.slice(0, i) !== after.slice(0, i)) break;
    for (let j = before.length; j >= i && before.length - j <= after.length - i; j--) {
      if (!after.endsWith(before.slice(j))) break;
      if (valid(i, j)) assert(j - i >= end - start);
    }
  }
}

// Enumerate every subset of an ordered universe of unit spans. Adjacent equal
// classifications can be merged as a normalization step without changing this law.
// Delta columns refer to starts, and reset to absolute columns across line breaks.
// The decoder compares against source positions independently of previous lengths.
function delta(universe) {
  for (let mask = 0; mask < 2 ** universe.length; mask++) {
    const chosen = universe.filter((_, i) => mask & (1 << i));
    let row = 0,
      column = 0;
    for (let i = 0; i < chosen.length; i++) {
      const [r, c, width] = chosen[i];
      const [previousRow, previousColumn] = chosen[i - 1] ?? [0, 0];
      const dr = r - previousRow;
      const dc = c - (dr ? 0 : previousColumn);
      assert(dr >= 0 && dc >= 0 && width > 0);
      row += dr;
      column = dr ? dc : column + dc;
      assert.equal(row, r);
      assert.equal(column, c);
    }
  }
  return 2 ** universe.length;
}

// The hole starts at a parser-confirmed dollar. The name is already validated
// as an ordinary identifier that denotes the same path in both forms. Only
// the next byte can extend it. Check the boundary using a separate scanner.
function hole(text) {
  if (text[1] === "{") return [text.slice(2, text.indexOf("}")), text.slice(text.indexOf("}") + 1)];
  let i = 1;
  while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i++;
  return [text.slice(1, i), text.slice(i)];
}

const texts = [...words(["a", "é", "🌱", "🌲", "\r", "\n"], 3)];
let masks = 0;
for (const a of texts) {
  for (const b of texts) replacements(a, b);
  for (const size of [(s) => Buffer.byteLength(s), (s) => s.length, () => 1]) {
    const universe = [];
    let line = 0,
      col = 0;
    for (const symbol of atoms(a)) {
      if (/[\r\n]/.test(symbol)) {
        line++;
        col = 0;
      } else {
        universe.push([line, col, size(symbol)]);
        col += size(symbol);
      }
    }
    masks += delta(universe);
  }
}
let holes = 0;
for (const suffix of words(["x", "A", "_", "9", "$", "é", ".", "}", "#", " "], 3)) {
  const bare = hole(`$name${suffix}`);
  const braced = hole(`\${name}${suffix}`);
  const allowed = !/^[A-Za-z_0-9]/.test(suffix);
  assert.equal(allowed, bare[0] === braced[0] && bare[1] === braced[1]);
  holes++;
}
console.log(
  `Editing model checked ${texts.length ** 2} replacements, ${masks} token sets, ${holes} interpolation boundaries`,
);
