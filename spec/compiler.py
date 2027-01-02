"""Check publication of diagnostics from one optional Blood compiler.

Run with Python 3.10 or newer. Only the standard library is needed.

The abstraction tracks a document A and its dependency B. A reuses client
version 1 on every open. An error in B causes a diagnostic on A. Each edit,
save, close or open starts a fresh workspace revision, even if A looks
identical. Revision equality is the only observation of revision numbers.
Once stale, a pending check stays stale forever. The same holds for a
reply from a retired child. We track one such delayed reply.

Assumptions from Blood 0.0.30 compiler/lsp/server.blood and
compiler/drive/lsp/handlers.blood
* One check at a time. Each snapshot needs zero to two overlay edits.
* Each edit may emit diagnostics for both documents. Every nonempty report
  is sent. A previous nonempty report turning clean gets an explicit clear.
  Other empty reports may be omitted. A fresh batch starts empty.
* The native loop processes actions in order. A following documentSymbol
  request for an unopened URI acts as a fence after all reports. Only the
  last report per URI from the batch can be committed at the fence.

We check all reachable states of this finite system and inject four defects
to test sensitivity. After edits stop, a healthy process must converge by
draining any pending work and finishing one fresh batch. This models neither
wall clock time nor permanent compiler failure. Protocol validation, byte
framing, disk consistency, document coverage and the correspondence of the
implementation to this model need separate tests.
"""

from collections import deque
from dataclasses import dataclass, replace


@dataclass(frozen=True)
class Snapshot:
    opened: bool = False
    broken: bool = False


@dataclass(frozen=True)
class Check:
    target: Snapshot
    stale: bool = False
    partial: bool = False
    retired: bool = False


@dataclass(frozen=True)
class State:
    editor: Snapshot = Snapshot()
    native: Snapshot = Snapshot()
    pending: Check | None = None
    published: Check | None = None
    delayed: Check | None = None
    dead: bool = False


def invalidate(check):
    return replace(check, stale=True) if check else None


def report(check):
    return check if check.target.opened and check.target.broken else None


def transitions(state, defect):
    editor = state.editor
    for event, target in (
        ("toggle A", replace(editor, opened=not editor.opened)),
        ("change B", replace(editor, broken=not editor.broken)),
        ("save", editor),
    ):
        yield event, replace(
            state,
            editor=target,
            pending=invalidate(state.pending),
            delayed=invalidate(state.delayed),
            published=invalidate(state.published) if defect == "omit clear" else None,
        )

    pending = state.pending
    if state.dead:
        yield "restart", replace(state, dead=False)
    elif pending is None:
        both = (
            state.native.opened != editor.opened
            and state.native.broken != editor.broken
        )
        yield "flush", replace(state, pending=Check(editor, partial=both))
    else:
        if pending.partial:
            # A changed first. B still has the old contents.
            native = replace(state.native, opened=pending.target.opened)
            early = report(replace(pending, target=native))
            yield "intermediate", replace(
                state,
                native=native,
                pending=replace(pending, partial=False),
                published=early if defect == "omit fence" else state.published,
            )
        else:
            accept = not pending.stale
            if defect == "version only":
                # Version 1 coincides even after close + reopen or changes in B.
                accept = editor.opened
            yield "fence", replace(
                state,
                native=pending.target,
                pending=None,
                published=report(pending) if accept else state.published,
            )
        yield "timeout", replace(
            state,
            dead=True,
            native=Snapshot(),
            published=None,
            pending=None,
            delayed=replace(pending, partial=False, retired=True),
        )

    if state.delayed:
        accept = defect == "ignore child identity" and not state.delayed.stale
        yield "old reply", replace(
            state,
            published=report(state.delayed) if accept else state.published,
            delayed=None,
        )


def check_progress(state):
    """At most two steps to drain a batch, then three for a fresh check."""
    if state.dead:
        return
    expected = state.editor
    for _ in range(5):
        event = "flush"
        if state.pending:
            event = "intermediate" if state.pending.partial else "fence"
        state = dict(transitions(state, None))[event]
        if event == "fence" and state.native == expected:
            if state.published == report(Check(expected)):
                return
    raise AssertionError(("did not converge", state))


def explore(defect=None):
    seen = {State()}
    queue = deque([(State(), ())])
    edges = 0
    while queue:
        state, path = queue.popleft()
        if defect is None:
            check_progress(state)
        for event, after in transitions(state, defect):
            edges += 1
            # No visible diagnostic can have come from a partial snapshot,
            # a different revision, a dead process or a now-closed file.
            if after.published and (
                after.dead or after.published != report(Check(after.editor))
            ):
                return len(seen), edges, (*path, event)
            if after not in seen:
                seen.add(after)
                queue.append((after, (*path, event)))
    return len(seen), edges, None


if __name__ == "__main__":
    states, edges, trace = explore()
    if trace or (states, edges) != (529, 2956):
        raise AssertionError((states, edges, trace))
    print(f"compiler states = {states}, transitions = {edges}")
    for defect in ("omit clear", "version only", "omit fence", "ignore child identity"):
        _, _, witness = explore(defect)
        if not witness:
            raise AssertionError(f"undetected defect {defect}")
        print(f"{defect} = {' -> '.join(witness)}")
