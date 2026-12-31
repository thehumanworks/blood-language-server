// Exhaust the reduced MCP scheduler with four distinct calls and three slots.
// A job owns its slot through cleanup, including after a cancellation request.
// Model only admission, ownership and completion, independent of SDK timing.
import assert from "node:assert/strict";

const jobs = [0, 1, 2, 3];
const capacity = 3;
const bit = (id) => 1 << id;
const has = (mask, id) => (mask & bit(id)) !== 0;

function check(mutation) {
  const initial = {
    order: [],
    started: 0,
    cancelled: 0,
    done: 0,
    active: [],
    waiting: [],
    closed: false,
  };
  const states = [initial];
  const seen = new Set([JSON.stringify(initial)]);
  let transitions = 0;
  let drains = 0;
  let retries = 0;

  const step = (state) => {
    ++transitions;
    const key = JSON.stringify(state);
    if (!seen.has(key)) {
      states.push(state);
      seen.add(key);
    }
  };
  const dispatch = (state) => {
    const [head, ...tail] = state.waiting;
    if (head === undefined) return step(state);
    step({
      ...state,
      started: state.started | bit(head),
      active: [...state.active, head],
      waiting: tail,
    });
  };

  for (const state of states) {
    const { order, cancelled, done, active, waiting, closed } = state;
    // Derive the expected live calls from history, including a cancelled
    // process that has started but has yet to signal completion.
    const expected = order.filter(
      (id) => !has(done, id) && (!has(cancelled, id) || has(state.started, id)),
    );
    assert(active.length <= 1, "second worker started before cleanup");
    assert.deepEqual(active, expected.slice(0, 1));
    assert.deepEqual(waiting, expected.slice(1), "cancelled request retained its slot");
    assert(expected.length <= capacity);
    if (closed) {
      assert.equal(waiting.length, 0);
      assert(active.every((id) => has(cancelled, id)));
      if (!active.length) ++drains;
    } else {
      for (const id of jobs) {
        if (order.includes(id)) continue;
        const available = active.length + waiting.length < capacity;
        assert.equal(available, expected.length < capacity);
        if (!available) continue;
        if (cancelled && order.length >= capacity) ++retries;
        const admitted = { ...state, order: [...order, id], waiting: [...waiting, id] };
        if (active.length) step(admitted);
        else dispatch(admitted);
      }
      step({
        ...state,
        closed: true,
        waiting: [],
        cancelled: expected.reduce((m, id) => m | bit(id), cancelled),
      });
    }
    for (const id of expected) {
      if (has(cancelled, id)) continue;
      const next = { ...state, cancelled: cancelled | bit(id) };
      if (waiting.includes(id) && mutation !== "retain")
        next.waiting = waiting.filter((other) => other !== id);
      if (active.includes(id) && mutation === "early") dispatch(next);
      else step(next);
    }
    if (active.length) dispatch({ ...state, done: done | bit(active[0]), active: [] });
  }
  assert(drains > 0 && retries > 0);
  console.log(
    `MCP queue: ${states.length} states, ${transitions} transitions, ${drains} closed and idle`,
  );
}
check();
assert.throws(() => check("retain"), /cancelled request retained/);
assert.throws(() => check("early"), /second worker started/);
