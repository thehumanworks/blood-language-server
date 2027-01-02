import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readSource, safeInput, within } from "./inventory.js";
import type { ParserQueue } from "./parser.js";
import {
  inspectManifest,
  lockForParser,
  type OfficialPin,
  officialDependencies,
  officialPins,
  type ProjectManifest,
  selectedForAssist,
  sourceDirectory,
} from "./project.js";

type Evidence = {
  text: string;
  project?: ProjectManifest;
  src?: string;
  names?: string[];
  pins?: Map<string, OfficialPin>;
};
type Overlay = (path: string) => string | null | undefined;
type State = Evidence | "absent" | "unknown";
function stamp(path: string): string {
  try {
    const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!s) return "absent";
    return s.isFile() && s.nlink === 1n && s.size <= 256n * 1024n
      ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** Clients need not watch files on Linux. Probe only fixed metadata names on the
 * selected source's ancestry, never list directories or scan a package cache.
 * Stat first; only changed content is read and parsed. Output is read-only. */
export class PackageScope {
  private cache = new Map<string, { stamp: string; info: State }>();

  private async read(
    path: string,
    parser: ParserQueue,
    overlay: Overlay,
    signal: AbortSignal,
  ): Promise<State> {
    if (!safeInput(path)) return "unknown";
    const version = stamp(path);
    if (version === "absent") return overlay(path) === undefined ? "absent" : "unknown";
    if (version === "unknown") return "unknown";
    const cached = this.cache.get(path);
    let info = cached?.stamp === version ? cached.info : undefined;
    if (info === undefined) {
      try {
        const { text } = await readSource(path, 256 * 1024);
        const leaf = basename(path);
        const input = leaf === "package.lock" ? lockForParser(text) : text;
        const syntax = input === undefined ? undefined : await parser.parse(input, true, signal);
        signal.throwIfAborted();
        if (!safeInput(path) || stamp(path) !== version) return "unknown";
        info = "unknown";
        if (syntax && input !== undefined) {
          if (leaf === "package.lock") info = { text, pins: officialPins(input, syntax) };
          else if (leaf === "workspace.blood") {
            const project = inspectManifest(path, text, syntax);
            if (project) info = { text, project };
          } else {
            const src = sourceDirectory(text, syntax);
            if (src) info = { text, src, names: officialDependencies(text, syntax) };
          }
        }
        if (this.cache.size >= 64) {
          const first = this.cache.keys().next().value;
          if (first !== undefined) this.cache.delete(first);
        }
        this.cache.set(path, { stamp: version, info });
      } catch {
        signal.throwIfAborted();
        return "unknown";
      }
    }
    const open = overlay(path);
    return open !== undefined && (typeof info === "string" || info.text !== open)
      ? "unknown"
      : info;
  }

  async resolve(
    root: string,
    source: string,
    parser: ParserQueue,
    overlay: Overlay,
    signal: AbortSignal,
  ): Promise<OfficialPin[]> {
    if (!within(root, source) || !safeInput(source)) return [];
    let dir = dirname(source);
    let owner: { dir: string; names: string[] } | undefined;
    let lockDir: string | undefined;
    for (let i = 0; i < 32 && within(root, dir); i++, dir = dirname(dir)) {
      // Check every intervening workspace, not just the editor's root. A
      // source file called workspace.blood is not a Workspace manifest.
      const ws = await this.read(join(dir, "workspace.blood"), parser, overlay, signal);
      if (ws === "unknown" || (typeof ws !== "string" && ws.project?.kind === "unsupported"))
        return [];
      if (!owner) {
        const pkg = await this.read(join(dir, "package.blood"), parser, overlay, signal);
        if (pkg === "unknown") return [];
        if (typeof pkg !== "string") {
          if (!pkg.names?.length || !pkg.src || !within(join(dir, pkg.src), source)) return [];
          owner = { dir, names: pkg.names };
        }
      }
      if (typeof ws !== "string" && ws.project?.kind === "workspace") {
        if (!owner) return [];
        if (selectedForAssist(dir, owner.dir, ws.project)) lockDir = dir;
        else if (owner.dir !== dir) lockDir = owner.dir; // unlisted child is its own standalone project
        break;
      }
      if (dir === root || stamp(join(dir, ".git")) !== "absent") {
        lockDir = owner?.dir;
        break;
      }
    }
    if (!owner || !lockDir) return [];
    const lock = await this.read(join(lockDir, "package.lock"), parser, overlay, signal);
    if (typeof lock === "string" || !lock.pins) return [];
    const pins = owner.names.flatMap((n) => lock.pins?.get(n) ?? []);
    return pins.length <= 128 ? pins : [];
  }
}
