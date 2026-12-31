import { parentPort } from "node:worker_threads";
import { initializeSyntax, parseSyntax } from "./syntax.js";

export interface ParseInput {
  text: string;
  interrupted: Int32Array;
}

const port = parentPort;
if (!port) throw new Error("Missing parser worker port");

await initializeSyntax();
port.on("message", ({ text, interrupted }: ParseInput) => {
  const cancelled = () => Atomics.load(interrupted, 0) !== 0;
  const result = parseSyntax(text, { cancelled, maxNodes: 120_000, timeoutMs: 3000 });
  port.postMessage(cancelled() ? null : result);
});
