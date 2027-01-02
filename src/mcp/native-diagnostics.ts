import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod/v4";
import { compilerVersion, Session } from "../compiler/check.js";
import { Peer } from "../compiler/peer.js";
import { prepare } from "../compiler/scope.js";
import { safeInput, sameInventory } from "../inventory.js";
import { Text } from "../text.js";
import { clipJsonText } from "./bounds.js";
import { projectInputs, type Snapshot } from "./files.js";
import { position } from "./inspect.js";

export const nativeDiagnosticsOutput = z.object({
  path: z.string(),
  compiler: z.literal(compilerVersion),
  status: z.enum(["issues", "no_diagnostics", "incomplete"]),
  encoding: z.literal("utf-16"),
  diagnostics: z
    .array(
      z.object({
        severity: z.literal([1, 2, 3, 4]),
        code: z.union([z.string(), z.int()]).optional(),
        source: z.literal("blood"),
        message: z.string(),
        range: z.object({ start: position, end: position }),
      }),
    )
    .max(50),
  truncated: z.boolean(),
  caveat: z.string(),
});

type Result = z.infer<typeof nativeDiagnosticsOutput>;

/** One fresh compiler session per call, so overlays, last-good data and user stores
 * cannot be reused across agent requests. The pinned LSP FIFO fence is shared with
 * the editor backend; no need to emulate Blood's compiler or rewrite project files.
 */
export async function nativeDiagnostics(
  root: string,
  file: Snapshot,
  executable: string,
  request: AbortSignal,
): Promise<Result> {
  const signal = AbortSignal.any([request, AbortSignal.timeout(30_000)]);
  signal.throwIfAborted();
  if (!isAbsolute(executable)) throw Error("Compiler requires an absolute executable");
  for (const manifest of ["package.blood", "workspace.blood"]) {
    if (!safeInput(join(root, manifest))) throw Error(`Expected a regular, unaliased ${manifest}`);
  }
  const before = await projectInputs(root, signal, ["package.lock"]);
  const uri = pathToFileURL(file.absolute).href;
  const scope = await prepare(pathToFileURL(root).href, [
    {
      uri,
      version: 1,
      source: new Text(file.text),
    },
  ]);
  if (scope.documents.size !== 1) throw Error("Compiler could not select this buffer");
  signal.throwIfAborted();

  const peer = new Peer(executable, scope.canonical, 15_000, () => {}, true);
  const cancel = () => {
    void peer.close();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const session = new Session(peer, scope.canonical);
    await session.initialize(pathToFileURL(scope.canonical).href);
    signal.throwIfAborted();
    const report = await session.check(scope, false, () => !signal.aborted);
    signal.throwIfAborted();
    if (!report) throw Error("Compiler check did not finish");
    const all = report.diagnostics.get(uri) ?? [];
    const caveats = [
      "Blood checks open definitions and reachable dependencies. No reported diagnostics does not certify a file is loaded or the saved project passes checking.",
    ];
    if (report.unattributed)
      caveats.push(
        "Other or unmatched compiler diagnostics were reported. Inspect the affected dependency or run saved-project lint.",
      );
    if (before.incomplete) caveats.push(`Partial freshness check. ${before.incomplete}.`);
    const result: Result = {
      path: file.path,
      compiler: compilerVersion,
      status: all.length
        ? "issues"
        : report.unattributed || before.incomplete
          ? "incomplete"
          : "no_diagnostics",
      encoding: "utf-16",
      diagnostics: [],
      truncated: false,
      caveat: caveats.join(" "),
    };
    function clip(value: string, max: number) {
      const clipped = clipJsonText(value, max);
      if (clipped !== value) result.truncated = true;
      return clipped;
    }
    let budget = 64 * 1024 - Buffer.byteLength(JSON.stringify(result));
    for (const item of all) {
      if (typeof item.message !== "string") throw Error("Invalid native diagnostic message");
      const diagnostic = {
        severity: item.severity ?? 1,
        ...(item.code !== undefined && {
          code: typeof item.code === "string" ? clip(item.code, 1024) : item.code,
        }),
        source: "blood" as const,
        message: clip(item.message, 4096),
        range: item.range,
      };
      budget -= Buffer.byteLength(JSON.stringify(diagnostic)) + 1;
      if (budget < 0 || result.diagnostics.length >= 50) {
        result.truncated = true;
        break;
      }
      result.diagnostics.push(diagnostic);
    }

    const after = await projectInputs(root, signal, ["package.lock"]);
    if (!sameInventory(before, after))
      throw Error("Saved project changed during native diagnostics. Retry with current inputs.");
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    await peer.close();
  }
}
