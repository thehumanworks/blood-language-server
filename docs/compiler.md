# Optional compiler checks

For a trusted local Blood workspace, launch the server with an absolute path to Blood 0.0.30. Check that the executable is one you trust before enabling this option. Open the directory containing `workspace.blood` for a workspace, or the directory containing `package.blood` for a standalone package.

```sh
blood-language-server --stdio --blood "$(command -v blood)"
```

This starts one `blood lsp --stdio` child on demand. It receives open Blood buffers from that root and reads the surrounding project. It runs with the editor's permissions and inherited environment. The launcher uses pipes, disables automatic toolchain switching and downloads, requests offline operation, limits compiler parallelism, and gives the child a private temporary directory. The compiler still has access to installed packages, standard libraries and caches. Use a trusted binary and project. Omit `--blood` to keep analysis in the server. The same native backend is available to coding agents through [`blood_native_diagnostics`](mcp.md#tool-contract), but that tool uses a fresh session and private database rather than the editor's warm child.

## Upgrading from Blood 0.0.28

Update the project’s intended toolchain to 0.0.30 before using native feedback.
Older manifest pins no longer auto-select that compiler. This server asks the explicit
compiler for local, offline operation; it does not migrate manifests or dependencies.
For native builds on macOS or Linux ARM64, use Apple Clang 17+ or upstream Clang 18+.
[The upstream upgrade notes](https://github.com/anomalyco/blood/releases/tag/v0.0.30)
describe the new toolchain floor and the stricter checks for escaping borrowed views.

## What the compiler adds

Blood can report type errors, moved values, unresolved names and other compiler diagnostics with source ranges, codes and notes. It can also provide hover and definition results after a successful check. The native service supports unsaved source buffers. Its manifest discovery reads disk, so save changes to `package.blood` and `workspace.blood` before relying on compiler diagnostics. Dirty manifest overlays pause native analysis.

Only reports for open documents with matching native versions reach the client. A broken closed dependency may prevent checking a dependent file. Open that dependency to see its errors. Native navigation pauses on errors anywhere in the check because the compiler can retain declarations from an earlier successful snapshot. The server's local features remain available.

A package beneath a `workspace.blood` entry requires opening the enclosing workspace. Blood can otherwise [walk above the requested directory](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/workspace/manifest.blood#L1248) and read sibling projects. This check is conservative even if an ancestor file of that name is unrelated. Equivalent parent directory names such as macOS `/var` and `/private/var` share a canonical compiler root. Reports and definitions for open files retain the URI chosen by the editor. Definitions in closed files use the canonical path. Virtual documents and files outside the selected root use local analysis. Ambiguous paths, symlinked inputs and special files can suppress native checks.

## Keeping results current

Every accepted workspace revision immediately invalidates native results. After 180 ms without further changes the server sends the latest text of each changed document. It assigns its own increasing version numbers, so closing and reopening a file at editor version 1 cannot revive its previous reports. Even a change followed by a revert triggers a refresh.

Blood 0.0.30 [processes actions in order](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/lsp/server.blood) and [builds a complete diagnostic batch](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive/lsp/state.blood#L870) on each refresh. Clean files can produce no message. The backend starts each refresh with an empty report and requests document symbols for an unopened URI. Its empty response marks completion of that refresh. The backend accepts only the last refresh for the current child and workspace revision. This ordering is specific to the pinned compiler. Other versions fall back to local analysis.

| Default limit | Behavior at the limit |
| --- | --- |
| 64 open Blood inputs, 2 MiB per input, 8 MiB total, 512 KiB per manifest read | Skip compiler analysis for this snapshot |
| 8 MiB per reply frame, 16 MiB while requests overlap, 10,000 diagnostics per report | Stop the child on excess output |
| 70 ms per navigation lookup, eight pending requests | Fall back to local navigation |
| 15 seconds per compiler round trip | Stop an unresponsive child and retry on the next revision |
| 400 ms to shut down | Terminate a child that has not exited |

A canceled navigation request drops its reply. On Linux and macOS, native children run in a private process group so timeout or shutdown also stops ordinary workers launched through wrappers. A crash, malformed reply or timeout discards native results. Diagnostic and navigation positions use UTF-16 at the child boundary. The outer server converts them to the editor's negotiated encoding.

## Verification and upgrades

```sh
python3 spec/compiler.py
npm run build:test
BLOOD_BIN="$(command -v blood)" node --test build/test/compiler.test.js
```

The finite model checks every reachable state of a two-document abstraction, including delayed replies after restart. Four injected defects must yield counterexamples. The test child exercises cancellation, failure recovery, containment and delayed replies. Without `BLOOD_BIN` the real compiler tests are skipped.

Before accepting a new compiler, review the linked upstream functions, the [overlay handlers](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive/lsp/handlers.blood) and root discovery. Update the handshake and fixture together. Rerun the real compiler tests on Linux and macOS. They cover Unicode and mixed line endings, unsaved and changed dependencies, workspace discovery, saves, error clears, use after move, type mismatch and navigation. An asynchronous compiler that publishes after the document symbol response needs a different synchronization protocol.
