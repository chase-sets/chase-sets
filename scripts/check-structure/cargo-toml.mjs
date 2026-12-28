// Reads the TOML that Cargo manifests and lockfiles use. The repository has no TOML parser among its
// dependencies. Whatever this one does not know throws, so a caller never judges a file it only half read:
// multi-line strings, dates with a space, duplicate keys and escapes that JSON lacks are all refused.
const SPACE = /[ \t]*/y;
const GAP = /(?:[ \t\r\n]|#[^\n]*)*/y;
const LINE_END = /[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y;
const KEY = /([A-Za-z0-9_-]+)|("(?:[^"\\\n]|\\[^\n])*")|'([^'\n]*)'/y;
const STRING = /("(?:[^"\\\n]|\\[^\n])*")|'([^'\n]*)'/y;
const BARE_VALUE = /[A-Za-z0-9+_.:-]+/y;

export class TomlError extends Error {
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

// Returns the root table and lineOf(table, key), the line where a table's key was written.
export function parseCargoToml(text) {
  const root = Object.create(null);
  const lines = new Map([[root, new Map()]]);
  let at = 0;
  let line = 1;
  let counted = 0;

  function here() {
    for (let next = text.indexOf("\n", counted); next !== -1 && next < at; next = text.indexOf("\n", counted)) {
      line += 1;
      counted = next + 1;
    }
    return line;
  }
  function fail(message) {
    throw new TomlError(message, here());
  }
  function take(pattern) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match;
  }
  function takeText(expected) {
    if (!text.startsWith(expected, at)) return false;
    at += expected.length;
    return true;
  }
  function newTable() {
    const table = Object.create(null);
    lines.set(table, new Map());
    return table;
  }
  function basicString(quoted) {
    try {
      return JSON.parse(quoted);
    } catch {
      return fail("a string holds an escape or character this reader does not know");
    }
  }
  function keyPath() {
    const keys = [];
    do {
      take(SPACE);
      const key = take(KEY) ?? fail("expected a key");
      keys.push(key[1] ?? key[3] ?? basicString(key[2]));
      take(SPACE);
    } while (takeText("."));
    return keys;
  }
  function descend(table, keys) {
    for (const key of keys) {
      if (table[key] === undefined) {
        table[key] = newTable();
        lines.get(table).set(key, here());
      }
      const next = Array.isArray(table[key]) ? table[key].at(-1) : table[key];
      if (!lines.has(next)) fail(`${key} is a value, not a table`);
      table = next;
    }
    return table;
  }
  function assign(table) {
    const keys = keyPath();
    const key = keys.pop();
    const target = descend(table, keys);
    if (target[key] !== undefined) fail(`${key} is set twice`);
    lines.get(target).set(key, here());
    if (!takeText("=")) fail("expected = after a key");
    take(SPACE);
    target[key] = value();
  }
  // Both kinds of list end the same way: a comma or the closing bracket after each item.
  function items(close, readItem) {
    take(GAP);
    while (!takeText(close)) {
      readItem();
      take(GAP);
      if (!takeText(",") && !text.startsWith(close, at)) fail(`expected , or ${close}`);
      take(GAP);
    }
  }
  function value() {
    if (text.startsWith('"""', at) || text.startsWith("'''", at))
      fail("multi-line strings are not read here, use a one-line string");
    const string = take(STRING);
    if (string) return string[2] ?? basicString(string[1]);
    if (takeText("[")) {
      const list = [];
      items("]", () => list.push(value()));
      return list;
    }
    if (takeText("{")) {
      const table = newTable();
      items("}", () => assign(table));
      return table;
    }
    const bare = (take(BARE_VALUE) ?? fail("expected a value"))[0];
    return bare === "true" ? true : bare === "false" ? false : Number(bare);
  }

  let table = root;
  for (take(GAP); at < text.length; take(GAP)) {
    if (takeText("[[")) {
      const keys = keyPath();
      const key = keys.pop();
      const parent = descend(root, keys);
      parent[key] ??= [];
      if (!Array.isArray(parent[key])) fail(`${key} is not a list of tables`);
      table = newTable();
      parent[key].push(table);
      if (!takeText("]]")) fail("a table header does not end");
    } else if (takeText("[")) {
      table = descend(root, keyPath());
      if (!takeText("]")) fail("a table header does not end");
    } else {
      assign(table);
    }
    if (!take(LINE_END)) fail("unexpected text at the end of a line");
  }
  return { root, lineOf: (owner, key) => lines.get(owner)?.get(key) ?? 1 };
}
