import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SemanticFile } from "./resolve.js";
import type { Declaration } from "./syntax.js";

const scheme = "blood-stdlib:";
let library: readonly SemanticFile[] | undefined;

/** Synthetic locations refer to declarations only, without underlying source files. */
export function isStandardLibrary(uri: string): boolean {
  return uri.startsWith(scheme);
}

/** Bundled Blood declarations, shared by all workspace indexes in this process. */
export function standardLibrary(): readonly SemanticFile[] {
  if (library) return library;
  // The installed package builds into dist/. Test builds add a src/ level.
  let dir = import.meta.dirname;
  while (!existsSync(join(dir, "package.json")) && dirname(dir) !== dir) dir = dirname(dir);
  const url = join(dir, "data/stdlib.json");
  const data: { files: Record<string, Declaration[]> } = JSON.parse(readFileSync(url, "utf8"));
  library = Object.entries(data.files).map(([name, declarations]) => ({
    uri: `${scheme}/${name}`,
    packageId: "blood-stdlib",
    version: null,
    writable: false,
    declarations,
    defaultNamespace: "std",
  }));
  return library;
}
