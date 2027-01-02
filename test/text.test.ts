import assert from "node:assert/strict";
import { test } from "node:test";
import { type Encoding, localPath, Text } from "../src/text.js";

function* strings(size: number, prefix = ""): Generator<string> {
  yield prefix;
  if (size) for (const atom of "Aé界🐚\r\n") yield* strings(size - 1, prefix + atom);
}

function width(s: string, encoding: Encoding): number {
  if (encoding === "utf-8") return Buffer.byteLength(s);
  if (encoding === "utf-32") return [...s].length;
  return s.length;
}

for (const encoding of ["utf-8", "utf-16", "utf-32"] as const) {
  test(`line conversion, floors and every legal edit span in the finite model (${encoding})`, () => {
    let boundaries = 0;
    for (const raw of strings(4)) {
      const source = new Text(raw, encoding);
      const starts = [0, ...Array.from(raw.matchAll(/\r\n|\r|\n/g), (m) => m.index + m[0].length)];
      const lines = raw.split(/\r\n|\r|\n/);
      assert.equal(source.lineCount, lines.length);
      const offsets: number[] = [];
      for (const [line, row] of lines.entries()) {
        const start = starts[line] as number;
        assert.equal(source.lineStart(line), start);
        assert.equal(source.lineEnd(line), start + row.length);
        let character = 0,
          offset = start;
        for (const c of row) {
          for (let i = 0; i < width(c, encoding); i++)
            assert.equal(source.offsetAt({ line, character: character + i }), offset);
          for (let i = 0; i < c.length; i++)
            assert.deepEqual(source.positionAt(offset + i), { line, character });
          offsets.push(offset);
          character += width(c, encoding);
          offset += c.length;
        }
        offsets.push(offset);
        assert.deepEqual(source.positionAt(offset), { line, character });
        if (raw.startsWith("\r\n", offset))
          assert.deepEqual(source.positionAt(offset + 1), { line, character });
        assert.equal(source.offsetAt({ line, character: character + 200 }), offset);
      }
      for (const start of offsets)
        for (const end of offsets)
          if (start <= end) {
            const range = source.range({ start, end });
            assert.deepEqual(source.span(range), { start, end });
            assert.equal(
              source.apply([{ range, text: "🌱" }]).text,
              `${raw.slice(0, start)}🌱${raw.slice(end)}`,
            );
            boundaries++;
          }
    }
    assert.equal(boundaries, 21245);
  });

  test(`seeded sequential incremental changes (${encoding})`, () => {
    let seed = 7289;
    function choice<T>(items: T[]): T {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return items[seed % items.length] as T;
    }
    let raw = "\uFEFFnamespace demo\r\n/// 🌱\r\npub fn test() { }";
    let text = new Text(raw, encoding);
    for (let i = 0; i < 500; i++) {
      const changes = [];
      for (let j = 0; j < 4; j++) {
        const offsets = [0, ...Array.from(raw.matchAll(/\r\n|./gsu), (m) => m.index + m[0].length)];
        let start = choice(offsets),
          end = choice(offsets);
        if (start > end) [start, end] = [end, start];
        const replacement = choice(["", "a", "🐈", "\r", "\n", "\r\n", "😀/é", "界é", "\nabc"]);
        const prev = new Text(raw, encoding);
        changes.push({ range: prev.range({ start, end }), text: replacement });
        raw = raw.slice(0, start) + replacement + raw.slice(end);
      }
      text = text.apply(changes);
      assert.equal(text.text, raw);
    }
  });
}
test("invalid atomic edits leave the base untouched", () => {
  const original = new Text("a😀b");
  const invalid = {
    range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } },
    text: "!",
  };
  assert.throws(() => original.apply([{ text: "x👩" }, invalid]), RangeError);
  assert.equal(original.text, "a😀b");
  assert.equal(original.apply([invalid, { text: "ok" }]).text, "ok");
  assert.throws(() => new Text("\udc00"));
});

test("local paths require an unambiguous file URI", () => {
  assert.equal(localPath("file://localhost/tmp/%23dir/s%20p.%F0%9F%A9%B8"), "/tmp/#dir/s p.🩸");
  for (const uri of [
    "untitled:/tmp/q",
    "file:/relative",
    "file://host/tmp/q",
    "file:///tmp/%00",
    "file:///tmp/a%2Fb",
    "file:///tmp/q#f",
    "file:///tmp/q?v=1",
  ]) {
    assert.equal(localPath(uri), undefined, uri);
  }
});

test("a large descending rename uses one rebuild while adjacent CRLF edits stay ordered", () => {
  const text = "x ".repeat(5000);
  const source = new Text(text);
  const edits = Array.from({ length: 5000 }, (_, i) => {
    const start = (4999 - i) * 2;
    return { text: "name", range: source.range({ start, end: start + 1 }) };
  });
  assert.equal(source.apply(edits, 25000).text, "name ".repeat(5000));
  const at = { line: 1, character: 0 };
  const range = { start: at, end: at };
  const changes = [
    { range, text: "\n" },
    { range, text: "ok" },
  ];
  assert.equal(new Text("\r").apply(changes).text, "\r\nok");
  assert.throws(() => new Text("\r").apply(changes, 5), RangeError);
});

test("the final valid full replacement supersedes malformed earlier payloads", () => {
  const source = new Text("a😀b");
  const discarded = [null, "not a change", { text: 5 }, { range: null, text: "?" }];
  // This is JSON from an editor, not a well-typed library caller.
  const changes = [...discarded, { text: "recovered" }] as Parameters<Text["apply"]>[0];
  assert.equal(source.apply(changes).text, "recovered");
  assert.throws(() =>
    source.apply([{ text: "bad" }, null] as unknown as Parameters<Text["apply"]>[0]),
  );
});
