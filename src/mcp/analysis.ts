import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod/v4";
import { localDiagnostics } from "../diagnostics.js";
import { type Document, Workspace } from "../workspace.js";
import {
  type position as cursor,
  inspect,
  inspectPosition,
  unavailableInspection,
} from "./inspect.js";

const maxDiagnostics = 50;
const maxMessage = 512;
const position = z.object({ line: z.int().nonnegative(), character: z.int().nonnegative() });

export const diagnosticsOutput = z.object({
  path: z.string(),
  status: z.enum(["clean", "issues", "incomplete"]),
  scope: z
    .enum(["package", "document"])
    .describe("Duplicate checks cover the verified package or only the supplied document."),
  encoding: z
    .literal("utf-16")
    .describe("Zero-based lines and UTF-16 character offsets. Range ends are exclusive."),
  diagnostics: z
    .array(
      z.object({
        severity: z.literal([1, 2]),
        code: z.string(),
        source: z.literal("blood-language-server"),
        message: z.string().max(maxMessage),
        range: z.object({ start: position, end: position }),
      }),
    )
    .max(maxDiagnostics),
  truncated: z.boolean().describe("Some diagnostics or message text were omitted."),
  caveat: z.string().optional(),
});

/** Serialized one-shot overlays share the LSP parser and unchanged disk records. */
export class Analysis {
  private readonly workspace = new Workspace({
    encoding: "utf-16",
    log: () => {},
    analyzed: () => {},
  });

  constructor(private readonly root: string) {}

  private async withDocument<T>(
    path: string,
    text: string,
    signal: AbortSignal,
    query: (doc: Document, deadline: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const workspace = this.workspace;
    const uri = pathToFileURL(join(this.root, path)).href;
    workspace.setRoots([pathToFileURL(this.root).href]);
    if (!workspace.open(uri, 1, text)) throw Error("Could not open the requested snapshot");
    try {
      const doc = workspace.document(uri);
      if (!doc) throw Error("Missing document snapshot");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      return await query(doc, deadline);
    } finally {
      workspace.close(uri, "pause");
    }
  }

  async diagnostics(
    path: string,
    text: string,
    signal: AbortSignal,
  ): Promise<z.infer<typeof diagnosticsOutput>> {
    return this.withDocument(path, text, signal, async (doc, deadline) => {
      const workspace = this.workspace;
      const uri = doc.uri;
      let caveat: string | undefined;
      try {
        await workspace.ready(doc, deadline, 1500);
        caveat = workspace.coverageIssue(uri);
        if (!caveat && !(await workspace.verifyInventory(deadline)))
          caveat = "Project changed during analysis";
        deadline.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        if (!deadline.aborted) throw error;
        caveat = "Local analysis timed out";
      }

      const scope = caveat ? "document" : "package";
      const all = localDiagnostics(doc, workspace.duplicates(uri, scope));
      let truncated = all.length > maxDiagnostics;
      const diagnostics = all.slice(0, maxDiagnostics).map((item) => {
        if (item.message.length <= maxMessage) return item;
        truncated = true;
        return { ...item, message: `${item.message.slice(0, maxMessage - 1).toWellFormed()}…` };
      });
      return {
        path,
        status: diagnostics.some((item) => item.severity === 1)
          ? "issues"
          : caveat
            ? "incomplete"
            : "clean",
        scope,
        encoding: "utf-16",
        diagnostics,
        truncated,
        ...(caveat ? { caveat } : {}),
      };
    });
  }

  async inspect(
    path: string,
    text: string,
    position: z.infer<typeof cursor>,
    includeReferences: boolean,
    signal: AbortSignal,
  ) {
    return this.withDocument(path, text, signal, async (doc, deadline) => {
      const workspace = this.workspace;
      const offset = inspectPosition(doc, position);
      try {
        await workspace.ready(doc, deadline, 1500);
        const result = inspect(
          this.root,
          path,
          workspace,
          doc,
          offset,
          includeReferences,
          workspace.coverageIssue(doc.uri),
        );
        if (!(await workspace.verifyIndexedInventory(deadline)))
          return unavailableInspection(
            path,
            "Project index was not ready or changed during analysis",
          );
        deadline.throwIfAborted();
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (!deadline.aborted) throw error;
        return unavailableInspection(path, "Local analysis timed out");
      }
    });
  }

  dispose() {
    return this.workspace.dispose();
  }
}
