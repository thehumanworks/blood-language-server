import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runTool } from "../src/tool-process.js";

// A wrapper might start the real tool and wait for it, or exit while it
// still holds the wrapper's output pipes open. Cancel both before it writes.
for (const earlyExit of [false, true]) {
  test(`cancel a launcher worker after wrapper ${earlyExit ? "exit" : "start"}`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "blood process "));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const abort = new AbortController();
    const worker = `
      const fs = require("node:fs");
      fs.writeFileSync("ready", "");
      setInterval(() => {
        if (fs.existsSync("release")) {
          fs.writeFileSync("late", "");
          process.exit();
        }
      }, 5);
      setTimeout(() => process.exit(), 5000);
    `;
    const launcher = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], {stdio:"inherit"});
      if (${earlyExit}) child.unref();
    `;
    const job = runTool(process.execPath, ["-e", launcher], { cwd, signal: abort.signal });
    const cancelled = assert.rejects(job, /cancel worker/);
    const deadline = AbortSignal.timeout(8000);
    while (!existsSync(join(cwd, "ready"))) await delay(10, null, { signal: deadline });
    abort.abort(Error("cancel worker"));
    await cancelled;
    writeFileSync(join(cwd, "release"), "");
    await delay(150);
    assert(!existsSync(join(cwd, "late")));
  });
}
