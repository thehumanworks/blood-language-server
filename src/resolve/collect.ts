import {
  child,
  type Declaration,
  identifier,
  type SyntaxNode as Node,
  type Span,
  spelling,
} from "../syntax.js";
import {
  type Binding,
  type Hint,
  join,
  leaf,
  nominal,
  type Path,
  parent,
  type Role,
  type SemanticFile,
  span,
  type Unit,
  type Word,
} from "./model.js";

const names = new Set(["identifier", "raw_identifier", "scalar_type", "self", "self_type"]);
const trivia = new Set(["doc_comment", "line_comment"]);
const wrappers = new Set(["primary", "statement", "tuple_expr"]);

function children(node: Node) {
  return node.children.filter((c) => c.named && !trivia.has(c.type));
}

function unwrap(node: Node) {
  let current = node;
  while (wrappers.has(current.type)) {
    const parts = children(current);
    if (parts.length !== 1 || !parts[0]) break;
    current = parts[0];
  }
  return current;
}

function operator(node: Node) {
  return node.children.find((c) => !c.named)?.type;
}

// A lowercase dotted owner is absolute unless the current file declares
// the matching type in this namespace, including a later declaration.
function declarations(file: SemanticFile): Binding[] {
  const result: Binding[] = [];
  const owners = new Set<string>();
  const ns = (d: Declaration) => d.namespace || file.defaultNamespace || "";
  const qualify = (d: Declaration) => {
    const name = d.name;
    if (
      d.kind === "test" ||
      d.kind === "prop" ||
      !name.includes(".") ||
      /^[A-Z]/.test(name) ||
      owners.has(join(ns(d), parent(name)))
    )
      return join(ns(d), name);
    return name;
  };
  const types = file.declarations
    .filter((d) => nominal(d) && (d.kind !== "type" || /\bwhere\b/.test(d.signature)))
    .sort((a, b) => a.name.length - b.name.length);
  for (const type of types) owners.add(qualify(type));

  function register(d: Declaration, owner?: Binding) {
    const { children, name: declared, ...rest } = d;
    const qualifiedName = owner
      ? join(owner.qualifiedName, declared)
      : d.kind === "namespace"
        ? declared
        : qualify(d);
    const binding: Binding = {
      ...rest,
      declared,
      uri: file.uri,
      namespace: ns(d),
      qualifiedName,
      name: d.kind === "test" || d.kind === "prop" ? declared : leaf(declared),
      id: `${file.uri}#${d.selection.start}:${result.length}`,
      ...(owner && { ownerId: owner.id }),
    };
    result.push(binding);
    for (const nested of children) register(nested, binding);
  }
  for (const d of file.declarations) register(d);
  return result;
}

export function collect(file: SemanticFile): Unit {
  const unit: Unit = {
    uri: file.uri,
    packageId: file.packageId,
    version: file.version,
    writable: file.writable,
    complete:
      file.complete !== false &&
      ((!!file.root && file.source !== undefined) ||
        (!file.writable && file.packageId === "blood-stdlib")),
    source: file.source ?? "",
    globals: declarations(file),
    locals: [],
    paths: [],
    opaque: [],
    entries: [],
  };
  // Avoid unbounded prefix enumeration on generated or malformed dotted names.
  if (
    unit.globals.some(
      (b) => b.qualifiedName.length > 16512 || b.qualifiedName.split(".", 129).length > 128,
    )
  ) {
    unit.complete = false;
    unit.globals = unit.globals.filter(
      (b) => b.qualifiedName.length <= 16512 && b.qualifiedName.split(".", 129).length <= 128,
    );
  }
  if (file.root && file.source !== undefined) new Collector(unit).walk(file.root);
  return unit;
}

class Collector {
  private readonly bindings: Map<number, Binding>;
  private item: Binding | undefined;
  private block: Span | undefined;
  private readonly text: string;

  constructor(private readonly unit: Unit) {
    this.text = unit.source;
    this.bindings = new Map(unit.globals.map((b) => [b.start, b]));
  }

  private word(n: Span): Word {
    return { ...span(n), name: identifier(this.text, n) };
  }

  private words(node: Node): Word[] {
    const parts: Word[] = [];
    for (const c of children(node)) {
      if (names.has(c.type)) parts.push(this.word(c));
      else if (c.type === "path_segment" || c.type === "type_segment") parts.push(...this.words(c));
      else if (c.type === "type_arguments") this.walk(c);
    }
    return parts;
  }

  private path(role: Role, parts: Word[], receiver?: Hint): Path | undefined {
    if (!parts.length) return;
    // Only a bounded number of cuts can be tried for one dotted name.
    if (parts.length > 128) {
      this.unit.complete = false;
      return;
    }
    const path: Path = { parts, role, receiver, item: this.item };
    this.unit.paths.push(path);
    return path;
  }

  private opaque(node: Node) {
    if (names.has(node.type) || node.type === "interpolation_name") {
      const w = this.word(node);
      this.unit.opaque.push({ ...w, name: w.name.replace(/^\$/, "") });
    }
    for (const c of children(node)) this.opaque(c);
  }

  private bind(
    name: Word,
    scopes: Span[],
    group: number,
    kind: "parameter" | "typeParameter" | "local",
    type?: string,
    inferred?: Hint,
  ) {
    if (!name.name || spelling(this.text, name) === "_") return;
    if (!type && inferred && "type" in inferred) type = inferred.type;
    // Recovery supplies missing closing tokens at a zero-width EOF. The
    // insertion position itself is still inside the unfinished scope.
    if (!this.unit.complete) {
      scopes = scopes.map((r) => {
        const end = this.text.length;
        // An unfinished dot often becomes an ERROR sibling of a match arm.
        if (r.end === end || (end - r.end <= 128 && /^\s*\.\s*$/.test(this.text.slice(r.end)))) {
          return { ...r, end: end + 1 };
        }
        return r;
      });
    }
    const binding: Binding = {
      ...name,
      kind,
      scopes,
      group,
      declared: name.name,
      private: false,
      uri: this.unit.uri,
      selection: span(name),
      namespace: this.item?.namespace ?? "",
      qualifiedName: name.name,
      id: `${this.unit.uri}#local:${name.start}`,
      ...(this.item && { ownerId: this.item.id }),
      ...(type && { type }),
      ...(inferred && { inferred }),
    };
    this.unit.locals.push(binding);
    return binding;
  }

  private annotated(n: Node): string | undefined {
    const type = child(n, "type");
    return type && spelling(this.text, type);
  }

  private attribute(node: Node, current: Binding) {
    const start = this.unit.opaque.length;
    this.opaque(node);
    const [name, ...rest] = this.unit.opaque.slice(start).map((w) => w.name);
    if (!name) return;
    if (
      ["export", "c_fn", "intrinsic", "c_symbol", "objc", "objc_class", "objc_super"].includes(name)
    ) {
      current.external = true;
    }
    if (name !== "derive") return;
    // These derivations observe the spelling of fields, variants or the
    // enclosing type. A rename is not a wire-format or ABI migration.
    if (
      rest.some((n) =>
        ["Json", "JsonSchema", "Show", "Name", "FromName", "Enum", "BitFlags", "SoA"].includes(n),
      ) ||
      (rest.includes("cli") && (rest.includes("Value") || rest.includes("Command")))
    ) {
      current.derivedNames = true;
    }
    if (rest.includes("JsonSchema") || rest.includes("Show")) current.external = true;
  }

  private itemNode(node: Node) {
    const before = this.item;
    const current = this.bindings.get(node.start);
    if (current) this.item = current;
    const body = child(node, "body");
    const parts = children(node);
    // A contract ending in a name can absorb the function's body as
    // a struct literal in the recovery grammar, without an ERROR node.
    if (
      node.type === "fn_item" &&
      !body &&
      parts.some((c) => c.type === "requires_clause" || c.type === "ensures_clause")
    ) {
      this.unit.complete = false;
      this.opaque(node);
      this.item = before;
      return;
    }
    const qualifiers = parts.filter((c) => c.field === "name" && names.has(c.type)).slice(0, -1);
    if (qualifiers.length)
      this.path(
        "owner",
        qualifiers.map((n) => this.word(n)),
      );
    if (current && node.type === "impl_item") {
      const type = this.annotated(node);
      if (type) current.implType = type;
    }
    if (current && before?.implType) current.implType = before.implType;
    if (node.type === "layer_item") {
      // Initializers can see earlier state. All operations capture the final
      // state, even when an operation is written before its declaration.
      const methods: Span[] = [];
      let ranges = 0;
      for (const child of parts) {
        if (child.type === "fn_item") methods.push(span(child));
        if (child.type !== "let_member") continue;
        const state = this.bindings.get(child.start);
        if (!state) continue;
        ranges += methods.length + 1;
        // Bound generated interval storage even when a synthetic layer
        // alternates thousands of methods with state declarations.
        if (ranges > parts.length * 32) {
          this.unit.complete = false;
          continue;
        }
        state.scopes = [...methods, { start: child.end, end: node.end }];
        state.group = node.start;
      }
    }
    for (const part of parts) {
      if (part.field === "name" || part.type === "visibility") continue;
      if (part.type === "attribute" && current) {
        this.attribute(part, current);
      } else if (node.type === "test_item" && part.type === "assignment_expr") {
        this.provider(part);
      } else if (part.type === "parameters") {
        const scopes = parts
          .filter(
            (n) =>
              n === body ||
              ["requires_clause", "ensures_clause", "from_clause", "guard"].includes(
                n.field ?? n.type,
              ),
          )
          .map(span);
        if (node.type === "layer_item") scopes.push({ start: part.end, end: node.end });
        // A default expression is evaluated outside the parameter scope.
        for (const p of children(part)) {
          const name = child(p, "name");
          if (name) this.bind(this.word(name), scopes, part.start, "parameter", this.annotated(p));
          for (const c of children(p)) if (c !== name) this.walk(c);
        }
      } else if (part.type === "type_parameters") {
        for (const param of children(part)) {
          const name = child(param, "name");
          const parameter =
            name && this.bind(this.word(name), [span(node)], part.start, "typeParameter");
          if (current && parameter) {
            current.generics ??= [];
            current.generics.push(parameter.name);
          }
          const bounds = children(param).filter((n) => n.type === "type_path");
          if (parameter && bounds.length === 1 && bounds[0]) {
            const bound = spelling(this.text, bounds[0]);
            if (!bound.includes("<")) parameter.bound = bound;
          }
          for (const c of children(param)) if (c !== name) this.walk(c);
        }
      } else if (part.type === "where_clause") {
        this.walk(part, undefined, "type");
      } else {
        const expected = part === body || part.field === "value" ? current?.type : undefined;
        this.walk(part, expected ? { type: expected } : undefined);
      }
    }
    this.item = before;
  }

  private blockNode(node: Node, expected?: Hint, callback?: Path) {
    const previous = this.block;
    this.block = span(node);
    const parts = children(node);
    for (const c of parts) {
      if (c.type === "block_params") {
        const params = children(c);
        let position = 0;
        for (let i = 0; i < params.length; i++) {
          const p = params[i];
          if (p?.field === "name") {
            const type = params[i + 1];
            this.bind(
              this.word(p),
              [{ start: c.end, end: node.end }],
              c.start,
              "parameter",
              type?.field === "type" ? spelling(this.text, type) : undefined,
              callback && { callback, position: position++ },
            );
          } else if (p) this.walk(p);
        }
      } else {
        this.walk(c, c === parts.at(-1) ? expected : undefined);
      }
    }
    this.block = previous;
  }

  private binderList(node: Node, kind: "loop_state" | "closure_parameter") {
    const body = child(node, "body");
    for (const p of children(node)) {
      if (p.type !== kind) {
        this.walk(p);
        continue;
      }
      const name = child(p, "name");
      const value = child(p, "value");
      const hint = this.walk(value);
      if (name && body) {
        this.bind(
          this.word(name),
          [span(body)],
          node.start,
          kind === "loop_state" ? "local" : "parameter",
          this.annotated(p),
          hint,
        );
      }
      for (const c of children(p)) if (c !== name && c !== value) this.walk(c);
    }
  }

  private condition(n: Node | undefined, truth: Span[], falsity: Span[] = []): void {
    if (!n) return;
    const node = unwrap(n);
    const op = operator(node);
    const left = child(node, "left");
    const right = child(node, "right");
    if (node.type === "binary_expr" && left && right) {
      if (op === "is") {
        this.pattern(right, truth, this.walk(left), true);
        return;
      }
      if (op === "&&" || op === "||") {
        const and = op === "&&";
        this.condition(
          left,
          and ? [...truth, span(right)] : [],
          and ? [] : [...falsity, span(right)],
        );
        this.condition(right, and ? truth : [], and ? [] : falsity);
        return;
      }
    }
    if (node.type === "unary_expr" && op === "!") {
      const sub = children(node)[0];
      if (sub && operator(unwrap(sub)) === "is") {
        this.condition(sub, falsity);
        return;
      }
    }
    if (node.type === "binary_expr") {
      const hint = this.walk(left);
      this.walk(right, op === "==" || op === "!=" ? hint : undefined);
    } else this.walk(node);
  }

  private pattern(
    n: Node | undefined,
    scopes: Span[],
    hint: Hint | undefined,
    test: boolean,
    type?: string,
    group = n?.start ?? -1,
  ): void {
    if (!n) return;
    const node = unwrap(n);
    const parts = children(node);
    if (node.type === "path") {
      const words = this.words(node);
      const first = words[0];
      if (first && words.length === 1 && (!test || !/^[A-Z]/.test(first.name))) {
        const binder = this.bind(first, scopes, group, "local", type, hint);
        if (binder && test) binder.pattern = true;
      } else {
        this.path("pattern", words, hint);
      }
    } else if (node.type === "binary_expr" && operator(node) === "|") {
      const first = this.unit.locals.length;
      this.pattern(child(node, "left"), scopes, hint, test, type, group);
      const left = this.unit.locals.slice(first);
      this.pattern(child(node, "right"), scopes, hint, test, type, group);
      const right = this.unit.locals.splice(first + left.length);
      const names = new Map(left.map((b) => [b.name, b]));
      if (left.length !== right.length || names.size !== left.length) this.unit.complete = false;
      for (const other of right) {
        const original = names.get(other.name);
        if (!original || original.shorthand !== other.shorthand) {
          this.unit.complete = false;
          continue;
        }
        names.delete(other.name);
        original.alternateDeclarations ??= [];
        original.alternateDeclarations.push(
          other.selection,
          ...(other.alternateDeclarations ?? []),
        );
      }
    } else if (node.type === "construct_expr") {
      this.construct(node, hint, { test, group, scopes });
    } else if (node.type === "call_expr") {
      const variant = this.walk(child(node, "function"), hint, "pattern");
      let index = 0;
      for (const p of parts) {
        if (p.type !== "argument") continue;
        const payload =
          variant && "parts" in variant ? { variant, source: hint, index } : undefined;
        this.pattern(child(p, "value"), scopes, payload, test, undefined, group);
        index++;
      }
    } else if (node.type === "implicit_variant") {
      this.path("variant", this.words(node), hint);
    } else if (["tuple_expr", "list_expr", "spread"].includes(node.type)) {
      for (const p of parts) this.pattern(p, scopes, undefined, test, undefined, group);
    } else {
      this.opaque(node);
    }
  }

  private construct(
    node: Node,
    expected?: Hint,
    pattern?: { test: boolean; group: number; scopes: Span[] },
  ): Hint | undefined {
    const parts = children(node);
    const head = parts.find((p) => p.type !== "field_initializer");
    const owner = this.walk(head, expected, "owner") ?? expected;
    for (const f of parts) {
      if (f.type !== "field_initializer") continue;
      const name = child(f, "name");
      const value = child(f, "value");
      if (!name) {
        for (const p of children(f)) this.walk(p);
        continue;
      }
      const word = this.word(name);
      const field = this.path("field", [word], owner);
      if (field && !value) {
        field.shorthand = true;
        if (pattern) field.patternShorthand = true;
      }
      if (value) {
        if (pattern)
          this.pattern(value, pattern.scopes, field, pattern.test, undefined, pattern.group);
        else this.walk(value, field);
      } else if (pattern) {
        const binder = this.bind(word, pattern.scopes, pattern.group, "local", undefined, field);
        if (binder) binder.shorthand = true;
      } else {
        const ref = this.path("value", [word]);
        if (ref) ref.shorthand = true;
      }
    }
    return owner;
  }

  private call(node: Node, expected?: Hint): Hint | undefined {
    const callee = this.walk(child(node, "function"), expected);
    const path = callee && "parts" in callee ? callee : undefined;
    if (path) {
      path.call = true;
      if (node.type === "generic_call_expr") {
        path.explicitTypes = true;
        const args = node.children.find((c) => c.type === "type_arguments");
        if (args) path.typeArgs = children(args).map((c) => spelling(this.text, c));
      }
    }
    let argument = 0;
    for (const c of children(node)) {
      if (c.field === "function") continue;
      if (c.type !== "argument") {
        if (c.field === "body" && c.type === "block") this.blockNode(c, undefined, path);
        else this.walk(c);
        continue;
      }
      const label = child(c, "label");
      const value = child(c, "value");
      // A labeled argument list is one inferred structure, not parameter names.
      const hint = path && { callee: path, argument };
      const field = label ? this.path("field", [this.word(label)], hint) : undefined;
      if (value) this.walk(value, field ?? hint);
      else this.walk(c);
      if (!label) argument++;
    }
    return callee;
  }

  private clause(node: Node, role: Role) {
    let path: Word[] = [];
    let dot = false;
    for (const c of node.children) {
      if (c.type === ".") dot = true;
      else if (c.type === "brace_list") this.clause(c, role);
      else if (names.has(c.type)) {
        if (!dot && path.length) {
          this.path(role, path);
          path = [];
        }
        path.push(this.word(c));
        dot = false;
      } else if (c.named && !trivia.has(c.type)) this.walk(c, undefined, role);
    }
    this.path(role, path);
  }

  private manifest(node: Node) {
    for (const f of children(node)) {
      const name = child(f, "name");
      if (!name || identifier(this.text, name) !== "entry") continue;
      const value = child(f, "value");
      try {
        const entry: unknown = JSON.parse(value ? spelling(this.text, value) : "");
        this.unit.entries.push(typeof entry === "string" ? entry.replaceAll("r#", "") : "*");
      } catch {
        this.unit.entries.push("*");
      }
    }
  }

  private provider(node: Node) {
    // The service on the left is looked up in an empty lexical scope.
    this.walk(child(node, "left"), undefined, "owner");
    this.walk(child(node, "right"));
  }

  private branches(node: Node, expected?: Hint) {
    const body = child(node, "then") ?? child(node, "body");
    const condition = child(node, "condition");
    this.condition(condition, body ? [span(body)] : []);
    for (const c of children(node)) if (c !== condition) this.walk(c, expected);
  }

  private iteration(node: Node) {
    const body = child(node, "body") ?? child(node, "item");
    const filter = child(node, "filter");
    const iterable = child(node, "iterable") ?? child(node, "source");
    const element = this.walk(iterable);
    const pat = child(node, "pattern");
    const scopes = body ? [span(body)] : [];
    this.pattern(
      pat,
      filter ? [...scopes, span(filter)] : scopes,
      element && { element },
      false,
      this.annotated(node),
    );
    this.condition(filter, scopes);
    for (const c of children(node)) if (c !== pat && c !== filter && c !== iterable) this.walk(c);
  }

  private arms(node: Node, expected?: Hint) {
    const scrutinee = child(node, "value");
    const hint = this.walk(scrutinee);
    for (const c of children(node)) {
      if (c === scrutinee) continue;
      if (c.type !== "match_arm" && c.type !== "catch_arm") {
        this.walk(c);
        continue;
      }
      const pat = child(c, "pattern");
      const guard = child(c, "guard");
      const value = child(c, "value");
      const scopes = value ? [span(value)] : [];
      if (guard) scopes.push(span(guard));
      this.pattern(pat, scopes, node.type === "match_expr" ? hint : undefined, true);
      this.walk(guard);
      this.walk(value, expected);
    }
  }

  walk(node: Node | undefined, expected?: Hint, role: Role = "value"): Hint | undefined {
    if (!node) return;
    if (node.error || node.missing) this.unit.complete = false;
    switch (node.type) {
      case "namespace_item":
        return;
      case "manifest_item":
        this.manifest(node);
        return;
      case "let_member":
      case "field":
      case "variant":
        this.itemNode(node);
        return;
      case "quote_expr":
      case "dollar_hole":
      case "attribute":
        this.opaque(node);
        return;
      case "path":
        return this.path(role, this.words(node), expected);
      case "type_path":
        return this.path("type", this.words(node));
      case "scalar_type":
      case "self_type":
        return this.path("type", [this.word(node)]);
      case "self":
        return this.path("value", [this.word(node)]);
      case "implicit_variant":
        return this.path("variant", this.words(node), expected);
      case "interpolation_name": {
        const path = this.path("value", [this.word({ start: node.start + 1, end: node.end })]);
        if (path) path.interpolation = true;
        return path;
      }
      case "from_clause":
        this.clause(node, "from");
        return;
      case "brace_list":
        this.clause(node, "type");
        return;
      case "identifier":
      case "raw_identifier":
        this.opaque(node);
        return;
      case "block":
        this.blockNode(node, expected);
        return;
      case "let_statement": {
        const value = child(node, "value");
        const type = this.annotated(node);
        const hint = this.walk(value, type ? { type } : undefined);
        this.walk(child(node, "otherwise"));
        this.walk(child(node, "type"));
        const pat = child(node, "pattern");
        const scope = this.block ?? node;
        const test =
          !!pat &&
          (pat.type === "tuple_expr" ||
            unwrap(pat).type !== "path" ||
            node.children.some((c) => c.type === "assert"));
        this.pattern(pat, [{ start: node.end, end: scope.end }], hint, test, type);
        return;
      }
      case "for_expr":
      case "comprehension":
        this.iteration(node);
        return;
      case "loop_expr":
        this.binderList(node, "loop_state");
        return;
      case "closure":
        this.binderList(node, "closure_parameter");
        return;
      case "while_expr":
      case "if_expr":
        this.branches(node, expected);
        return;
      case "binary_expr":
        this.condition(node, []);
        return;
      case "match_expr":
      case "try_expr":
      case "catch_expr":
        this.arms(node, expected);
        return;
      case "construct_expr":
        return this.construct(node, expected);
      case "call_expr":
      case "generic_call_expr":
      case "call_block_expr":
        return this.call(node, expected);
      case "index_expr": {
        const element = this.walk(child(node, "object"));
        const index = child(node, "index");
        this.walk(index);
        if (
          !index ||
          index.type === "spread" ||
          node.children.some((c) => c.type === "..") ||
          (index.type === "binary_expr" && ["..", "..="].includes(operator(index) ?? ""))
        )
          return;
        return element && { element };
      }
      case "member_expr":
      case "applied_member_expr": {
        const object = this.walk(child(node, "object"), undefined, role);
        const prop = child(node, "property");
        for (const c of children(node)) if (c.type === "type_arguments") this.walk(c);
        if (!prop || !names.has(prop.type)) {
          this.walk(prop);
          return;
        }
        const word = this.word(prop);
        if (
          object &&
          "parts" in object &&
          object.role === role &&
          !object.call &&
          object.parts.length < 128
        ) {
          if (node.type === "applied_member_expr") object.explicitTypes = true;
          object.parts.push(word);
          return object;
        }
        return this.path("member", [word], object);
      }
      case "provide_expr":
        for (const c of children(node)) {
          if (c.type === "assignment_expr") this.provider(c);
          else this.walk(c, c.field === "body" ? expected : undefined);
        }
        return;
      case "assignment_expr": {
        const [lhs, rhs] = children(node);
        const target = this.walk(lhs);
        if (target && "parts" in target) target.write = true;
        this.walk(rhs, target);
        return;
      }
      case "list_expr":
        for (const p of children(node)) this.walk(p);
        return;
      case "raw_string":
      case "string":
      case "block_string":
        for (const p of children(node)) this.walk(p);
        return { type: "str" };
      case "boolean":
      case "true":
      case "false":
        return { type: "bool" };
      case "number": {
        const type = /([iuf](?:8|16|32|64))$/.exec(spelling(this.text, node))?.[1];
        return type ? { type } : undefined;
      }
      case "return_expr":
        this.walk(children(node)[0], this.item?.type ? { type: this.item.type } : undefined);
        return;
    }
    if (node.type.endsWith("_item")) {
      this.itemNode(node);
      return;
    }
    const parts = children(node);
    let result: Hint | undefined;
    for (const c of parts) {
      const hint = this.walk(c, expected, role);
      if (parts.length === 1 || (c === parts[0] && node.type.startsWith("applied_"))) result = hint;
    }
    return result;
  }
}
