import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { checkRoot } from "../compiler/scope.js";
import { readSource, safeInput, sameInventory, scan } from "../inventory.js";
import { runTool } from "../tool-process.js";

const maxItems = 100;
const count = z.int().nonnegative();
const text = z.string().min(1);
const stage = z.enum(["load", "check"]);
const span = z
  .object({
    file: text.nullish(),
    line: z.int().positive().nullish(),
    col: z.int().positive().nullish(),
    byte_lo: count.nullish(),
    byte_hi: count.nullish(),
  })
  .describe(
    "One-based lines and Unicode scalar columns. Byte offsets are zero-based UTF-8 with an exclusive end.",
  );
const finding = z.object({
  rule: text,
  severity: z.enum(["warning", "advice"]),
  def_name: text,
  message: text,
  suggestion: z.string().nullable(),
  fixable: z.boolean(),
  span: span.optional(),
});

export const lintOutput = z.object({
  status: z.enum(["no_findings", "findings", "rejected"]),
  caveat: z.string().optional(),
  stage: stage.optional().describe("Compiler stage that rejected the source before lint ran."),
  warnings: count,
  advice: count,
  findings: z.array(finding).max(maxItems),
  diagnostics: z.array(text).max(maxItems),
  truncated: z.boolean().describe("Some items or text were omitted. Counts include all findings."),
});

type Result = z.infer<typeof lintOutput>;

// Blood 0.0.28 returns three distinct JSON envelopes. Exit 1 alone does not
// distinguish a warning, a rejected program and a tool or store failure.
const report = z.strictObject({
  schema_version: z.literal(1),
  count,
  errors: z.literal(0),
  warnings: count,
  advice: count,
  findings: z.array(finding),
});
const rejection = z.object({
  route: z.literal("query-v2"),
  ok: z.literal(false),
  stage,
  diagnostics: z.array(text).min(1),
});
const failure = z.object({ ok: z.literal(false), error: text, message: text });

function shorten(value: string): string {
  if (value.length <= 2048) return value;
  const prefix = value.slice(0, 2047);
  return `${prefix.isWellFormed() ? prefix : prefix.slice(0, -1)}…`;
}

function compact(result: Result): Result {
  let budget = 64 * 1024;
  function clip(value: string): string {
    const clipped = shorten(value);
    if (clipped !== value) result.truncated = true;
    return clipped;
  }
  function take<T>(items: T[], trim: (item: T) => T): T[] {
    const selected: T[] = [];
    for (const item of items.slice(0, maxItems)) {
      const next = trim(item);
      budget -= Buffer.byteLength(JSON.stringify(next)) + 1;
      if (budget < 0) break;
      selected.push(next);
    }
    if (selected.length < items.length) result.truncated = true;
    return selected;
  }
  result.diagnostics = take(result.diagnostics, clip);
  result.findings = take(result.findings, (item) => {
    item.rule = clip(item.rule);
    item.def_name = clip(item.def_name);
    item.message = clip(item.message);
    if (item.suggestion) item.suggestion = clip(item.suggestion);
    if (item.span?.file) item.span.file = clip(item.span.file);
    return item;
  });
  return result;
}

function parse(stdout: string, code: number): Result {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error(`blood lint returned invalid JSON (exit ${code})`);
  }
  const error = failure.safeParse(raw);
  if (error.success)
    throw new Error(shorten(`blood lint ${error.data.error}: ${error.data.message}`));
  const rejected = rejection.safeParse(raw);
  if (code === 1 && rejected.success) {
    const { stage, diagnostics } = rejected.data;
    return compact({
      status: "rejected",
      stage,
      diagnostics,
      warnings: 0,
      advice: 0,
      findings: [],
      truncated: false,
    });
  }
  const parsed = report.safeParse(raw);
  if (!parsed.success) throw new Error(`Unexpected blood lint report (exit ${code})`);
  const { warnings, advice, count, findings } = parsed.data;
  if (
    code !== (warnings ? 1 : 0) ||
    count !== findings.length ||
    count !== warnings + advice ||
    warnings !== findings.filter((item) => item.severity === "warning").length
  )
    throw new Error("Inconsistent blood lint counts or exit code");
  for (const { span } of findings) {
    if (span?.byte_lo != null && span.byte_hi != null && span.byte_hi < span.byte_lo) {
      throw new Error("Reversed blood lint byte range");
    }
  }
  return compact({
    status: count ? "findings" : "no_findings",
    ...(!count && {
      caveat:
        "Only loaded definitions are linted. Manifests and unloaded files can yield no findings.",
    }),
    warnings,
    advice,
    findings,
    diagnostics: [],
    truncated: false,
  });
}

// A targeted lint can depend on other sources and on compiler settings.
// Compare the visible input files before and after even for a one-file call.
async function lintInputs(root: string, signal: AbortSignal) {
  const state = await scan([root], signal);
  for (const file of ["blood-lint.json", "package.lock"]) {
    const path = join(root, file);
    if (!safeInput(path)) throw Error(`Expected a regular, unaliased ${file}`);
    try {
      state.files.set(path, await readSource(path, 512 * 1024));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return state;
}

/** Lint the saved project. The caller has already resolved any file under the canonical root. */
export async function lint(
  root: string,
  path: string | undefined,
  executable: string,
  signal: AbortSignal,
): Promise<Result> {
  signal.throwIfAborted();
  for (const file of ["workspace.blood", "package.blood", "blood-lint.json"]) {
    if (!safeInput(join(root, file))) throw new Error(`Expected a regular, unaliased ${file}`);
  }
  await checkRoot(root);
  const before = await lintInputs(root, signal);
  // Even a frozen lint can initialize the store. Keep it out of the user's DB.
  const scratch = await mkdtemp(join(tmpdir(), "blood-mcp-lint-"));
  try {
    const args = ["lint", "--json", "--frozen", "--db", join(scratch, "db")];
    if (path !== undefined) args.push("--", `./${path}`);
    const { stdout, code } = await runTool(executable, args, {
      label: "blood lint",
      cwd: root,
      signal,
      env: {
        ...process.env,
        TMPDIR: scratch,
        BLOOD_OFFLINE: "1",
        BLOOD_TOOLCHAIN: "local",
        BLOOD_TOOLCHAIN_AUTO: "0",
        BLOOD_JOBS: "1",
        BLOOD_THREADS: "1",
      },
      timeoutMs: 30_000,
      maxBytes: 4 * 1024 * 1024,
    });
    const result = parse(stdout, code);
    const after = await lintInputs(root, signal);
    if (!sameInventory(before, after)) {
      throw Error("Saved project changed during lint. Run blood_lint again.");
    }
    if (before.incomplete) {
      result.caveat = [result.caveat, `Partial freshness check. ${before.incomplete}.`]
        .filter(Boolean)
        .join(" ");
    }
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
