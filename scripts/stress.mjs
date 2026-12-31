// Mutate actual Blood constructs. The seed and failing input are enough to replay a failure.
import assert from "node:assert/strict";
import {
  codeActions,
  completion,
  hover,
  initializeSyntax,
  parseSyntax,
  SemanticIndex,
  selectionSpans,
  semanticTokens,
  signatureHelp,
  Text,
} from "../dist/index.js";

const count = Number(process.argv[2] ?? 1000);
const initial = Number(process.argv[3] ?? 0x3f276df5);
assert(Number.isSafeInteger(count) && count > 0);
assert(Number.isSafeInteger(initial) && initial > 0 && initial <= 0xffffffff);
let seed = initial;
function random(limit) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % limit;
}
const pick = (values) => values[random(values.length)];
const sources = [
  'namespace lib\n/// Keeps x.\npub fn id<T>(move x:T)->T { x }\ntest "id" { assert id(2)==2 }',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Blood interpolation fixture.
  'fn greet(who:str) -> str { let n = "🌠"\n  "hello $who: ${n}" }',
  'enum E { A(str), B }\nfn get(e:E)->str { match e { A(s)=>s, B=>r"?" } }',
  "struct Row { key:u64 }\nfn f(rows:Vec<Row>){ for r in rows { let n=r.key } }",
  "fn f(n:i64)->i64 ensures { r => r == n } { if true { n } else { -1 } }",
  'Package { name: "demo", src: "src", entry: "demo.main" }',
  'Workspace { members: ["app","pkg/**"] }',
  "fn get(x: Option<Vec<str>>) { if x is .Some(v) && v.len()>0 { dbg(v) } }",
  "fn f() { loop (i:u64=0) { if i==3 { break }\ncontinue(i+1) } }",
];
const inserts = [
  "\uFEFF",
  "🩸",
  "\0",
  "/",
  "//",
  "///",
  "\r",
  "\n",
  "\r\n",
  "{",
  "}",
  "(",
  ")",
  "[",
  "]",
  "<",
  ">>",
  ">=",
  "*",
  "-1",
  "r#",
  "@",
  ".",
  "$",
  "$$",
  "${",
  "->",
  "=>",
  '"',
  '"""',
  "\\",
  "?",
  "é",
  "a",
  "x",
  "let mut ",
  "quote { ",
];

function mutate(input) {
  const atoms = [...input];
  const edits = 1 + random(7);
  for (let i = 0; i < edits; i++) {
    const at = random(atoms.length + 1);
    const op = random(6);
    if (op === 0) atoms.length = at;
    else atoms.splice(at, op === 1 ? random(8) : 0, ...pick(inserts));
  }
  return atoms.join("");
}

const uri = "untitled:stress";
const index = new SemanticIndex();
await initializeSyntax();
let incomplete = 0;
const start = performance.now();
for (let i = 0; i < count; i++) {
  const input = mutate(pick(sources));
  try {
    const syntax = parseSyntax(input, { timeoutMs: 2000 });
    const source = new Text(input, pick(["utf-8", "utf-16", "utf-32"]));
    const document = { uri, version: i, source };
    const bounds = ({ start, end }) => assert(0 <= start && start <= end && end <= input.length);
    const range = source.range({ start: 0, end: input.length });
    for (const d of syntax.diagnostics) bounds(d);
    if (!syntax.complete) incomplete++;
    index.update({
      uri,
      source: input,
      root: syntax.root,
      declarations: syntax.declarations,
      complete: syntax.complete,
      writable: true,
      version: i,
      packageId: "stress",
    });
    for (const hit of index.occurrences(uri)) {
      bounds(hit);
      if (!syntax.complete) assert.equal(index.prepareRename(uri, hit.start), undefined);
    }
    for (const offset of [random(input.length + 1), input.length]) {
      let from = offset,
        to = offset;
      for (const span of selectionSpans(syntax, offset)) {
        bounds(span);
        assert(span.start <= from && to <= span.end);
        from = span.start;
        to = span.end;
      }
      const ctx = {
        document,
        index,
        syntax,
        offset: source.offsetAt(source.positionAt(offset)),
        markdown: true,
        labelOffsetSupport: true,
      };
      const info = hover(ctx);
      if (info?.range) bounds(source.span(info.range));
      const list = completion(ctx);
      for (const item of list.items) {
        const edit = item.textEdit;
        if (edit) {
          bounds(source.span(edit.range));
          assert.equal(edit.range.start.line, edit.range.end.line);
        }
      }
      const call = signatureHelp(ctx);
      if (call) assert(call.signatures.length);
    }
    const actions = codeActions(
      document,
      syntax,
      { textDocument: { uri }, range, context: { diagnostics: [] } },
      [],
      true,
    );
    for (const action of actions) {
      if (!syntax.complete) assert.equal(action.kind, "quickfix");
      for (const doc of action.edit.documentChanges)
        for (const edit of doc.edits) bounds(source.span(edit.range));
    }
    const { data } = semanticTokens(document, syntax, index);
    let line = 0,
      col = 0,
      end = 0;
    for (let j = 0; j < data.length; j += 5) {
      assert(data[j] >= 0 && data[j + 1] >= 0 && data[j + 2] > 0);
      line += data[j];
      col = data[j] ? data[j + 1] : col + data[j + 1];
      assert(source.offsetAt({ line, character: col }) >= end);
      end = source.offsetAt({ line, character: col + data[j + 2] });
      assert.equal(source.positionAt(end).character, col + data[j + 2]);
    }
  } catch (error) {
    console.error(JSON.stringify({ seed: initial, iteration: i, input }));
    throw error;
  }
}
const adversarial = parseSyntax(`fn f(){ ${"(".repeat(5000)}0${")".repeat(5000)} }`);
assert(!adversarial.complete && adversarial.diagnostics.some((d) => d.code === "syntax.limit"));
assert(parseSyntax(sources[0]).complete);
console.log(
  JSON.stringify({
    seed: initial,
    count,
    incomplete,
    elapsedMs: Math.round(performance.now() - start),
  }),
);
