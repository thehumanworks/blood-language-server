# Stdio interoperability contract

The external boundary is `blood-language-server --stdio`. The test client runs it as a child process. It uses its own byte framing, deadlines and response matching. Each session must finish with no truncated output, stray response IDs, unanswered requests or unframed stdout. Logs belong on stderr or in permitted LSP notifications.

## Framing model

Run `node spec/wire.mjs`. The model checks [LSP 3.17 framing](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#baseProtocol) for one 202-byte stream containing two requests and a notification. The first request includes an astral character and an accented letter. The requests distinguish integer ID `1` from string ID `"1"`.

At prefix length `n`, the emitted sequence must contain exactly the complete bodies ending at or before `n`, in their original order. The pending byte string must equal the suffix after the last complete frame. The oracle computes both from known frame boundaries. The transition scans an ASCII header and consumes the declared number of bytes. It never decodes an incomplete body.

The initial state is empty. For every pair `0 ≤ i < j ≤ 202`, feeding bytes `[i,j)` into the oracle state at `i` must produce the oracle state at `j`. Induction over successive read boundaries covers all 2^201 nonempty chunk partitions using 20,503 transitions. A wrong body length measured in UTF-16 units fails the comparison. Converting all request IDs to strings also loses a distinct key.

This finite check establishes the property for this stream and abstract machine only. The process tests sample the actual implementation, including extension headers, malformed content and multiple messages per write. OS pipes may coalesce adjacent writes.

## Process acceptance scenarios

| Scenario | Required observation |
| --- | --- |
| Fragmented and coalesced frames | Accept CRLF headers, UTF-8 bodies, optional content type and multiple frames per write. Echo IDs without conversion. Parse complete output by byte count. |
| [Startup](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#initialize) | Drop document notifications before initialization. Answer premature requests with `-32002`. Reject duplicate initialization. Send no diagnostics before the initialize result. |
| [Shutdown](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#shutdown) | Reply to shutdown with null and remain alive. Reject later requests with `-32600`. Exit with code 0 on exit after shutdown, or 1 on exit without shutdown. |
| [Cancellation](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#cancelRequest) | Every request still has one response. Accept a completed result if it wins the race. Canceled work returns `-32800`. Late cancellation leaves the next use of that ID intact. |
| Recovery | Unknown methods including `$/` requests return `-32601`. Ignore unknown notifications. Follow malformed input with a valid request to detect lost framing or state. |
| [Position negotiation](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#position) | Select the first supported offer. Fall back to UTF-16. Check exact half-open spans in UTF-8, UTF-16 and UTF-32 across CR, LF and CRLF. In the line `    assert "🌠é" == echo("🌠é")`, the call begins at column 23, 20 or 19 respectively. |
| [Synchronization](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_didChange) | Explicit open content wins over different on-disk text. Apply changes in order relative to preceding edits. Stale versions leave the current snapshot intact. Close and reopen can start a new version sequence. |
| [Diagnostics](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_publishDiagnostics) | Syntax errors appear for an invalid snapshot. Repair clears previously published errors. Check versions with a version-aware client. |
| Feature negotiation | Exercise minimal and rich clients. Check flat and hierarchical symbols, markup kinds, semantic token legend and positions, rename preparation, [workspace edit](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#workspaceEdit) representation and literal code action support. Formatting requires explicit configuration. |
| Installed package | Pack with npm. Install only the tarball and production dependencies in a temporary consumer. Import the public ESM entry and run the installed executable with no Blood tools on PATH. Verify document intelligence and a clean shutdown. |

An assertion about rejecting a duplicate or stale client message describes the server's chosen recovery behavior. Conforming clients send one initialize request and monotonically increasing document versions.
