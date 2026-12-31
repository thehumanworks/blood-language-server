"""Bounded check of the capture condition for a single Blood identifier rename.

Run with Python 3.10 or newer. Only the standard library is needed.

Model. Binder 0 changes from x to y. A site supplies the visibility and lookup
priority of each declaration. Zero means hidden. Smaller positive priorities
win. Equal-priority winners are ambiguous. x and y denote normalized names
(including escaped spellings). All other spellings can be represented by z as
only x and y change their lookup sets. Stable IDs denote declarations, even if
their source positions change. An empty set of winners denotes an unknown name.

Domain. Lookup order, visibility and the role of each token are fixed by the
syntax, scope, namespace, package and receiver before renaming. Terms outside
that domain need a separate guard in the implementation. Examples include
shorthand fields, unknown receivers, changing the case of a pattern binder,
quotes, incomplete source inventories and malformed syntax.

Acceptance. Every admitted substitution has one edit per target site, preserves
the binding relation at *every* site and introduces no forbidden duplicate.
The program-level condition is the conjunction of the declaration check and
the site checks. Site results therefore compose over any number of references
with fixed lookup priorities. The finite search covers up to four candidate
binders and three visible priority levels. It cannot establish that a parser
or resolver faithfully computes the candidates for a Blood program.

The scope check compares ranges in source order with the binding environment
on each control-flow edge. A pair of forms may be nested at any combination
of source slots, including the expression preceding a comprehension binder.
"""

from collections import Counter
from itertools import product


def lookup(names, ranks, word):
    """Oracle that computes a fresh binding relation, including ties and misses."""
    eligible = {i for i, n in enumerate(names) if n == word and ranks[i]}
    best = min((ranks[i] for i in eligible), default=0)
    return frozenset(i for i in eligible if ranks[i] == best)


def allowed(names, ranks, word):
    """Independent pre-edit guard expressed only as comparisons among binders."""
    target = ranks[0]
    if not target or word == "z":
        return True
    others = list(zip(names[1:], ranks[1:]))
    if word == "y":
        # Unchanged use. A strictly earlier y must keep the new binder invisible.
        return any(n == "y" and 0 < p < target for n, p in others)
    if any(n == "x" and 0 < p < target for n, p in others):
        # An earlier x already hides the target. No edit.
        return True
    # Reject a tie on x or any new y that could defeat or tie the edited use.
    return not any(n in ("x", "y") and 0 < p <= target for n, p in others)


def check_scopes():
    # Each source slot represents a nonempty subtree. Half-open intervals
    # describe the slots where the binder should be visible.
    forms = {
        "let": (["initializer", "else", "tail"], [(2, 3)]),
        "match": (["scrutinee", "guard", "body", "other arm"], [(1, 3)]),
        "if is": (["scrutinee", "and rhs", "then", "else"], [(1, 3)]),
        "for": (["iterable", "body", "else"], [(1, 2)]),
        "comprehension": (["item", "source", "filter"], [(0, 1), (2, 3)]),
        "loop": (["first init", "second init", "body"], [(2, 3)]),
    }
    slots = [
        (role, any(lo <= pos < hi for lo, hi in ranges))
        for children, ranges in forms.values()
        for pos, role in enumerate(children)
    ]
    count = 0
    for outer, inner in product(slots, repeat=2):
        for outer_name, inner_name, word in product("xyz", repeat=3):
            stack = []
            for i, ((role, _), name) in enumerate(
                [(outer, outer_name), (inner, inner_name)]
            ):
                if role in ("tail", "guard", "body", "and rhs", "then", "item", "filter"):
                    stack.append((name, i))
            expected = next(({i} for n, i in reversed(stack) if n == word), set())
            names = (outer_name, inner_name)
            ranks = (2 if outer[1] else 0, 1 if inner[1] else 0)
            if lookup(names, ranks, word) != expected:
                raise AssertionError((outer, inner, names, word))
            count += 1
    if count != 10_800:
        raise AssertionError(count)
    return count


def check_sites():
    counts = Counter()
    for other_names in product("xyz", repeat=3):
        names = ("x", *other_names)
        after = ("y", *other_names)
        for ranks in product(range(4), repeat=4):
            for word in "xyz":
                before = lookup(names, ranks, word)
                edit = before == {0}
                rewritten = "y" if edit else word
                expected = lookup(after, ranks, rewritten) == before
                actual = allowed(names, ranks, word)
                if actual != expected:
                    raise AssertionError((names, ranks, word, before, actual))
                counts["sites"] += 1
                if actual:
                    counts["accepted"] += 1
                    if edit:
                        counts["edited"] += 1
                        # The inverse operation must select the same occurrences.
                        if lookup(after, ranks, rewritten) != {0}:
                            raise AssertionError((names, ranks, rewritten))
                elif edit:
                    counts["edited use captured"] += 1
                elif word == "y":
                    # A checker restricted to edited tokens misses these cases.
                    counts["untouched use captured" if before else "newly bound"] += 1
                else:
                    counts["ambiguous original"] += 1
    if counts["sites"] != 20_736 or len(counts) != 7 or min(counts.values()) < 1:
        raise AssertionError(counts)
    return counts


def check_collisions():
    """An edge denotes two declarations forbidden to share their final name.

    Same-package top-level definitions with equal owners collide regardless of
    visibility. Private definitions in distinct packages may coexist. Distinct
    structure owners and ordinary lexical shadowing permit equal names.
    """
    pairs = [(i, j) for j in range(4) for i in range(j)]

    def duplicates(names, edges):
        return {(i, j) for i, j in edges if names[i] == names[j]}

    count = 0
    for names in product("xyz", repeat=3):
        for mask in product((False, True), repeat=len(pairs)):
            edges = [edge for edge, present in zip(pairs, mask) if present]
            previous = duplicates(("x", *names), edges)
            following = duplicates(("y", *names), edges)
            expected = not (following - previous)
            actual = all(names[j - 1] != "y" for i, j in edges if i == 0)
            if actual != expected:
                raise AssertionError((names, edges))
            count += 1
    return count


def check_domain_boundary():
    # If the candidate set changes, the pre-edit guard alone is insufficient.
    # For example, converting a lexical companion owner to an absolute path
    # can make the declaration disappear from a sibling's lookup scope.
    before = ("x", "z", "z", "z")
    after = ("y", *before[1:])
    if not allowed(before, (1, 0, 0, 0), "x"):
        raise AssertionError("expected an admissible fixed-scope spelling")
    if lookup(after, (0, 0, 0, 0), "y") == {0}:
        raise AssertionError("expected a changed-scope counterexample")


if __name__ == "__main__":
    check_domain_boundary()
    print(f"scope states = {check_scopes()}")
    for label, count in sorted(check_sites().items()):
        print(f"{label} = {count}")
    print(f"collision states = {check_collisions()}")
