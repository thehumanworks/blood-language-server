# Completion, hover and signature help

The three functions take an `AssistContext` containing one document overlay, its
syntax tree, the workspace index and a UTF-16 cursor offset. Each response
uses the document's negotiated position encoding. Set `markdown` to request
Markdown documentation or `labelOffsetSupport` for UTF-16 parameter offsets
inside signature labels.

* Completion replaces the entire identifier, including an existing `r#` escape
  and any suffix beyond the cursor. It ranks visible names and matching
  fields first. A list with more than 200 matches is marked incomplete so a
  client can request a narrower prefix. The server offers namespace paths,
  prelude names, common attributes, package fields, implicit enum variants
  in supported contexts and typed members. It keeps a type constructor such
  as `Vec.new` out of the suggestions on `v: Vec<u64>`.
  With `rows: Vec<Row>`, both `rows[0].` and `row.` in `for row in rows`
  expose the visible fields and companion methods of `Row`. The same
  applies to a known payload in `if opt is .Some(row)` when `opt` has
  type `Option<Row>`. An unannotated `[row, row]` defaults to a fixed
  array. The server offers slice methods on the array and row members
  on its elements.
* Hover displays the selected declaration's source signature and attached
  documentation. Local names can include a known type. Markdown output
  escapes active links and HTML from the project. Code fences adapt to
  backtick runs in the signature.
* Signature help searches back through at most 8,192 tokens. It skips nested
  delimiters, comments and literal text. Parser-confirmed type arguments
  distinguish generic calls from comparisons. Direct argument nodes account
  for newline separators and closure parameters. On a damaged parse the
  reverse scan can recover the active call. A labeled tail such as
  `draw(4, width: 10, height: 20)` occupies **one** options argument, as
  defined by [Blood's argument parser](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/expr.blood).
  `xs.push(` hides the receiver and `Vec.push(` shows it.

## Limits

Completion uses visible declarations and partial type information. The
[compiler's method lookup](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/check/call/dot.blood)
also considers generic constraints, inferred types, trait evidence, ownership
and access. Complex receiver expressions may yield no suggestions.
The expression fallback visits up to 256 nodes and follows at most
24 levels. It checks at most 64 literal elements, requiring a consistent
known element type. Empty lists and mixed types provide no such evidence. An
offered method may still need bounds, a mutable receiver or an effect.
Signature help targets parenthesized calls to known declarations. Unknown
callbacks, generated members and incomplete expressions can lack a signature.
The explicit declarations in the bundled library span multiple targets.
The index does not evaluate target guards. Virtual library locations have
metadata only and are excluded from ordinary source navigation.

## Rebuilding the library

The package includes `data/stdlib.json` generated from Blood 0.0.30 at
[`c28f090`](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/std).
It includes 6,509 public top-level declarations in 293 files and 25
`@prelude` names. The generator excludes private declarations, tests, impl
headers and the internal `std.rt` namespace. It checks an inventory hash
over sorted paths and source bytes. Use an unmodified checkout with LF
endings. Run these commands in the language server checkout after `npm ci`.

```sh
npm run build
npm run stdlib -- /path/to/blood --check
```

For an independent check, run the matching Blood compiler inside a separate
sample package with its normal standard library and save the export map.

```sh
blood --json map --sig --docs --limit 99999 std/ > /tmp/blood-exports.json
```

Then run `npm run stdlib -- /path/to/blood --check --map /tmp/blood-exports.json`.
This compares every exported name and source path with the compiler. Omit
`--check` to regenerate the snapshot. On a version change review the pinned
revision, inventory digest, export count, prelude and tests together.

[The bounded model](../spec/assist.py) compares a forward stack with reverse
recovery on 677,107 valid abstract prefixes. [The implementation tests](../test/assist.test.ts)
exercise the actual parser and resolver, including incomplete expressions,
Unicode edits and generated call prefixes. Setting `BLOOD_BIN` to an absolute
compiler path also tests completion edits in Blood's VM and compares a
standard-library hover with `blood show --sig --docs`.
[Projection tests](../test/assist-inference.test.ts) cover incomplete buffers
and cross-file bindings. Their VM fixture applies ten member completions
before running the edited code.
