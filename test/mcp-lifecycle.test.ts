import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serveMcp } from "../src/mcp/server.js";

// Exercise the library boundary with live streams and a real subprocess.
// Wait until it has consumed its input before closing the session.
for (const mode of ["eof", "abort"]) {
  test(`MCP ${mode} drains the active child without starting queued tools`, {
    timeout: 15000,
  }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "blood lifecycle ")));
    mkdirSync(join(root, "later"));
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const responses = lines[Symbol.asyncIterator]();
    const controller = new AbortController();
    const serving = serveMcp(
      input,
      output,
      { root, bloodier: resolve("test/fixtures/format.mjs") },
      controller.signal,
    );
    t.after(async () => {
      controller.abort();
      await serving;
      lines.close();
      input.destroy();
      output.destroy();
      rmSync(root, { recursive: true, force: true });
    });
    const send = (message: object) =>
      input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    const reply = await responses.next();
    assert(!reply.done);
    assert(JSON.parse(reply.value).result.capabilities.tools);
    send({ method: "notifications/initialized" });
    for (const [id, path] of ["pending.blood", "later/pending.blood"].entries()) {
      send({
        id: id + 2,
        method: "tools/call",
        params: { name: "blood_format", arguments: { path, text: "fn f() {}" } },
      });
    }
    const marker = join(root, "pending.blood.started");
    const deadline = AbortSignal.timeout(8000);
    while (!existsSync(marker)) await delay(10, null, { signal: deadline });
    if (mode === "abort") controller.abort();
    else input.end();
    await serving;
    assert.equal(input.listenerCount("data"), 0);
    assert(output.writable);
    if (mode === "abort") assert(!input.destroyed);
    const pid = Number(readFileSync(marker, "utf8"));
    assert(pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert(!existsSync(join(root, "later/pending.blood.started")));
  });
}
