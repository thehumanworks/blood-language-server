"""Bounded check of signature help on partial Blood expressions.

C starts a call. ( starts an ordinary parenthesized group. [ stands for
each other kind of balanced group, including type arguments. A comma is
an argument boundary, including a parser-confirmed newline separator.
L starts a labeled tail, which Blood treats as a single options argument.
x denotes an opaque event such as a literal. A prefix ends at the cursor,
possibly inside several groups. Mismatched closers are outside the model.

The property compares the selected call opener and zero-based argument
index before resolving the callee, adjusting for any implicit receiver,
or clamping to the arity. Tokenization and label detection need separate
integration tests against source text.
"""

from itertools import product


def forward(prefix):
    """Oracle tracking the active argument of every open group."""
    frames = []
    for index, event in enumerate(prefix):
        if event in "C([":
            frames.append([event, index, 0, False])
        elif event in ")]":
            if not frames or (frames.pop()[0] == "[") != (event == "]"):
                return False
        elif frames and event == "," and not frames[-1][3]:
            frames[-1][2] += 1
        elif frames and event == "L":
            frames[-1][3] = True
    for opening, index, arg, _ in reversed(frames):
        if opening == "C":
            return index, arg
    return None


def backward(prefix):
    """Recover call context from a cursor without reconstructing a tree."""
    owed = []
    arg = 0
    for index in range(len(prefix) - 1, -1, -1):
        event = prefix[index]
        if event in ")]":
            owed.append(event)
        elif event in "C([":
            if owed:
                if (owed.pop() == "]") != (event == "["):
                    raise AssertionError(prefix)
            elif event == "C":
                return index, arg
            else:
                # Discard separators inside an unfinished nested group.
                arg = 0
        elif not owed:
            if event == ",":
                arg += 1
            elif event == "L":
                # All separators to the right belong to the options value.
                arg = 0
    return None


if __name__ == "__main__":
    tested = 0
    for length in range(8):
        for prefix in product("C([)],Lx", repeat=length):
            expected = forward(prefix)
            if expected is not False:
                found = backward(prefix)
                if found != expected:
                    raise AssertionError(("".join(prefix), expected, found))
                tested += 1
    if tested != 677107:
        raise AssertionError(f"Unexpected number of prefixes {tested}")
    print(f"Confirmed {tested} structurally valid prefixes of length 0 to 7.")
