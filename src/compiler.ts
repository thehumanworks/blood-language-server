import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { type Diagnostic, Hover, Location, type Position } from "vscode-languageserver-protocol";
import { Session, valid } from "./compiler/check.js";
import { Peer } from "./compiler/peer.js";
import { definitionUri, prepare, type Scope } from "./compiler/scope.js";
import type { Overlay } from "./text.js";

export interface CompilerOptions {
  readonly executable: string;
  readonly rootUri: string;
  readonly log: (message: string) => void;
  /** Replace all native diagnostics. Keys are open client URIs, ranges use UTF-16. */
  readonly publish: (batch: ReadonlyMap<string, readonly Diagnostic[]>) => void;
  readonly debounceMs?: number;
  readonly timeoutMs?: number;
}

interface Job {
  readonly overlays: readonly Overlay[];
  readonly diskChanged: boolean;
}

/** Give navigation a small interactive budget independent of the child watchdog. */
function quick<T>(response: Promise<T>, signal?: AbortSignal) {
  return new Promise<T | undefined>((resolve) => {
    const finish = (value?: T) => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      resolve(value);
    };
    const cancel = () => finish();
    const deadline = setTimeout(cancel, 70);
    signal?.addEventListener("abort", cancel, { once: true });
    response.then(finish, cancel);
  });
}

/** Optional Blood 0.0.30 backend for a single trusted workspace. All positions use UTF-16. */
export class Compiler {
  #session: Session | undefined;
  #ready: Scope | undefined;
  #pending: Job | undefined;
  #timer: NodeJS.Timeout | undefined;
  #busy = false;
  #disposed = false;
  #published = false;
  #lastError = "";
  #closing = Promise.resolve();

  constructor(private readonly options: CompilerOptions) {}

  /** Call on every accepted workspace revision, including saves and disk changes. */
  sync(documents: Iterable<Overlay>, diskChanged = false) {
    if (this.#disposed) return;
    const overlays = Array.from(documents);
    this.#pending = { overlays, diskChanged: diskChanged || !!this.#pending?.diskChanged };
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#flush();
    }, this.options.debounceMs ?? 180);
    this.#invalidate();
  }

  #invalidate() {
    this.#ready = undefined;
    if (this.#published) {
      this.#published = false;
      this.options.publish(new Map());
    }
  }

  #reset(error?: unknown) {
    const session = this.#session;
    this.#session = undefined;
    if (session) this.#closing = session.peer.close();
    this.#invalidate();
    if (error && !this.#disposed) {
      const message = error instanceof Error ? error.message : "compiler unavailable";
      if (message !== this.#lastError)
        this.options.log(`Blood compiler disabled for this check: ${message}`);
      this.#lastError = message;
    }
  }

  async #flush() {
    if (this.#disposed || this.#busy || !this.#pending || this.#timer) return;
    this.#busy = true;
    const job = this.#pending;
    this.#pending = undefined;
    // Any later sync replaces the desired workspace, including same-version reopen.
    const current = () => !this.#disposed && this.#pending === undefined;
    try {
      const { executable, rootUri, timeoutMs } = this.options;
      if (!isAbsolute(executable)) throw new Error("compiler requires an absolute executable");
      if (!job.overlays.length) return this.#reset();
      const scope = await prepare(rootUri, job.overlays);
      if (!current()) return;
      if (!scope.documents.size) return this.#reset();
      if (this.#session?.root !== scope.canonical) {
        this.#reset();
        await this.#closing;
        if (!current()) return;
        const peer: Peer = new Peer(executable, scope.canonical, timeoutMs ?? 15_000, (error) => {
          if (this.#session?.peer === peer) this.#reset(error);
        });
        this.#session = new Session(peer, scope.canonical);
        await this.#session.initialize(pathToFileURL(scope.canonical).href);
      }
      const session = this.#session;
      if (!session || !current()) return;
      const report = await session.check(scope, job.diskChanged, current);
      if (!report || this.#session !== session || !current()) return;
      this.#ready = report.clean ? scope : undefined;
      this.#lastError = "";
      this.#published = report.diagnostics.size > 0;
      this.options.publish(report.diagnostics);
    } catch (error) {
      if (!this.#disposed) this.#reset(error);
    } finally {
      this.#busy = false;
      if (this.#pending) void this.#flush();
    }
  }

  async #query<T>(
    method: string,
    uri: string,
    position: Position,
    signal: AbortSignal | undefined,
    decode: (
      response: unknown,
      scope: Scope,
      document: Overlay,
    ) => T | undefined | Promise<T | undefined>,
  ) {
    const scope = this.#ready;
    const peer = this.#session?.peer;
    if (!scope || !peer || peer.busy || signal?.aborted) return;
    const entry = [...scope.documents].find(([, doc]) => doc.uri === uri);
    if (!entry || !valid({ start: position, end: position }, entry[1])) return;
    const params = { textDocument: { uri: entry[0] }, position };
    const response = peer.request(method, params).then((value) => decode(value, scope, entry[1]));
    const result = await quick(response, signal);
    if (this.#ready === scope && !signal?.aborted) return result;
  }

  hover(uri: string, position: Position, signal?: AbortSignal): Promise<Hover | undefined> {
    return this.#query("textDocument/hover", uri, position, signal, (value, _, document) => {
      if (Hover.is(value) && value.range && valid(value.range, document)) return value;
    });
  }

  definition(uri: string, position: Position, signal?: AbortSignal): Promise<Location | undefined> {
    return this.#query("textDocument/definition", uri, position, signal, async (value, scope) => {
      if (!Location.is(value) || !valid(value.range, scope.documents.get(value.uri))) return;
      const target = await definitionUri(scope, value.uri);
      if (target) return { uri: target, range: value.range };
    });
  }

  dispose() {
    this.#disposed = true;
    clearTimeout(this.#timer);
    this.#pending = undefined;
    this.#published = false;
    this.#reset();
    return this.#closing;
  }
}
