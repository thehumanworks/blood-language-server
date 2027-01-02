import { fileURLToPath } from "node:url";
import type {
  Position,
  Range,
  TextDocumentContentChangeEvent,
} from "vscode-languageserver-protocol";

import { record } from "./rpc.js";

export type Encoding = "utf-16" | "utf-8" | "utf-32";
export interface Span {
  start: number;
  end: number;
}
export interface Overlay {
  readonly uri: string;
  readonly version: number;
  readonly source: Text;
}

export function localPath(uri: string): string | undefined {
  if (!/^file:\/\//i.test(uri) || /[?#\0]/.test(uri)) return;
  try {
    const url = new URL(uri);
    if (url.hostname) return;
    const path = fileURLToPath(url);
    if (!path.includes("\0")) return path;
  } catch {
    // Includes invalid percent escapes and encoded path separators.
  }
}

/** Index of the largest value at most n. Every index starts with zero. */
function floor(values: readonly number[], n: number): number {
  let low = 0;
  let high = values.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if ((values[mid] ?? Infinity) <= n) low = mid;
    else high = mid;
  }
  return low;
}

/**
 * Immutable text and its line / position index. JS and the parser count UTF-16
 * code units. Record only the boundaries at which a wire encoding diverges.
 * This keeps repeated queries on a single long line logarithmic.
 */
export class Text {
  private readonly lines = [0];
  private readonly units = [0];
  private readonly columns = [0];

  constructor(
    readonly text: string,
    readonly encoding: Encoding = "utf-16",
  ) {
    if (!text.isWellFormed()) throw new RangeError("Text contains an unpaired surrogate");
    let extra = 0;
    for (let i = 0; i < text.length; ++i) {
      const c = text.charCodeAt(i);
      if (c === 13 || c === 10) {
        if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
        this.lines.push(i + 1);
      } else if (c >= 128 && encoding !== "utf-16") {
        const pair = c >= 0xd800 && c < 0xdc00;
        if (pair) ++i;
        if (encoding === "utf-32" && !pair) continue;
        extra += encoding === "utf-32" ? -1 : c < 2048 ? 1 : 2;
        this.units.push(i + 1);
        this.columns.push(i + 1 + extra);
      }
    }
  }

  get lineCount(): number {
    return this.lines.length;
  }

  lineStart(line: number): number {
    return line < 0 ? 0 : (this.lines[line] ?? this.text.length);
  }

  lineEnd(line: number): number {
    const next = this.lines[line + 1];
    if (next === undefined) return this.text.length;
    return (
      next -
      (this.text.charCodeAt(next - 2) === 13 && this.text.charCodeAt(next - 1) === 10 ? 2 : 1)
    );
  }

  private scalar(offset: number): number {
    const c = this.text.charCodeAt(offset);
    return c >= 0xdc00 && c < 0xe000 ? offset - 1 : offset;
  }

  private wire(offset: number): number {
    const i = floor(this.units, offset);
    return offset + (this.columns[i] ?? 0) - (this.units[i] ?? 0);
  }

  positionAt(offset: number): Position {
    offset = this.scalar(Math.max(0, Math.min(this.text.length, offset)));
    const line = floor(this.lines, offset);
    const character =
      this.wire(Math.min(offset, this.lineEnd(line))) - this.wire(this.lineStart(line));
    return { line, character };
  }

  offsetAt({ line, character }: Position): number {
    const start = this.lineStart(line);
    const end = this.lineEnd(line);
    const column = this.wire(start) + Math.max(0, character);
    if (column >= this.wire(end)) return end;
    const i = floor(this.columns, column);
    const candidate = column + (this.units[i] ?? 0) - (this.columns[i] ?? 0);
    // UTF-8 can point into a scalar. The next exceptional boundary, if
    // crossed, belongs to the scalar containing the requested column.
    const next = this.units[i + 1];
    return this.scalar(next !== undefined && candidate >= next ? next - 1 : candidate);
  }

  range({ start, end }: Span): Range {
    return { start: this.positionAt(start), end: this.positionAt(end) };
  }
  span({ start, end }: Range): Span {
    return { start: this.offsetAt(start), end: this.offsetAt(end) };
  }

  private editOffset(position: Position): number {
    if (!isPosition(position) || position.line >= this.lineCount) {
      throw new RangeError("Invalid edit position");
    }
    const offset = this.offsetAt(position);
    if (
      offset !== this.lineEnd(position.line) &&
      this.positionAt(offset).character !== position.character
    ) {
      throw new RangeError("Edit would split a Unicode scalar");
    }
    return offset;
  }

  /** Apply one notification transactionally. Discard the prefix before the last full edit. */
  apply(changes: readonly TextDocumentContentChangeEvent[], maxWork = Infinity): Text {
    let result: Text = this;
    const lastFull = lastReplacement(changes);
    for (let i = Math.max(0, lastFull); i < changes.length; i++) {
      const change = changes[i];
      if (!change || typeof change.text !== "string")
        throw new RangeError("Expected replacement text");
      let next = change.text;
      if ("range" in change) {
        let start = result.editOffset(change.range.start);
        const end = result.editOffset(change.range.end);
        if (start > end) throw new RangeError("Reversed edit range");
        const parts = [result.text.slice(end), change.text];
        // Editors commonly deliver a rename as many descending edits. A
        // position strictly before the last cut is unchanged. At the cut
        // itself an inserted LF can join a preceding CR, so rebuild there.
        while (i + 1 < changes.length) {
          const earlier = changes[i + 1];
          if (!earlier || !("range" in earlier) || typeof earlier.text !== "string") break;
          if (!isPosition(earlier.range.end) || result.offsetAt(earlier.range.end) >= start) break;
          const stop = result.editOffset(earlier.range.end);
          const from = result.editOffset(earlier.range.start);
          if (from > stop) throw new RangeError("Reversed edit range");
          parts.push(result.text.slice(stop, start), earlier.text);
          start = from;
          i++;
        }
        parts.push(result.text.slice(0, start));
        next = parts.reverse().join("");
      }
      maxWork -= next.length;
      if (maxWork < 0) throw new RangeError("Incremental edit work limit reached");
      result = new Text(next, this.encoding);
    }
    return result;
  }
}

/** A valid later full snapshot supersedes even malformed discarded changes. */
export function lastReplacement(changes: readonly unknown[]): number {
  return changes.findLastIndex(
    (change) => record(change) && typeof change.text === "string" && !("range" in change),
  );
}

export function isPosition(value: unknown): value is Position {
  if (!value || typeof value !== "object" || !("line" in value) || !("character" in value))
    return false;
  return [value.line, value.character].every(
    (n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 2_147_483_647,
  );
}
