#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { version } from "./server.js";
import { serve } from "./stdio.js";

const help = `blood-language-server ${version}

Usage: blood-language-server [--stdio] [--blood PATH] [--bloodier PATH]
       blood-language-server --mcp --root DIR [--blood PATH] [--bloodier PATH] [--allow-write]

  --stdio           Read and write LSP messages over standard I/O (default)
  --mcp             Serve local MCP tools over standard I/O instead of LSP
  --root DIR        Select one trusted project directory for MCP
  --allow-write     Expose guarded MCP writes (requires Bloodier 0.2.0+)
  --blood PATH      Enable native LSP diagnostics and MCP compiler feedback/lint
  --bloodier PATH   Enable Bloodier document formatting in trusted projects
  --version         Print the version
  --help            Print this help

Provide absolute executable paths. Both external tools are optional.
`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      stdio: { type: "boolean" },
      mcp: { type: "boolean" },
      root: { type: "string" },
      "allow-write": { type: "boolean" },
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
  if (values.mcp && values.stdio) throw Error("Choose either --stdio or --mcp");
  if (values.mcp && !values.root) throw Error("--mcp requires --root DIR");
  if (!values.mcp && (values.root !== undefined || values["allow-write"])) {
    throw Error("--root and --allow-write require --mcp");
  }
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const tools = {
    ...(values.blood ? { blood: values.blood } : {}),
    ...(values.bloodier ? { bloodier: values.bloodier } : {}),
    log: (message: string) => console.error(message),
  };
  if (values.mcp && values.root) {
    const { serveMcp } = await import("./mcp/server.js");
    await serveMcp(
      process.stdin,
      process.stdout,
      {
        ...tools,
        root: values.root,
        allowWrite: values["allow-write"] ?? false,
      },
      stop.signal,
    );
    process.stdin.destroy();
    return 0;
  }
  const code = await serve(
    process.stdin,
    process.stdout,
    {
      ...tools,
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
