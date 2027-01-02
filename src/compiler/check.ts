import { Diagnostic, type Range } from "vscode-languageserver-protocol";
import { record } from "../rpc.js";
import { isPosition, type Overlay } from "../text.js";
import type { Peer } from "./peer.js";
import type { Scope } from "./scope.js";

export const compilerVersion = "0.0.30";

interface Sent {
  version: number;
  text: string;
}

export function valid(range: Range, doc?: Overlay) {
  const { start, end } = range;
  if (!isPosition(start) || !isPosition(end)) return false;
  if (start.line > end.line || (start.line === end.line && start.character > end.character))
    return false;
  if (!doc) return true;
  const { source } = doc;
  for (const { line, character } of [start, end]) {
    const offset = source.lineStart(line) + character;
    if (line >= source.lineCount || offset > source.lineEnd(line)) return false;
    const c = source.text.charCodeAt(offset);
    if (c >= 0xdc00 && c < 0xe000) return false;
  }
  return true;
}

/** Each native refresh replaces all reports, including unchanged dependencies. */
class Report {
  clean = true;
  unattributed = false;
  readonly diagnostics = new Map<string, Diagnostic[]>();

  collect(params: unknown, scope: Scope, sent: Map<string, Sent>) {
    if (!record(params) || typeof params.uri !== "string" || !Array.isArray(params.diagnostics)) {
      throw new Error("invalid diagnostics");
    }
    const document = scope.documents.get(params.uri);
    const overlay = sent.get(params.uri);
    if (
      !document ||
      !overlay ||
      overlay.text !== document.source.text ||
      overlay.version !== params.version
    ) {
      // Disk diagnostics and stale pushes cannot be attributed to an open overlay.
      // Any error, even in a closed dependency, may mean last-good navigation.
      if (params.diagnostics.length) {
        this.clean = false;
        this.unattributed = true;
      }
      return;
    }
    if (params.diagnostics.length > 10_000) throw new Error("too many diagnostics");
    const accepted: Diagnostic[] = [];
    for (const item of params.diagnostics) {
      if (
        !Diagnostic.is(item) ||
        typeof item.message !== "string" ||
        (item.code !== undefined &&
          typeof item.code !== "string" &&
          !Number.isSafeInteger(item.code)) ||
        !valid(item.range, document)
      ) {
        throw new Error("invalid diagnostic");
      }
      const severity = item.severity ?? 1;
      if (![1, 2, 3, 4].includes(severity)) throw new Error("invalid severity");
      if (severity === 1) this.clean = false;
      accepted.push(Diagnostic.create(item.range, item.message, severity, item.code, "blood"));
    }
    this.diagnostics.set(document.uri, accepted);
  }
}

export class Session {
  readonly #sent = new Map<string, Sent>();
  #version = 0;

  constructor(
    readonly peer: Peer,
    readonly root: string,
  ) {}

  async initialize(rootUri: string) {
    const info = await this.peer.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: { general: { positionEncodings: ["utf-16"] } },
    });
    if (
      !record(info) ||
      !record(info.serverInfo) ||
      info.serverInfo.name !== "blood" ||
      info.serverInfo.version !== compilerVersion ||
      !record(info.capabilities) ||
      info.capabilities.positionEncoding !== "utf-16"
    ) {
      throw new Error(`expected Blood ${compilerVersion} with UTF-16 support`);
    }
    this.peer.notify("initialized", {});
  }

  *#updates({ documents }: Scope, diskChanged: boolean) {
    let changed = false;
    for (const uri of this.#sent.keys()) {
      if (documents.has(uri)) continue;
      this.#sent.delete(uri);
      changed = true;
      yield { method: "didClose", params: { textDocument: { uri } } };
    }
    for (const [uri, document] of documents) {
      const text = document.source.text;
      const sent = this.#sent.get(uri);
      if (sent?.text === text) continue;
      changed = true;
      const version = ++this.#version;
      this.#sent.set(uri, { text, version });
      yield sent
        ? {
            method: "didChange",
            params: { textDocument: { uri, version }, contentChanges: [{ text }] },
          }
        : {
            method: "didOpen",
            params: { textDocument: { uri, version, languageId: "blood", text } },
          };
    }
    // Rapid close/reopen or edit/revert may produce no net overlay change.
    // A fence alone does not make the compiler repeat existing errors.
    if (!changed || diskChanged) {
      const uri = documents.keys().next().value;
      yield { method: "didSave", params: { textDocument: { uri } } };
    }
  }

  async check(scope: Scope, diskChanged: boolean, current: () => boolean) {
    let report: Report | undefined;
    for (const { method, params } of this.#updates(scope, diskChanged)) {
      const wave = new Report();
      this.peer.notify(`textDocument/${method}`, params);
      // Blood processes each action synchronously in FIFO order. The reply
      // to an unopened URI follows *all* pushes for this overlay update.
      const fence = await this.peer.request(
        "textDocument/documentSymbol",
        { textDocument: { uri: "untitled:blood-sync" } },
        (params) => wave.collect(params, scope, this.#sent),
      );
      if (!Array.isArray(fence) || fence.length) throw new Error("invalid compiler sync reply");
      if (!current()) return;
      report = wave;
    }
    return report;
  }
}
