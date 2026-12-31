// Independent stdio client. Keep server code and JSON-RPC libraries out of this module.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type {
  ClientCapabilities,
  InitializeParams,
  InitializeResult,
} from "vscode-languageserver-protocol";

type Id = number | string;
type Response = {
  id: Id | null;
  result?: unknown;
  error?: { code: number; message: string };
};
type Options = { cwd?: string; env?: NodeJS.ProcessEnv };

export function frame(message: unknown): Buffer {
  const body = JSON.stringify(message);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

export class Peer {
  static spawn(command: string, args: string[], options: Options = {}): Peer {
    return new Peer(spawn(command, args, { ...options, stdio: "pipe" }));
  }

  readonly notifications: { method: string; params: unknown }[] = [];
  readonly #pending = new Set<Id | null>();
  readonly #responses = new Map<Id | null, Response>();
  readonly #listeners = new Set<() => void>();
  #input: Buffer = Buffer.alloc(0);
  #error?: Error;
  #exit?: { code: number | null; signal: NodeJS.Signals | null };
  #next = 1;
  stderr = "";

  private constructor(readonly child: ChildProcessWithoutNullStreams) {
    const fail = (err: Error) => {
      this.#error ??= err;
      this.#wake();
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.#receive(chunk);
      } catch (err) {
        fail(err as Error);
      }
      this.#wake();
    });
    child.on("close", (code, signal) => {
      this.#exit = { code, signal };
      this.#wake();
    });
  }

  #receive(chunk: Buffer): void {
    this.#input = Buffer.concat([this.#input, chunk]);
    while (true) {
      const end = this.#input.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers = this.#input.toString("latin1", 0, end).split("\r\n");
      for (const header of headers) assert.match(header, /^[\w-]+: [\x20-\x7e]+$/);
      const lengths = headers.filter((h) => /^content-length:/i.test(h));
      assert.equal(lengths.length, 1);
      const match = /^content-length: (\d+)$/i.exec(lengths[0] ?? "");
      assert(match);
      const after = end + 4 + Number(match[1]);
      if (this.#input.length < after) return;
      const body = new TextDecoder("utf-8", { fatal: true }).decode(
        this.#input.subarray(end + 4, after),
      );
      this.#input = this.#input.subarray(after);
      const message = JSON.parse(body);
      assert.equal(message.jsonrpc, "2.0");
      if ("method" in message) {
        assert.equal(typeof message.method, "string");
        assert(!("id" in message), `Unexpected server request ${body}`);
        this.notifications.push(message);
        continue;
      }
      assert(this.#pending.delete(message.id), `Stray or duplicate response ${body}`);
      assert.notEqual("result" in message, "error" in message);
      if ("error" in message) {
        assert(Number.isInteger(message.error.code));
        assert.equal(typeof message.error.message, "string");
      }
      this.#responses.set(message.id, message);
    }
  }

  #wake(): void {
    for (const check of this.#listeners) check();
  }

  #wait<T>(description: string, read: () => T | undefined): Promise<T> {
    return new Promise((resolve, reject) => {
      const check = () => {
        try {
          if (this.#error) throw this.#error;
          const value = read();
          if (value !== undefined) resolve(value);
          else if (this.#exit)
            throw new Error(
              `Exited during ${description} ${JSON.stringify(this.#exit)} ${this.stderr}`,
            );
          else return;
        } catch (err) {
          reject(err);
        }
        this.#listeners.delete(check);
        clearTimeout(timer);
      };
      const timer = setTimeout(() => {
        this.#listeners.delete(check);
        reject(new Error(`Timeout awaiting ${description} ${this.stderr}`));
      }, 15_000);
      this.#listeners.add(check);
      check();
    });
  }

  // Register IDs before writing raw frames so a single write can contain many requests.
  response(id: Id | null): Promise<Response> {
    assert(!this.#pending.has(id) && !this.#responses.has(id));
    this.#pending.add(id);
    return this.#wait(`response to ${JSON.stringify(id)}`, () => {
      const value = this.#responses.get(id);
      this.#responses.delete(id);
      return value;
    });
  }

  async request<T = unknown>(method: string, params?: unknown, id: Id = this.#next++): Promise<T> {
    const pending = this.response(id);
    this.child.stdin.write(frame({ jsonrpc: "2.0", method, id, params }));
    const reply = await pending;
    if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result as T;
  }

  notify(method: string, params?: unknown): void {
    this.child.stdin.write(frame({ jsonrpc: "2.0", method, params }));
  }

  nextNotification<T>(method: string, accept: (params: T) => boolean = () => true): Promise<T> {
    return this.#wait(method, () => {
      const i = this.notifications.findIndex((n) => n.method === method && accept(n.params as T));
      if (i >= 0) return this.notifications.splice(i, 1)[0]?.params as T;
      return undefined;
    });
  }

  async initialize(
    capabilities: ClientCapabilities = {},
    rootUri: string | null = null,
    extra: Partial<InitializeParams> = {},
  ): Promise<InitializeResult> {
    const result = await this.request<InitializeResult>("initialize", {
      processId: null,
      rootUri,
      capabilities,
      ...extra,
    });
    this.notify("initialized", {});
    return result;
  }

  async exited(code: number): Promise<void> {
    const exit = await this.#wait("process exit", () => this.#exit);
    assert.deepEqual(exit, { code, signal: null }, this.stderr);
    assert.equal(this.#input.length, 0, "truncated stdout");
    assert.equal(this.#pending.size, 0, "unanswered requests");
  }

  async close(): Promise<void> {
    assert.equal(await this.request("shutdown"), null);
    this.notify("exit");
    await this.exited(0);
  }

  kill(): void {
    if (!this.#exit) this.child.kill("SIGKILL");
  }
}
