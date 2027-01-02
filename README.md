# Blood Language Server

`blood-language-server` provides editor-independent language intelligence for [Blood 0.0.30](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309) over [LSP 3.17](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/). It runs on Linux and macOS with Node.js 22 or newer. The package includes the Blood parser, standard library declarations and runtime dependencies.

## Install and start

With Nix, run `nix build` from this checkout and point your editor at `result/bin/blood-language-server --stdio` using an absolute path. The [Nix guide](docs/nix.md) covers Home Manager, NixOS and optional compiler and formatter packages.

With npm, build the package and install the resulting tarball.

```sh
npm ci --ignore-scripts
npm pack
npm install --global --offline --ignore-scripts ./blood-language-server-0.3.0.tgz
blood-language-server --version
```

If you already have the tarball, only the last two commands are needed. To keep the server local to the checkout, run `npm run build` after `npm ci` and configure your editor to launch `node /absolute/path/to/dist/cli.js --stdio`.

Set the editor's language ID to `blood` for `.blood` and `.🩸` files. Select the directory containing `workspace.blood` as the root for a workspace, or the directory containing `package.blood` for a standalone package. The server reads protocol messages from stdin. Reserve stdout for the editor.

```sh
blood-language-server --stdio
```

This command enables local analysis without running any external tools. **For a trusted project**, pass the absolute paths of the optional executables to add compiler diagnostics and formatting. Check that both commands resolve to binaries you trust.

```sh
blood-language-server --stdio \
  --blood "$(command -v blood)" \
  --bloodier "$(command -v bloodier)"
```

Each flag works independently. The compiler must be Blood 0.0.30. It checks open buffers under the first local root and can read project dependencies, manifests and caches. [Bloodier](https://github.com/thehumanworks/bloodier) receives the current document on stdin. Both tools run with the editor's permissions. Workspace configuration cannot select executables.

## Coding agents

[Use the MCP server](docs/mcp.md) for language feedback in Codex or another stdio MCP client. Run the following from a trusted Blood project with the server, Blood 0.0.30 and Bloodier 0.3.0 installed. It registers that fixed project in the active Codex configuration. The [Nix setup](docs/nix.md#agent-tools) offers a single `blood-mcp` launcher with both tools pinned, or per-user Home Manager registration.

```sh
codex mcp add blood -- "$(command -v blood-language-server)" --mcp --root "$PWD" \
  --blood "$(command -v blood)" \
  --bloodier "$(command -v bloodier)"
```

`blood_diagnostics` checks a saved file or an unsaved edit. `blood_inspect` finds the symbol, its declaration, signature, documentation and identified references at a source position. `blood_native_diagnostics` checks a saved or unsaved buffer with Blood 0.0.30 (including type and ownership errors). `blood_lint` runs the native compiler on saved code and `blood_format` previews Bloodier output. Omit either optional executable flag and value to disable that integration. No diagnostics from an unsaved buffer is not proof that the saved project passes compiler checking. The write tool, `blood_apply_format`, is available only with `--allow-write` and a configured formatter. It checks that the saved input and proposed output still match the preview.

## Try it

Open [examples/greetings](examples/greetings) as a project. Hover over `greet` in the test to see the other file's signature and documentation. Jump to the definition, list references, or rename it to `welcome` to preview edits in both files. In the definition, select `$name` to try the interpolation refactoring. If you enabled the compiler, changing the argument to `true` in the test should produce a type error before you save.

| Editor feature | Behavior |
| --- | --- |
| [Completion and signature help](docs/assist.md) | Scope-aware names, namespace paths, fields, enum cases, companion methods, prelude items, manifest fields and active call parameters, including incomplete calls |
| [Hover and navigation](docs/resolve.md) | Documentation, definition, references, document highlights, hierarchical or flat outlines, workspace symbols, folding and expanding selections |
| [Diagnostics](docs/compiler.md) | Local syntax recovery and duplicate definitions. Optional native type, ownership and effect checks, with fallback navigation after clean checks |
| [Rename](docs/project.md) | Local and project edits with capture checks, candidate reparsing, inventory validation and versioned edits on supporting clients |
| [Actions and semantic tokens](docs/editing.md) | Quick fixes for retired forms, interpolation rewrites and full-document or range highlighting using the client's token vocabulary |
| [Formatting](docs/editing.md#bloodier) | Opt-in whole-document formatting through Bloodier with one narrow replacement or no edit |

## Editor setup

### Neovim

Add this to your Lua configuration. [`vim.lsp.start`](https://neovim.io/doc/user/lsp/#vim.lsp.start()) attaches a server for the current buffer. The default command enables local features. Add the two optional arguments only in configuration used for trusted projects.

```lua
vim.filetype.add({ extension = { blood = "blood", ["🩸"] = "blood" } })
vim.api.nvim_create_autocmd("FileType", {
  pattern = "blood",
  callback = function(args)
    local root = vim.fs.root(args.buf, "workspace.blood")
      or vim.fs.root(args.buf, "package.blood")
    local cmd = { "blood-language-server", "--stdio" }
    -- vim.list_extend(cmd, { "--blood", vim.fn.exepath("blood") })
    -- vim.list_extend(cmd, { "--bloodier", vim.fn.exepath("bloodier") })
    vim.lsp.start({ name = "blood", cmd = cmd, root_dir = root }, { bufnr = args.buf })
  end,
})
```

**Installed packages.** If `std.` completes but `http.` does not, run
`blood pkg info http --json` in the project. `ok: true` and `cached: true`
confirm a locked, installed dependency. `blood pkg show http` shows catalogue
signatures even when the package is **not** installed. On Blood 0.0.30 a fresh
`blood pkg add http` may instead exit with “authority approval required (no
files modified)”. Review the capabilities and transitive grants it lists; do
not grant them just to enable completion.

The default server offers qualified completions, hover and signature help for
direct production `.Blood` packages at its pinned release, without running the
compiler or scanning your package cache. It matches the owning package's
`package.blood` against the workspace's `package.lock` (official repository,
commit, package path and content hash). No import or Neovim setting is
needed. The editor's project root must include that lock. A running Neovim picks
up external adds and removals on the next completion request, even without file
watching; no server restart is required.
An unrelated package, a transitive grant, a test-only dependency, an arbitrary
Git URL, or a different Blood revision does not enable these bundled names.
External package source navigation and renames are not added by this feature.

For syntax highlighting, the [Blood Syntax Highlighter](https://github.com/thehumanworks/blood-syntax-highlighter) plugin can run alongside the server. To run the combined check from this source checkout, install the native Neovim parser and put `blood`, `bloodier` and `blood-language-server` on `PATH`.

```sh
nvim --clean --headless -l scripts/neovim-interop.lua /path/to/unpacked/nvim
```

### Helix

Add a server and language entry to [`languages.toml`](https://docs.helix-editor.com/languages.html). For a trusted workspace, extend `args` with `"--blood"` and its absolute path, or `"--bloodier"` and its absolute path.

```toml
[language-server.blood]
command = "blood-language-server"
args = ["--stdio"]

[[language]]
name = "blood"
scope = "source.blood"
file-types = ["blood", "🩸"]
roots = ["workspace.blood", "package.blood"]
comment-tokens = "//"
language-servers = ["blood"]
```

## Reuse the library

The same package exports an ESM API and TypeScript declarations. Install the tarball locally in a Node project with `npm install --offline --ignore-scripts ./blood-language-server-0.3.0.tgz`.

```js
import { initializeSyntax, parseSyntax, SemanticIndex } from "blood-language-server"

await initializeSyntax()
const uri = "untitled:example"
const source = "fn identity(x: i64) -> i64 { x }"
const syntax = parseSyntax(source)
const index = new SemanticIndex()
index.update({ ...syntax, source, uri, packageId: "demo", version: 1, writable: true })

const use = index.resolveAt(uri, source.lastIndexOf("x"))
if (use?.symbol) console.log(index.references(use.symbol.id, true))
```

Use [`serve`](src/stdio.ts) with Node byte streams to embed an LSP session. Import [`serveMcp`](src/mcp/server.ts) from `blood-language-server/mcp` to serve an agent harness. The lower-level APIs expose parsing, semantic lookup, completion, signatures, actions, tokens and formatting. See [architecture and limits](docs/architecture.md) for snapshot ownership, lifecycle and capability negotiation.

## Limits and verification

The local index provides partial type information. Dynamic dispatch, compiler-generated code and complex constraints can leave uses unresolved. Reference counts cover identified uses. Project-wide rename requires a single verified project and is disabled when the inventory is incomplete or the selection rules are unsupported. External consumers and generated references can still require manual changes. Review edits and run the project's compiler checks and tests.

Start with [verification results](docs/verification.md), the [executable specification](spec/README.md), or the [contribution guide](CONTRIBUTING.md). The project is private for npm publishing purposes. See [third-party notices](NOTICE.md) for the upstream license and attribution.
