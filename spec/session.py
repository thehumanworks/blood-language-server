"""Model of incremental document sync and asynchronous result validity.

Check the reachable graph for two document identities, one in-flight job, four
document versions, two possible texts, one quarantined state, arbitrary event
order and an arbitrary number of transitions. A job depends on the workspace,
including closed files. Other jobs are independent for this safety property.

The model quotients unbounded generation numbers by their equality to the
job's starting generation. This is exact while generations are never reused.
The oracle remembers the event history between start and delivery via a
separate dirty bit, even if all observable state returns to the same values.
"""
from collections import deque
from dataclasses import dataclass, replace

# None denotes a closed document. An open document has (version, text) where
# text None means a range was invalid and a full synchronization is required.
Document = tuple[int, int | None] | None


@dataclass(frozen=True)
class State:
    docs: tuple[Document, Document] = (None, None)
    # Sample a result for doc 0. Doc 1 represents any other dependency.
    job_version: int | None = None
    same_generation: bool = False
    dirty: bool = False
    cancelled: bool = False


def valid(doc):
    return doc is not None and doc[1] is not None


def updates(doc):
    if doc is None:
        for text in (0, 1):
            yield "open", (1, text)
        return
    yield "close", None
    yield "stale", doc
    if doc[0] == 4:
        return
    yield "invalid", (doc[0]+1, None)
    yield "patch", (doc[0]+1, None if doc[1] is None else 1 - doc[1])
    yield "full", (doc[0]+1, 0)
    yield "full", (doc[0]+1, 1)


def step(state, omit):
    job = state.job_version is not None
    first = state.docs[0]
    if not job and valid(first) and all(d is None or valid(d) for d in state.docs):
        yield "begin", replace(state, job_version=first[0], same_generation=True)
    if job:
        yield "cancel", replace(state, cancelled=True)
        # None here represents emission of a stale result (safety failure).
        visible = valid(first) and first[0] == state.job_version
        deliver = visible and state.same_generation and not state.cancelled
        expected = not state.dirty and not state.cancelled
        yield "deliver", State(state.docs) if deliver == expected else None
    for index, old in enumerate(state.docs):
        for event, new in updates(old):
            docs = list(state.docs)
            docs[index] = new
            changed = event != "stale"
            guard = (
                changed
                and not (omit == "reopen" and index == 0 and event in ("open", "close"))
                and not (omit == "dependency" and index == 1)
            )
            yield f"{event}({index})", replace(
                state, docs=tuple(docs),
                same_generation=state.same_generation and not guard,
                dirty=state.dirty or job and changed,
            )
    # A save, disk event or workspace folder change may alter interpretation
    # without altering the version or contents of an open overlay.
    if job:
        yield "disk", replace(
            state, dirty=True, same_generation=state.same_generation and omit == "disk"
        )


def explore(omit=None):
    queue = deque([(State(), ())])
    seen = {State()}
    edges = 0
    while queue:
        state, path = queue.popleft()
        for event, after in step(state, omit):
            edges += 1
            if after is None:
                return path + (event,)
            if after not in seen:
                seen.add(after)
                queue.append((after, path + (event,)))
    if omit is None:
        print(f"session states = {len(seen)}, transitions = {edges}")
    return None


if __name__ == "__main__":
    result = explore()
    if result:
        raise AssertionError(result)
    for mutation in ("dependency", "disk", "reopen"):
        example = explore(mutation)
        if not example:
            raise AssertionError(f"undetected mutation {mutation}")
        print(f"without {mutation} invalidation: {' '.join(example)}")
