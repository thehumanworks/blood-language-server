import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { compilerVersion } from "../compiler/check.js";
import { version } from "../server.js";
import { Analysis, diagnosticsOutput } from "./analysis.js";
import { confirm, projectRoot, snapshot } from "./files.js";
import { apply, applyOutput, expectedFormat, formatOutput, preview } from "./format.js";
import { inspectOutput, position } from "./inspect.js";
import { lint, lintOutput } from "./lint.js";
import { nativeDiagnostics, nativeDiagnosticsOutput } from "./native-diagnostics.js";

export interface McpOptions {
  /** Select one local project at launch. Tool calls cannot change it. */
  root: string;
  blood?: string;
  bloodier?: string;
  allowWrite?: boolean;
  log?: (message: string) => void;
}

const path = z.string().min(1).max(4096).describe("Project-relative .blood or .🩸 file path.");
const document = z.strictObject({
  path,
  text: z
    .string()
    .max(512 * 1024)
    .optional()
    .describe(
      "Optional complete unsaved source for this call only. Omit to read the file. Limit 512 KiB UTF-8.",
    ),
});
const readOnly = { readOnlyHint: true, openWorldHint: false };

/** One bounded queue per stdio connection. A newer call cannot observe a
 * previous overlay or start a second formatter while a commit is in flight.
 */
class Session {
  private readonly stop = new AbortController();
  private analysis?: Analysis;
  private readonly waiting = new Set<() => void>();
  private busy: PromiseWithResolvers<void> | undefined;

  constructor(private readonly options: McpOptions) {}

  private async acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.busy) {
      this.busy = Promise.withResolvers<void>();
      return;
    }
    // One running call and at most seven waiting. Drop a cancelled waiter
    // immediately, even if the active compiler job takes the full timeout.
    if (this.waiting.size >= 7)
      throw Error("Blood tool queue is full. Retry after an earlier call finishes.");
    const ticket = Promise.withResolvers<void>();
    const cancel = () => {
      if (this.waiting.delete(ticket.resolve)) ticket.reject(signal.reason);
    };
    this.waiting.add(ticket.resolve);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await ticket.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private release() {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next();
    } else {
      this.busy?.resolve();
      this.busy = undefined;
    }
  }

  private async run<T extends Record<string, unknown>>(
    request: AbortSignal,
    task: (signal: AbortSignal) => Promise<T>,
  ) {
    const signal = AbortSignal.any([request, this.stop.signal, AbortSignal.timeout(35_000)]);
    await this.acquire(signal);
    try {
      signal.throwIfAborted();
      const data = await task(signal);
      signal.throwIfAborted();
      return {
        structuredContent: data,
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
      };
    } finally {
      this.release();
    }
  }

  server() {
    const { root, blood, bloodier, allowWrite } = this.options;
    const guidance = [
      "Use project-relative paths; include text for unsaved input. blood_diagnostics checks local syntax/names. blood_inspect finds a declaration and identified uses. Check coverage, caveat and truncated.",
    ];
    if (blood)
      guidance.push(
        "blood_native_diagnostics checks a buffer with the compiler. No diagnostics is not proof of a checked project. blood_lint checks saved code.",
      );
    if (bloodier) guidance.push("Preview formatting with blood_format. It leaves files unchanged.");
    if (allowWrite)
      guidance.push(
        "Only with approval, call blood_apply_format with the reviewed saved file's path and expected value. Preview again if stale.",
      );
    const server = new McpServer(
      { name: "blood-language-server", version },
      {
        capabilities: { tools: {} },
        instructions: guidance.join(" "),
        maxToolInputElements: 16,
      },
    );
    server.registerTool(
      "blood_diagnostics",
      {
        description:
          "Check one saved or unsaved Blood file for syntax and duplicate global names, including test titles. Ranges are zero-based UTF-16. A clean result covers only local checks.",
        inputSchema: document,
        outputSchema: diagnosticsOutput,
        annotations: readOnly,
      },
      (args, ctx) =>
        this.run(ctx.mcpReq.signal, async (signal) => {
          const file = await snapshot(root, args.path, args.text);
          this.analysis ??= new Analysis(root);
          const result = await this.analysis.diagnostics(file.path, file.text, signal);
          await confirm(root, file);
          return result;
        }),
    );
    server.registerTool(
      "blood_inspect",
      {
        description:
          "Find the locally resolved Blood symbol at a zero-based UTF-16 position. Returns its signature, documentation and project-relative definition; optionally includes identified uses. This is partial static navigation, not compiler type checking.",
        inputSchema: document.extend({
          position,
          includeReferences: z
            .boolean()
            .optional()
            .describe("Include up to 100 identified use locations, excluding the declaration."),
        }),
        outputSchema: inspectOutput,
        annotations: readOnly,
      },
      (args, ctx) =>
        this.run(ctx.mcpReq.signal, async (signal) => {
          const file = await snapshot(root, args.path, args.text);
          this.analysis ??= new Analysis(root);
          const result = await this.analysis.inspect(
            file.path,
            file.text,
            args.position,
            args.includeReferences ?? false,
            signal,
          );
          await confirm(root, file);
          return result;
        }),
    );
    if (blood) {
      server.registerTool(
        "blood_native_diagnostics",
        {
          description: `Run Blood ${compilerVersion} compiler feedback on one saved or unsaved buffer without writing it. Finds native type, ownership, syntax and dependency diagnostics. No reported diagnostics is not proof of project correctness; use blood_lint after saving.`,
          inputSchema: document,
          outputSchema: nativeDiagnosticsOutput,
          annotations: readOnly,
        },
        (args, ctx) =>
          this.run(ctx.mcpReq.signal, async (signal) => {
            const file = await snapshot(root, args.path, args.text);
            const result = await nativeDiagnostics(root, file, blood, signal);
            await confirm(root, file);
            return result;
          }),
      );
      server.registerTool(
        "blood_lint",
        {
          description:
            "Run native Blood lint without fixes on a saved file or the whole project. Only loaded definitions are linted. Other files can block checking. Inspect status, findings and compiler diagnostics.",
          inputSchema: z.strictObject({ path: path.optional() }),
          outputSchema: lintOutput,
          annotations: readOnly,
        },
        (args, ctx) =>
          this.run(ctx.mcpReq.signal, async (signal) => {
            const file = args.path === undefined ? undefined : await snapshot(root, args.path);
            const result = await lint(root, file?.path, blood, signal);
            if (file) await confirm(root, file);
            return result;
          }),
      );
    }
    if (bloodier) {
      server.registerTool(
        "blood_format",
        {
          description:
            "Preview Bloodier output without writing. Uses the nearest project settings. For a saved file, review the result before passing expected to blood_apply_format if available.",
          inputSchema: document.extend({
            summaryOnly: z
              .boolean()
              .optional()
              .describe("Omit the formatted source and report only change status and hashes."),
          }),
          outputSchema: formatOutput,
          annotations: readOnly,
        },
        (args, ctx) =>
          this.run(ctx.mcpReq.signal, async (signal) =>
            preview(
              root,
              await snapshot(root, args.path, args.text),
              bloodier,
              args.summaryOnly ?? false,
              signal,
            ),
          ),
      );
      if (allowWrite)
        server.registerTool(
          "blood_apply_format",
          {
            description:
              "Format one existing file in place after review. Pass the path and expected value from blood_format. If stale, get a new preview. Requires Bloodier 0.2.0 or newer.",
            inputSchema: z.strictObject({ path, expected: expectedFormat }),
            outputSchema: applyOutput,
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
          },
          (args, ctx) =>
            this.run(ctx.mcpReq.signal, (signal) =>
              apply(root, args.path, args.expected, bloodier, signal),
            ),
        );
    }
    return server;
  }

  async dispose() {
    this.stop.abort();
    await this.busy?.promise;
    await this.analysis?.dispose();
  }
}

/** Serve one local MCP client. Callers own the streams. The SDK accepts both
 * initialize-based clients and the 2026-07-28 per-request protocol.
 */
export async function serveMcp(
  input: Readable,
  output: Writable,
  options: McpOptions,
  signal?: AbortSignal,
): Promise<void> {
  const root = await projectRoot(options.root);
  if (options.allowWrite && !options.bloodier) throw Error("--allow-write requires --bloodier");
  for (const tool of [options.blood, options.bloodier]) {
    if (tool === undefined) continue;
    if (!isAbsolute(tool) || !(await stat(tool)).isFile())
      throw Error("Expected an absolute executable path");
    await access(tool, constants.X_OK);
  }
  if (signal?.aborted) return;
  const session = new Session({ ...options, root });
  const transport = new StdioServerTransport(input, output, { maxBufferSize: 4 * 1024 * 1024 });
  const closed = Promise.withResolvers<void>();
  const handle = serveStdio(() => session.server(), {
    transport,
    onerror: (error) => options.log?.(error.message),
  });
  const close = transport.onclose;
  transport.onclose = () => {
    closed.resolve();
    close?.();
  };
  const abort = () => closed.resolve();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await closed.promise;
  } finally {
    signal?.removeEventListener("abort", abort);
    await Promise.all([session.dispose(), handle.close()]);
  }
}
