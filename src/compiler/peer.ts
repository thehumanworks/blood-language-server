import { spawn } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FrameReader, frame, record } from "../rpc.js";

const MAX_FRAME = 8 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

interface Reply {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
  collect: ((params: unknown) => void) | undefined;
}

/** Minimal client for the fixed Blood 0.0.30 protocol. Never relay arbitrary RPC. */
export class Peer {
  readonly #child;
  readonly #closed: Promise<void>;
  readonly #pending = new Map<number, Reply>();
  #nextId = 0;
  #remaining = 0;
  #stopped = false;
  #closing?: Promise<void>;
  readonly #group = process.platform !== "win32";

  constructor(
    executable: string,
    cwd: string,
    private readonly timeoutMs: number,
    private readonly onFailure: (error: Error) => void,
    isolatedStore = false,
  ) {
    // A timed-out compiler cannot clean its own scratch store.
    const scratch = mkdtempSync(join(tmpdir(), "blood-lsp-"));
    try {
      this.#child = spawn(executable, ["lsp", "--stdio"], {
        cwd,
        detached: this.#group,
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        env: {
          ...process.env,
          TMPDIR: scratch,
          ...(isolatedStore && { BLOOD_DB: join(scratch, "db") }),
          BLOOD_TOOLCHAIN: "local",
          BLOOD_TOOLCHAIN_AUTO: "0",
          BLOOD_OFFLINE: "1",
          BLOOD_JOBS: "1",
          BLOOD_THREADS: "1",
        },
      });
    } catch (error) {
      rmdirSync(scratch);
      throw error;
    }
    this.#closed = new Promise<void>((resolve) => {
      this.#child.once("close", () => {
        resolve();
        this.#fail(new Error("compiler exited"));
      });
    }).then(() => rm(scratch, { recursive: true, force: true }).catch(() => {}));
    const fail = (error: Error) => this.#fail(error);
    this.#child.on("error", fail);
    this.#child.stdin.on("error", fail);
    this.#child.stdout.on("error", fail);
    const reader = new FrameReader(MAX_FRAME);
    this.#child.stdout.on("data", (chunk: Buffer) => {
      if (this.#stopped) return;
      try {
        this.#remaining -= chunk.length;
        if (this.#remaining < 0) throw new Error("response limit");
        for (const body of reader.push(chunk)) {
          this.#receive(JSON.parse(decoder.decode(body)));
        }
      } catch {
        this.#fail(new Error("invalid or excessive compiler output"));
      }
    });
  }

  #receive(message: unknown) {
    if (!record(message) || message.jsonrpc !== "2.0") throw new Error("bad message");
    if (message.method === "textDocument/publishDiagnostics" && message.id === undefined) {
      const collect = [...this.#pending.values()].find((reply) => reply.collect)?.collect;
      if (!collect) throw new Error("unexpected diagnostics");
      collect(message.params);
      return;
    }
    if (message.method === "window/showMessage") {
      this.#fail(new Error("compiler could not check this workspace"));
      return;
    }
    if (typeof message.id !== "number" || message.method !== undefined) throw new Error("bad id");
    const pending = this.#pending.get(message.id);
    if (!pending || !("result" in message) || "error" in message) throw new Error("bad response");
    this.#pending.delete(message.id);
    clearTimeout(pending.timeout);
    pending.resolve(message.result);
  }

  #fail(error: Error) {
    if (this.#stopped) return;
    this.#stopped = true;
    for (const { timeout, reject } of this.#pending.values()) {
      clearTimeout(timeout);
      reject(error);
    }
    this.#pending.clear();
    this.#child.stdin.destroy();
    this.#child.stdout.destroy();
    this.#kill();
    if (!this.#closing) this.onFailure(error);
  }

  #kill(): void {
    // A launcher wrapper may have exited while a worker still owns its pipes.
    // Restrict termination to the private process group created by this Peer.
    if (this.#group && this.#child.pid) {
      try {
        process.kill(-this.#child.pid, "SIGKILL");
        return;
      } catch {
        // The last process can exit before the signal.
      }
    }
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill("SIGKILL");
  }

  get busy() {
    return this.#pending.size >= 8;
  }

  notify(method: string, params: unknown) {
    if (this.#stopped) throw new Error("compiler unavailable");
    this.#child.stdin.write(frame({ jsonrpc: "2.0", method, params }));
  }

  request(method: string, params: unknown, collect?: (params: unknown) => void): Promise<unknown> {
    if (this.#stopped) return Promise.reject(new Error("compiler unavailable"));
    if (!this.#pending.size) this.#remaining = 2 * MAX_FRAME;
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.#fail(new Error("compiler timeout")), this.timeoutMs);
      this.#pending.set(id, { resolve, reject, timeout, collect });
      this.#child.stdin.write(frame({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close() {
    this.#closing ??= this.#shutdown();
    return this.#closing;
  }

  async #shutdown() {
    if (this.#stopped) return this.#closed;
    const timeout = setTimeout(() => this.#fail(new Error("shutdown timeout")), 400);
    try {
      await this.request("shutdown", null);
      this.notify("exit", null);
      this.#child.stdin.end();
    } catch {
      this.#fail(new Error("shutdown failed"));
    }
    await this.#closed;
    clearTimeout(timeout);
  }
}
