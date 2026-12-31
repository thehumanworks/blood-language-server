# Sparse coordinate conversion

Run `uv run --locked --script spec/coordinates.py` from the repository root. The optional check uses Z3 to look for a violation of each claim. It fails if the answer is unknown or differs from the expected result. It requires 17 unsatisfiable negated claims and three satisfiable negative controls. The ordinary `npm run spec` command uses the standard-library-only enumerator [positions.py](positions.py) to complement this model.

## What the solver checks

[Text](../src/text.ts) uses JavaScript UTF-16 offsets. It stores a pair of cumulative offsets at the end of every scalar whose width in the client's encoding differs from its UTF-16 width. The initial pair is zero. Line starts are in a separate ordered table.

Let `k` be the last index whose entry is at most the lookup value. For a sorted table the comparison at any index `mid` is equivalent to `mid <= k`. Both halves of the binary search preserve `low <= k < high` and strictly shrink the interval. This proves termination with the requested predecessor. The model also checks the addition before the unsigned right shift. It assumes at most 2³⁰ entries, including the sentinel. This comfortably covers the server's input limit.

Let `(u,w)` be a checkpoint. For any run of equally measured units that follows, the wire offset at a legal UTF-16 boundary `x` is `x + w - u`. The reverse adds `u - w`. At the next scalar the solver considers all valid combinations of UTF-16 width and UTF-8, UTF-16 or UTF-32 wire width. It checks that both indices increase, the accumulated difference is correct, legal positions round-trip and order is preserved. Equal widths require no extra entry. The argument can be applied at each successive checkpoint with arbitrary run lengths.

For a column inside a scalar the inverse first limits the candidate to the final UTF-16 unit before the next checkpoint. It then backs up one more unit if that unit is a low surrogate. This recovers the scalar start. At an edit boundary the failed round trip distinguishes this case from a valid column. CR, LF and CRLF have equal wire and UTF-16 widths. Offsets within a terminator map to the preceding line's end. The controls model a strict search comparison, a missing line base, and a missing overshoot guard.

## Scope

These are proofs of arithmetic and loop obligations in the executable model. They assume well-formed scalar input, an ordered index with the stated checkpoints, correct discovery of line ends and exact integer arithmetic in the represented range. They do not mechanically verify the TypeScript implementation, decoding, the runtime or the protocol. The bounded enumerator and tests against the live server cover their correspondence on concrete documents.
