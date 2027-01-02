import { z } from "zod/v4";
import type { SemanticSymbol } from "../resolve.js";
import { isStandardLibrary } from "../stdlib.js";
import { localPath, type Span } from "../text.js";
import type { Document, Workspace } from "../workspace.js";
import { projectSourcePath } from "./files.js";

export const position = z.strictObject({
  line: z.int().min(0).max(2_147_483_647),
  character: z.int().min(0).max(2_147_483_647),
});
const range = z.object({ start: position, end: position });
const site = z.object({ path: z.string(), range });

export const inspectOutput = z.object({
  path: z.string(),
  status: z.enum(["resolved", "unresolved", "unavailable"]),
  encoding: z.literal("utf-16"),
  coverage: z
    .enum(["project", "partial"])
    .describe("Coverage of the local index, not type checking."),
  occurrence: range.optional(),
  symbol: z
    .object({
      name: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      origin: z.enum(["project", "stdlib"]),
      signature: z.string().optional(),
      documentation: z.string().optional(),
      type: z.string().optional().describe("Written type or a locally inferred nominal type."),
      private: z.boolean(),
      definition: site.optional(),
    })
    .optional(),
  references: z
    .array(site.extend({ write: z.boolean() }))
    .max(100)
    .optional()
    .describe("Identified uses only; omits the declaration."),
  truncated: z.boolean().describe("Some text or reference locations were omitted."),
  caveat: z.string().optional(),
});

type Inspection = z.infer<typeof inspectOutput>;

export function unavailableInspection(path: string, caveat: string): Inspection {
  return {
    path,
    status: "unavailable",
    encoding: "utf-16",
    coverage: "partial",
    truncated: false,
    caveat,
  };
}

/** Unlike a permissive LSP cursor, a tool position must match the supplied snapshot exactly. */
export function inspectPosition(doc: Document, requested: z.infer<typeof position>): number {
  const source = doc.source;
  const offset = source.offsetAt(requested);
  const actual = source.positionAt(offset);
  if (requested.line !== actual.line || requested.character !== actual.character)
    throw Error("Position is outside this source or splits a Unicode scalar");
  return offset;
}

/** Project the immutable local index to bounded, project-relative agent results.
 * This is intentionally not compiler-backed navigation or a proof of type correctness.
 */
export function inspect(
  root: string,
  path: string,
  workspace: Workspace,
  doc: Document,
  offset: number,
  includeReferences: boolean,
  caveat?: string,
): Inspection {
  const result: Inspection = {
    path,
    status: "unresolved",
    encoding: "utf-16",
    coverage: caveat ? "partial" : "project",
    truncated: false,
    ...(caveat ? { caveat } : {}),
  };
  const hit = workspace.index.resolveAt(doc.uri, offset);
  if (!hit) return result;
  result.occurrence = doc.source.range(hit);
  if (!hit.symbol) return result;

  function location(uri: string, span: Span) {
    const absolute = localPath(uri);
    const path = absolute && projectSourcePath(root, absolute);
    const source = workspace.source(uri);
    if (path && source) return { path, range: source.range(span) };
  }

  function clip(text: string, max: number): string {
    const bytes = (value: string) => Buffer.byteLength(JSON.stringify(value));
    if (text.length <= max && bytes(text) <= max) return text;
    result.truncated = true;
    // The budget includes JSON escaping, so even control-rich source or
    // Unicode documentation stays bounded. Drop any split surrogate.
    let low = 0;
    let high = Math.min(text.length, max);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const value = `${text.slice(0, mid).toWellFormed()}…`;
      if (bytes(value) <= max) low = mid;
      else high = mid - 1;
    }
    return `${text.slice(0, low).toWellFormed()}…`;
  }

  function describe(symbol: SemanticSymbol) {
    const stdlib = isStandardLibrary(symbol.uri);
    const definition = !stdlib ? location(symbol.uri, symbol.selection) : undefined;
    if (!stdlib && !definition) result.truncated = true;
    const type = symbol.type ?? workspace.index.typeOf(symbol.id)?.qualifiedName;
    return {
      name: clip(symbol.name, 512),
      qualifiedName: clip(symbol.qualifiedName, 1024),
      kind: symbol.kind,
      origin: stdlib ? ("stdlib" as const) : ("project" as const),
      ...(symbol.signature !== undefined && { signature: clip(symbol.signature, 2048) }),
      ...(symbol.documentation !== undefined && {
        documentation: clip(symbol.documentation, 4096),
      }),
      ...(type !== undefined && { type: clip(type, 1024) }),
      private: symbol.private,
      ...(definition ? { definition } : {}),
    };
  }

  result.status = "resolved";
  result.symbol = describe(hit.symbol);
  if (!includeReferences) return result;
  result.references = [];
  let budget = 64 * 1024 - Buffer.byteLength(JSON.stringify(result));
  const hits = workspace.index.references(hit.symbol.id, false);
  for (const ref of hits) {
    const target = location(ref.uri, ref);
    if (!target) {
      result.truncated = true;
      continue;
    }
    const item = { ...target, write: !!ref.write };
    budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (budget < 0 || result.references.length >= 100) {
      result.truncated = true;
      break;
    }
    result.references.push(item);
  }
  return result;
}
