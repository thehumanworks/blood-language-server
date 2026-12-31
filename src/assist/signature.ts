import type {
  ParameterInformation,
  SignatureHelp,
  SignatureInformation,
} from "vscode-languageserver-protocol";
import type { AssistContext } from "../assist.js";
import type { SemanticSymbol } from "../resolve.js";
import { child, identifier, pathAt, type SyntaxNode, spelling } from "../syntax.js";
import { before, cursorZone, previous, trivia, typeArgumentsStart } from "./cursor.js";
import { members } from "./members.js";
import { markup, shorten } from "./render.js";

interface Call {
  symbol: SemanticSymbol;
  implicit: boolean;
  debug: boolean;
  argument: number;
  labels: Set<string>;
}

// A typed argument list, once recognized by the parser, knows about optional
// newline separators and pipe closures with comma-separated binders.
function parsedArguments(context: AssistContext, open: SyntaxNode, fallback: number) {
  const labels = new Set<string>();
  const call = pathAt(context.syntax, open.start).at(-2);
  if (call?.type !== "call_expr" && call?.type !== "generic_call_expr") {
    return { argument: fallback, labels };
  }
  let argument = 0;
  let seen = false;
  const {
    offset,
    document: {
      source: { text },
    },
  } = context;
  for (const part of call.children) {
    if (
      part.start <= open.start ||
      part.start > offset ||
      (part.start === offset && part.type !== "argument") ||
      trivia(part)
    )
      continue;
    if (part.type === ",") {
      if (!labels.size) argument++;
      seen = false;
    } else if (part.type === "argument") {
      if (seen && !labels.size) argument++;
      const label = child(part, "label");
      if (label) labels.add(identifier(text, label));
      seen = true;
    } else if (part.error) return { argument: fallback, labels };
  }
  return { argument, labels };
}

const openers = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["${", "}"],
]);

/** Reverse scan modeled in spec/assist.py. Stop at the first named call,
 * even when its callee is unknown. Look through unfinished grouping only. */
export function callAt(context: AssistContext): Call | undefined {
  const {
    syntax,
    offset,
    index,
    document: {
      uri,
      source: { text },
    },
  } = context;
  const start = before(syntax, offset);
  const owed: string[] = [];
  let argument = 0;
  for (let i = start; i >= 0 && start - i < 8192; i--) {
    const token = syntax.tokens[i];
    if (!token || trivia(token)) continue;
    const { type } = token;
    if (type === ")" || type === "]" || type === "}") {
      owed.push(type);
      continue;
    }
    const close = openers.get(type);
    if (close && owed.length) {
      if (owed.pop() !== close) return;
      continue;
    }
    if (owed.length) continue;
    const generic = typeArgumentsStart(context, token);
    if (generic !== undefined) {
      i = before(syntax, generic) + 1;
      continue;
    }
    if (type === ",") argument++;
    if (type === ":" && previous(syntax, i - 1)?.type === "identifier") argument = 0;
    if (!close) continue;
    if (type === "(") {
      const last = previous(syntax, i - 1);
      if (!last || /[\r\n]/.test(text.slice(last.end, token.start))) {
        argument = 0;
        continue;
      }
      const angle = typeArgumentsStart(context, last);
      const name = angle === undefined ? last : previous(syntax, before(syntax, angle));
      if (name && (name.type === "identifier" || name.type === "raw_identifier")) {
        const hit = index.resolveAt(uri, name.start);
        if (hit?.declaration) return;
        const prev = previous(syntax, before(syntax, name.start));
        if (prev?.type === "fn" || prev?.type === "@") return;
        const dotted = prev?.type === ".";
        let symbol = hit?.symbol;
        let implicit = Boolean(hit?.implicitReceiver);
        // The syntax error around an unfinished '(' can drop the reference.
        if (!symbol) {
          const member = dotted ? members(context, prev) : undefined;
          const visible = member?.members ?? index.visibleAt(uri, name.start);
          const spelling = identifier(text, name);
          const candidates = visible.filter((s) => s.name === spelling);
          if (candidates.length !== 1) return;
          symbol = candidates[0];
          implicit = member?.kind === "value";
        }
        if (
          !symbol ||
          !["fn", "variant", "layer", "type", "parameter", "local"].includes(symbol.kind)
        )
          return;
        return {
          symbol,
          implicit,
          debug: !dotted && symbol.qualifiedName === "std.dbg",
          ...parsedArguments(context, token, argument),
        };
      }
    }
    argument = 0;
  }
}

// Read callback parameter boundaries from the declaration, where tuple types
// and type arguments can both contain commas.
function callback(context: AssistContext, symbol: SemanticSymbol) {
  if (symbol.uri !== context.document.uri) return;
  const path = pathAt(context.syntax, symbol.selection.start);
  const decl = path.findLast((n) => n.type === "parameter" || n.type === "let_statement");
  const type = decl && child(decl, "type");
  if (
    !type ||
    !["fn_type", "single_closure_type", "pipe_closure_type", "closure_type"].includes(type.type)
  )
    return;
  return type.children
    .filter(
      (n) =>
        n.named &&
        !trivia(n) &&
        n.field !== "return" &&
        (type.type === "fn_type" || n.type === "closure_type_parameter" || n.field === "parameter"),
    )
    .map((n) => spelling(context.document.source.text, n));
}

function display(context: AssistContext, call: Call): SignatureInformation | null {
  const { symbol, debug, implicit } = call;
  let params = symbol.parameters?.map((p) => p.label);
  let label = symbol.signature;
  if (symbol.kind === "type" && symbol.type && /\bwhere\b/.test(label ?? "")) {
    params = [symbol.type];
    label = `${symbol.qualifiedName}(${symbol.type}) -> ${symbol.qualifiedName}`;
  }
  if (symbol.kind === "parameter" || symbol.kind === "local") {
    params = callback(context, symbol);
    label = `${symbol.name}: ${symbol.type}`;
  }
  if (!params && symbol.kind === "variant") {
    // In Blood a sole named field can be supplied positionally.
    const fields = context.index.membersOf(symbol.id).filter((s) => s.kind === "field");
    const field = fields[0];
    if (fields.length !== 1 || !field?.signature || field.private) return null;
    params = [field.signature];
    label = `${symbol.qualifiedName}(${field.signature})`;
  }
  if (!params || !label || label.length > 16384) return null;
  if (debug && params.length === 2) {
    // Bare dbg takes one operand. The compiler injects the source location.
    params = params.slice(0, 1);
    label = `dbg(${params[0]}) -> T`;
  }
  if (implicit) {
    const receiver = params.shift();
    if (!receiver) return null;
    const first = label.indexOf(receiver);
    const end = params[0]
      ? label.indexOf(params[0], first + receiver.length)
      : first + receiver.length;
    if (first < 0 || end < first) return null;
    label = label.slice(0, first) + label.slice(end);
  }
  let from =
    symbol.kind === "parameter" || symbol.kind === "local"
      ? label.indexOf(":") + 1
      : label.indexOf("(") + 1;
  const parameters: ParameterInformation[] = params.map((param) => {
    const start = label.indexOf(param, from);
    if (start < 0 || !context.labelOffsetSupport) return { label: param };
    from = start + param.length;
    return { label: [start, from] };
  });
  const result: SignatureInformation = { label, parameters };
  if (symbol.documentation)
    result.documentation = markup(context, shorten(symbol.documentation, 4096));
  return result;
}

export function signatureHelp(context: AssistContext): SignatureHelp | null {
  if (cursorZone(context) !== "code") return null;
  const call = callAt(context);
  if (!call) return null;
  const info = display(context, call);
  if (!info) return null;
  const count = info.parameters?.length ?? 0;
  const result: SignatureHelp = { signatures: [info], activeSignature: 0 };
  if (count) result.activeParameter = Math.min(call.argument, count - 1);
  return result;
}
