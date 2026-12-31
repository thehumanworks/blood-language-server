#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { version } from "./server.js";
import { serve } from "./stdio.js";

const help = `blood-language-server ${version}

Usage: blood-language-server [--stdio] [--blood PATH] [--bloodier PATH]

  --stdio           Read and write LSP messages over standard I/O (default)
  --blood PATH      Enable native Blood diagnostics in a trusted project
  --bloodier PATH   Enable Bloodier document formatting in trusted projects
  --version         Print the version
  --help            Print this help

Provide absolute executable paths. Both external tools are optional.
`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      stdio: { type: "boolean" },
      blood: { type: "string" },
      bloodier: { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || values.version) {
    process.stdout.write(values.help ? help : `${version}\n`);
    return 0;
  }
  for (const path of [values.blood, values.bloodier]) {
    if (path !== undefined && !isAbsolute(path))
      throw Error("Expected an absolute executable path");
  }
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const code = await serve(
    process.stdin,
    process.stdout,
    {
      ...(values.blood ? { blood: values.blood } : {}),
      ...(values.bloodier ? { bloodier: values.bloodier } : {}),
      log: (message) => console.error(message),
      monitorParent: (pid) => {
        setInterval(() => {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") stop.abort();
          }
        }, 5000).unref();
      },
    },
    stop.signal,
  );
  process.stdin.destroy();
  return code;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
