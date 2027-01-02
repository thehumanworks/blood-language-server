# Verification record

The compatibility target is Blood 0.0.30 at [revision c28f090](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309). Verify a build with the commands in [CONTRIBUTING.md](../CONTRIBUTING.md). The evidence below describes tested inputs and hosts. Latencies vary with load.

## Blood 0.0.30 compatibility

The checked-in declaration snapshot has 6,509 public names in 293 files.
Its source inventory digest, every exported name and its source path match
the 0.0.30 compiler’s `map --sig --docs` output. This includes new APIs
such as `std.url.QueryParams` and the `std.slice.count` method, distinct
from an element field named `count`.

Native MCP regressions check a UTF-16 type mismatch in an unsaved CRLF buffer
across a 64-byte boundary, a moved value and a new 0.0.30 `view_escapes`
diagnostic. A fixed version of each input is rechecked without writing source.
A mismatched compiler must fail, never report a native success.
The bundled grammar and adapter now also reject malformed numeric words that
the old local parser treated as clean. This fast check is not a type checker.

Historical timings and examples below are labelled by their original revision;
they are not performance or compatibility claims for the newer compiler.

## Models and independent checks

* [The specifications](../spec/README.md) cover session and native compiler state, byte framing, position conversion, cursor recovery, tree transfer, reference identity and replacement boundaries. The sparse-coordinate proof checks 17 negated claims against Z3 and requires three defective controls to admit counterexamples.
* Production checks cover all 63,735 legal replacement spans from the small coordinate model, 6,000 seeded incremental changes across the three encodings, a 5,000-edit rename, 67,081 contiguous format replacements and 541,548 syntax child lookups. Incremental symbol registration is compared with reconstruction. Real compiler probes execute proposed completion and rename edits in the Blood VM.
* The independent stdio client sends split and coalesced frames, mixed numeric and string IDs and malformed JSON. It checks exact response ranges, negotiated features, disk and editor precedence, close and reopen, cancellation, shutdown and error recovery. In-process tests also cover immediate request ID reuse and an output stream failing during shutdown.
* The example package under [examples/greetings](../examples/greetings) runs in Blood's VM. The [Neovim fixture](../scripts/neovim-interop.lua) exercised native highlighting, cross-file references, completion, hover, signature help, outlines, a two-document rename, live compiler diagnostics, Bloodier formatting of an unsaved buffer and a final compiler test. The checks ran with Neovim 0.11.6 and 0.13 on Linux and 0.13 on macOS.
* `npm run smoke` installs the packed CLI and its bundled dependencies with `npm --offline` and an empty cache. It checks the archive's executable bit and notices, runs the public API from a clean ESM consumer, starts a server with only Node on its path and checks an unsaved declaration.

The suite at server revision `de5884a` passed all 174 tests on Linux x86-64. On macOS arm64, 173 passed and one test requiring byte-oriented filenames was skipped. Both runs used Node 24.24.0, Blood 0.0.28 and Bloodier 0.1.0. A second command, `npm run stress -- 5000`, exercised 5,000 mutated inputs with seed 1059548661. Of these, 4,750 generated incomplete trees. It checked bounds, token decoding, selection nesting, action eligibility and recovery after a deep input. This is deterministic sampling.

## Agent feedback over MCP

The [preview model](../spec/mcp.mjs) enumerates 128 cases with exact byte equality. Eight cases show why checking only the input would accept an unexpected layout. Twelve show why checking only the output would accept an intervening edit. The [queue model](../spec/mcp-queue.mjs) explores 7,410 states and 12,697 transitions with four distinct calls and three slots. It checks FIFO admission, exclusive active ownership, release of cancelled waiters and closure. Retaining a cancelled ticket and starting the next job before cleanup both fail the model.

These are finite checks. They assume atomic replacement, stable paths and delivery of cancellation and completion events. They do not prove the real eight-slot scheduler, digest behavior, filesystem atomicity, SDK implementation or Blood semantics. The runtime suite separately tests eight calls plus overflow, cancellation, shutdown with a child running and the actual guarded formatter.

At [revision 0b2e71b](https://github.com/thehumanworks/blood-language-server/commit/0b2e71b85fa354eb4e21049e001e587665b23414), clean Node 24.24.0 installations passed 208 tests on Linux x86-64 and 207 on macOS arm64 with one byte-oriented Linux filename test skipped. The [SDK tests](../test/mcp.test.ts) cover clients using 2025-11-25 and 2026-07-28. The separate [wire client](../scripts/installed-mcp.mjs) runs against packages installed from npm tarballs and Nix store paths. The Linux stress run exercised 2,500 mutations with seed 1059548661, including 2,380 incomplete trees.

The [Codex check](../scripts/codex-mcp.mjs) used Codex CLI 0.180.0 on Linux and 0.180.0-alpha.5.1 on the Mac Studio. The app server discovered the tools, checked an unsaved syntax error, read clean saved text, reported a real `unused_local` finding, refused a stale preview and applied a new one. No model turn was requested. On Linux, a separate test loaded Home Manager's generated TOML in isolated Codex homes with networking disabled. The read-only entry offered three tools. The write-enabled entry offered four. Both commands matched the configured NixOS wrapper. The same wrapper passed the Neovim 0.13 integration with Blood Syntax Highlighter 0.1.1.

The [SDK timings](../scripts/benchmark-mcp.mjs) below were measured at `5f17ed8` and include transport and disk access. Each fresh process opened a manifest and a 69-byte source on the same host. The client alternated valid and broken unsaved edits 40 times, then ran 20 native lint calls and 20 formatting previews. The external calls include process startup. RSS is one final sample of the server alone.

| Measurement | Linux x86-64, Ryzen 5 3500U | macOS arm64, M3 Ultra |
| --- | ---: | ---: |
| Start through first diagnostic | 1,247 ms | 320 ms |
| Warm edit median / p95 | 4.23 / 10.96 ms | 1.75 / 3.17 ms |
| Saved lint median / p95 | 234.93 / 261.76 ms | 82.52 / 96.65 ms |
| Preview median / p95 | 133.84 / 164.12 ms | 45.32 / 53.78 ms |
| Final server RSS | 176 MiB | 173 MiB |

These figures describe a tiny project on shared machines. Costs rise with larger inventories. Use `npm run bench:mcp` with the [optional tools](../CONTRIBUTING.md#agent-harness-checks) for a local comparison.

Independent review reproduced stale lint after sibling or configuration changes, misleading empty results for unloaded files, an oversized write, cancelled queue slots staying occupied, surviving formatter workers, split Unicode in error messages and missed duplicate test titles. Regression tests exercise these cases. Native Blood agreed with the revised title diagnostics across 93 sampled cases. Another comparison found identical preview bytes and hashes on 59 upstream files. Native compiler checks remain necessary for type errors, cross-package rules and other cases outside the local parser.

## Upstream files

The public syntax adapter with the Wasm module pinned in [the grammar lock](../vendor/tree-sitter-blood/wasm-lock.json) parsed all 6,800 tracked `.blood` files on Linux x86-64 (`49ef0cc`) and macOS arm64 (`de5884a`). The corpus comprises 236,914,383 bytes and includes a 939,567-byte compiler test. All span, containment, token coverage and selection checks passed. The macOS scan took 86.0 seconds, with a 7.22 ms median parse and 37.53 ms p95. Maximum resident memory measured by macOS was 637.5 MiB. The Linux run took 342.7 seconds on a shared host and reached a sampled 608.9 MiB RSS. A complete parse of the corpus does not imply acceptance of arbitrary Blood source. The corpus uses a 30-second per-file parse budget for batch verification. The interactive worker applies [lower resource limits](architecture.md#default-bounds).

The editing survey covered 82 tracked examples and compiler syntax files, 1,744,950 bytes in total. All 190,670 semantic tokens decoded to the same source positions and classifications across UTF-8, UTF-16 and UTF-32. Each file reparsed after applying its suggested interpolation rewrites in memory, 510 edits in all. The survey found no quick fixes on these programs. Reparsing checks syntax, while the separate VM regressions check selected behaviors.

An independent editor review checked 36 completion positions in [the upstream starters](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211/skills/blood/examples) and 12 in a two-package project. All 48 returned the expected item. The review included partial prefixes, retained suffixes, deleted names and an unfinished match arm. Four rename collisions reproduced in the compiler now receive refusals, while the valid control remains editable.

The [starter check](../scripts/starters.mjs) loads the exact bytes of `tour.blood`, `io.blood` and `top3.blood` into a temporary project. A stdio client requests definitions, asks for a distinct new name at each declaration and combines nonoverlapping edits from the same document versions. This reproducible variant of the review exercise accepted 108 renames with 290 edit sites. It checks for both unexpected refusals and unexpected new edits.

The native engine passed all 14 tests on Linux and macOS for the original sources, after renaming, after formatting the originals and after formatting the renamed copies. The terminal highlighter reproduced the input of each variant byte for byte with color disabled. Two tests require native host effects. These results cover the pinned examples. They do not establish equivalence for arbitrary refactorings. See [the contributor guide](../CONTRIBUTING.md#updating-blood) to run this check with or without the companion tools.

## Interactive measurements

`npm run bench` creates 64 generated library files plus a manifest and completion marker, totaling 179,393 bytes on disk. It opens a separate 5,733-byte buffer in a fresh stdio server without a native compiler. The benchmark checks the responses and times 40 requests of each kind after warmup. An edit changes the documentation of the hovered function, requiring the new text in the next reply. Memory is the child process RSS sampled with `ps` after indexing and after the edits.

| Measurement | Linux x86-64, Ryzen 5 3500U | macOS arm64, M3 Ultra |
| --- | ---: | ---: |
| Initial hover after open | 810 ms | 70 ms |
| Index marker visible | 2,269 ms | 171 ms |
| Warm hover p95 | 4.59 ms | 0.15 ms |
| Warm completion p95 | 27.71 ms | 2.06 ms |
| Warm signature p95 | 2.24 ms | 0.10 ms |
| Warm definition p95 | 4.57 ms | 0.09 ms |
| Warm references p95 | 3.1 ms | 0.19 ms |
| Warm outline p95 | 5.09 ms | 0.26 ms |
| Incremental change through next hover p95 | 62.72 ms | 5.41 ms |
| RSS after indexing | 187 MiB | 175 MiB |
| RSS after edits | 224 MiB | 219 MiB |

Both machines used Node 24.24.0 and server revision `de5884a`. The Linux run shared the host with a grammar rebuild. The first hover includes worker and parser startup. All measured warm request groups met the 100 ms p95 target in this sample. Larger files, active indexing, tool subprocesses and garbage collection can increase latency and memory. The measurements describe these specific runs only.
