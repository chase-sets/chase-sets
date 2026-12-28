// Rust opens PostgreSQL connections only through the connector in CONNECTOR_DIR, which verifies TLS and is
// itself pinned by hash in managed-postgres-client-policy.mjs. This rule reads every other tracked Rust
// source, Cargo manifest and Cargo lockfile and refuses whatever could open a connection another way, or
// that it cannot read. It does not try to stop code that hides a call on purpose, such as a macro that
// glues a name together or a hand-written wire protocol. Review does that.
import path from "node:path";
import { parseCargoToml } from "./cargo-toml.mjs";

export const CLI_NAMES = "psql|pg_dump|pg_restore|pg_dumpall";

const CONNECTOR = "chase-sets-managed-postgres";
const CONNECTOR_DIR = "infrastructure/event-core-postgres/native";
const CONNECTOR_SOURCE = CONNECTOR_DIR + "/src/lib.rs";
const CONNECTOR_MANIFEST = CONNECTOR_DIR + "/Cargo.toml";
const USE_CONNECTOR = "Open connections through " + CONNECTOR + ".";

const DRIVER = "tokio-postgres";
const DRIVER_TLS = "tokio-postgres-rustls";
// What code outside the connector may name from the driver. None of these can open a connection.
const DRIVER_ITEMS = new Set([
  "types",
  "error",
  "Row",
  "Statement",
  "Client",
  "Transaction",
  "Error",
  "SimpleQueryRow",
  "SimpleQueryMessage",
]);
const REFUSED_NAMES = new Set([
  "tokio_postgres_rustls",
  "sqlx",
  "diesel",
  "NoTls",
  "postgres_native_tls",
  "postgres_openssl",
]);
const CLI = new RegExp("(?<![\\w-])(?:" + CLI_NAMES + ")(?![\\w-])", "u");

// Crate names of PostgreSQL clients, pools, TLS connectors and libpq bindings, known or by their name.
const CLIENT_CRATE = /postgres|pgsql|libpq|^(?:pg|pgwire|pq|sqlx|diesel|sea-orm|rbatis|rbdc|quaint)(?:-|$)/u;
const DEPENDENCY_CRATES = new Set([DRIVER, "postgres-types"]);
const LOCKED_CRATES = new Set([...DEPENDENCY_CRATES, "postgres-protocol"]);
// The connector's TLS promise rests on these, so none may be replaced by another build of the same name.
const CRATES_IO_ONLY = new Set([...LOCKED_CRATES, DRIVER_TLS, "rustls", "tokio-rustls", "rustls-webpki"]);
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

// ---------------------------------------------------------------------------
// Rust sources

const NEVER_ENDS = { '"': "a string never ends", "'": "a character literal never ends" };
const KEYWORD =
  /^(?:as|async|await|break|const|continue|dyn|else|enum|extern|false|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|static|struct|trait|true|type|unsafe|use|where|while|yield)$/u;
const RUST_TOKEN = new RegExp(
  [
    /[\s\u0085\u200E\u200F]+|\/\/[^\n]*/, // whitespace and line comments
    /(\/\*)/, // 1: a block comment opens
    /[bc]?r(#*)"/, // 2: a raw string opens
    /[bc]?"([^"\\]*(?:\\[\s\S][^"\\]*)*)"/, // 3: a string
    /(b?'(?:\\(?:u\{[^}']*\}|x[0-9A-Fa-f]{2}|[\s\S])|[^'\\\n])'|'[\p{XID_Start}_]\p{XID_Continue}*|[0-9]\p{XID_Continue}*)/, // 4: a character, lifetime or number
    /(?:r#)?([\p{XID_Start}_]\p{XID_Continue}*)/, // 5: an identifier
    /([!#$%&()*+,\-./:;<=>?@[\]^{|}~])/, // 6: punctuation
  ]
    .map((part) => part.source)
    .join("|"),
  "uy",
);

function blockCommentEnd(text, start) {
  const edge = /\/\*|\*\//g;
  edge.lastIndex = start + 2;
  for (let depth = 1, match; (match = edge.exec(text)); ) {
    depth += match[0] === "/*" ? 1 : -1;
    if (depth === 0) return edge.lastIndex;
  }
  return -1;
}

function lexRust(text) {
  const tokens = [];
  const stop = (index, message) => ({ tokens, error: { index, message } });
  if (/^#!(?!\s*\[)/u.test(text)) return stop(0, "a script line (#!) is not read here");
  for (let at = 0; at < text.length; ) {
    RUST_TOKEN.lastIndex = at;
    const match = RUST_TOKEN.exec(text);
    if (!match) return stop(at, NEVER_ENDS[text[at]] ?? "unexpected character " + JSON.stringify(text[at]));
    let end = RUST_TOKEN.lastIndex;
    if (match[1] !== undefined) {
      end = blockCommentEnd(text, at);
      if (end === -1) return stop(at, "a block comment never ends");
    } else if (match[2] !== undefined) {
      const close = text.indexOf('"' + match[2], end);
      if (close === -1) return stop(at, "a raw string never ends");
      tokens.push({ kind: "string", text: text.slice(end, close), index: at });
      end = close + 1 + match[2].length;
    } else if (match[3] !== undefined) tokens.push({ kind: "string", text: match[3], index: at });
    else if (match[4] !== undefined) tokens.push({ kind: "literal", text: match[4], index: at });
    else if (match[5] !== undefined) tokens.push({ kind: "name", text: match[5], index: at });
    else if (match[6] !== undefined) tokens.push({ kind: "mark", text: match[6], index: at });
    at = end;
  }
  return { tokens };
}

export function rustSourceViolations(file, text, trackedRust) {
  const violations = [];
  const { tokens, error } = lexRust(text);
  function report(index, message) {
    violations.push({ line: text.slice(0, index).split("\n").length, message });
  }
  const is = (i, expected) => tokens[i]?.text === expected && tokens[i].kind !== "string";
  const isPathSeparator = (i) => is(i, ":") && is(i + 1, ":");
  const isTrackedRust = (i) =>
    tokens[i]?.kind === "string" &&
    trackedRust.has(path.posix.normalize(path.posix.join(path.posix.dirname(file), tokens[i].text)));

  const isDriverItem = (i) => tokens[i]?.kind === "name" && DRIVER_ITEMS.has(tokens[i].text);
  function refuseDriverUse(i) {
    const found = tokens[i];
    report(
      (found ?? tokens.at(-1)).index,
      "tokio_postgres may only be used as tokio_postgres::<item> with one of " +
        [...DRIVER_ITEMS].join(", ") +
        "; found " +
        (found ? JSON.stringify(found.text) : "the end of the file") +
        ". " +
        USE_CONNECTOR,
    );
  }
  function checkDriver(i) {
    if (!isPathSeparator(i + 1)) return refuseDriverUse(i + 1);
    if (!is(i + 3, "{")) return isDriverItem(i + 3) || refuseDriverUse(i + 3);
    // Every branch of the use tree must itself start with an allowed item.
    let depth = 1;
    let branchStarts = true;
    for (let j = i + 4; depth > 0; j += 1) {
      if (j >= tokens.length) return refuseDriverUse(j);
      if (branchStarts && !is(j, "}") && !isDriverItem(j)) refuseDriverUse(j);
      if (is(j, "{")) depth += 1;
      if (is(j, "}")) depth -= 1;
      branchStarts = depth === 1 && is(j, ",");
    }
  }

  // The repository has modules of its own called postgres, and Rust lets such a module take the crate's
  // name. A path that starts at postgres is therefore refused unless this file declares or imports one.
  // `use super::*` counts as an import only with a tracked postgres.rs beside this file.
  const openBraces = [];
  const postgresPaths = [];
  let hasPostgresModule = false;
  function followsPath(i) {
    return isPathSeparator(i - 2) && tokens[i - 3]?.kind === "name" && !KEYWORD.test(tokens[i - 3].text);
  }
  function checkPostgres(i) {
    const inUseTree = (is(i - 1, "{") || is(i - 1, ",")) && followsPath(openBraces.at(-1));
    if (inUseTree || followsPath(i)) {
      const importsItself = isPathSeparator(i + 1) && is(i + 3, "{") && is(i + 4, "self") && !is(i + 5, "as");
      hasPostgresModule ||= importsItself || is(i + 1, ";") || is(i + 1, ",") || is(i + 1, "}");
    } else if (is(i - 1, "mod")) hasPostgresModule = true;
    else if (isPathSeparator(i - 2) || is(i - 1, "crate")) postgresPaths.push({ index: tokens[i].index, crate: true });
    else if (isPathSeparator(i + 1) || is(i + 1, "as") || is(i - 1, "use"))
      postgresPaths.push({ index: tokens[i].index, crate: false });
  }

  // include! and #[path] compile a file by name. Only tracked .rs files are read by this rule.
  function checkPathAttribute(i) {
    const open = is(i + 1, "!") ? i + 2 : i + 1;
    if (!is(open, "[") || !(is(open + 1, "path") || is(open + 1, "cfg_attr"))) return;
    for (let j = open + 1, depth = 1; j < tokens.length && depth > 0; j += 1) {
      if (is(j, "[")) depth += 1;
      if (is(j, "]")) depth -= 1;
      if (is(j, "path") && is(j + 1, "=") && !isTrackedRust(j + 2))
        report(tokens[j].index, "#[path] must name a tracked .rs file next to this one, as a plain string.");
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === "string") {
      if (CLI.test(token.text))
        report(
          token.index,
          "a string names the PostgreSQL command line client " + CLI.exec(token.text)[0] + ". " + USE_CONNECTOR,
        );
    } else if (token.kind === "mark") {
      if (token.text === "{") openBraces.push(i);
      else if (token.text === "}") openBraces.pop();
      else if (token.text === "#") checkPathAttribute(i);
    } else if (token.kind === "name") {
      if (token.text === "tokio_postgres") checkDriver(i);
      else if (REFUSED_NAMES.has(token.text))
        report(token.index, token.text + " can open or weaken a PostgreSQL connection. " + USE_CONNECTOR);
      else if (token.text === "postgres") checkPostgres(i);
      else if (token.text === "super" && isPathSeparator(i + 1) && is(i + 3, "*"))
        hasPostgresModule ||= trackedRust.has(path.posix.join(path.posix.dirname(file), "postgres.rs"));
      else if (token.text === "include" && is(i + 1, "!") && !isTrackedRust(i + 3))
        report(
          token.index,
          "include! must name a tracked .rs file as a plain string, so that its code is read here too.",
        );
    }
  }
  for (const { index, crate } of postgresPaths)
    if (crate || !hasPostgresModule)
      report(
        index,
        "this path starts at the postgres crate, not at a module this file declares or imports. " + USE_CONNECTOR,
      );
  if (error) report(error.index, "cannot read this Rust source: " + error.message + ".");
  return violations;
}

// ---------------------------------------------------------------------------
// Cargo manifests and lockfiles

const DEPENDENCY_TABLES = [
  "dependencies",
  "dev-dependencies",
  "dev_dependencies",
  "build-dependencies",
  "build_dependencies",
];
const crateName = (name) => name.toLowerCase().replaceAll("_", "-");
const isOwnCrate = (name) => name.startsWith("chase-sets-");

function readToml(text, check) {
  const violations = [];
  try {
    const { root, lineOf } = parseCargoToml(text);
    check(root, (table, key, message) => violations.push({ line: lineOf(table, key), message }));
  } catch (error) {
    violations.push({ line: error.line ?? 1, message: "cannot read this Cargo file: " + error.message + "." });
  }
  return violations;
}

function dependencyTables(manifest) {
  const scopes = [manifest, manifest.workspace, ...Object.values(manifest.target ?? {})];
  return [
    ...scopes.flatMap((scope) => DEPENDENCY_TABLES.map((name) => ({ table: scope?.[name], patches: false }))),
    ...Object.values(manifest.patch ?? {}).map((table) => ({ table, patches: true })),
  ].filter(({ table }) => table !== undefined);
}

export function manifestViolations(file, text, trackedRust) {
  const resolve = (target) => path.posix.join(path.posix.dirname(file), target);
  return readToml(text, (manifest, report) => {
    for (const { table, patches } of dependencyTables(manifest)) {
      for (const [key, entry] of Object.entries(table)) {
        const refuse = (message) => report(table, key, message);
        const spec = typeof entry === "string" ? { version: entry } : entry;
        if (typeof spec !== "object" || Array.isArray(spec) || typeof (spec.package ?? key) !== "string") {
          refuse("cannot tell which crate " + key + " is.");
          continue;
        }
        const alias = crateName(key);
        const name = crateName(spec.package ?? key);
        const inherited = spec.workspace === true;
        if (name === CONNECTOR || alias === CONNECTOR) {
          const connects = inherited || (typeof spec.path === "string" && resolve(spec.path) === CONNECTOR_DIR);
          if (patches || name !== CONNECTOR || !connects)
            refuse(CONNECTOR + " must be the crate in " + CONNECTOR_DIR + ", named by its path.");
          continue;
        }
        if ((name === DRIVER) !== (alias === DRIVER))
          refuse(DRIVER + " must keep its own name, because the source rule finds it by that name.");
        const own = isOwnCrate(name) && (inherited || spec.path !== undefined);
        const connectorTls = name === DRIVER_TLS && file === CONNECTOR_MANIFEST;
        if (CLIENT_CRATE.test(name) && !DEPENDENCY_CRATES.has(name) && !connectorTls && !own)
          refuse(name + " is a PostgreSQL client, pool or connector. " + USE_CONNECTOR);
        const elsewhere = ["git", "path", "registry", "registry-index"].some((from) => spec[from] !== undefined);
        if (CRATES_IO_ONLY.has(name) && (patches || elsewhere))
          refuse(name + " must come from crates.io, without a patch, a path, a git source or another registry.");
      }
    }
    // A [replace] key is a package id: name:1.2.3, url#1.2.3 or url#name@1.2.3. Each word in it may be the crate.
    for (const key of Object.keys(manifest.replace ?? {})) {
      const words = key.split(/[^\w-]+/u).map(crateName);
      if (words.some((word) => word === CONNECTOR || CLIENT_CRATE.test(word) || CRATES_IO_ONLY.has(word)))
        report(manifest.replace, key, key + " must not be replaced.");
    }
    // Cargo compiles these files by name too, whatever their extension is.
    const targets = ["bin", "example", "test", "bench"].flatMap((kind) => manifest[kind] ?? []);
    for (const [table, key] of [
      [manifest.lib, "path"],
      ...targets.map((target) => [target, "path"]),
      [manifest.package, "build"],
    ]) {
      const target = table?.[key];
      if (target === undefined || typeof target === "boolean") continue;
      if (typeof target !== "string" || !trackedRust.has(resolve(target)))
        report(table, key, key + " must name a tracked .rs file, so that its code is read here too.");
    }
  });
}

export function lockfileViolations(file, text) {
  return readToml(text, (lock, report) => {
    if (!Array.isArray(lock.package)) return report(lock, "package", "cannot tell which crates this lockfile holds.");
    const packages = [...lock.package, ...(lock.patch?.unused ?? [])];
    const hasConnector = packages.some(({ name }) => name === CONNECTOR);
    for (const entry of packages) {
      const refuse = (message) => report(entry, "name", message);
      if (typeof entry.name !== "string") {
        refuse("cannot tell which crate this package is.");
        continue;
      }
      const name = crateName(entry.name);
      const own = isOwnCrate(name) && entry.source === undefined;
      const connectorTls = name === DRIVER_TLS && hasConnector;
      if (CLIENT_CRATE.test(name) && !LOCKED_CRATES.has(name) && !connectorTls && !own)
        refuse(name + " is a PostgreSQL client, pool or connector. " + USE_CONNECTOR);
      if (CRATES_IO_ONLY.has(name) && entry.source !== CRATES_IO) refuse(name + " must come from crates.io.");
      if (name !== CONNECTOR && entry.dependencies?.some((dependency) => dependency.split(" ")[0] === DRIVER_TLS))
        refuse("only " + CONNECTOR + " may depend on " + DRIVER_TLS + "; " + name + " does too.");
    }
  });
}

// ---------------------------------------------------------------------------

function checkFor(file) {
  if (file.endsWith(".rs")) return file === CONNECTOR_SOURCE ? undefined : rustSourceViolations;
  const name = path.posix.basename(file);
  if (name === "Cargo.toml") return manifestViolations;
  return name === "Cargo.lock" ? lockfileViolations : undefined;
}

// Takes the tracked files as git lists them. Returns how many it read and every violation with its place.
export function scanRustPostgresClients({ entries, readBytes }) {
  const isFile = ({ mode }) => mode === "100644" || mode === "100755";
  const trackedRust = new Set(
    entries.filter((entry) => isFile(entry) && entry.path.endsWith(".rs")).map((entry) => entry.path),
  );
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const violations = [];
  let read = 0;
  for (const entry of entries) {
    const check = checkFor(entry.path);
    if (!check) continue;
    let text;
    try {
      if (!isFile(entry)) throw new Error("it is a link");
      text = utf8.decode(readBytes(entry.path));
    } catch (error) {
      violations.push({ path: entry.path, line: 1, message: "cannot read this file as UTF-8 text: " + error.message });
      continue;
    }
    read += 1;
    for (const violation of check(entry.path, text, trackedRust)) violations.push({ path: entry.path, ...violation });
  }
  return { read, violations };
}
