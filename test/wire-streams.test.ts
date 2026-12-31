import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { FrameReader } from "../src/rpc.js";
import { serve } from "../src/stdio.js";
import { frame } from "./peer.js";

const initialize = (capabilities = {}) =>
  frame({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities, rootUri: null, processId: null },
  });
const ready = frame({ jsonrpc: "2.0", method: "initialized", params: {} });
const shutdown = frame({ jsonrpc: "2.0", id: 1, method: "shutdown" });
const exit = frame({ jsonrpc: "2.0", method: "exit" });

interface Message {
  id: string | number | null;
  result?: unknown;
  error?: { code: number };
  method?: string;
}

// Unlike OS pipes, PassThrough can deliver a response and the next client
// request synchronously, before the write of that response has returned.
function streams(onMessage: (message: Message, input: PassThrough) => void) {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new FrameReader();
  const messages: Message[] = [];
  output.on("data", (chunk) => {
    for (const body of reader.push(chunk)) {
      const message = JSON.parse(body.toString("utf8"));
      messages.push(message);
      onMessage(message, input);
    }
  });
  const status = serve(input, output, {}, AbortSignal.timeout(5000));
  return { input, messages, status };
}

test("an embedded client can reuse an ID immediately after receiving its response", async () => {
  const { input, messages, status } = streams((message, client) => {
    if (message.result) client.write(Buffer.concat([ready, shutdown]));
    else client.write(exit);
  });
  input.write(initialize());
  assert.equal(await status, 0);
  assert.deepEqual(
    messages.map((m) => m.id),
    [1, 1],
  );
  assert.equal(messages[1]?.result, null);
});

test("a pipelined initialized notification cannot put registration before initialization", async () => {
  const { input, messages, status } = streams((message, client) => {
    if (message.method) {
      client.write(frame({ jsonrpc: "2.0", id: message.id, result: null }));
    }
    if (messages.length === 2) client.write(shutdown);
    if (messages.length === 3) client.write(exit);
  });
  const init = initialize({ workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } });
  input.write(Buffer.concat([init, ready]));
  assert.equal(await status, 0);
  assert.equal(messages[0]?.id, 1);
  assert.equal(messages[1]?.method, "client/registerCapability");
  assert.equal(messages[2]?.result, null);
});

test("a pending write can fail during exit without an unhandled stream error", async () => {
  const input = new PassThrough();
  const output = new Writable({
    write(_chunk, _encoding, done) {
      input.write(exit);
      setImmediate(() => done(new Error("peer closed its pipe")));
    },
  });
  const closed = new Promise<void>((resolve) => output.once("close", resolve));
  const status = serve(input, output);
  input.write(initialize());
  assert.equal(await status, 1);
  await closed;
});

test("a client exiting on the shutdown response still receives every prior reply", async () => {
  const { input, messages, status } = streams((message, client) => {
    if (message.id === 3) client.write(exit);
  });
  input.write(initialize());
  input.write(ready);
  input.write(
    frame({ jsonrpc: "2.0", id: 2, method: "workspace/symbol", params: { query: "wire" } }),
  );
  input.write(frame({ jsonrpc: "2.0", id: 3, method: "shutdown" }));
  assert.equal(await status, 0);
  assert.deepEqual(
    messages.map((m) => m.id),
    [1, 2, 3],
  );
  const pending = messages[1];
  if (pending?.error) assert.equal(pending.error.code, -32800);
  else assert.deepEqual(pending?.result, []);
  assert.equal(messages[2]?.result, null);
});
