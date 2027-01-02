// Read-only build artifacts. Names and paths from a lock are never used as filenames.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { OfficialPin } from "./project.js";
import type { SemanticFile } from "./resolve.js";
import type { Declaration } from "./syntax.js";

const revision = "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309";
interface RecordEntry {
  name: string;
  path: string;
  hash: string;
  files: string;
}
let catalog: Map<string, RecordEntry> | undefined;
function entries() {
  if (!catalog) {
    let dir = import.meta.dirname;
    while (!existsSync(join(dir, "package.json")) && dirname(dir) !== dir) dir = dirname(dir);
    const lines = readFileSync(join(dir, "data/packages.jsonl"), "utf8").trimEnd().split("\n");
    const records = lines.map((line) => JSON.parse(line) as RecordEntry);
    catalog = new Map(records.map((row) => [row.name, row]));
  }
  return catalog;
}
export function packageLibrary(pin: OfficialPin): readonly SemanticFile[] {
  if (pin.commit !== revision) return [];
  const row = entries().get(pin.name);
  if (!row || row.path !== pin.path || row.hash !== pin.hash) return [];
  const data: Record<string, Declaration[]> = JSON.parse(
    gunzipSync(Buffer.from(row.files, "base64"), { maxOutputLength: 32 * 1024 * 1024 }).toString(
      "utf8",
    ),
  );
  return Object.entries(data).map(([file, declarations]) => ({
    uri: `blood-package:/${row.path}/${file}`,
    packageId: `blood-package:${row.hash}`,
    writable: false,
    version: null,
    declarations,
  }));
}
