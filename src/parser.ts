import { Worker } from "node:worker_threads";
import type { ParseInput } from "./parser-worker.js";
import type { Syntax } from "./syntax.js";
import { type TreeMessage, unpackTree } from "./transfer.js";

interface Job {
  text: string;
  signal: AbortSignal;
  priority: boolean;
  finish: (tree: Syntax | undefined) => void;
}

/**
 * One parser instance per server. An active background job yields to an open
 * document via the parser's progress callback. Never queue an obsolete input
 * on the worker's message port.
 */
export class ParserQueue {
  private worker: Worker | undefined;
  private current: Job | undefined;
  private readonly queue: Job[] = [];
  private readonly interrupted = new Int32Array(new SharedArrayBuffer(4));
  private deadline: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(private readonly log: (message: string) => void) {}

  parse(text: string, priority: boolean, signal: AbortSignal): Promise<Syntax | undefined> {
    if (this.disposed || signal.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const finish = (tree: Syntax | undefined) => {
        signal.removeEventListener("abort", abort);
        resolve(tree);
      };
      const job = { text, priority, signal, finish };
      const abort = () => {
        if (this.current === job) Atomics.store(this.interrupted, 0, 1);
        else {
          const i = this.queue.indexOf(job);
          if (i >= 0) this.queue.splice(i, 1);
          finish(undefined);
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      this.queue.push(job);
      if (priority && this.current && !this.current.priority) Atomics.store(this.interrupted, 0, 1);
      this.run();
    });
  }

  private start(): Worker {
    const worker = new Worker(new URL("./parser-worker.js", import.meta.url), { execArgv: [] });
    worker.on("message", (tree: TreeMessage | null) => {
      if (worker !== this.worker || !this.current) return;
      const job = this.current;
      clearTimeout(this.deadline);
      this.current = undefined;
      if (job.signal.aborted) job.finish(undefined);
      else if (tree) job.finish(unpackTree(tree));
      else this.queue.push(job);
      this.run();
    });
    worker.on("error", (error) => this.fail(worker, String(error)));
    worker.on("exit", (code) => this.fail(worker, `Parser exited with status ${code}`));
    return worker;
  }

  private fail(worker: Worker, message: string): void {
    if (worker !== this.worker) return;
    this.log(message);
    clearTimeout(this.deadline);
    this.worker = undefined;
    void worker.terminate();
    this.current?.finish(undefined);
    this.current = undefined;
    this.run();
  }

  private run() {
    if (this.current || !this.queue.length || this.disposed) return;
    const index = Math.max(
      0,
      this.queue.findIndex((job) => job.priority),
    );
    const job = this.queue.splice(index, 1)[0];
    if (!job) return;
    this.current = job;
    this.worker ??= this.start();
    const worker = this.worker;
    Atomics.store(this.interrupted, 0, 0);
    this.deadline = setTimeout(() => this.fail(worker, "Parser worker timed out"), 10000);
    worker.postMessage({ text: job.text, interrupted: this.interrupted } satisfies ParseInput);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.deadline);
    const worker = this.worker;
    this.worker = undefined;
    this.current?.finish(undefined);
    this.current = undefined;
    for (const job of this.queue.splice(0)) job.finish(undefined);
    await worker?.terminate();
  }
}
