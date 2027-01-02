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

Use trusted absolute executable paths to Blood 0.0.30 and Bloodier 0.3.0 for compiler and formatter integration. The test harness creates disposable projects. Several tests run the Blood VM, exercise native overlay diagnostics and compare proposed edits to the compiler's rewrite command. No tool path is inferred from a checked-out project.

```sh
BLOOD_BIN="$(command -v blood)" \
BLOODIER_EXECUTABLE="$(command -v bloodier)" npm test
uv run --locked --script spec/coordinates.py
npm run bench
```

`npm run smoke` packs a tarball and installs it in a temporary consumer with an empty cache, networking disabled in npm, install scripts disabled and only Node on the execution path. The smoke test checks the program mode, bundled licenses, ESM imports, editor session and a dependency-free MCP stdio exchange. To produce your own archive run `npm pack`. CI builds a downloadable archive without publishing to a registry.

### Agent harness checks

`npm test` exercises MCP with the official TypeScript SDK, including both supported protocol versions. The Node 24 jobs also build and install an independently pinned Bloodier tarball and test with native Blood. Node 22 verifies independent operation. The [MCP guide](docs/mcp.md) explains what each tool reports.

```sh
npm run build
export BLOOD_BIN="$(command -v blood)"
export BLOODIER_EXECUTABLE="$(command -v bloodier)"
npm run bench:mcp
npm run smoke:codex
```

Both scripts work with just local analysis if you omit the optional environment variables. Set `BLOOD_SERVER_EXECUTABLE` to an absolute path to test an installed command. The [benchmark](scripts/benchmark-mcp.mjs) times an SDK connection, alternating good and broken edits, and configured external tools. The [Codex smoke test](scripts/codex-mcp.mjs) needs `codex app-server --stdio` on PATH. It creates a temporary Codex home, points model traffic at a local unused port and uses tool calls in an ephemeral thread. It starts no model turn. With Bloodier configured, it tests preview, stale refusal and authorized writes to a disposable project.

Run `nix flake check ./agent --no-update-lock-file` to test the optional `blood-mcp` launcher with an empty PATH. For an integration upgrade, update the Bloodier commit in `agent/flake.nix` and the corresponding CI reference, regenerate `agent/flake.lock` with `nix flake lock ./agent` and check both flakes. After updating root flake inputs, check that the agent lock still follows the intended Nixpkgs and Home Manager revisions.

When updating the MCP SDK, exercise tool discovery and response schemas under both protocol versions. When changing the compiler pin, review the [compiler package](nix/compiler.nix), CI download hashes, native lint envelopes, exit statuses, coordinates, dependency settings and workspace behavior. Check that errors and partial results cannot be mistaken for a fully checked project.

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

When a parser or resolver change affects the expected coverage, review the changed declarations and edits before updating the counts. Every pull request runs the native starter test on Linux and macOS.

Before changing the pin, compare upstream lexer, grammar, declaration visibility, manifest selection, compiler overlay and protocol behavior. Review changes to the native handshake, offline settings and diagnostic codes. Update the source and license provenance, regenerate the parser and library snapshots, rerun the comparison scripts, and verify packaging on both supported systems. See [compiler maintenance](docs/compiler.md) and [project discovery](docs/project.md).

The GitHub workflow runs the locked build on Linux and macOS. Node 24 jobs verify pinned Blood archive checksums before running integration tests. The corpus job checks every tracked upstream source on pull requests and on main. The combined [Neovim test](scripts/neovim-interop.lua) also requires independent installations of the highlighter and formatter. Its command is in the [README](README.md#neovim).

### Regenerating the first-party dependency catalogue

Use a clean checkout of Blood at the server's exact pinned release, the
matching published compiler distribution, and the locked build-only Python
environment. From the server checkout:

```sh
npm run build
uv run --locked scripts/package-pins.py "$BLOOD_SOURCE" > "$TMPDIR/package-pins.json"
node scripts/package-apis.mjs "$BLOOD_SOURCE" "$TMPDIR/package-pins.json" "$BLOOD_DIST/share/skill/pkg.sig" --check
```

Omit `--check` to regenerate. Pins use Blood's framed, sorted package-tree
hashes and exclude nested packages as Blood does. The declaration snapshot
selects definitions from the pinned source by the release's public signature
inventory. Gzip-compressed JSON per package keeps distribution size down and
only the requested package declarations need decoding. None of these generation
steps, tools, permissions or network requests run in the editor.
