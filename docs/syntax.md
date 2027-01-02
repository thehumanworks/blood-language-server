# Syntax and recovery

The server embeds a WebAssembly build of the
[Blood 0.0.28 authoring grammar](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211/editors/tree-sitter).
The original upstream grammar and external scanner are unchanged in [v0.0.30](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/editors/tree-sitter).
The pinned adaptation comes from [Blood Syntax Highlighter](https://github.com/thehumanworks/blood-syntax-highlighter/tree/fffb7bcb71360cd004424fd151dae9897249518f).
It rejects malformed numeric words rather than splitting an invalid suffix into an adjacent expression.
It handles contextual identifiers, line-leading unary minus, interpolated
block strings, numbered holes, pinned names and migration manifests. It also
works around a generated lexer issue that excluded `ſ` and `K` from comments.
The grammar, scanner, MIT license and module live together in
[`vendor/tree-sitter-blood`](../vendor/tree-sitter-blood). The package needs
no native compiler, external parser executable or sibling checkout at runtime.

## Using the parser

Call `initializeSyntax()` once in each worker or main thread, then pass the
original document to `parseSyntax(text)`. The returned snapshot consists of
plain objects. It remains usable after the Wasm parser and tree are released.
The same token object appears in `tokens` and the corresponding leaf of `root`.
Each node records its grammar type, its optional field in the parent, and all
children including punctuation. A snapshot has no parent pointers.

```js
import { initializeSyntax, parseSyntax } from "blood-language-server";

await initializeSyntax();
const syntax = parseSyntax("fn double(x: i64) -> i64 { x + x }");
console.log(syntax.declarations[0].signature);
```

Offsets count UTF-16 code units. A span includes `start` and excludes `end`.
The parser sees lone CR as LF, preserving all offsets. Its grammar recognizes
embedded NUL in comments and character literals without exposing the rest of
a comment as code. All reported text comes from the original source. The root covers the entire original document including leading
whitespace. `pathAt` descends by binary search over ordered children. At a
shared boundary it picks the token beginning there. A cursor at EOF belongs
to the root. `selectionSpans` returns strictly expanding ranges, innermost
first, collapsing wrappers that share one range.

Declarations carry their active namespace, name, selection, documentation,
signature and member outline. Names preserve written qualification and drop
each `r#` escape. The selection keeps the escape. Repeated namespace declarations
change the scope for following items. Parameter labels are exact source slices.
Tuple variants have positional parameters named `0`, `1` and so on.
Documentation follows the compiler's
[attachment rules](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/docs.blood).
Doc comments start on their own line. Ordinary comments may intervene,
blank lines break attachment, and doc lines between attributes belong to
the same declaration. Folds cover matching
multiline delimiters and consecutive whole-line comments. The server converts
these offsets into the client's negotiated positions.

## Editing incomplete files

Tree-sitter can detach an unfinished call from its enclosing function. For
example, the body in `fn main(x: i64) { print(x,` can become an error sibling
of the function. If the token stream has at most 32 unmatched openers, one
retry appends a line break and their matching closers. The line break ends a
possible line comment. A retry wins when the sum of error widths plus the
number of errors decreases. A tie also wins if a missing token originally
preceded trailing whitespace, keeping EOF inside the unfinished scope.
Inserted tokens are marked missing. All ranges are clipped to the real input.
The result always remains incomplete. No repair changes the source.

The public parser accepts at most 2,097,152 UTF-16 code units. Default limits
are 550,000 nodes, 256 levels below the root, 5 seconds and 100 diagnostics.
The nesting limit can be raised to 512. Time and cancellation checks are
cooperative during parsing and tree traversal. A limit discards partial data
and returns a `syntax.limit` diagnostic. Server workers can set tighter limits.

A complete syntax tree means no detected syntax issue. Blood's compiler
remains authoritative for name resolution, types and validity. Some grammar
decisions are intentionally permissive, including line-leading operators,
optional commas and the placement of contextual words. A top-level function
without a parsed body is marked incomplete. This prevents unsafe renames
when a contract expression absorbs the body as a struct literal. Malformed
input can still merge adjacent declarations during recovery. See
[the executable model](../spec/syntax.mjs) for bounded checks of half-open
lookup and projection of synthetic delimiters.

## Rebuilding and updating

Normal builds and installs use the checked-in Wasm file.
[`wasm-lock.json`](../vendor/tree-sitter-blood/wasm-lock.json) records the
toolchain and SHA-256 digests of the grammar, scanner, metadata, generated C,
parser header and Wasm. In a source checkout, `npm run grammar -- --verify`
checks the shipped sources and module against the lock, loads the parser and
checks a contract fixture. It needs only the locked npm dependencies.

To reproduce the binary, put `tree-sitter` CLI 0.26.11 on the path. Use
WASI SDK 29. The CLI may fetch the SDK on its first Wasm build. Run these
commands from the repository root.

```sh
npm ci
npm run grammar -- --verify
npm run grammar
npm run build
npm run corpus -- /path/to/blood skills/blood/examples
npm run corpus -- /path/to/blood
```

The full grammar check runs `tree-sitter generate --abi 15` followed by
`tree-sitter build --wasm --output tree-sitter-blood.wasm` in a temporary
copy. Keep the output basename because it is embedded in the Wasm module.
The script verifies the generated files against the lock and compares the
Wasm bytes with `vendor/tree-sitter-blood/blood.wasm`. Use
`npm run grammar -- --write` only to replace the module and lock after
reviewing a grammar change.

The corpus script reads tracked `.blood` files at the supplied
checkout and accepts an optional relative path prefix. It reports the revision,
timings, largest file and maximum resident memory sampled between parses.
Incomplete trees, overlapping siblings, skipped non-whitespace text, bad
selection nesting and invalid declaration spans fail the run.

For a Blood update, compare both upstream `grammar.js` and `src/scanner.c`
with their pinned versions. Keep external-token enum order in sync with the
grammar. Check new syntax against the release compiler, add regression cases,
then rebuild and run the full corpus. Review changed declaration and token
shapes with the resolver, editing tools and completion tests. Regenerate
standard library metadata after any change in how declarations are extracted.
