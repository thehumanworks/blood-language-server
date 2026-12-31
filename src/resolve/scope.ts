import type { Span } from "../syntax.js";
import type { Binding } from "./model.js";

// Index the winning declaration at each scope boundary. A scope can begin
// before its declaration (comprehensions) or consist of disconnected ranges.
// Stack entries are removed lazily, so nested shadows never require a scan
// over all previous declarations to answer a reference query.
interface Boundary extends Span {
  binding?: Binding | undefined;
}

export function before<T extends Span>(sorted: readonly T[], offset: number): T | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const current = sorted[mid];
    if (current && current.start <= offset) lo = mid + 1;
    else hi = mid;
  }
  return sorted[lo - 1];
}

export class Scopes {
  private readonly tables = new Map<string, Boundary[]>();

  constructor(locals: Binding[]) {
    for (const binding of locals) {
      const key = this.key(binding.name, binding.kind === "typeParameter");
      const events = this.tables.get(key) ?? [];
      for (const scope of binding.scopes ?? []) {
        if (scope.start >= scope.end) continue;
        events.push({ ...scope, binding }, { start: scope.end, end: scope.end });
      }
      this.tables.set(key, events);
    }
    for (const events of this.tables.values()) {
      events.sort((a, b) => a.start - b.start || b.end - a.end);
      const stack: Boundary[] = [];
      for (const event of events) {
        if (event.binding) stack.push(event);
        while (stack.length && (stack.at(-1)?.end ?? 0) <= event.start) stack.pop();
        event.binding = stack.at(-1)?.binding;
      }
    }
  }

  private key(name: string, type: boolean) {
    return type ? `:${name}` : name;
  }

  at(name: string, offset: number, type = false) {
    const table = this.tables.get(this.key(name, type));
    return table && before(table, offset)?.binding;
  }

  visible(offset: number) {
    const result: Binding[] = [];
    for (const table of this.tables.values()) {
      const winner = before(table, offset)?.binding;
      if (winner) result.push(winner);
    }
    return result;
  }
}
