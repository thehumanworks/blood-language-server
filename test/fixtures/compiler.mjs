// Deliberately independent framing and parser for the instrumented child.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const mode = () => readFileSync("mode", "utf8");
const log = (text) => appendFileSync("trace", `${text}\n`);
log(`pid ${process.pid}`);
log(`scratch ${process.env.TMPDIR}`);
if (mode() === "isolated" && process.env.BLOOD_DB !== `${process.env.TMPDIR}/db`) process.exit(6);
if (
  process.argv.slice(2).join(" ") !== "lsp --stdio" ||
  process.env.BLOOD_OFFLINE !== "1" ||
  process.env.BLOOD_TOOLCHAIN !== "local"
)
  process.exit(4);

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
const docs = new Map();
function send(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
function diagnostic(doc) {
  if (!doc) return;
  const issue = { message: "invalid 🩸", severity: 1, code: "fake", range };
  const publish = (params) => send({ method: "textDocument/publishDiagnostics", params });
  const { uri, version } = doc;
  if (mode() === "unrelated") {
    for (const id of [
      { uri, version: version + 1 },
      { uri },
      { uri: "file:///external.blood", version },
    ])
      publish({ ...id, diagnostics: [issue] });
    return;
  }
  if (Array.from(docs.values()).some(({ text }) => text === "bad")) {
    publish({ uri, version, diagnostics: [issue] });
  }
}
async function handle({ id, method, params }) {
  const reply = (result) => send({ id, result });
  const task = method.split("/").at(-1);
  log(task);
  const settings = mode();
  if (settings === "hung") return;
  if (settings === "crash") process.exit(7);
  if (settings === "oversize") return process.stdout.write("Content-Length: 9000000\r\n\r\n");
  if (settings === "junk") return process.stdout.write("Content-Length: 2\r\n\r\n[]");
  if (settings === "error")
    return send({ method: "window/showMessage", params: { message: "fault" } });
  if (task === "initialize") {
    if (params.rootUri !== pathToFileURL(realpathSync(".")).href) process.exit(5);
    const version = settings === "unsupported" ? "9.9.9" : "0.0.28";
    return reply({
      capabilities: { positionEncoding: "utf-16" },
      serverInfo: { name: "blood", version },
    });
  }
  if (task === "shutdown") return reply(null);
  if (task === "exit") process.exit(0);
  const doc = params.textDocument;
  if (task === "didOpen") docs.set(doc.uri, doc);
  if (task === "didChange") docs.set(doc.uri, { ...doc, text: params.contentChanges[0].text });
  if (task === "didClose") docs.delete(doc.uri);
  if (task.startsWith("did")) diagnostic(docs.values().next().value);
  if (task === "documentSymbol") {
    if (settings === "hold" || settings === "worker") {
      if (settings === "worker") {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `
          const fs = require("node:fs");
          fs.writeFileSync("worker-ready", "");
          setInterval(() => {
            if (fs.existsSync("release")) fs.writeFileSync("late", "");
          }, 5);
          setTimeout(() => process.exit(0), 5000);
        `,
          ],
          { stdio: "inherit" },
        );
        child.unref();
      }
      log("waiting");
      while (!existsSync("release")) await sleep(5);
    }
    return reply([]);
  }
  if (task === "hover") {
    if (settings === "slow") await sleep(180);
    return reply({ contents: "result", range });
  }
  if (task === "definition") {
    if (settings === "closed")
      return reply({ uri: pathToFileURL(realpathSync("lib.blood")).href, range });
    return reply({ uri: settings === "outside" ? "file:///outside.blood" : doc.uri, range });
  }
}

let input = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  input = Buffer.concat([input, chunk]);
  while (true) {
    const offset = input.indexOf("\r\n\r\n");
    if (offset < 0) break;
    const length = Number(input.toString("ascii", 16, offset));
    const end = offset + 4 + length;
    if (input.length < end) break;
    const message = JSON.parse(input.toString("utf8", offset + 4, end));
    input = input.subarray(end);
    await handle(message);
  }
}
