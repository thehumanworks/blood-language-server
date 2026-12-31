import { createHash } from "node:crypto";
import { z } from "zod";
import { formatSource, formatterError } from "../format.js";
import { runTool } from "../tool-process.js";
import { confirm, type Snapshot, settings, snapshot } from "./files.js";

// The CLI computes the same pair over the actual bytes before staging a write.
// Digests are preconditions, never authorization or a substitute for human review.
export const expectedFormat = z
  .string()
  .length(129)
  .regex(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
export const formatOutput = z.object({
  path: z.string(),
  changed: z.boolean(),
  expected: expectedFormat,
  formatted: z.string().optional(),
});
export const applyOutput = z.object({ path: z.string(), changed: z.boolean() });

function digest(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function preview(
  root: string,
  input: Snapshot,
  executable: string,
  summaryOnly: boolean,
  signal: AbortSignal,
) {
  // Plain stdin preserves support for Bloodier 0.1. Skip LSP's indentation
  // overrides so the project's configuration wins.
  const args = ["--stdin-filepath", input.absolute, ...(await settings(root, input))];
  const formatted = await formatSource({ executable }, args, input.text, signal);
  if (Buffer.byteLength(formatted) > 512 * 1024) throw Error("Formatted file exceeds 512 KiB");
  await confirm(root, input);
  return {
    path: input.path,
    changed: input.text !== formatted,
    expected: `${digest(input.text)}:${digest(formatted)}`,
    ...(summaryOnly ? {} : { formatted }),
  };
}

export async function apply(
  root: string,
  path: string,
  expected: string,
  executable: string,
  signal: AbortSignal,
) {
  const input = await snapshot(root, path);
  const [before, after] = expectedFormat.parse(expected).split(":");
  if (digest(input.text) !== before) throw Error("STALE: source changed. Run blood_format again.");
  // A digest pair may come from a different tool or an older invocation.
  // Preflight here so an oversized result cannot be written before we can
  // verify it. Bloodier checks both hashes again at the point of use.
  const current = await preview(root, input, executable, true, signal);
  if (current.expected !== expected)
    throw Error("STALE: formatting changed. Run blood_format again.");
  // Never accept replacement text from the tool caller. Only Bloodier can
  // commit the file, and only after checking *both* digests inside --write.
  const args = [
    "--write",
    "--expect-format",
    expected,
    ...(await settings(root, input)),
    "--",
    input.absolute,
  ];
  const result = await runTool(executable, args, { cwd: root, signal, label: "Bloodier" });
  if (result.code !== 0) throw formatterError(result.code, result.stderr);
  if (digest((await snapshot(root, path)).text) !== after) {
    throw Error("Could not verify the saved result. Re-read the file before retrying.");
  }
  return { path: input.path, changed: before !== after };
}
