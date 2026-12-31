# /// script
# requires-python = ">=3.10"
# dependencies = ["z3-solver==4.15.4.0"]
# ///
"""SMT checks for the sparse position index in src/text.ts. See coordinates.md."""

from z3 import And, If, Ints, Not, Or, Solver, sat, unsat


def check(name, assumptions, claim, *, witness=False):
    solver = Solver()
    solver.set(timeout=10_000)
    solver.add(assumptions, Not(claim))
    result = solver.check()
    expected = sat if witness else unsat
    if result != expected:
        detail = solver.model() if result == sat else solver.reason_unknown()
        raise SystemExit(f"{name}: expected {expected}, got {result}, {detail}")
    print(result, name)


def floor_search():
    # For a sorted table with a sentinel at index zero, table[mid] <= n
    # iff mid <= k, the last index at or below n. Encode this exact partition.
    size, k, low, high = Ints("size k low high")
    valid = And(size >= 1, size <= 2**30, 0 <= k, k < size)

    def inv(lo, hi):
        return And(0 <= lo, lo <= k, k < hi, hi <= size)

    check("sentinel initializes the search", valid, inv(0, size))
    running = And(valid, inv(low, high), low + 1 < high)
    mid = (low + high) / 2
    check("JS >>> 1 has no wrapped operand", running, low + high < 2**32)
    check("probe is in range", running, And(low < mid, mid < high))
    left = If(mid <= k, mid, low)
    right = If(mid <= k, high, mid)
    check("search interval invariant", running, inv(left, right))
    check("positive interval decreases", running, And(right > left, right - left < high - low))
    check("search returns the predecessor", And(valid, inv(low, high), low + 1 >= high), low == k)
    check("strict comparison loses exact hits", running,
          inv(If(mid < k, mid, low), If(mid < k, high, mid)), witness=True)


def widths():
    # A checkpoint at (u, w), a run of equally measured units, then a
    # single scalar. Run positions considered below are legal boundaries.
    u, w, run, cell, width, bit = Ints("u w run cell width bit")
    types = Or(
        And(bit == 8, cell == 1, 1 <= width, width <= 3),
        And(bit == 8, cell == 2, width == 4),
        And(bit == 16, Or(cell == 1, cell == 2), width == cell),
        And(bit == 32, Or(cell == 1, cell == 2), width == 1),
    )
    valid = And(types, u >= 0, w >= 0, run >= 0)
    start, base = u + run, w + run
    end, following = start + cell, base + width

    def wire(offset):
        return If(offset < end, offset + w - u, offset + following - end)

    def units(column, protect=True):
        candidate = column + u - w
        # For a wire position inside a four-byte scalar the naive inverse
        # can overshoot the next UTF-16 boundary. Only the last unit of a
        # two-unit scalar is a low surrogate.
        bounded = If(candidate >= end, end - 1, candidate) if protect else candidate
        snapped = If(And(cell == 2, bounded == end - 1), bounded - 1, bounded)
        return If(column < following, snapped, column + end - following)

    check("both checkpoint sequences strictly increase", valid, And(end > u, following > w))
    check("constructor accumulates wire width", valid, end + (w - u) + width - cell == following)
    check("equal widths need no checkpoint", And(valid, cell == width), following - end == w - u)
    x, y, a = Ints("x y a")
    boundaries = And(valid, u <= x, Or(x <= start, x == end))
    check("wire after units includes the scalar width", boundaries,
          wire(x) == If(x == end, following, w + x - u))
    check("legal positions round trip", boundaries, units(wire(x)) == x)
    # a is the wire position of the start of the line. A checkpoint can
    # precede the line start (the table is document-wide), so a can exceed w.
    on_line = And(boundaries, 0 <= a, a <= wire(x))
    column = wire(x) - a
    check("relative columns are nonnegative and invertible", on_line,
          And(column >= 0, units(a + column) == x))
    check("using a raw column as a document offset loses the line", And(on_line, u == 0, w == 0, a == 2, run == 2),
          units(column) == x, witness=True)
    check("mapped spans retain order", And(boundaries, x <= y, Or(y <= start, y == end)),
          wire(x) <= wire(y))
    inside = And(valid, base < y, y < following)
    check("interior wire column snaps to the scalar start", inside, units(y) == start)
    check("edits reject the snapped interior column", inside, wire(units(y)) != y)
    check("removing the overshoot guard breaks the inverse", inside,
          units(y, protect=False) == start, witness=True)
    # At the end of a line (including an empty one), excessive columns
    # clamp before CR, LF or CRLF. The next line begins after that sequence.
    term, gap = Ints("term gap")
    newline = And(valid, Or(term == 1, term == 2), gap >= 0, gap < term)
    clamped = If(end + gap > end, end, end + gap)
    check("a line terminator maps to the preceding line end", newline,
          And(end + gap < end + term, units(wire(clamped)) == end))
    check("a line break leaves the sparse table difference unchanged", newline,
          following + term - (end + term) == w - u + width - cell)


if __name__ == "__main__":
    floor_search()
    widths()
