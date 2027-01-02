# Architecture

## One editor session

[`serve(input, output, options, signal)`](../src/stdio.ts) binds a [Server](../src/server.ts) to Node byte streams and returns the exit status. The command-line adapter supplies process lifecycle hooks and stderr logging. Embedders own their streams. The server never writes an editor buffer to disk.

The [reader](../src/rpc.ts) separates ASCII headers from UTF-8 JSON. A missing or contradictory length terminates the stream because a trustworthy next boundary is unavailable. Malformed JSON in a complete frame produces a parse error. String and integer request IDs occupy distinct map keys. Releasing an ID before writing a response allows an in-process client to reuse it immediately. Cancellation uses per-request abort signals. Shutdown completes earlier requests before acknowledging the transition. A normal exit follows shutdown.

[Negotiation](../src/features.ts) chooses the first supported position encoding and falls back to UTF-16. The server accepts sequential incremental edits and full replacements. It advertises rename preparation, literal code actions, semantic tokens and formatting according to client capability and launcher configuration. It downgrades outline and completion kinds for older clients, uses flat or nested symbols, and emits versioned workspace edits when supported. Signature label offsets always count UTF-16 units.

## One agent connection

A separate [stdio entry point](../src/mcp/server.ts) loads the MCP SDK only when requested. It advertises local diagnostics and the specific native operations authorized at launch. See [the design decision](mcp-design.md) for the trade-offs and [the tool contract](mcp.md) for examples, limits and status values.

A session serializes tool calls in arrival order. Each waiting call holds a ticket that cancellation removes immediately. Active calls keep their slot through cleanup. EOF and shutdown abort work before releasing the parser worker. Native diagnostic sessions, formatters and lint use bounded subprocesses (see [the external tool runner](../src/tool-process.ts) and [native peer](../src/compiler/peer.ts)) with private process groups on Linux and macOS. This lets cancellation reach ordinary worker processes launched through wrappers.

[Local checks](../src/mcp/analysis.ts) reuse the editor workspace and semantic index. Each call owns a temporary overlay that closes in a `finally` block. A fresh inventory check precedes package-wide diagnostics. Read-only positioned inspection verifies the inventory after collecting local candidates and identified use locations, returning unavailable instead of a stale result. [Native diagnostics](../src/mcp/native-diagnostics.ts) reuse the pinned editor compiler handshake, scope checks and FIFO diagnostic fence with one fresh child per request and private database. A lack of matching diagnostics cannot certify the project: the native service can check only selected roots or report faults on closed dependencies. [Native lint](../src/mcp/lint.ts) has a separate saved-project contract and compares the visible inventory before and after the compiler runs. [Formatting](../src/mcp/format.ts) passes source on stdin and delegates disk replacement to Bloodier after checking both the original bytes and proposed output. The launcher selects a fixed root and absolute tools. Requests cannot supply arbitrary executables, shell arguments or replacement bytes to the write operation.

## Ownership and freshness

Every accepted open or change replaces the corresponding immutable [text snapshot](../src/text.ts). The editor's original URI remains the public identity for that overlay. Disk identity uses a canonical workspace directory, including aliases such as `/var` and `/private/var` on macOS. Closed files use canonical URIs. Disallowing two open aliases for one file prevents a rename from mixing two versions of the same document. Changing the workspace folders can also merge two formerly detached buffer identities. The first accepted overlay remains authoritative; the rejected URI must close and reopen before it can participate again. Its previous diagnostics are cleared.

The text layer indexes line starts and cumulative offsets where UTF-8 or UTF-32 widths diverge from UTF-16. This supports logarithmic coordinate queries on long lines. CRLF counts as one break. Strictly descending edits with a gap share one rebuild because positions before the previous edit remain unchanged. A notification can reindex up to 67,108,864 UTF-16 units before requiring full synchronization. Malformed or excessive incremental updates quarantine the document until a newer full replacement or a close and reopen. The [arithmetic model](../spec/coordinates.md) and [discrete model](../spec/positions.py) exercise different parts of that contract.

[Workspace](../src/workspace.ts) owns the current overlays, disk inventory and [semantic index](resolve.md). File membership is determined by the [manifest policy](project.md). Replacing an overlay aborts its outstanding parser and formatter work. Version numbers can restart on reopen, so matching a number alone cannot authorize a result. Compiler checks also depend on sibling documents and the disk generation. [The synchronization model](../spec/session.py) includes counterexamples for each dependency.

Opening the workspace starts a bounded background scan. Saves, closes, changed folder sets and file-watcher notifications refresh it. Dynamic watcher registration is requested from clients that support it. Clients without watchers can see older closed-file information between refreshes. Before returning a project-wide rename, the server compares a fresh inventory, including file names, full contents, access bits and manifests. It checks that no accepted change overtook this scan. This reduces stale edits. No protocol operation can prevent an external write after this check or guarantee atomic application by every client.

## Parsing, linking and optional tools

The Blood compiler's native [server](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/lsp/server.blood) supplies useful compiler diagnostics, hover and definitions. Its version 0.0.30 API accepts full overlays and lacks several editing requests. A local [Tree-sitter adapter](syntax.md) and index support incomplete buffers, member completion and reference identity independently of compiler availability.

The main thread applies editor changes in order. A single worker parses the resulting text of each changed document from scratch. Incremental synchronization and per-file index replacement avoid reloading the project for each edit. A background parse yields to an open buffer through the parser progress callback. A timeout can terminate and replace a stuck worker. Each tree crosses the worker boundary as a preorder sequence of four-word records with interned grammar names. The checked [transfer model](../spec/transfer.mjs) covers ordered tree shapes through ten nodes. Tests compare the reconstructed tree and token identities to direct parser results.

Open documents retain text, diagnostics and compact semantic records. A bounded cache retains the most recently requested syntax trees. Evicting a tree keeps the open snapshot authoritative and reparses it on demand. Closed files retain text and semantic records only. Local operations use the most recent available information, so project links can appear progressively during indexing.

[Reports](../src/diagnostics.ts) merges current local findings with [optional native diagnostics](compiler.md). The server prefers a compiler diagnostic over a local one on the same line and clears previous reports after repairs and closes. A clean native session can supply hover or definition information missing from the local index. The [formatter](editing.md) only receives trusted local workspace paths. Stale formatting requests produce no edits.

## Default bounds

| Scope | Limit or recovery behavior |
| --- | --- |
| LSP input | 8 KiB header, 16 MiB body, 512 pending requests |
| Open source | 2,097,152 UTF-16 units per file, 8,388,608 across files. Oversized buffers require a full resync within the limits |
| Editor parser | 120,000 nodes, 256 nesting levels, 3 seconds of cooperative work per parse. A 10-second watchdog replaces the worker |
| Tree cache | Approximately 524,288 source units with a minimum cost of 4,096 per document. Keep at least the latest tree |
| Disk scan | 50,000 directory entries, 2,048 source files, 512 KiB per source, 8 MiB total |
| Background indexing | Open-buffer requests take precedence. Navigation that needs the workspace may wait up to 1.5 seconds for background work, interactive assistance up to 20 ms on large trees. For up to 24 files totaling 128 KiB or less, allow up to 750 ms for sibling declarations |
| Output | At most 200 completion items, 1,000 workspace symbols per query and 100 syntax diagnostics per file |
| Rename | Candidate reparsing starts no additional file after 10 seconds. Project-wide edits require complete verified coverage |
| External processes | One native compiler session and at most two concurrent formatter jobs |

The public syntax API has separate defaults for batch tools. Limits, inaccessible directories, non-regular files, ambiguous aliases and unrecognized manifest selection can disable project rename. The scanner ignores hidden entries but includes visible Blood sources in directories such as `node_modules` and nested `target`. Open the smallest complete Blood project when working in a large repository.
