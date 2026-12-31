import type {
  CodeAction,
  CodeActionParams,
  Diagnostic,
  Range,
  TextEdit,
  WorkspaceEdit,
} from "vscode-languageserver-protocol";
import { canUseBareIdentifier } from "./resolve/names.js";
import type { Span, Syntax, SyntaxNode } from "./syntax.js";
import type { Overlay } from "./text.js";

const fix = "quickfix";
const rewrite = "refactor.rewrite";
export const actionKinds = [fix, rewrite];

function touches(selection: Span, span: Span): boolean {
  return selection.start === selection.end
    ? span.start <= selection.start && selection.start <= span.end
    : selection.start < span.end && span.start < selection.end;
}

function reportKey(code: string, { start, end }: Range) {
  return `${code}/${start.line}/${start.character}/${end.line}/${end.character}`;
}

interface Proposal {
  title: string;
  target: Span;
  newText: string;
  binding?: { extent: Span; marker: Span };
  code?: "old_syntax" | "syntax_error";
}

/** Only a hole parsed in an ordinary expression string can change spelling. */
function interpolation(node: SyntaxNode, text: string): Proposal | undefined {
  const braced = node.type === "interpolation_expression";
  const name = text.slice(node.start + (braced ? 2 : 1), node.end - (braced ? 1 : 0));
  if (!canUseBareIdentifier(name)) return;
  // A shorter spelling must not consume the following literal. Keep braces
  // when they disambiguate adjacent member-like text for the reader.
  if (braced && /^(?:[\w#]|\.[A-Za-z_])/.test(text.slice(node.end, node.end + 2))) return;
  return {
    title: braced ? "Simplify string interpolation" : "Add braces to string interpolation",
    target: node,
    newText: braced ? `$${name}` : `\${${name}}`,
  };
}

/** The grammar may recover 'let mut x' by treating mut as the name and x as an error. */
function binding(node: SyntaxNode, text: string): Proposal | undefined {
  const match = /^(let[ \t]+(?:assert[ \t]+)?)mut\b([ \t]*)(?:\.|\(|\[|(?:r#)?[A-Za-z_]\w*)/.exec(
    text.slice(node.start, node.end),
  );
  if (!match?.[1] || match[2] === undefined) return;
  const start = node.start + match[1].length;
  const extent = { start: node.start, end: node.start + match[0].length };
  return {
    title: "Remove obsolete mut from binding",
    target: { start, end: start + 3 + match[2].length },
    binding: { extent, marker: { start, end: start + 3 } },
    code: "old_syntax",
    newText: "",
  };
}

function proposal(
  node: SyntaxNode,
  parent: SyntaxNode | undefined,
  inLoop: boolean,
  text: string,
): Proposal | undefined {
  switch (node.type) {
    case "let_statement":
      return binding(node, text);
    case "assignment_expr":
      if (parent?.type === "statement" && /^_[ \t]*=(?!=)/.test(text.slice(node.start, node.end))) {
        return {
          title: "Discard the value with let _",
          target: { start: node.start, end: node.start + 1 },
          newText: "let _",
          code: "syntax_error",
        };
      }
      return;
    case "primary": {
      if (node.end - node.start > 6) return;
      const word = text.slice(node.start, node.end);
      if (word === "recur" && inLoop && parent?.type === "call_expr" && node.field === "function") {
        return {
          title: "Continue the loop with new arguments",
          target: node,
          newText: "continue",
          code: "old_syntax",
        };
      }
    }
  }
}

// The grammar recovers these obsolete forms as adjacent statements. Require
// the next statement to be the expected block or binding on the same line.
function adjacent(
  first: SyntaxNode,
  next: SyntaxNode | undefined,
  text: string,
): Proposal | undefined {
  if (first.type !== "statement" || next?.type !== "statement" || first.end - first.start !== 6)
    return;
  const word = text.slice(first.start, first.end);
  if (word !== "region" && word !== "assert") return;
  if (!/^[ \t]*$/.test(text.slice(first.end, next.start))) return;
  const head = next.children[0];
  if (word === "region" && head?.type === "block") {
    return {
      title: "Provide std.mem.Arena",
      target: first,
      newText: "provide { std.mem.Arena }",
      code: "old_syntax",
    };
  }
  if (
    word === "assert" &&
    head?.type === "let_statement" &&
    !head.children.some((n) => n.field === "otherwise" || n.type === "assert")
  ) {
    return {
      title: "Use let assert for a checked binding",
      target: { start: first.start, end: next.start + 3 },
      newText: "let assert",
      code: "syntax_error",
    };
  }
}

/**
 * Derive edits from this snapshot alone. Client-reported messages and ranges
 * may refer to a different version and never authorize an edit.
 */
export function codeActions(
  document: Overlay,
  syntax: Syntax,
  params: CodeActionParams,
  diagnostics: readonly Diagnostic[],
  documentChanges: boolean,
): CodeAction[] {
  const { source, uri, version } = document;
  const selection = source.span(params.range);
  const allowed = (kind: string) =>
    params.context.only?.some(
      (prefix) => prefix === "" || kind === prefix || kind.startsWith(`${prefix}.`),
    ) ?? true;
  const quick = allowed(fix);
  const refactor = allowed(rewrite) && syntax.complete;
  const result: CodeAction[] = [];
  if ((!quick && !refactor) || uri !== params.textDocument.uri) return result;

  const reports = new Map<string, Diagnostic>();
  if (quick) {
    for (const diagnostic of diagnostics) {
      if (
        diagnostic.source === "blood" &&
        (diagnostic.code === "old_syntax" || diagnostic.code === "syntax_error")
      ) {
        reports.set(reportKey(diagnostic.code, diagnostic.range), diagnostic);
      }
    }
  }

  function add(p: Proposal) {
    const focus = p.binding?.extent ?? p.target;
    const marker = p.binding?.marker ?? p.target;
    if (!touches(selection, focus)) return;
    const current = p.code ? reports.get(reportKey(p.code, source.range(marker))) : undefined;
    if (!syntax.complete && !current) {
      // Only accept the well-understood extra error on a retired binding.
      if (!p.binding || syntax.diagnostics.length !== 1) return;
      const issue = syntax.diagnostics[0];
      if (issue?.code !== "syntax.error" || issue.start < focus.start || issue.end > focus.end)
        return;
    }
    const edits: TextEdit[] = [{ range: source.range(p.target), newText: p.newText }];
    const edit: WorkspaceEdit = documentChanges
      ? { documentChanges: [{ textDocument: { uri, version }, edits }] }
      : { changes: { [uri]: edits } };
    const action: CodeAction = { title: p.title, kind: p.code ? fix : rewrite, edit };
    if (current) action.diagnostics = [current];
    result.push(action);
  }

  function visit(node: SyntaxNode, parent?: SyntaxNode, inLoop = false) {
    if (result.length >= 64 || !touches(selection, node) || node.missing || node.error) return;
    switch (node.type) {
      case "manifest_item":
      case "attribute":
      case "quote_expr":
      case "tagged_string":
        return;
      case "interpolation_name":
      case "interpolation_expression":
        if (refactor && parent?.type === "string") {
          const action = interpolation(node, source.text);
          if (action) add(action);
        }
        break;
      case "for_expr":
      case "while_expr":
      case "closure":
      case "call_block_expr":
        inLoop = false;
        break;
      default:
        if (quick) {
          const action = proposal(node, parent, inLoop, source.text);
          if (action) add(action);
        }
    }
    for (const [i, child] of node.children.entries()) {
      if (result.length >= 64) return;
      if (quick && node.type === "block") {
        const action = adjacent(child, node.children[i + 1], source.text);
        if (action) add(action);
      }
      visit(child, node, node.type === "loop_expr" ? child.field === "body" : inLoop);
    }
  }
  visit(syntax.root);
  return result;
}
