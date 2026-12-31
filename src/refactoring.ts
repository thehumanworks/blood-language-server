import { performance } from "node:perf_hooks";
import type { RenameResult, SemanticFile, SemanticIndex, SemanticSymbol } from "./resolve.js";
import type { Syntax } from "./syntax.js";

type Planned = Extract<RenameResult, { ok: true }>["edits"][number];
interface Trial {
  index: SemanticIndex;
  target: SemanticSymbol;
  newName: string;
  edits: readonly Planned[];
  input: (uri: string) => { source: string; packageId: string } | undefined;
  parse: (source: string) => Promise<Syntax | undefined>;
  current: () => boolean;
}

/**
 * Resolve the *actual* replacement text as well as checking the abstract
 * substitution. This second pass can see lexical reclassification, inserted
 * braces in an interpolation and the two roles of an expanded shorthand.
 * No transient AST or candidate source is installed in the live index.
 */
export async function replay(trial: Trial): Promise<boolean> {
  if (trial.edits.length === 0) return true;
  const deadline = performance.now() + 10000;
  const candidate = trial.index.fork();
  const groups = new Map<string, Planned[]>();
  for (const edit of trial.edits) {
    const group = groups.get(edit.uri) ?? [];
    group.push(edit);
    groups.set(edit.uri, group);
  }
  const name = trial.newName.replace(/^r#/, "");
  const sites: { uri: string; start: number; end: number }[] = [];
  let declaration: number | undefined;
  for (const [uri, edits] of groups) {
    const input = trial.input(uri);
    if (!input || !trial.current() || performance.now() > deadline) return false;
    let pos = 0;
    let source = "";
    for (const edit of edits) {
      if (edit.start < pos || edit.start >= edit.end || edit.end > input.source.length)
        return false;
      source += input.source.slice(pos, edit.start);
      const start = source.length;
      source += edit.newText;
      pos = edit.end;
      if (uri === trial.target.uri && edit.start === trial.target.selection.start) {
        declaration = sites.length;
      }
      sites.push({ uri, start, end: source.length });
    }
    source += input.source.slice(pos);
    const syntax = await trial.parse(source);
    if (!syntax?.complete || !trial.current()) return false;
    const file: SemanticFile = {
      uri,
      packageId: input.packageId,
      version: edits[0]?.version ?? null,
      writable: true,
      source,
      root: syntax.root,
      declarations: syntax.declarations,
      complete: true,
    };
    candidate.update(file);
  }
  const focus = declaration === undefined ? undefined : sites[declaration];
  if (!focus) return false;
  const selected = candidate
    .occurrences(focus.uri)
    .filter(
      (occ) =>
        occ.declaration &&
        focus.start <= occ.start &&
        occ.end <= focus.end &&
        occ.symbol?.name === name &&
        occ.symbol.kind === trial.target.kind,
    );
  const renamed = selected[0]?.symbol;
  if (!renamed || selected.length !== 1) return false;
  // Both lists are in document and source order. Alias spellings such as
  // Self can remain modeled references without requiring a textual edit.
  const occurrences = candidate.references(renamed.id, true);
  let i = 0;
  for (const site of sites) {
    while (i < occurrences.length) {
      const occ = occurrences[i];
      if (!occ || occ.uri > site.uri || (occ.uri === site.uri && occ.start >= site.start)) break;
      i++;
    }
    const found = occurrences[i++];
    if (!found || found.uri !== site.uri || found.start < site.start || found.end > site.end)
      return false;
  }
  return trial.current();
}
