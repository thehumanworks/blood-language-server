# Decision record for agent feedback

The target is a short inspect, edit, diagnose, lint and format cycle in an agent harness.
Keep editor LSP framing and the ordinary command-line tools working independently.
No separate daemon, model, network listener, agent login or sibling checkout is
required.

## Evidence and alternatives

We compared the installed tools with [Blood 0.0.28](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211).
A shell with permission to run both programs can already call `blood lint --json`
and `bloodier --check`. Prefer that route for simple CI. An editor that already
supports LSP gets push notifications as the user types. A harness that only
understands tools needs a request that finishes even for a clean buffer. The
editor can receive no push notification at all for an initially clean file.

For a one-file package we compared a valid function with an unclosed declaration,
a duplicate, an unused binding and a type mismatch. The warm language server
found the first two errors on unsaved text. It took 3–6 ms per edit in this small
Linux probe after a 127 ms first analysis. This measures analysis, excluding MCP.
Native lint took 159–751 ms per invocation on saved files and also found the
unused binding and type mismatch. Both returned process status 1, with different
JSON shapes. An advice-only lint can exit 0. Testing just the exit code loses
information. These observations motivate distinct local and saved-project calls. The optional native overlay diagnostic tool reuses the editor's compiler protocol rather than writing temporary source into the checkout. A pinned .28 test demonstrated the need: a syntactically valid `twice(true)` call had no local error, but the native check returned `type_mismatch`. An invalid source excluded by `src` produced no native diagnostic; a fault in a closed dependency produced an unmatched report. Thus the tool returns `no_diagnostics` or `incomplete`, not a promise of correctness.

A single stdio MCP entry point in the language server can reuse its project
analysis, expose the compiler's separate lint operation and call an explicitly
selected Bloodier executable. A second MCP implementation inside Bloodier would
duplicate tool registration, root selection, shutdown and packaging. Keeping
its CLI as the formatter interface also lets other harnesses use its guarded
writes directly.

## Contract and counterexamples

- The launcher selects a fixed, explicit local root and absolute executables.
  Only configured tools appear in discovery. Stdio carries either LSP or MCP.
  The [official TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio)
  handles MCP version negotiation and framing.
- One call describes one source snapshot. A text override is local to the call.
  Reading a different file or returning to disk must never see a previous
  override. A workspace with incomplete indexing must not appear fully checked.
- A positioned inspection reuses reference identity from the same semantic
  index as the editor. Unlike searching strings, this distinguishes a local
  binding from a same-spelled global. Verify the visible inventory after
  collecting the result, even if syntax is partial. Return unavailable rather
  than a stale declaration if the index cannot be verified. Bundled standard
  library signatures do not imply local source locations, and identified
  references never constitute compiler-verified coverage.
- Diagnostics use LSP UTF-16 coordinates. Native lint preserves Blood's reported
  coordinates. Compiler rejections, warnings, advice and operational failures
  have distinct outcomes. Lint operates on saved projects and runs without
  automatic fixes.
- Format previews send the document over stdin and respect project settings.
  The write tool is absent by default. Enabling it still permits only the
  formatter to generate bytes for an existing Blood file. A source-only
  precondition would miss a settings change affecting the result. An output-only
  precondition would miss another edit that happens to normalize to the same
  bytes. Compare both at the formatter before staging.
- Bound input, output, child lifetime and pending work. A cancelled request must
  release resources. A process can exit after the file rename but before the
  client sees a reply. Re-read the file before retrying.
- This is a local tool for trusted checkouts. Refuse ambiguous paths, symlinks,
  special files, hard links and traversal. An approved executable runs with
  user permissions. A writable checkout with a hostile concurrent process
  requires isolation provided by the host.

The [finite model](../spec/mcp.mjs) checks the write preconditions under exact
byte equality, including two negative controls. It assumes stable paths and an
atomic commit. It does not prove the implementation, digest properties, the
filesystem, or the semantics of formatted Blood. Exercise those boundaries with
real clients, executables, disk edits and malformed inputs.
