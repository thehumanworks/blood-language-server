/** Wire framing is byte-oriented. Decode only after receiving a full body. */
export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

export class FrameReader {
  private readonly header = Buffer.allocUnsafe(8192);
  private body?: Buffer;
  private used = 0;

  constructor(private readonly maxBytes = 16 * 1024 * 1024) {}

  *push(chunk: Buffer): Generator<Buffer> {
    let cursor = 0;
    while (cursor < chunk.length) {
      if (!this.body) {
        if (this.used === this.header.length) throw new Error("Header too large");
        this.header[this.used++] = chunk.readUInt8(cursor++);
        if (this.used < 4 || this.header.readUInt32BE(this.used - 4) !== 0x0d0a0d0a) continue;
        const length = this.length(this.header.toString("latin1", 0, this.used - 4));
        this.body = Buffer.allocUnsafe(length);
        this.used = 0;
      }
      const count = chunk.copy(
        this.body,
        this.used,
        cursor,
        cursor + Math.min(this.body.length - this.used, chunk.length - cursor),
      );
      this.used += count;
      cursor += count;
      if (this.used === this.body.length) {
        const body = this.body;
        delete this.body;
        this.used = 0;
        yield body;
      }
    }
  }

  get partial(): boolean {
    return this.used > 0 || this.body !== undefined;
  }

  private length(headers: string): number {
    let size: number | undefined;
    for (const line of headers.split("\r\n")) {
      const match = /^([\w-]+):[ \t]*([\t -~]*)$/.exec(line);
      if (!match) throw new Error("Invalid LSP header");
      const name = match[1]?.toLowerCase();
      const value = match[2]?.trim() ?? "";
      if (name === "content-length") {
        if (size !== undefined || !/^\d+$/.test(value)) throw new Error("Invalid Content-Length");
        size = Number(value);
      } else if (name === "content-type") {
        const charset = /;\s*charset\s*=\s*"?([^;\s"]+)/i.exec(value)?.[1];
        if (charset && !/^utf-?8$/i.test(charset)) throw new Error("Expected UTF-8");
      }
    }
    if (size === undefined || size > this.maxBytes)
      throw new Error("Missing or oversized Content-Length");
    return size;
  }
}

export type Id = number | string;
export type Params = Record<string, unknown>;
export function record(value: unknown): value is Params {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export function invalid(message = "Invalid parameters"): never {
  throw new RpcError(-32602, message);
}

export interface Handler {
  request(method: string, params: Params, signal: AbortSignal): unknown;
  notify(method: string, params: Params): void;
}

/** Distinguish string and integer request IDs, including during cancellation. */
export class Connection {
  private readonly active = new Map<Id, AbortController>();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  constructor(
    private readonly write: (message: unknown) => void,
    private readonly handler: Handler,
    private readonly log: (message: string) => void,
  ) {}

  private fail(id: Id | null, code: number, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  receive(body: Buffer): void {
    let message: unknown;
    try {
      message = JSON.parse(this.decoder.decode(body));
    } catch {
      this.fail(null, -32700, "Invalid JSON");
      return;
    }
    if (!record(message) || message.jsonrpc !== "2.0") {
      this.fail(null, -32600, "Expected a JSON-RPC 2.0 object");
      return;
    }
    const { method, id, params } = message;
    if (typeof method !== "string") {
      // Replies to server-initiated capability registration.
      if ("error" in message) this.log("Client rejected a server request");
      else if (!("result" in message)) this.fail(null, -32600, "Missing method");
      return;
    }
    if (id === undefined) {
      if (params != null && !record(params)) return;
      try {
        if (method === "$/cancelRequest") this.active.get(params?.id as Id)?.abort();
        else this.handler.notify(method, params ?? {});
      } catch (error) {
        this.log(`Ignored invalid notification (${method}): ${error}`);
      }
      return;
    }
    if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) {
      this.fail(null, -32600, "Expected a string or integer request ID");
    } else if (this.active.has(id)) {
      this.fail(null, -32600, "Duplicate request ID");
    } else if (this.active.size >= 512 && method !== "shutdown") {
      this.fail(id, -32803, "Too many pending requests");
    } else if (params != null && !record(params)) {
      this.fail(id, -32602, "Expected named parameters");
    } else {
      void this.dispatch(id, method, params ?? {});
    }
  }

  private async dispatch(id: Id, method: string, params: Params): Promise<void> {
    const controller = new AbortController();
    this.active.set(id, controller);
    const { signal } = controller;
    let response: unknown;
    try {
      // A synchronous initialize reply must precede follow-up notifications,
      // even if they arrive in a single transport chunk.
      const output = this.handler.request(method, params, signal);
      if (method === "shutdown") {
        // A conforming client can exit immediately after our shutdown reply.
        // Complete pending IDs before that reply and ignore late resolutions.
        for (const [other, pending] of this.active) {
          if (other === id) continue;
          this.active.delete(other);
          pending.abort();
          this.fail(other, -32800, "Server shutting down");
        }
      }
      const result = output instanceof Promise ? await output : output;
      if (method !== "shutdown") signal.throwIfAborted();
      response = { jsonrpc: "2.0", id, result: result ?? null };
    } catch (error) {
      let problem: RpcError;
      if (signal.aborted) problem = new RpcError(-32800, "Request cancelled");
      else if (error instanceof RpcError) problem = error;
      else {
        this.log(`Request failed (${method}): ${error}`);
        problem = new RpcError(-32603, "Internal error");
      }
      response = { jsonrpc: "2.0", id, error: { code: problem.code, message: problem.message } };
    }
    // An embedded client may synchronously reuse an ID in its data callback.
    if (this.active.get(id) !== controller) return;
    this.active.delete(id);
    this.write(response);
  }

  dispose(): void {
    for (const controller of this.active.values()) controller.abort();
  }
}
