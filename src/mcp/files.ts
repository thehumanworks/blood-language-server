import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { isSource, readSource, safeInput, scan, within } from "../inventory.js";

const maxBytes = 512 * 1024;
const ambiguous = /[\\:\p{Cc}\uFFFD]/u;

export async function projectRoot(path: string): Promise<string> {
  if (path.length === 0 || !path.isWellFormed() || ambiguous.test(path))
    throw Error("Invalid MCP root");
  const root = await realpath(resolve(path));
  if (root === dirname(root) || !(await lstat(root)).isDirectory()) {
    throw Error("Choose a project directory for --root");
  }
  return root;
}

export interface Snapshot {
  path: string;
  absolute: string;
  text: string;
  saved: boolean;
}

function visibleSource(path: string): boolean {
  return (
    path.length <= 4096 &&
    path.isWellFormed() &&
    !ambiguous.test(path) &&
    isSource(path) &&
    !path.split("/").some((part) => !part || part.startsWith("."))
  );
}

/** Only return locations that the same MCP path contract can address. */
export function projectSourcePath(root: string, absolute: string): string | undefined {
  const path = relative(root, absolute);
  return within(root, absolute) && visibleSource(path) ? path : undefined;
}

/** Only the launcher chooses the root. Treat tool arguments as relative names,
 * never URLs, command-line options, or patterns. Allow an explicit ./ prefix.
 */
export async function snapshot(root: string, file: string, text?: string): Promise<Snapshot> {
  const path = file.replace(/^\.\//, "");
  if (!visibleSource(path)) throw Error("Expected a visible project-relative .blood or .🩸 file");
  const absolute = join(root, path);
  if (!within(root, absolute) || !safeInput(absolute)) {
    throw Error("Expected a regular, unaliased Blood file under --root with an existing parent");
  }
  if (text !== undefined) {
    if (!text.isWellFormed() || Buffer.byteLength(text) > maxBytes) {
      throw Error("Expected valid Unicode text of at most 512 KiB");
    }
    return { path, absolute, text, saved: false };
  }
  return { path, absolute, text: (await readSource(absolute, maxBytes)).text, saved: true };
}

export async function confirm(root: string, input: Snapshot): Promise<void> {
  const current = await snapshot(root, input.path, input.saved ? undefined : input.text);
  if (input.saved && current.text !== input.text) {
    throw Error("File changed while the tool was running. Retry with the current source.");
  }
}

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Mirror Bloodier's nearest-config rule while also stopping at the MCP root. */
export async function settings(root: string, input: Snapshot): Promise<string[]> {
  for (let dir = dirname(input.absolute); within(root, dir); dir = dirname(dir)) {
    const file = join(dir, "bloodier.json");
    const info = await stat(file);
    if (info) {
      if (!info.isFile() || info.nlink !== 1 || !safeInput(file)) {
        throw Error("Expected a regular, unaliased bloodier.json");
      }
      return ["--config", file];
    }
    if (dir === root || (await stat(join(dir, ".git")))) break;
  }
  return ["--no-config"];
}

/** Snapshot visible project inputs for read-only native tool queries. */
export async function projectInputs(root: string, signal: AbortSignal, extras: readonly string[]) {
  const state = await scan([root], signal);
  for (const file of extras) {
    const path = join(root, file);
    if (!safeInput(path)) throw Error(`Expected a regular, unaliased ${file}`);
    try {
      state.files.set(path, await readSource(path, maxBytes));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return state;
}
