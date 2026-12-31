import type { Syntax, SyntaxNode } from "./syntax.js";

/** Compact representation for the private parser worker boundary only. */
export interface TreeMessage extends Omit<Syntax, "root" | "tokens"> {
  names: string[];
  data: Uint32Array<ArrayBuffer>;
}

// Sending the object graph through structured clone copies each child array
// and property. Transfer four words per node instead. The child count encodes
// the topology in preorder. The token flag keeps the same leaf identities.
export function packTree({ root, tokens, ...summary }: Syntax): TreeMessage {
  let used = 0;
  let token = 0;
  const names = [""];
  const ids = new Map<string, number>();
  let data = new Uint32Array(Math.max(64, tokens.length * 10));

  function id(value: string | undefined): number {
    if (value === undefined) return 0;
    let n = ids.get(value);
    if (n === undefined) {
      n = names.length;
      if (n > 65535) throw Error("Grammar exceeded transfer name table");
      names.push(value);
      ids.set(value, n);
    }
    return n;
  }

  function put(node: SyntaxNode) {
    if (used + 4 > data.length) {
      const next = new Uint32Array(data.length * 2);
      next.set(data);
      data = next;
    }
    data[used++] = node.start;
    data[used++] = node.end;
    data[used++] = id(node.type) | (id(node.field) << 16);
    const leaf = node === tokens[token];
    if (leaf) token++;
    data[used++] =
      (node.children.length << 4) |
      Number(node.named) |
      (node.error ? 2 : 0) |
      (node.missing ? 4 : 0) |
      (leaf ? 8 : 0);
    for (const child of node.children) put(child);
  }

  put(root);
  if (token !== tokens.length) throw Error("Unordered syntax leaves");
  return { names, data, ...summary };
}

export function unpackTree({ names, data, ...summary }: TreeMessage): Syntax {
  let next = 0;
  const tokens: SyntaxNode[] = [];
  function read(): number {
    const word = data[next++];
    if (word === undefined) throw Error("Truncated syntax tree");
    return word;
  }
  function get(): SyntaxNode {
    const start = read(),
      end = read(),
      name = read(),
      flags = read();
    const type = names[name & 65535];
    if (!type) throw Error("Unknown node type");
    const node: SyntaxNode = { type, start, end, named: !!(flags & 1), children: [] };
    const field = names[name >>> 16];
    if (field) node.field = field;
    if (flags & 2) node.error = true;
    if (flags & 4) node.missing = true;
    if (flags & 8) tokens.push(node);
    for (let count = flags >>> 4; count > 0; count--) node.children.push(get());
    return node;
  }
  return { root: get(), tokens, ...summary };
}
