import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCargoToml } from "./cargo-toml.mjs";
import { listTrackedEntries } from "./managed-postgres-client-policy.mjs";
import {
  lockfileViolations,
  manifestViolations,
  rustSourceViolations,
  scanRustPostgresClients,
} from "./rust-postgres-client-rule.mjs";

const repo = new URL("../../", import.meta.url);
const source = "crates/reader/src/lib.rs";
const manifest = "crates/reader/Cargo.toml";
const connectorManifest = "infrastructure/event-core-postgres/native/Cargo.toml";
const connectorSource = "infrastructure/event-core-postgres/native/src/lib.rs";
const connectorPath = "../../infrastructure/event-core-postgres/native";
const tracked = new Set(["crates/reader/src/lib.rs", "crates/reader/src/tables.rs", "crates/reader/build.rs"]);

const inSource = (text, files = tracked) => rustSourceViolations(source, text, files);
const inManifest = (text, file = manifest) => manifestViolations(file, text, tracked);
const inLockfile = (text) => lockfileViolations("crates/reader/Cargo.lock", text);

// Each case must give exactly one violation, on the line that holds the marker comment or on line 1.
function expectOne(violations, message, line = 1) {
  expect(violations).toEqual([{ line, message: expect.stringMatching(message) }]);
}

describe("Rust sources", () => {
  it.each([
    ["the connect function", "async fn a(u: &str) { tokio_postgres::connect(u, tls).await; }", /found "connect"/],
    ["the configuration type", "fn a() { tokio_postgres::Config::new(); }", /found "Config"/],
    ["the configuration module", "use tokio_postgres::config::SslMode;", /found "config"/],
    ["the tls module", "use tokio_postgres::tls::MakeTlsConnect;", /found "tls"/],
    ["an item nobody reviewed", "use tokio_postgres::Socket;", /found "Socket"/],
    ["an alias of the crate", "use tokio_postgres as pg;", /found "as"/],
    ["a re-export of the crate", "pub use tokio_postgres;", /found ";"/],
    ["an extern crate item", "extern crate tokio_postgres;", /found ";"/],
    ["a renaming extern crate item", "extern crate tokio_postgres as pg;", /found "as"/],
    ["a wildcard", "use tokio_postgres::*;", /found "\*"/],
    ["the crate at the end of a file", "use tokio_postgres", /found the end of the file/],
    ["self in a use tree", "use tokio_postgres::{Row, self as pg};", /found "self"/],
    ["a wildcard in a use tree", "use tokio_postgres::{Row, *};", /found "\*"/],
    ["a later branch of a use tree", "use tokio_postgres::{types::{ToSql, Type}, Config, Row};", /found "Config"/],
    ["an aliased branch", "use tokio_postgres::{Row, connect as open};", /found "connect"/],
    ["a nested group", "use tokio_postgres::{{Config}};", /found "\{"/],
    ["a use tree that never ends", "use tokio_postgres::{Row,", /found the end of the file/],
    ["the crate inside another use tree", "use {std::fmt, tokio_postgres as pg};", /found "as"/],
    ["a raw identifier", "fn a() { r#tokio_postgres::connect(u, t); }", /found "connect"/],
    ["a raw item", "fn a() { tokio_postgres::r#connect(u, t); }", /found "connect"/],
    ["a global path", "fn a() { ::tokio_postgres::connect(u, t); }", /found "connect"/],
    [
      "a path with spaces and comments",
      "fn a() { tokio_postgres /* a */ :: /* b */ connect(u, t); }",
      /found "connect"/,
    ],
    ["a macro body", "macro_rules! open { ($u:expr) => { tokio_postgres::connect($u, t) }; }", /found "connect"/],
    ["an item a macro fills in", "macro_rules! open { ($f:ident) => { tokio_postgres::$f }; }", /found "\$"/],
    ["the crate as a macro argument", "open!(tokio_postgres Row);", /found "Row"/],
    ["an attribute", "#[from(tokio_postgres::Config)] struct A;", /found "Config"/],
    [
      "a call after a URL on the same line",
      'fn a() { let u = "http://"; tokio_postgres::connect(u, t); }',
      /found "connect"/,
    ],
    [
      "a call after a comment mark in a string",
      'fn a() { b("/*"); tokio_postgres::connect(u, t); }',
      /found "connect"/,
    ],
    ["a call after a nested comment", "/* a /* b */ c */ use tokio_postgres::connect;", /found "connect"/],
    [
      "a call after an escaped quote",
      String.raw`fn a() { b("\\\""); tokio_postgres::connect(u, t); }`,
      /found "connect"/,
    ],
    ["a call after a raw string", 'fn a() { b(r#"\\"#); tokio_postgres::connect(u, t); } // "', /found "connect"/],
    [
      "a call after a raw string with a quote",
      'fn a() { b(br##"x"# "##); tokio_postgres::connect(u, t); }',
      /found "connect"/,
    ],
    ["a call after a quote character", "fn a() { b('\"'); tokio_postgres::connect(u, t); } // \"", /found "connect"/],
    [
      "a call after an escaped character",
      String.raw`fn a() { b('\'', b'\\', '\u{22}'); tokio_postgres::connect(u, t); } // '`,
      /found "connect"/,
    ],
    ["a call after a lifetime", "fn a<'a, 'b>(u: &'a str) { tokio_postgres::connect(u, t); }", /found "connect"/],
    ["the TLS connector", "use tokio_postgres_rustls::MakeRustlsConnect;", /^tokio_postgres_rustls can/],
    ["the no-TLS connector", "fn a() { b(NoTls); }", /^NoTls can/],
    ["sqlx", "use sqlx::PgPool;", /^sqlx can/],
    ["diesel", "use diesel::prelude::*;", /^diesel can/],
    ["native-tls", "use postgres_native_tls::MakeTlsConnector;", /^postgres_native_tls can/],
    ["openssl", "use postgres_openssl::MakeTlsConnector;", /^postgres_openssl can/],
    ["a command line client", 'fn a() { Command::new("psql"); }', /command line client psql/],
    [
      "a command line client by its path",
      'fn a() { Command::new("/usr/bin/pg_dump"); }',
      /command line client pg_dump/,
    ],
    [
      "a command line client in a shell command",
      'fn a() { sh(r"exec pg_restore -d x"); }',
      /command line client pg_restore/,
    ],
    ["a command line client after a newline", String.raw`fn a() { sh("set -e\npsql -c a"); }`, /client psql/],
    ["a command line client after a tab", String.raw`fn a() { sh("set -e\n\tpg_dump a"); }`, /client pg_dump/],
    ["a command line client after a Windows newline", String.raw`fn a() { sh("a\r\npsql"); }`, /client psql/],
    ["an included data file", 'include!("tables.txt");', /^include! must/],
    ["an included file that is not tracked", 'include!("missing.rs");', /^include! must/],
    ["an included build output", 'include!(concat!(env!("OUT_DIR"), "/tables.rs"));', /^include! must/],
    ["an included file a macro names", "macro_rules! a { ($f:literal) => { include!($f); }; }", /^include! must/],
    ["a module from a data file", '#[path = "tables.txt"] mod tables;', /^#\[path\] must/],
    ["a conditional module from a data file", '#[cfg_attr(test, path = "tables.txt")] mod tables;', /^#\[path\] must/],
    [
      "a module from a data file two conditions deep",
      '#[cfg_attr(unix, cfg_attr(any(test), path = "tables.txt"))] mod tables;',
      /^#\[path\] must/,
    ],
    ["an inner path attribute", '#![path = "tables.txt"]', /^#\[path\] must/],
    ["a string that never ends", 'fn a() { b("c); }', /a string never ends/],
    ["a raw string that never ends", 'fn a() { b(r#"c"); }', /a raw string never ends/],
    ["a comment that never ends", "/* a /* b */ c", /a block comment never ends/],
    ["a character that never ends", "fn a() { b('(); }", /a character literal never ends/],
    ["a character Rust has no use for", "fn a() { \\ }", /unexpected character/],
    ["a script line", '#!/usr/bin/env "\nfn a() {}', /script line/],
  ])("refuses %s", (_name, text, message) => {
    expectOne(inSource(text), message);
  });

  it.each([
    [
      "every allowed item",
      "use tokio_postgres::{Client, Error, Row, SimpleQueryMessage, SimpleQueryRow, Statement, Transaction};",
    ],
    ["allowed modules", "use tokio_postgres::types::*; use tokio_postgres::error::SqlState;"],
    ["nested use trees", "use tokio_postgres::{Row, error::{self, SqlState}, types::{self as pg, FromSql, ToSql},};"],
    ["an aliased item", "use tokio_postgres::{Error as DriverError, Row};"],
    ["a raw identifier and a global path", "fn a(r: &::tokio_postgres::Row, s: r#tokio_postgres::Statement) {}"],
    ["a macro body", "macro_rules! a { ($r:expr) => { tokio_postgres::Row::get($r, 0) }; }"],
    [
      "the driver named in comments",
      "//! tokio_postgres::connect\n// use sqlx;\n/* NoTls /* postgres::Client */ psql */",
    ],
    [
      "the driver named in strings",
      `const A: &str = "tokio_postgres::connect sqlx \\" NoTls"; const B: &[u8] = br#"postgres::"#;`,
    ],
    ["a longer name", 'use tokio_postgres_like::connect; fn sqlx_a() {} const C: &str = "psqlx my-psql";'],
    ["an included tracked source", 'include!("tables.rs"); include!["../src/tables.rs"];'],
    [
      "included data that is not code",
      'const A: &str = include_str!("a.sql"); const B: &[u8] = include_bytes!("a.bin");',
    ],
    ["a module from a tracked source", '#[path = "tables.rs"] mod a; #[cfg_attr(test, path = "tables.rs")] mod b;'],
    ["path used as a plain name", '#[route(path = "/a")] fn a(path: &str) { let path = "b"; }'],
    ["path as an argument of a conditional attribute", '#[cfg_attr(test, route(path = "/a"))] fn a() {}'],
    ["an inner attribute on the first line", "#![forbid(unsafe_code)]\nfn a() {}"],
    [
      "numbers, ranges and labels",
      "fn a() { 'b: for c in 0..1_000u32 { let d = 1.5e-3f64 + 0xFFi32 as f64; break 'b; } }",
    ],
    ["names outside ASCII", "fn größe(값: u8) -> char { 'é' }"],
  ])("accepts %s", (_name, text) => {
    expect(inSource(text)).toEqual([]);
  });

  it("names the line of each violation and says what to do", () => {
    const violations = inSource(
      'use std::fmt;\n/* a\nb */\nuse tokio_postgres::{\n    Row,\n    Config,\n};\nconst A: &str = "\n\npsql";\nuse sqlx;',
    );
    expect(violations.map(({ line }) => line)).toEqual([6, 8, 11]);
    for (const { message } of violations)
      expect(message).toContain("Open connections through chase-sets-managed-postgres.");
  });

  it("says how to allow a driver item, but only where an item stands", () => {
    const hint = "add it to DRIVER_ITEMS";
    expect(inSource("use tokio_postgres::Socket;")[0].message).toContain(hint);
    expect(inSource("use tokio_postgres::{Row, Socket};")[0].message).toContain(hint);
    for (const text of ["use tokio_postgres as pg;", "use tokio_postgres::{self};", "use tokio_postgres::*;"])
      expect(inSource(text)[0].message).not.toContain(hint);
  });

  it("still reports what it found before the point where it could not read on", () => {
    expect(inSource('use sqlx;\nconst A: &str = "').map(({ line }) => line)).toEqual([1, 2]);
  });
});

describe("Cargo manifests", () => {
  const tables = [
    "dependencies",
    "dev-dependencies",
    "dev_dependencies",
    "build-dependencies",
    "build_dependencies",
    "target.'cfg(unix)'.dependencies",
    "target.x86_64-unknown-linux-gnu.dev-dependencies",
    "target.'cfg(unix)'.build-dependencies",
    "workspace.dependencies",
    "patch.crates-io",
    'patch."https://example.com/index"',
  ];

  it.each(tables)("refuses another client and a renamed driver in [%s]", (table) => {
    expectOne(inManifest(`[${table}]\nserde = "1"\nsqlx = "0.8"`), /^sqlx is a PostgreSQL client/, 3);
    expectOne(inManifest(`[${table}]\npg = { package = "sqlx", version = "0.8" }`), /^sqlx is a PostgreSQL client/, 2);
    const renamed = inManifest(`[${table}]\npg = { package = "tokio-postgres", version = "0.7" }`);
    expect(renamed[0]).toEqual({ line: 2, message: expect.stringMatching(/^tokio-postgres must keep its own name/) });
  });

  it.each([
    "postgres",
    "tokio-postgres-rustls",
    "postgres-native-tls",
    "postgres-openssl",
    "postgres-protocol",
    "deadpool-postgres",
    "bb8-postgres",
    "r2d2_postgres",
    "diesel",
    "diesel-async",
    "sea-orm",
    "pq-sys",
    "libpq",
    "pg-embed",
    "SQLx",
  ])("refuses the crate %s", (crate) => {
    expectOne(inManifest(`[dependencies]\n${crate} = "1"`), /is a PostgreSQL client, pool or connector/, 2);
  });

  // The source rule leaves paths that start at postgres alone, because the repository has modules of that name.
  it("refuses the blocking driver under its own name and under another", () => {
    expectOne(inManifest('[dependencies]\npostgres = "0.19"'), /^postgres is a PostgreSQL client/, 2);
    const renamed = '[dependencies]\ndb = { package = "postgres", version = "0.19" }';
    expectOne(inManifest(renamed), /^postgres is a PostgreSQL client/, 2);
  });

  it.each([
    ["git", 'git = "https://example.com/a"'],
    ["a path", 'path = "../a"'],
    ["another registry", 'version = "0.7", registry = "other"'],
    ["another index", 'version = "0.7", registry-index = "https://example.com/a"'],
  ])("refuses the driver and its TLS crates from %s", (_name, spec) => {
    for (const crate of ["tokio-postgres", "postgres-types", "rustls", "tokio-rustls", "rustls-webpki"])
      expectOne(inManifest(`[dependencies]\n${crate} = { ${spec} }`), /must come from crates\.io/, 2);
  });

  it.each([
    ["a patched driver", '[patch.crates-io]\ntokio-postgres = "0.7"', /must come from crates\.io/, 2],
    [
      "a patched TLS crate",
      '[patch.crates-io]\ntls = { package = "rustls", path = "../a" }',
      /must come from crates\.io/,
      2,
    ],
    ["a replaced driver", '[replace]\n"tokio-postgres:0.7.1" = { path = "../a" }', /must not be replaced/, 2],
    [
      "a driver replaced by its URL",
      '[replace]\n"https://github.com/a/rust-postgres#0.7.1" = { path = "../a" }',
      /must not be replaced/,
      2,
    ],
    [
      "a replaced TLS crate",
      '[replace]\n"https://example.com/index#rustls@0.23.1" = { path = "../a" }',
      /must not be replaced/,
      2,
    ],
    [
      "another crate under the driver's name",
      '[dependencies]\ntokio-postgres = { package = "other", version = "1" }',
      /must keep its own name/,
      2,
    ],
    ["the driver's own table", '[dependencies.pg]\npackage = "tokio-postgres"', /must keep its own name/, 1],
    ["a dotted key", '[dependencies]\npg.package = "sqlx"', /^sqlx is a/, 2],
    ["an escaped key", '[dependencies]\n"sql\\u0078" = "1"', /^sqlx is a/, 2],
    [
      "another crate's connector path",
      `[dependencies]\nchase-sets-managed-postgres = { path = "../managed" }`,
      /must be the crate in/,
      2,
    ],
    ["a published connector", '[dependencies]\nchase-sets-managed-postgres = "0.1"', /must be the crate in/, 2],
    [
      "another crate under the connector's name",
      `[dependencies]\nchase-sets-managed-postgres = { package = "a", path = "${connectorPath}" }`,
      /must be the crate in/,
      2,
    ],
    [
      "a renamed crate that claims the connector's name",
      '[dependencies]\ndb = { package = "chase-sets-managed-postgres", path = "../a" }',
      /must be the crate in/,
      2,
    ],
    [
      "a patched connector",
      `[patch.crates-io]\nchase-sets-managed-postgres = { path = "${connectorPath}" }`,
      /must be the crate in/,
      2,
    ],
    [
      "a published crate that looks like ours",
      '[dependencies]\nchase-sets-postgres = "1"',
      /is a PostgreSQL client/,
      2,
    ],
    ["a dependency that is no crate", "[dependencies]\nserde = 1", /cannot tell which crate/, 2],
    ["a list as a dependency", '[dependencies]\nserde = ["1"]', /cannot tell which crate/, 2],
    ["a crate name that is no string", "[dependencies]\nserde = { package = 1 }", /cannot tell which crate/, 2],
    ["a library from a data file", '[lib]\npath = "src/lib.txt"', /^path must name a tracked \.rs file/, 2],
    [
      "an example that is not tracked",
      '[[example]]\nname = "a"\npath = "examples/a.rs"',
      /^path must name a tracked \.rs file/,
      3,
    ],
    ["a build script from a data file", '[package]\nbuild = "build.txt"', /^build must name a tracked \.rs file/, 2],
    ["a build script in a [project] table", '[project]\nbuild = "x.txt"', /^build must name a tracked \.rs file/, 2],
    ["a multi-line string", '[package]\ndescription = """\na"""', /use a one-line string/, 2],
    ["an unparsable manifest", "[dependencies]\nserde = ", /cannot read this Cargo file/, 2],
  ])("refuses %s", (_name, text, message, line) => {
    expectOne(inManifest(text), message, line);
  });

  it("accepts the driver, its types, our own crates, the connector and unrelated renames", () => {
    expect(
      inManifest(`
[package]
name = "reader"
build = "build.rs"

[lib]
path = "src/lib.rs"

[features]
native-postgres = ["dep:tokio-postgres", "chase-sets-reader-postgres/native-postgres"]

[dependencies]
tokio-postgres = { version = "0.7", optional = true, features = ["with-serde_json-1"] }
postgres-types = "0.2"
rustls = { version = "0.23", default-features = false }
chase-sets-managed-postgres = { path = "${connectorPath}" }
chase-sets-reader-postgres = { path = "../reader-postgres" }
corten = { git = "https://github.com/corten-run/corten", rev = "abc", package = "corten-run" }

[dev-dependencies]
tokio-postgres.workspace = true
chase-sets-managed-postgres = { workspace = true }
chase-sets-reader-postgres.workspace = true

[patch.crates-io]
serde = { path = "../serde" }

[replace]
"serde:1.0.0" = { path = "../serde" }

[profile.dev.package.postgres-protocol]
opt-level = 3
`),
    ).toEqual([]);
  });

  it("lets only the connector's own manifest name the TLS connector", () => {
    const text = '[dependencies]\ntokio-postgres-rustls = "0.14"';
    expect(inManifest(text, connectorManifest)).toEqual([]);
    expect(inManifest(text)).toHaveLength(1);
    expect(inManifest('[dependencies]\nsqlx = "0.8"', connectorManifest)).toHaveLength(1);
  });
});

describe("Cargo lockfiles", () => {
  const cratesIo = "registry+https://github.com/rust-lang/crates.io-index";
  const locked = (name, { from = cratesIo, needs = [] } = {}) =>
    [
      "[[package]]",
      `name = "${name}"`,
      'version = "1.0.0"',
      ...(from ? [`source = "${from}"`] : []),
      `dependencies = [${needs.map((need) => `\n "${need}",`).join("")}\n]`,
      "",
    ].join("\n");
  const connector = locked("chase-sets-managed-postgres", { from: "", needs: ["tokio-postgres-rustls"] });
  const healthy = [
    "version = 4\n",
    connector,
    locked("tokio-postgres"),
    locked("postgres-protocol"),
    locked("postgres-types"),
    locked("tokio-postgres-rustls", { needs: ["tokio-postgres"] }),
    locked("rustls"),
    locked("chase-sets-reader-postgres", { from: "", needs: ["tokio-postgres 0.7.1"] }),
    locked("corten-run", { from: "git+https://github.com/corten-run/corten?rev=abc#abc" }),
  ].join("\n");

  it("accepts the driver from crates.io with its TLS connector beside ours", () => {
    expect(inLockfile(healthy)).toEqual([]);
  });

  it.each([
    ["another client", locked("sqlx-core"), /^sqlx-core is a PostgreSQL client/],
    ["the blocking driver", locked("postgres"), /^postgres is a PostgreSQL client/],
    [
      "a published crate that uses the driver",
      locked("refinery-core", { needs: ["tokio", "tokio-postgres"] }),
      /^refinery-core uses tokio-postgres itself/,
    ],
    [
      "a crate from git that uses the driver",
      locked("a", { from: "git+https://example.com/a#b", needs: ["tokio-postgres 0.7.1"] }),
      /^a uses tokio-postgres itself/,
    ],
    ["another client from a path", locked("diesel", { from: "" }), /^diesel is a PostgreSQL client/],
    ["a published crate that looks like ours", locked("chase-sets-postgres"), /is a PostgreSQL client/],
    [
      "a driver from git",
      locked("tokio-postgres", { from: "git+https://example.com/a#b" }),
      /must come from crates\.io/,
    ],
    ["a driver from a path", locked("tokio-postgres", { from: "" }), /must come from crates\.io/],
    [
      "a TLS crate from another registry",
      locked("tokio-rustls", { from: "registry+https://example.com/a" }),
      /must come from crates\.io/,
    ],
    [
      "another user of the TLS connector",
      locked("a", { needs: ["tokio-postgres-rustls 0.14.0"] }),
      /^only chase-sets-managed-postgres may depend/,
    ],
    [
      "an unused patch of a client",
      locked("libpq-sys").replace("[[package]]", "[[patch.unused]]"),
      /^libpq-sys is a PostgreSQL client/,
    ],
    ["a package without a name", '[[package]]\nversion = "1.0.0"\n', /cannot tell which crate/],
  ])("refuses %s", (_name, extra, message) => {
    const violations = inLockfile(healthy + "\n" + extra);
    expect(violations).toEqual([{ line: expect.any(Number), message: expect.stringMatching(message) }]);
    if (extra.includes("name = "))
      expect(violations[0].line).toBe((healthy + "\n" + extra).split("\n").lastIndexOf(extra.split("\n")[1]) + 1);
  });

  it.each([
    ["the TLS connector without ours", locked("tokio-postgres-rustls"), /is a PostgreSQL client/, 2],
    ["a lockfile without packages", "version = 4\n", /cannot tell which crates/, 1],
    [
      "dependencies that are no list",
      '[[package]]\nname = "a"\ndependencies = "b"\n',
      /cannot read this Cargo file/,
      1,
    ],
    ["an unparsable lockfile", '[[package]]\nname = "a\n', /cannot read this Cargo file/, 2],
  ])("refuses %s", (_name, text, message, line) => {
    expectOne(inLockfile(text), message, line);
  });
});

describe("the TOML reader", () => {
  it("reads what Cargo files use", () => {
    const { root, lineOf } = parseCargoToml(
      `# a\r\na = "x\\t\\u0041" # b\r\nb.'c d' = 'C:\\x'\n[t]\nl = [ 1, # c\n  "}", [true], ]\ni = { a = 1, b.c = false }\n\n[[p]]\nn = 1\n[p.q]\nr = 2\n[[p]]\nn = 3`,
    );
    expect(JSON.parse(JSON.stringify(root))).toEqual({
      a: "x\tA",
      b: { "c d": "C:\\x" },
      t: { l: [1, "}", [true]], i: { a: 1, b: { c: false } } },
      p: [{ n: 1, q: { r: 2 } }, { n: 3 }],
    });
    expect([lineOf(root, "a"), lineOf(root.t, "i"), lineOf(root.p[1], "n"), lineOf(root, "none")]).toEqual([
      2, 7, 14, 1,
    ]);
  });

  it.each([
    ["a multi-line string", 'a = """\nb"""', 1],
    ["a multi-line literal string", "a = '''\nb'''", 1],
    ["a key set twice", "a = 1\na = 2", 2],
    ["a table over a value", "a = 1\n[a]\nb = 1", 2],
    ["a list of tables over a table", "[a]\nb = 1\n[[a]]", 3],
    ["an escape JSON lacks", 'a = "\\U00000041"', 1],
    ["a string that never ends", '\na = "b', 2],
    ["a list that never ends", "a = [1", 1],
    ["a list without commas", "a = [1 2]", 1],
    ["an inline table that never ends", "a = { b = 1", 1],
    ["a header that never ends", "[a", 1],
    ["a list header that never ends", "[[a]", 1],
    ["two keys on one line", "a = 1 b = 2", 1],
    ["a key without a value", "a", 1],
    ["a value without a key", "= 1", 1],
  ])("refuses %s", (_name, text, line) => {
    expect(() => parseCargoToml(text)).toThrow(expect.objectContaining({ line }));
  });
});

describe("the tracked files", () => {
  const read = (files) => (path) => Buffer.from(files[path]);
  const entry = (path, mode = "100644") => ({ mode, path });

  it("reads every Rust source, manifest and lockfile", () => {
    const files = {
      "infrastructure/event-core-postgres/native/examples/raw.rs": "use tokio_postgres::Config;",
      "a/src/lib.rs": "use sqlx;",
      "a/src/old.RS": "use sqlx;",
      "a/Cargo.toml": '[dependencies]\nsqlx = "0.8"',
      "a/Cargo.lock": "",
      "a/README.md": "use sqlx;",
      "a/constructor": "use sqlx;",
    };
    const { read: count, violations } = scanRustPostgresClients({
      entries: Object.keys(files).map((path) => entry(path)),
      readBytes: read(files),
    });
    expect(count).toBe(5);
    expect(violations.map(({ path, line }) => [path, line])).toEqual([
      ["infrastructure/event-core-postgres/native/examples/raw.rs", 1],
      ["a/src/lib.rs", 1],
      ["a/src/old.RS", 1],
      ["a/Cargo.toml", 2],
      ["a/Cargo.lock", 1],
    ]);
  });

  it("refuses a file it cannot read: missing, a link or not UTF-8", () => {
    const { read: count, violations } = scanRustPostgresClients({
      entries: [entry("a.rs"), entry("b.rs", "120000"), entry("c.rs")],
      readBytes: (path) => {
        if (path === "a.rs") throw new Error("no such file");
        return Buffer.from([0x66, 0xff]);
      },
    });
    expect(count).toBe(0);
    expect(violations.map(({ path }) => path)).toEqual(["a.rs", "b.rs", "c.rs"]);
    for (const { message } of violations) expect(message).toMatch(/^cannot read this file as UTF-8 text/);
  });

  it("refuses a Cargo config in any directory, but no other config.toml", () => {
    const paths = [
      ".cargo/config.toml",
      "a/.cargo/config.toml",
      "a/.cargo/config",
      "a/config.toml",
      "a.cargo/config.toml",
    ];
    const { violations } = scanRustPostgresClients({
      entries: paths.map((path) => entry(path)),
      readBytes: () => Buffer.from(""),
    });
    expect(violations).toEqual(
      paths.slice(0, 3).map((path) => ({ path, line: 1, message: expect.stringMatching(/^a Cargo config/) })),
    );
  });

  it("refuses a link even when it can be read, and does not take it for a tracked source", () => {
    const files = { "a.rs": 'include!("b.rs");', "b.rs": "fn a() {}" };
    const { violations } = scanRustPostgresClients({
      entries: [entry("a.rs"), entry("b.rs", "120000")],
      readBytes: read(files),
    });
    expect(violations.map(({ path }) => path)).toEqual(["a.rs", "b.rs"]);
  });

  it.each([connectorSource, connectorManifest])("refuses any change to %s but its line ends", (path) => {
    const reviewed = readFileSync(new URL(path, repo), "utf8").replaceAll("\r\n", "\n");
    const scan = (text) => scanRustPostgresClients({ entries: [entry(path)], readBytes: () => Buffer.from(text) });
    expect(scan(reviewed).violations).toEqual([]);
    expect(scan(reviewed.replaceAll("\n", "\r\n")).violations).toEqual([]);
    expect(scan(reviewed + "\n").violations).toEqual([
      { path, line: 1, message: expect.stringMatching(/^the connector changed\. .* to: [0-9a-f]{64}$/) },
    ]);
  });

  it("finds nothing to refuse in this repository", () => {
    const entries = listTrackedEntries(fileURLToPath(repo));
    const { read: count, violations } = scanRustPostgresClients({
      entries,
      readBytes: (path) => readFileSync(new URL(path, repo)),
    });
    expect(violations).toEqual([]);
    const expected = entries.filter(({ path }) => /\.rs$|(?:^|\/)Cargo\.(?:toml|lock)$/u.test(path));
    expect(count).toBe(expected.length);
    expect(count).toBeGreaterThan(0);
  });
});
