# Highlighting and editing

## Semantic tokens

Request `textDocument/semanticTokens/full` or `textDocument/semanticTokens/range` with the relative format. Use the legend returned at initialization. The server filters the legend to the types and modifiers the client understands. A client that supports `function` alone receives methods as functions. Tokens without a supported classification are omitted.

The encoder walks the syntax tree once in source order. A resolved declaration or reference refines the role of an identifier at the same span. For instance, a function parameter retains its role in both `"$name"` and `"${name}"`. Syntax supplies a fallback for unresolved names, so a token color alone cannot establish which declaration a use refers to. Shared field and value spellings receive a single token. Ordinary and block strings split around interpolation holes. Raw, byte and C strings stay literal, as do test names.

Blood distinguishes [`self` from `Self`](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/token/kinds.blood#L30-L31). The expression `self` retains the `keyword` token even in a type refinement like `type Month = u8 where self >= 1 && self <= 12`. The built-in type `Self` receives `type` with the `defaultLibrary` modifier. Escaped names such as `r#self` follow ordinary identifier rules.

A range clips spans at the requested boundaries. The first delta still starts at the beginning of the document. Every line fragment excludes CR and LF. Start columns and lengths use the negotiated position encoding. The next column delta is relative to the preceding token's start on that line.

## Code actions

Ask for `quickfix` or `refactor.rewrite`. Each proposal carries a single text replacement. Clients supporting `documentChanges` receive a versioned edit. Other clients receive `changes` and must check freshness before applying it. A request returns at most 64 proposals.

The server recognizes a narrow set of syntax migrations from the [Blood control parser](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/control.blood) and [expression parser](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/expr.blood).

| Source | Proposed edit |
| --- | --- |
| `let mut n = 0` | `let n = 0` |
| `let assert mut .Some(n) = s` | `let assert .Some(n) = s` |
| `assert let .Some(n) = s` | `let assert .Some(n) = s` |
| `_ = f()` | `let _ = f()` |
| `recur(i + 1)` in a loop | `continue(i + 1)` |
| `region { work() }` | `provide { std.mem.Arena } { work() }` |

These suggestions depend on the current syntax and surrounding statements. They are available without a compiler. An incomplete tree needs an exact server diagnostic or the known parser recovery for a retired binding. Only matching current compiler reports are attached. Client-supplied messages never authorize an edit. A migration can still require follow-up type or effect changes.

In ordinary expression strings, toggle between `$name` and `${name}` for simple names accepted in both forms. Removing braces from `${name}plate` would change the hole to `nameplate`, so this case is excluded. The server also keeps braces before member-like text. It skips quoted syntax, attributes, manifests and tagged strings. On a Blood update, recheck the [string parser](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/string.blood) and its [name rules](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/syntax/parse/words.blood).

## Bloodier

Enable whole-document formatting with `--bloodier /absolute/path/to/bloodier`. Choose a trusted executable. The server passes the workspace file's virtual path as an argument and pipes the current buffer to standard input. The file may still be unsaved. For a two-space indent, the equivalent shell command uses the buffer text and its absolute path.

```sh
printf '%s' "$buffer" | bloodier --stdin-filepath "$file" --indent-width 2 --no-use-tabs -
```

A tab size outside 1 through 8 leaves the width to Bloodier. Setting `insertSpaces` to false selects `--use-tabs`. Bloodier handles other layout choices. The launcher uses no shell. The default timeout is 10 seconds, with a combined output limit of 16 MiB. An error exit, invalid UTF-8, a changed byte order mark, or blank output for nonblank input causes the request to fail. The server discards stale results. It trusts Bloodier to preserve program meaning.

Identical output yields no changes. Otherwise the edit preserves the longest common prefix and then suffix, treating CRLF and each Unicode scalar as indivisible. This retains unchanged text at both ends even when the input has no final newline.

## Reproducing the checks

Run `npm run spec` for the [bounded editing model](../spec/editing.mjs). Run `npm test` for the implementation checks. Set `BLOODIER_EXECUTABLE` to an absolute executable path to include a real formatting round trip. The ordinary tests also exercise timeout, cancellation, process failure, output limits and encoding failures with a fixture executable.

After `npm run build`, run `node scripts/survey.mjs /path/to/blood` from this repository. The survey indexes each file separately and compares decoded token positions, types and flags across UTF-8, UTF-16 and UTF-32. On Blood 0.0.30 it checked 191,426 tokens in 82 files from `compiler/syntax` and `skills/blood/examples`. No quick fixes appeared. Applying 515 interpolation rewrites to in-memory copies left every file parseable. This checks syntax and positions. It does not prove equivalent execution.
