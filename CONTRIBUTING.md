# Contributing

Use Node.js 22 or 24, npm and Python 3.10 or newer. Linux and macOS are the supported development hosts. The ordinary build uses the vendored parser and data. No other repository or Blood installation is required.

```sh
npm ci --ignore-scripts
npm run check
npm run spec
npm run grammar -- --verify
npm test
npm run stress -- 1000
npm run smoke
```

`npm run check` runs Biome and the strict TypeScript compiler. Use `npm run format` to apply safe formatting and lint fixes. `npm test` builds the executable and the independent test client before running the suites serially. Run one suite after `npm run build:test` with a command such as `node --test build/test/text.test.js`. Wire tests also require a current `npm run build`.

## Optional checks

Use trusted absolute executable paths for compiler and formatter integration. The test harness creates disposable projects. Several tests run the Blood VM, exercise native overlay diagnostics and compare proposed edits to the compiler's rewrite command. No tool path is inferred from a checked-out project.

```sh
BLOOD_BIN="$(command -v blood)" \
BLOODIER_EXECUTABLE="$(command -v bloodier)" npm test
uv run --locked --script spec/coordinates.py
npm run bench
```

`npm run smoke` packs a tarball and installs it in a temporary consumer with an empty cache, networking disabled in npm, install scripts disabled and only Node on the execution path. The smoke test checks the program mode, bundled licenses, ESM import and stdio session. To produce your own archive run `npm pack`. CI builds a downloadable archive without publishing to a registry.

## Making changes

1. State the invariant or editor behavior affected by the change. For a bug, demonstrate a failing test on the previous revision, then keep it as a regression.
2. Keep [the executable specification](spec/README.md) and the TypeScript checks aligned. Distinguish the finite cases or proof obligations established by a model from assumptions about real Blood programs.
3. Keep transport code independent of editor-specific APIs. Preserve protocol ordering, cancellation, capability fallback and original open URIs. Test alternate encodings and at least one malformed edit.
4. For a new refactoring, document the binding and syntax conditions that permit it. Exercise refusal paths, reparse the output and execute before-and-after examples against the pinned compiler when possible.
5. Run the relevant checks and record the environment and seed for benchmark or stress results. Describe remaining limits in the same change.

## Updating Blood

The [syntax guide](docs/syntax.md) describes how to reproduce the ABI 15 module with Tree-sitter CLI 0.26.11 and WASI SDK 29. The [assistance guide](docs/assist.md) covers standard library regeneration. Use a clean local checkout of the pinned revision to check all generated outputs and the parsed corpus.

```sh
npm run build
npm run stdlib -- /path/to/blood --check
npm run survey -- /path/to/blood
npm run corpus -- /path/to/blood
```

The [starter program check](scripts/starters.mjs) verifies source checksums, opens a temporary package in a real stdio session, combines nonoverlapping rename edits and runs all 14 tests with the native compiler. Only `BLOOD_BIN` is required. Set either of the optional paths below to include formatting or terminal output checks on the same sources.

```sh
BLOOD_BIN="$(command -v blood)" \
BLOODIER_EXECUTABLE="$(command -v bloodier)" \
BLOOD_HIGHLIGHT_EXECUTABLE="$(command -v blood-highlight)" \
npm run starters -- /path/to/blood
```

When a parser or resolver change affects the expected coverage, review the changed declarations and edits before updating the counts. The manual full-corpus workflow runs the native starter test on both supported platforms.

Before changing the pin, compare upstream lexer, grammar, declaration visibility, manifest selection, compiler overlay and protocol behavior. Review changes to the native handshake, offline settings and diagnostic codes. Update the source and license provenance, regenerate the parser and library snapshots, rerun the comparison scripts, and verify packaging on both supported systems. See [compiler maintenance](docs/compiler.md) and [project discovery](docs/project.md).

The GitHub workflow runs the locked build on Linux and macOS. Node 24 jobs verify pinned Blood archive checksums before running integration tests. Trigger the optional corpus job to compare against all tracked upstream sources. The combined [Neovim test](scripts/neovim-interop.lua) also requires independent installations of the highlighter and formatter. Its command is in the [README](README.md#neovim).
