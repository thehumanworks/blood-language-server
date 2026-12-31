# Verification record

The compatibility target is Blood 0.0.28 at [revision c3b7430](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211). Verify a build with the commands in [CONTRIBUTING.md](../CONTRIBUTING.md). The evidence below describes tested inputs and hosts. Latencies vary with load.

## Models and independent checks

* [The specifications](../spec/README.md) cover session and native compiler state, byte framing, position conversion, cursor recovery, tree transfer, reference identity and replacement boundaries. The sparse-coordinate proof checks 17 negated claims against Z3 and requires three defective controls to admit counterexamples.
* Production checks cover all 63,735 legal replacement spans from the small coordinate model, 6,000 seeded incremental changes across the three encodings, a 5,000-edit rename, 67,081 contiguous format replacements and 541,548 syntax child lookups. Incremental symbol registration is compared with reconstruction. Real compiler probes execute proposed completion and rename edits in the Blood VM.
* The independent stdio client sends split and coalesced frames, mixed numeric and string IDs and malformed JSON. It checks exact response ranges, negotiated features, disk and editor precedence, close and reopen, cancellation, shutdown and error recovery. In-process tests also cover immediate request ID reuse and an output stream failing during shutdown.
* The example package under [examples/greetings](../examples/greetings) runs in Blood's VM. The [Neovim fixture](../scripts/neovim-interop.lua) exercised native highlighting, cross-file references, completion, hover, signature help, outlines, a two-document rename, live compiler diagnostics, Bloodier formatting of an unsaved buffer and a final compiler test. The checks ran with Neovim 0.11.6 and 0.13 on Linux and 0.13 on macOS.
* `npm run smoke` installs the packed CLI and its bundled dependencies with `npm --offline` and an empty cache. It checks the archive's executable bit and notices, runs the public API from a clean ESM consumer, starts a server with only Node on its path and checks an unsaved declaration.

The 0.1.0 integration run on Linux x86-64 with Node 24.24.0, Blood 0.0.28 and Bloodier 0.1.0 at revision `de5884a` passed 174 tests with no skips. A second command, `npm run stress -- 5000`, exercised 5,000 mutated inputs with seed 1059548661. Of these, 4,750 generated incomplete trees. It checked bounds, token decoding, selection nesting, action eligibility and recovery after a deep input. This is deterministic sampling.

## Upstream files

The public syntax adapter with the Wasm module pinned in [the grammar lock](../vendor/tree-sitter-blood/wasm-lock.json) parsed all 6,800 tracked `.blood` files on macOS arm64. The corpus comprises 236,914,383 bytes and includes a 939,567-byte compiler test. All span, containment, token coverage and selection checks passed. The scan took 88.1 seconds, with a 7.28 ms median parse and 37.94 ms p95. Maximum resident memory measured by the OS was 622 MiB. A complete parse of the corpus does not imply acceptance of arbitrary Blood source. The corpus uses a 30-second per-file parse budget for batch verification. The interactive worker applies [lower resource limits](architecture.md#default-bounds).

The editing survey covered 82 tracked examples and compiler syntax files, 1,744,950 bytes in total. All 190,670 semantic tokens decoded to the same source positions and classifications across UTF-8, UTF-16 and UTF-32. Each file reparsed after applying its suggested interpolation rewrites in memory, 510 edits in all. The survey found no quick fixes on these programs. Reparsing checks syntax, while the separate VM regressions check selected behaviors.

An independent editor review checked 36 completion positions in [the upstream starters](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211/skills/blood/examples) and 12 in a two-package project. All 48 returned the expected item. The review included partial prefixes, retained suffixes, deleted names and an unfinished match arm. Four rename collisions reproduced in the compiler now receive refusals, while the valid control remains editable.

The three starters `tour.blood`, `io.blood` and `top3.blood` were also checked together. The VM passed 12 tests. Two need native host effects. The native engine passed all 14 on Linux and macOS in each of four configurations, covering the original sources, 107 accepted non-overlapping renames, formatting alone, and formatting after renaming. These are fixture results, with no claim of equivalence for arbitrary refactorings.

## Interactive measurements

`npm run bench` creates 64 generated library files plus a manifest and completion marker, totaling 179,393 bytes on disk. It opens a separate 5,733-byte buffer in a fresh stdio server without a native compiler. The benchmark checks the responses and times 40 requests of each kind after warmup. An edit changes the documentation of the hovered function, requiring the new text in the next reply. Memory is the child process RSS sampled with `ps` after indexing and after the edits.

| Measurement | Linux x86-64, Ryzen 5 3500U | macOS arm64, M3 Ultra |
| --- | ---: | ---: |
| Initial hover after open | 810 ms | 68 ms |
| Index marker visible | 2,269 ms | 174 ms |
| Warm hover p95 | 4.59 ms | 0.18 ms |
| Warm completion p95 | 27.71 ms | 1.96 ms |
| Warm signature p95 | 2.24 ms | 0.14 ms |
| Warm definition p95 | 4.57 ms | 0.1 ms |
| Warm references p95 | 3.1 ms | 0.19 ms |
| Warm outline p95 | 5.09 ms | 0.3 ms |
| Incremental change through next hover p95 | 62.72 ms | 5.72 ms |
| RSS after indexing | 187 MiB | 183 MiB |
| RSS after edits | 224 MiB | 225 MiB |

Both machines used Node 24.24.0. The Linux run used revision `de5884a` on a shared host during a grammar rebuild. The Mac measurement preceded the last completion and batching changes. The first hover includes worker and parser startup. All measured warm request groups met the 100 ms p95 target in this sample. Larger files, active indexing, tool subprocesses and garbage collection can increase latency and memory. The measurements describe these specific runs only.
