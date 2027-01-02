# Finding and renaming Blood declarations

`SemanticIndex` indexes one snapshot of each source file. Its offsets are
half-open UTF-16 code-unit ranges. Give siblings the same stable package ID.
A closed file has version `null`. Keep the exact source and version alongside
the syntax used to produce the index.

```js
import { initializeSyntax, parseSyntax, SemanticIndex } from "blood-language-server"

await initializeSyntax()
const index = new SemanticIndex()
const uri = "file:///demo/app.blood"
const source = "fn square(n: u64) -> u64 { n * n }"
index.update({
  uri, source, packageId: "demo", version: 1, writable: true,
  ...parseSyntax(source)
})

const use = index.resolveAt(uri, source.lastIndexOf("n"))
if (use?.symbol) {
  console.log(index.references(use.symbol.id, true))
  console.log(index.rename(uri, use.start, "value"))
}
```

Use `update` for opens and replacements, and `remove` when a URI leaves the
inventory. Mark the inventory incomplete during a scan. Call
`setComplete(true)` only after indexing the entire project, including package
manifests, closed files and overlays. A local edit can proceed independently.
Treat returned records as immutable and reacquire symbol IDs after updates.
`fork()` shares file records with independent registration and lookup tables.

## How a reference is chosen

* [Collection](../src/resolve/collect.ts) retains declarations, uses, type
  hints and scope boundaries. It releases the parse tree. A binding may have
  several ranges. In `[x + 1 for x in 0..x]` the first `x` uses the comprehension
  binder. The last `x` uses the outer binding. The same distinction applies to
  a `let` initializer and its failure branch. [Scope lookup](../src/resolve/scope.ts)
  indexes the winner at each boundary.
* [Linking](../src/resolve/link.ts) updates the changed file's name tables
  and invalidates resolved views, including prior misses. A qualified path
  can name a public item or a private one in its own file. A bare name can
  also reach a private sibling in the same package and namespace. A dotted
  declaration has both a lexical namespace and a binding namespace. See
  Blood's [declaration keys](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/surface.blood#L391-L466)
  and [lookup order](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/resolve/names.blood#L148-L176).
* A local value takes priority at the head of `T.op()`. Next comes a type
  parameter, then an ordinary qualified definition. A bare case in a pattern
  can refer to the matched enum even when a global shares its name.
  [Type evidence](../src/resolve/infer.ts) includes annotations, common
  aliases, some generic calls, indexed collections and positional enum
  payloads. The index bounds path lookup at 128 segments and recursive type
  projections at 24 steps. Missing or ambiguous evidence can leave uses
  without targets. Reference counts only include identified sites.

## Duplicate definitions

The editor and MCP report `duplicate_definition` on each matching declaration
in the requested file. A quoted `test` or `prop` title reserves the same key
as a top-level definition. For example, under `namespace demo;`, both
`test "sample"` and `fn sample()` claim `demo.sample`. The parser decodes
escapes in ordinary strings and preserves raw string content. Dots in a
title stay in the text, so `test "other.sample"` claims `demo.other.sample`.
Titles stay out of name lookup, completion and rename targets.

The index compares complete files in the same package. When the workspace
cannot establish package membership, the local check only reports collisions
within the document. Use the compiler to check generated declarations and
cross-package conflicts.

## Edit guarantees and limits

The [planner](../src/resolve/refactor.ts) normalizes escaped names, checks
declaration collisions and compares identities under the proposed substitution.
It checks both edited and untouched names, including prior misses. A shorthand
like `Row { n }` denotes a field and a value. Renaming only the value to
`count` produces `Row { n: count }`. A call label names a field of an options
record. A bare interpolation needs braces when renaming to an escaped keyword.

A successful plan contains simultaneous edits in URI and source order.
The language server also [reparses the edited text](../src/refactoring.ts)
in a separate index before returning changes. The library's synchronous
`rename` returns the plan alone. A client must check source versions before
applying it. Neither operation writes files.

The planner declines incomplete source coverage, read-only edits, manifest
entry points, ambiguous roles and implicated names in opaque attributes or
quotes. It guards against collisions with quoted test titles and generated
implementation markers. It declines owner-only moves with companions,
unsupported member operations, exported ABI declarations and changes to
names observed by known derivations such as
[JSON keys and enum tags](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/std/json.blood#L170-L193).
A refusal can be conservative. Names inside strings, third-party code
generation, external consumers, dynamic dispatch and arbitrary trait solving
remain outside this index. Check refactorings with the compiler and tests.

## Verification and upgrades

Run `python3 spec/rename.py` for the bounded comparison of 10,800 scope
states, 20,736 reference states and 1,728 collision states. Its fixed-priority
assumption is explicit. [Generated tests](../test/resolve-properties.test.ts)
exercise the TypeScript implementation on 243 rename proposals and compare
96 incremental index changes with reconstruction. Set `BLOOD_BIN` to an
absolute path to the pinned compiler when running `npm test`. The
[VM fixture](../test/resolve-blood.test.ts) compares a cross-file edit with
`blood rewrite` and executes behavior checks before and after several edits.
When upgrading Blood, review the declaration and lookup rules above,
[generic operation dispatch](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/resolve/call.blood#L551-L571),
pattern roles, generated markers and manifest entry semantics together.

For a small performance check, I indexed the bundled library and 22
top-level `.blood` files under Blood 0.0.28's `compiler/resolve` directory,
excluding `*_tests.blood`. The 752,981 input bytes produced 56,624 sites.
With Node 24 on a shared Linux host, heap use after garbage collection grew
by about 32.5 MB over the loaded library. Replacing `construct.blood` with a
new version and linking its occurrences 30 times took 16 ms at the median
and 39 ms at the 95th percentile. The test reused a parsed tree, so these
times exclude parsing, workspace I/O and the wire protocol. Host load and
garbage collection affect the results. See the [server benchmark](../scripts/benchmark.mjs)
for timings that include the protocol.
