# Blood Language Server specification

We target [LSP 3.17](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/) and [Blood 0.0.30](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309). The contract for the byte stream, lifecycle and negotiated features is in [wire.md](wire.md).

## State and transitions

Let the effective source for URI u be its open overlay, or its last observed disk text if closed. Index only local workspace files and documents supplied by the editor. Never read a non-file URI from disk. Opening a document creates a new identity even if its version and text match an older document. A change needs a strictly greater integer version within that identity. Apply a notification's changes atomically from left to right. Each range addresses the text produced by its predecessor. A full replacement discards everything before it. Ignore stale notifications. Quarantine malformed patches until a full replacement or close, since later ranges cannot repair the missing base. A save invalidates disk-derived results, while the overlay remains authoritative until close.

Within a snapshot, syntax and semantic spans are half-open UTF-16 code-unit ranges. Legal boundaries exclude the interior of a Unicode scalar or CRLF. The inverse image of a valid wire position under the agreed encoding contains exactly one legal boundary. LF, CR and CRLF end a line and cannot form part of a semantic token. Header lengths count UTF-8 bytes. Signature parameter label offsets count UTF-16 units independently of the position encoding.

The workspace is a set of roots, manifest boundaries, overlay snapshots and their disk dependencies. Publish a parser result only if the same source object is still current. A close must release overlay ownership, clear diagnostics and re-read the file if it remains in the workspace. A disk read never overwrites an open overlay. Canonicalizing the workspace roots can merge detached document identities. Retain the first accepted URI per resulting path, evict the other overlays and their diagnostics, and refuse edits on rejected aliases until they close and reopen. Opening, changing, closing, saving, replacing a root or observing a disk update invalidates dependent asynchronous results. Compiler jobs require the same backend instance, a completed synchronization barrier and an unchanged input generation. A failed child or a timeout cannot discard the local index. In LSP mode, the client applies returned edits and the server never writes source files. The separate [MCP contract](../docs/mcp-design.md) permits a guarded Bloodier write only with explicit launcher authorization. A positioned MCP inspection verifies the visible inventory after collecting local candidates. Native MCP diagnostics open one isolated overlay and use the same compiler version and synchronization fence as the editor. No matching compiler reports cannot prove that definitions were loaded or the entire project was checked.

## Language contract

- Recover outlines, folding ranges and selection paths from the pinned Blood grammar. A synthetic repair must remain incomplete and never return a range into synthetic text. Bound parser time, nesting, node count, input size and background work. Give open buffers precedence over background work. Report a limit when analysis is truncated.
- Prefer exact lexical and qualified bindings. Model shadowing, changing namespaces, visibility, member ownership and escaped names. Resolve references by declaration identity. Suppress ambiguous results. Read documentation and signatures from actual declarations. The standard library snapshot must identify its upstream revision. Complete partial names and recover call argument context while ignoring delimiters inside comments or literals.
- Offer a rename only if affected occurrences are understood, destination names are legal, every target occurrence still resolves to its declaration and no untouched name changes binding. A project-wide rename requires a complete editable inventory. Reject ambiguous token roles, incomplete analysis and other unsafe cases. A changed closed file invalidates a pending edit. Version open document edits when supported. Results are simultaneous non-overlapping replacements.
- Verify diagnostic quick fixes against current server state and source. Interpolation rewrites must keep the same hole and suffix. Semantic tokens are ascending, positive-length, disjoint, single-line and relative to the preceding token's start. Use client-supported legend entries only.
- The base server needs neither a compiler nor a formatter. Native Blood diagnostics and Bloodier formatting are opt-in child processes selected by the launcher, never by a file in the repository. Require absolute executables. Use pipes without a shell, bound output and lifetime, and discard failed, stale or cancelled results. Format the current buffer over stdin. A successful edit reproduces the formatter output exactly.

## Verification before implementation

Run the standard-library models with `npm run spec` using Python 3.10+ and Node 22+. The [optional coordinate proof](coordinates.md) has its own locked environment. Models are independent of production code.

| Model                          | Checked property and scope                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [mcp-queue.mjs](mcp-queue.mjs) | Four calls, three slots, FIFO order, capacity, cancellation and shutdown. Detect retained cancellations and early dispatch.                   |
| [mcp.mjs](mcp.mjs)             | All 128 abstract traces of permission, preview, source and settings changes. Single-sided checks must admit stale writes.                     |
| [wire.mjs](wire.mjs)           | All chunk boundaries of one framed stream including two distinct ID types                                                                     |
| [session.py](session.py)       | Reachability closure for two documents, four versions, two texts and a pending job with arbitrary close, reopen, disk and cancellation events |
| [positions.py](positions.py)   | Every string of length 0 through 4 over four scalar widths plus CR and LF, for UTF-8, UTF-16 and UTF-32                                       |
| [compiler.py](compiler.py)     | Two-file sync, coalescing, startup and restart, child and epoch freshness and convergence after inputs settle                                 |
| [transfer.mjs](transfer.mjs)   | Preorder reconstruction over all 6,918 ordered trees through 10 nodes and boundary values for packed fields                                   |
| [syntax.mjs](syntax.mjs)       | Half-open lookup with duplicate missing tokens and projection of synthetic end-of-file repairs                                                |
| [rename.py](rename.py)         | Binding preservation under fixed visibility and priorities, including accidental capture of untouched names and declaration conflicts         |
| [assist.py](assist.py)         | Active argument recovery for every well-nested prefix of length ≤7 over the abstract delimiter alphabet                                       |
| [editing.mjs](editing.mjs)     | One-edit replacement boundaries, token deltas and suffix safety for interpolation                                                             |

The models establish properties in the stated finite domains. Faithful token classification, binding rules, parser fidelity, platform behavior and performance need separate tests. The checks cannot establish that every well-typed Blood program preserves its meaning under a refactoring.

The [first-party package completion contract](package-completion.md) separates read-only, directly declared package APIs from the editable project inventory.

## Integration acceptance

1. Run every executable model, strict TypeScript checks, lint and formatting checks, deterministic tests, seeded randomized edits, and isolated stdio package tests. Verify Linux and macOS from the lockfile. Exercise child failures, cancellation and cleanup. Keep stdout parseable for every run.
2. Test the negotiated capabilities on minimal and feature-rich clients. For each encoding require exact half-open positions after multi-change updates, version reuse on reopen and a close during asynchronous work. Verify valid programs, malformed prefixes, Unicode, CR, LF and CRLF against independent expectations.
3. Test nested lexical captures, private and sibling references, manifest boundaries, qualified and shorthand syntax, signatures with nested calls, real compiler diagnostics and formatter interop. A known unsafe transformation must be rejected. A successful edit must reproduce the target source.
4. Sweep the pinned tracked Blood corpus. Count successful and incomplete parses, validate span containment and inspect outliers. Measure elapsed time and resource use on a representative workspace including an invalid and a large buffer. Target warmed p95 below 100 ms for interactive requests on small (<10 KiB) buffers and no lost requests while indexing. Report measured environment and limits alongside results.
5. Pack and install the tarball in an empty consumer directory with production dependencies only. Exercise the public ESM entry and the executable. Neither a sibling checkout nor a compiler installation may be required.
