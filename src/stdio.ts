import type { Readable, Writable } from "node:stream";
import { Connection, FrameReader, frame } from "./rpc.js";
import { Server, type ServerOptions } from "./server.js";

/** Serve one LSP client over byte streams. The caller owns both streams. */
export function serve(
  input: Readable,
  output: Writable,
  options: ServerOptions = {},
  signal?: AbortSignal,
): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  const reader = new FrameReader();
  const log = options.log ?? (() => {});
  let done = false;
  let pending = 0;
  function release() {
    if (done && pending === 0) output.off("error", fail);
  }
  function send(message: unknown) {
    if (done) return;
    const bytes = frame(message);
    pending++;
    try {
      if (
        !output.write(bytes, (error) => {
          pending--;
          // Node reports an asynchronous write error *after* this callback.
          if (error || done) setImmediate(release);
        })
      )
        input.pause();
    } catch (error) {
      pending--;
      fail(error);
    }
  }
  function resume() {
    if (!done) input.resume();
  }
  function finish(code: number) {
    if (done) return;
    done = true;
    connection.dispose();
    input.pause();
    input.off("data", onData);
    input.off("end", eof);
    input.off("close", eof);
    input.off("error", fail);
    output.off("drain", resume);
    setImmediate(release);
    signal?.removeEventListener("abort", eof);
    void server.dispose().then(
      () => resolve(code),
      (error) => {
        log(String(error));
        resolve(1);
      },
    );
  }
  const server = new Server(options, send, finish);
  const connection = new Connection(send, server, log);
  function fail(error: unknown) {
    log(String(error));
    finish(1);
  }
  function eof() {
    if (reader.partial) log("Truncated LSP input");
    finish(1);
  }
  function onData(chunk: Buffer) {
    try {
      for (const body of reader.push(chunk)) {
        if (done) break;
        connection.receive(body);
      }
    } catch (error) {
      fail(error);
    }
  }
  input.on("end", eof).on("close", eof).on("error", fail);
  output.on("drain", resume).on("error", fail);
  if (signal?.aborted) eof();
  else {
    signal?.addEventListener("abort", eof, { once: true });
    input.on("data", onData);
  }
  return promise;
}
