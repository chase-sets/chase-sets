import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import {
  classifyTrackedFiles,
  managedPostgresClientPolicyFailures,
  managedPostgresClientPolicySource,
  managedPostgresClientPolicyVersion,
  parseRegisteredWriter,
  scanManagedPostgresClientPolicy,
} from "./managed-postgres-client-policy.mjs";

const guardPath = fileURLToPath(new URL("./managed-postgres-client-policy.mjs", import.meta.url));
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A minimal repository with the same trust shapes as the real one: one seam
// owner, one runner URL producer behind a local action, a pod command, a
// Terraform local-exec and a dispatching ops script.
const base = {
  ".gitignore": "dist/\ngenerated/\nartifacts/\n",
  "package.json": JSON.stringify({
    name: "fixture",
    scripts: {
      start: "node --import tsx app/main.ts",
      ops: "node tools/ops.mjs",
    },
  }),
  "lib/pool.ts": [
    'import pg from "pg";',
    "export function admitPostgresClientConnection(url: string) { return url; }",
    "export function createPgPool(url: string) { return new pg.Pool({ connectionString: admitPostgresClientConnection(url) }); }",
    "export function createPgClient(url: string) { return new pg.Client({ connectionString: admitPostgresClientConnection(url) }); }",
  ].join("\n"),
  "lib/url-producer.mjs": [
    "export function managedPostgresRunnerCaPath(runnerTemp) { return `${runnerTemp}/ca.pem`; }",
    "export function managedPostgresConnectionUrl(url) { return url; }",
  ].join("\n"),
  ".github/actions/export-authority/action.yml": [
    "name: export",
    "runs:",
    "  using: composite",
    "  steps:",
    "    - shell: bash",
    '      run: node lib/url-producer.mjs >> "$GITHUB_ENV"',
  ].join("\n"),
  ".github/workflows/ops.yml": [
    "on: workflow_dispatch",
    "jobs:",
    "  managed:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: ./.github/actions/export-authority",
    "      - run: node tools/runner-client.mjs",
    "      - run: pnpm run ops report",
    "  sandbox:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: node tools/sandbox-client.mjs",
  ].join("\n"),
  "deploy/values.yaml": ["components:", "  api:", '    command: "pnpm run start"'].join("\n"),
  "app/main.ts": [
    'import { createPgPool } from "../lib/pool.ts";',
    "createPgPool(process.env.DATABASE_URL ?? '');",
  ].join("\n"),
  "tools/runner-client.mjs": [
    'import { createPgClient } from "../lib/pool.ts";',
    "await createPgClient(process.env.DATABASE_URL).connect();",
  ].join("\n"),
  "tools/sandbox-client.mjs": [
    'import pg from "pg";',
    'await new pg.Client({ connectionString: "postgresql://localhost:5432/app" }).connect();',
  ].join("\n"),
  "tools/ops.mjs": [
    'import { spawn } from "node:child_process";',
    "const commands = {",
    '  report: { script: "report.mjs" },',
    '  "local-measure": { script: "local-measure.mjs" },',
    "};",
    "spawn(process.execPath, [new URL(commands[process.argv[2]].script, import.meta.url).pathname]);",
  ].join("\n"),
  "tools/report.mjs": ['import { createPgClient } from "../lib/pool.ts";', "createPgClient(process.env.URL);"].join(
    "\n",
  ),
  "tools/local-measure.mjs": ['import pg from "pg";', "new pg.Client({ connectionString: process.env.URL });"].join(
    "\n",
  ),
  "tools/grant.mjs": ['import { createPgClient } from "../lib/pool.ts";', "createPgClient(process.env.URL);"].join(
    "\n",
  ),
  "infra/main.tf": [
    'resource "null_resource" "grant" {',
    '  provisioner "local-exec" {',
    '    working_dir = "${path.module}/.."',
    '    command     = "node tools/grant.mjs"',
    "  }",
    "}",
  ].join("\n"),
};

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
    windowsHide: true,
  });
}

function fixtureFiles(overrides, { removals = [] } = {}) {
  const files = { ...base, ...overrides };
  for (const removal of removals) delete files[removal];
  return files;
}

function fixtureRepo(overrides = {}, options) {
  const root = mkdtempSync(join(tmpdir(), "managed-postgres-client-policy-"));
  roots.push(root);
  for (const [path, content] of Object.entries(fixtureFiles(overrides, options))) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  git(root, ["init", "-q"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture"]);
  return root;
}

// Runs the real CLI entrypoint the package script runs.
function runGuard(root) {
  const out = join(root, "artifacts", "inventory.json");
  const result = spawnSync(process.execPath, [guardPath, "--out", out], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return { ...result, report: JSON.parse(readFileSync(out, "utf8")) };
}

function member(report, path) {
  return report.members.find((entry) => entry.path === path);
}

const inMemoryHead = "fixture";

// Classifies the same files the command would find in `fixtureRepo`, without creating a repository.
function classifyFixture(overrides, options) {
  const files = fixtureFiles(overrides, options);
  const ignoredDirectories = files[".gitignore"].split("\n").filter(Boolean);
  const isIgnored = (path) => ignoredDirectories.some((directory) => `/${path}`.includes(`/${directory}`));
  return classifyTrackedFiles({
    entries: Object.keys(files)
      .filter((path) => !isIgnored(path))
      .sort((left, right) => left.localeCompare(right))
      .map((path) => ({ mode: "100644", path })),
    readBytes: (path) => Buffer.from(files[path]),
    isIgnored,
    head: inMemoryHead,
  });
}

describe("managed Postgres Rust client recognition", () => {
  const ownerDir = "infrastructure/event-core-postgres/native";
  const consumerDir = "bounded-contexts/discovery/features/search/read-model/suggestion-backend";
  const ownerManifest = `${ownerDir}/Cargo.toml`;
  const ownerSource = `${ownerDir}/src/lib.rs`;
  const consumerManifest = `${consumerDir}/Cargo.toml`;
  const consumerSql = `${consumerDir}/src/lib.rs`;
  const consumerSource = `${consumerDir}/src/postgres.rs`;
  const consumerExample = `${consumerDir}/examples/native_suggestion_parity.rs`;
  const adapterDir = "deployables/corten-pilot/discovery-api";
  const adapterManifest = `${adapterDir}/Cargo.toml`;
  const adapterLibrary = `${adapterDir}/src/lib.rs`;
  const adapterMain = `${adapterDir}/src/main.rs`;
  const adapterExample = `${adapterDir}/examples/corten_suggestion_parity.rs`;
  const rawRustClient = [
    "pub async fn raw_connect(url: &str) {",
    "    let _ = tokio_postgres::connect(url, tokio_postgres::NoTls).await;",
    "}",
  ].join("\n");

  function nativeFiles(includeAdapter = false) {
    const repo = new URL("../../", import.meta.url);
    const paths = [ownerManifest, ownerSource, consumerManifest, consumerSql, consumerSource, consumerExample];
    if (includeAdapter)
      paths.push(
        adapterManifest,
        adapterLibrary,
        adapterMain,
        adapterExample,
        itemPageManifest,
        ...itemPageStatements,
        itemPageSource,
        itemPageExample,
        ...similarPaths.map((name) => similarDir + "/" + name),
      );
    return Object.fromEntries(paths.map((path) => [path, readFileSync(new URL(path, repo), "utf8")]));
  }

  function expectUnrecognizedRust(report, path) {
    expect(member(report, path)).toMatchObject({
      class: "INDETERMINATE",
      reasons: ["unrecognized-rust-client"],
    });
  }

  function scanNativeFixture(files, options) {
    return classifyFixture(files, options);
  }

  // The cases below hold their files in memory. These run the same kinds of fixture through a real
  // repository and Git, so the two inputs cannot drift apart.
  it.each([
    ["admitted readers and adapter", () => [nativeFiles(true)]],
    [
      "a raw driver beside the admitted readers",
      () => [{ ...nativeFiles(true), [`${adapterDir}/examples/raw.rs`]: rawRustClient }],
    ],
    ["a missing owner", () => [nativeFiles(), { removals: [ownerManifest, ownerSource] }]],
    [
      "an ignored build output that runs tracked sources",
      () => [
        {
          ...nativeFiles(),
          "generated/raw.rs": rawRustClient,
          "package.json": JSON.stringify({ name: "fixture", scripts: { start: "node dist/main.js" } }),
        },
      ],
    ],
  ])("reports the same inventory for a repository and for the same files in memory: %s", (_name, fixture) => {
    const [files, options] = fixture();
    const fromGit = scanManagedPostgresClientPolicy({ repoRoot: fixtureRepo(files, options), head: inMemoryHead });

    expect(classifyFixture(files, options)).toEqual(fromGit);
    expect(fromGit.members.length).toBeGreaterThan(0);
  });

  it("recognizes the tracked native connector and both consumers at their Cargo dependency paths", () => {
    const report = scanNativeFixture(nativeFiles());

    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, ownerManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, consumerSource)?.class).toBe("rust-validated-seam-consumer");
    expect(member(report, consumerExample)?.class).toBe("rust-validated-seam-consumer");
  });

  it("recognizes the exact composed Corten adapter through all three bound Discovery readers", () => {
    const report = scanNativeFixture(nativeFiles(true));

    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, adapterManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, itemPageManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, similarDir + "/Cargo.toml")?.class).toBe("rust-bound-manifest");
    for (const path of [adapterLibrary, adapterMain, adapterExample]) {
      expect(member(report, path)?.class).toBe("rust-validated-seam-consumer");
    }
  });

  it("refuses the intact adapter when its Cargo path does not resolve to the verified reader", () => {
    const files = nativeFiles(true);
    const relocatedDir = consumerDir.replace("/discovery/", "/relocated/");
    for (const path of [consumerManifest, consumerSql, consumerSource, consumerExample]) {
      files[path.replace(consumerDir, relocatedDir)] = files[path];
      delete files[path];
    }
    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, consumerManifest.replace(consumerDir, relocatedDir))?.class).toBe("rust-bound-manifest");
    for (const path of [adapterManifest, adapterMain, adapterExample]) expectUnrecognizedRust(report, path);
  });

  it("refuses the adapter when only its shared HTTP-to-reader code changes", () => {
    const files = nativeFiles(true);
    const original = files[adapterLibrary];
    files[adapterLibrary] = original.replace("reader.read(&uri, at_ms?", "reader.read(&uri, at_ms? + 1");
    expect(files[adapterLibrary]).not.toBe(original);
    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
    for (const path of [adapterManifest, adapterMain, adapterExample]) expectUnrecognizedRust(report, path);
  });

  it("does not admit a raw client added next to the reviewed adapter example", () => {
    const sibling = `${adapterDir}/examples/raw.rs`;
    const report = scanNativeFixture({ ...nativeFiles(true), [sibling]: rawRustClient });

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, adapterExample)?.class).toBe("rust-validated-seam-consumer");
    expectUnrecognizedRust(report, sibling);
  });

  it("refuses a raw Rust driver in an unrelated tracked crate even with a validated owner present", () => {
    const report = scanNativeFixture({
      ...nativeFiles(),
      "unrelated/raw/Cargo.toml":
        '[package]\nname = "unrelated-raw"\nversion = "0.1.0"\n[dependencies]\ntokio-postgres = "0.7"\n',
      "unrelated/raw/src/lib.rs": rawRustClient,
    });

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(report, "unrelated/raw/Cargo.toml");
    expectUnrecognizedRust(report, "unrelated/raw/src/lib.rs");
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
  });

  it("refuses the connector at its usual path when it downgrades the configured TLS mode", () => {
    const files = nativeFiles();
    const original = files[ownerSource];
    files[ownerSource] = original.replace(".ssl_mode(SslMode::Require)", ".ssl_mode(SslMode::Prefer)");
    expect(files[ownerSource]).not.toBe(original);

    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(report, ownerSource);
    expectUnrecognizedRust(report, consumerSource);
    expectUnrecognizedRust(report, consumerExample);
  });

  it("refuses a consumer mixing the admitted import with a raw driver call", () => {
    const files = nativeFiles();
    files[consumerSource] += `\n${rawRustClient}\n`;

    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(report, consumerSource);
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
    expect(member(report, consumerExample)?.class).toBe("rust-validated-seam-consumer");
  });

  it.each([
    ["rank limit", "LIMIT $4", "LIMIT ($4 + 1)"],
    ["set-code probe bound", "candidate.set_code LIMIT 1", "candidate.set_code LIMIT 2"],
  ])("refuses the consumers and adapter when only the executed SQL changes: %s", (_name, before, after) => {
    const files = nativeFiles(true);
    const original = files[consumerSql];
    files[consumerSql] = original.replace(before, after);
    expect(files[consumerSql]).not.toBe(original);

    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
    expectUnrecognizedRust(report, consumerManifest);
    expectUnrecognizedRust(report, consumerSource);
    expectUnrecognizedRust(report, consumerExample);
    for (const path of [adapterManifest, adapterMain, adapterExample]) expectUnrecognizedRust(report, path);
  });

  it.each(["missing", "unvalidated"])("refuses both consumers when the Cargo path owner is %s", (target) => {
    const files = nativeFiles();
    // A real owner is still present by content, but not where Cargo resolves the dependency.
    const movedOwner = "relocated/native/src/lib.rs";
    files["relocated/native/Cargo.toml"] = files[ownerManifest];
    files[movedOwner] = files[ownerSource];
    files[ownerSource] = rawRustClient;
    const removals = target === "missing" ? [ownerManifest, ownerSource] : [];

    const report = scanNativeFixture(files, { removals });

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, movedOwner)?.class).toBe("rust-validated-seam-owner");
    if (target === "unvalidated") expectUnrecognizedRust(report, ownerSource);
    expectUnrecognizedRust(report, consumerManifest);
    expectUnrecognizedRust(report, consumerSource);
    expectUnrecognizedRust(report, consumerExample);
  });

  const similarDir = "bounded-contexts/discovery/features/search/read-model/similar-items-backend";
  const similarPaths = [
    "Cargo.toml",
    "src/lib.rs",
    "src/sql/source.sql",
    "src/sql/semantic.sql",
    "src/sql/category.sql",
    "src/postgres.rs",
    "examples/native_similar_items_parity.rs",
  ];
  function similarFiles() {
    const repo = new URL("../../", import.meta.url);
    return {
      ...nativeFiles(),
      ...Object.fromEntries(
        similarPaths.map((name) => {
          const file = similarDir + "/" + name;
          return [file, readFileSync(new URL(file, repo), "utf8")];
        }),
      ),
    };
  }
  it("binds the exact similar-items reader but not a raw sibling", () => {
    const files = similarFiles();
    const raw = similarDir + "/examples/raw.rs";
    const ok = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(ok)).toEqual([]);
    expect(member(ok, similarDir + "/Cargo.toml")?.class).toBe("rust-bound-manifest");
    for (const name of similarPaths.slice(-2))
      expect(member(ok, similarDir + "/" + name)?.class).toBe("rust-validated-seam-consumer");
    const extra = scanNativeFixture({ ...files, [raw]: rawRustClient });
    expect(managedPostgresClientPolicyFailures(extra)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(extra, raw);
  });
  it.each(["changed", "missing"])("refuses similar items when only semantic SQL is %s", (mode) => {
    const files = nativeFiles(true);
    const sql = similarDir + "/src/sql/semantic.sql";
    if (mode === "missing") delete files[sql];
    else files[sql] = files[sql].replace("LIMIT $5", "LIMIT ($5 + 1)");
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    for (const name of ["Cargo.toml", ...similarPaths.slice(-2)])
      expectUnrecognizedRust(report, similarDir + "/" + name);
    expectUnrecognizedRust(report, adapterManifest);
  });

  const searchDir = similarDir.replace("similar-items-backend", "search-native-reader");
  const searchConsumers = ["src/postgres.rs", "examples/native_search_parity.rs"];
  function searchFiles(adapter = false) {
    const files = nativeFiles(adapter);
    for (const name of [
      "Cargo.toml",
      ...searchConsumers,
      "src/lib.rs",
      "src/admission.rs",
      "../search-paging/Cargo.toml",
      ...[
        "lib",
        "cursor",
        "bulk_cart",
        "lexical",
        ...[
          "correction",
          "execute",
          "facet_groups",
          "facets",
          "filters",
          "interpretation",
          "page",
          "recovery",
          "retrieve",
          "semantic",
          "structured",
          "text",
          "text_unicode17",
        ].map((n) => "lexical/" + n),
      ].map((n) => "../search-paging/src/" + n + ".rs"),
      "../search-postgres-parameters/Cargo.toml",
      ...["lib", "read_port", "hydration", "items", "rows"].map(
        (n) => "../search-postgres-parameters/src/" + n + ".rs",
      ),
      "../../api/search-request/Cargo.toml",
      ...["lib", "http", "read"].map((n) => "../../api/search-request/src/" + n + ".rs"),
    ]) {
      const path = posix.join(searchDir, name);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the exact unwired item-search reader and not a raw sibling", () => {
    const files = searchFiles();
    const ok = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(ok)).toEqual([]);
    expect(member(ok, searchDir + "/Cargo.toml")?.class).toBe("rust-bound-manifest");
    for (const name of searchConsumers)
      expect(member(ok, searchDir + "/" + name)?.class).toBe("rust-validated-seam-consumer");
    const raw = searchDir + "/examples/raw.rs";
    const extra = scanNativeFixture({ ...files, [raw]: rawRustClient });
    expect(managedPostgresClientPolicyFailures(extra)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(extra, raw);
  });
  it.each([
    ["correction SQL limit", "correction.rs", "term ASC LIMIT 20", "term ASC LIMIT 21"],
    ["semantic SQL order", "semantic.rs", "ORDER BY {distance} ASC", "ORDER BY {distance} DESC"],
    [
      "compiled parameter order",
      "structured.rs",
      "Binding::Text(set_code),\n        Binding::Text(card_number)",
      "Binding::Text(card_number),\n        Binding::Text(set_code)",
    ],
    [
      "shared selected-market predicate",
      "filters.rs",
      "listing.listing_stream_version > 0",
      "listing.listing_stream_version >= 0",
    ],
    ["missing pinned SQL source", "facets.rs", null, null],
  ])("refuses item search on %s", (_reason, name, before, after) => {
    const files = searchFiles();
    const path = posix.join(searchDir, "../search-paging/src/lexical", name);
    const original = files[path].replaceAll("\r\n", "\n");
    if (before === null) delete files[path];
    else {
      expect(original.split(before)).toHaveLength(2);
      files[path] = original.replace(before, after);
    }
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
    for (const file of ["Cargo.toml", ...searchConsumers]) expectUnrecognizedRust(report, searchDir + "/" + file);
  });
  it("refuses an item-search reader at another adapter's dependency path", () => {
    const files = searchFiles(true);
    for (const path of [consumerManifest, consumerSql, consumerSource, consumerExample]) delete files[path];
    for (const [path, content] of Object.entries(files))
      if (path.startsWith(searchDir + "/")) {
        files[path.replace(searchDir, consumerDir)] = content;
        delete files[path];
      }
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
    expectUnrecognizedRust(report, adapterManifest);
  });

  const writerDir = "bounded-contexts/discovery/features/categories/read-model/category-projection-runner";
  const runnerRelative = "../../../../../../infrastructure/bounded-context-runtime/native-projection-runner";
  const runnerDir = posix.join(writerDir, runnerRelative);
  const runnerPaths = [
    "Cargo.toml",
    "src/lib.rs",
    "src/event_store.rs",
    "src/recovery.rs",
    "src/js.rs",
    "src/package_plan.rs",
    "src/time.rs",
    "src/measures.rs",
    "src/pass.rs",
    "src/postgres.rs",
    "src/postgres/source.rs",
    "src/postgres/member.rs",
    "src/postgres/target.rs",
    "src/postgres/idle.rs",
    "src/postgres/clock.rs",
    "src/postgres/lease.rs",
    "src/postgres/handler.rs",
    "src/postgres/append.rs",
    "src/postgres/contexts.rs",
    "src/postgres/predicate.rs",
    "src/postgres/policy.rs",
    "src/postgres/recovery.rs",
    "src/postgres/retry.rs",
    "src/postgres/row.rs",
    "src/postgres/reference.rs",
    "src/postgres/realtime.rs",
    "src/postgres/measures.rs",
    "src/postgres/job.rs",
    "src/postgres/sweeps.rs",
    "src/postgres/drain.rs",
    "src/postgres/tasks.rs",
    "src/postgres/handoffs.rs",
    "src/postgres/terminal_recovery.rs",
    "src/postgres/steps.rs",
    "src/postgres/lane.rs",
    "src/postgres/group.rs",
    "src/postgres/group_recovery.rs",
    "src/postgres/statements.rs",
    "examples/durable_job_lane_runner_parity.rs",
    "examples/pass_deadline_runner_parity.rs",
    "examples/append_batch_runner_parity.rs",
  ];
  function writerFiles() {
    const files = nativeFiles();
    for (const target of [
      "Cargo.toml",
      "src/lib.rs",
      "src/envelope.rs",
      "../category-projection-backend/Cargo.toml",
      "../category-projection-backend/src/lib.rs",
      "../category-projection-backend/src/envelope.rs",
      "../category-projection-backend/src/localized.rs",
      "../category-projection-backend/src/apply.rs",
      "../category-projection-backend/src/items.rs",
      "../../../../support/runtime-support/slug-backend/Cargo.toml",
      "../../../../support/runtime-support/slug-backend/src/lib.rs",
      "../../../../../../infrastructure/event-core-postgres/native-read-model/Cargo.toml",
      "../../../../../../infrastructure/event-core-postgres/native-read-model/src/lib.rs",
      "../../../../../../infrastructure/event-core-postgres/native-read-model/src/event_page.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/Cargo.toml",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/lib.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_application.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_application_transaction.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_checkpoint.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_failure.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_page_transaction.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_poison.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_replay.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_stream.rs",
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_stream_retry.rs",
      "../../../../../../infrastructure/platform-runtime/native/Cargo.toml",
      "../../../../../../infrastructure/platform-runtime/native/src/lib.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/worker_lease.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/held_worker_lease.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/worker_lease_session.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/durable_job_acquire.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/durable_job_lane.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/durable_job_postgres.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/durable_job_snapshot.rs",
      "../../../../../../infrastructure/platform-runtime/native/src/durable_job_work_units.rs",
      "src/postgres.rs",
      ...runnerPaths.map((path) => posix.join(runnerRelative, path)),
      "examples/category_projection_runner_parity.rs",
    ]) {
      const p = posix.join(writerDir, target);
      files[p] = readFileSync(new URL("../../" + p, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete category writer separately from readers and refuses a raw sibling", () => {
    const files = writerFiles();
    const ok = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(ok)).toEqual([]);
    expect(member(ok, writerDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    expect(member(ok, runnerDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    // The manifest and the seven statement files precede the consumers.
    for (const target of runnerPaths.slice(8))
      expect(member(ok, runnerDir + "/" + target)?.class).toBe("rust-validated-seam-writer");
    for (const target of ["src/postgres.rs", "examples/category_projection_runner_parity.rs"])
      expect(member(ok, writerDir + "/" + target)?.class).toBe("rust-validated-seam-writer");
    const raw = writerDir + "/src/other.rs";
    expect(Object.hasOwn(files, raw)).toBe(false);
    const extra = scanNativeFixture({ ...files, [raw]: rawRustClient });
    expect(extra.members.filter((m) => m.class === "INDETERMINATE").map((m) => m.path)).toEqual([raw]);
  });
  it.each([
    [
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_stream.rs",
      "deferred_event_count + 1",
      "deferred_event_count + 2",
    ],
    [
      "../../../../../../infrastructure/bounded-context-runtime/native/src/subscription_page_transaction.rs",
      "stream_id = ANY($2::text[])",
      "stream_id <> ALL($2::text[])",
    ],
    [runnerRelative + "/src/postgres/handler.rs", "SET cursor_id", "SET completed"],
    ["src/lib.rs", "revision: 1", "revision: 2"],
    [runnerRelative + "/src/postgres/lease.rs", "ttl_ms: 10_000", "ttl_ms: 20_000"],
    [runnerRelative + "/Cargo.toml", '../../event-core-postgres/native"', '../../other/native"'],
  ])("refuses the category writer after one change to %s", (target, before, after) => {
    const files = writerFiles(),
      p = posix.join(writerDir, target);
    expect(files[p].split(before)).toHaveLength(2);
    files[p] = files[p].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(bad, writerDir + "/Cargo.toml");
    expectUnrecognizedRust(bad, writerDir + "/src/postgres.rs");
  });
  it.each(["missing", "unvalidated"])(
    "refuses the unchanged category writer when its Cargo path owner is %s",
    (target) => {
      const files = writerFiles(),
        manifest = files[writerDir + "/Cargo.toml"];
      const writerClasses = (report) =>
        report.members.filter((m) => m.path.startsWith(writerDir + "/") && /writer/u.test(m.class)).map((m) => m.path);
      expect(writerClasses(scanNativeFixture(files))).toContain(writerDir + "/src/postgres.rs");
      // Every writer byte stays bound; only the owner moves away from the Cargo path.
      const movedOwner = "relocated/native/src/lib.rs";
      files["relocated/native/Cargo.toml"] = files[ownerManifest];
      files[movedOwner] = files[ownerSource];
      files[ownerSource] = rawRustClient;
      const removals = target === "missing" ? [ownerManifest, ownerSource] : [];

      const bad = scanNativeFixture(files, { removals });

      expect(files[writerDir + "/Cargo.toml"]).toBe(manifest);
      expect(member(bad, movedOwner)?.class).toBe("rust-validated-seam-owner");
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      expect(writerClasses(bad)).toEqual([]);
      expectUnrecognizedRust(bad, runnerDir + "/src/postgres/target.rs");
      for (const path of ["Cargo.toml", "src/postgres.rs"]) expectUnrecognizedRust(bad, writerDir + "/" + path);
    },
  );
  it("does not lend the bound runner to another projection or an extra executable", () => {
    const manifest = "unbound/Cargo.toml";
    const sibling = writerDir + "/examples/unbound.rs";
    const report = scanNativeFixture({
      ...writerFiles(),
      [manifest]:
        '[dependencies]\nother = { package = "chase-sets-projection-runner", path = "../infrastructure/bounded-context-runtime/native-projection-runner" }',
      [sibling]: "use chase_sets_projection_runner::postgres::run_once;",
    });
    expect(member(report, runnerDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(report, manifest);
    expectUnrecognizedRust(report, sibling);
  });
  const hostDir = "deployables/platform-worker/native";
  const hostManifest = hostDir + "/Cargo.toml";
  const hostMain = hostDir + "/src/bin/discovery-projections.rs";
  const hostConfig = hostDir + "/src/projections/config.rs";
  const hostIdle = hostDir + "/src/projections/idle.rs";
  const hostSchedule = hostDir + "/src/projections/schedule.rs";
  const hostScheduleTests = hostDir + "/src/projections/schedule_tests.rs";
  const hostGuards = ["guard", "guard_tests", "reach", "reach_tests"].map(
    (file) => hostDir + "/src/projections/" + file + ".rs",
  );
  const hostTests = hostDir + "/src/projections/tests.rs";
  const hostShared = hostDir + "/src/projections/shared.rs";
  const hostJobs = hostDir + "/src/projections/jobs.rs";
  const hostRetention = hostDir + "/src/projections/retention.rs";
  const hostRetentionExample = hostDir + "/examples/retention_sweeps_runner_parity.rs";
  const hostDurableJobs = hostDir + "/src/projections/durable_jobs.rs";
  const hostDispatchers = hostDir + "/src/projections/dispatchers.rs";
  const hostDurableJobsExample = hostDir + "/examples/durable_job_retention_runner_parity.rs";
  const hostImportBatches = hostDir + "/src/projections/import_batches.rs";
  const hostWorkSignals = hostDir + "/src/projections/work_signals.rs";
  const hostWorkSignalsExample = hostDir + "/examples/work_signal_cleanup_runner_parity.rs";
  const hostRealtimeOutbox = hostDir + "/src/projections/realtime_outbox.rs";
  const hostRealtimeOutboxExample = hostDir + "/examples/realtime_outbox_cleanup_runner_parity.rs";
  // The host library that compiles the registry for both binaries.
  const hostLib = hostDir + "/src/lib.rs";
  // The census binary that includes the registry to rebuild groups into a disposable target.
  const hostCensus = hostDir + "/src/bin/native-group-census.rs";
  // The registered writers the host serves through its shared group registry.
  const hostRegistered = () => {
    const manifest = readFileSync(new URL("../../" + hostManifest, import.meta.url), "utf8");
    return registered.filter(({ crate }) => new RegExp(String.raw`^${crate} = `, "mu").test(manifest));
  };
  const hostSources = [
    hostMain,
    hostConfig,
    hostIdle,
    hostSchedule,
    hostScheduleTests,
    ...hostGuards,
    hostTests,
    hostShared,
    hostJobs,
    hostRetention,
    hostRetentionExample,
    hostDurableJobs,
    hostDispatchers,
    hostImportBatches,
    hostDurableJobsExample,
    hostWorkSignals,
    hostWorkSignalsExample,
    hostRealtimeOutbox,
    hostRealtimeOutboxExample,
    hostCensus,
    hostLib,
  ];
  function hostFiles() {
    const files = { ...searchWriterFiles(), ...pickerWriterFiles(), ...allocationWriterFiles() };
    for (const writer of hostRegistered()) Object.assign(files, registeredFiles(writer));
    for (const path of [hostManifest, ...hostSources])
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    return files;
  }

  it("binds the exact worker host through every writer it runs, not another executable", () => {
    // It serves registered writers too, each bound on its own.
    expect(hostRegistered().length).toBeGreaterThan(0);
    const files = hostFiles();
    const ok = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(ok)).toEqual([]);
    expect(member(ok, hostManifest)?.class).toBe("rust-bound-writer-manifest");
    for (const path of hostSources) expect(member(ok, path)?.class).toBe("rust-validated-seam-writer");
    const other = hostDir + "/src/bin/other.rs";
    const extra = scanNativeFixture({ ...files, [other]: files[hostMain] });
    expect(managedPostgresClientPolicyFailures(extra)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(extra, other);
    // A new binary that only calls into the host library's registry is a client too.
    const caller = scanNativeFixture({
      ...files,
      [other]:
        "use chase_sets_platform_worker::shared;\nfn main() { let _ = (shared::GROUPS[0].run, shared::MULTI_GROUPS.len()); }\n",
    });
    expect(managedPostgresClientPolicyFailures(caller)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(caller, other);
  });

  it.each([
    "relocated connector",
    "second connector",
    "writer SQL",
    "search writer SQL",
    "picker writer SQL",
    "wrong Cargo path",
    "wrong search Cargo path",
    "wrong picker Cargo path",
    "missing picker writer",
    "allocation writer SQL",
    "wrong allocation Cargo path",
    "missing allocation writer",
    "wrong runner Cargo path",
    "registered writer SQL",
    "wrong registered Cargo path",
    "missing registered writer",
    "main",
    "config",
    "tests",
    "shared",
    "lib",
  ])("denies the worker host with %s drift", (change) => {
    const files = hostFiles();
    if (change === "relocated connector" || change === "second connector") {
      files["moved/Cargo.toml"] = files[ownerManifest];
      files["moved/src/lib.rs"] = files[ownerSource];
      if (change === "relocated connector") {
        delete files[ownerManifest];
        delete files[ownerSource];
      }
    } else if (change === "writer SQL") {
      const sql = posix.join(writerDir, "../category-projection-backend/src/items.rs");
      files[sql] = files[sql].replace("UPDATE ", "UPDATE /* drift */ ");
    } else if (change === "search writer SQL") {
      const sql = posix.join(searchWriterDir, "../search-projection-backend/src/apply/sql.rs");
      files[sql] = files[sql].replace("UPDATE ", "UPDATE /* drift */ ");
    } else if (change === "picker writer SQL") {
      const sql = posix.join(pickerWriterDir, "../saved-list-picker-projection/src/lib.rs");
      files[sql] = files[sql].replace("SET title = $2", "SET title = $3");
    } else if (change === "wrong picker Cargo path") {
      files[hostManifest] = files[hostManifest].replace('/saved-list-picker-runner"', '/other-runner"');
    } else if (change === "missing picker writer") {
      delete files[posix.join(pickerWriterDir, "src/postgres.rs")];
    } else if (change === "allocation writer SQL") {
      const sql = posix.join(allocationWriterDir, "../channel-allocation-projection/src/lib.rs");
      files[sql] = files[sql].replace("$4::jsonb", "$4::json");
    } else if (change === "wrong allocation Cargo path") {
      files[hostManifest] = files[hostManifest].replace('/channel-allocation-runner"', '/other-runner"');
    } else if (change === "missing allocation writer") {
      delete files[posix.join(allocationWriterDir, "src/postgres.rs")];
    } else if (change === "wrong Cargo path") {
      files[hostManifest] = files[hostManifest].replace('/category-projection-runner"', '/other-runner"');
    } else if (change === "wrong search Cargo path") {
      files[hostManifest] = files[hostManifest].replace('/search-projection-runner"', '/other-runner"');
    } else if (change === "wrong runner Cargo path") {
      files[hostManifest] = files[hostManifest].replace('/native-projection-runner"', '/other-runner"');
    } else if (change === "registered writer SQL") {
      const writer = hostRegistered()[0];
      files[posix.join(writer.dir, "src/postgres.rs")] += "\n// drift";
    } else if (change === "wrong registered Cargo path") {
      const writer = hostRegistered()[0];
      files[hostManifest] = files[hostManifest].replace(`/${posix.basename(writer.dir)}"`, '/other-runner"');
    } else if (change === "missing registered writer") {
      delete files[posix.join(hostRegistered()[0].dir, "src/postgres.rs")];
    } else {
      files[{ main: hostMain, config: hostConfig, tests: hostTests, shared: hostShared, lib: hostLib }[change]] +=
        "\n// drift";
    }
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of [hostManifest, hostMain, hostConfig, hostTests, hostShared]) expectUnrecognizedRust(bad, path);
  });

  const searchWriterDir = "bounded-contexts/discovery/features/search/read-model/search-projection-runner";
  function searchWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "../search-projection-backend/Cargo.toml",
      "../search-projection-backend/src/aliases.rs",
      "../search-projection-backend/src/apply.rs",
      "../search-projection-backend/src/apply/cascade.rs",
      "../search-projection-backend/src/apply/mirrors.rs",
      "../search-projection-backend/src/apply/rebuild.rs",
      "../search-projection-backend/src/apply/refresh.rs",
      "../search-projection-backend/src/apply/slice.rs",
      "../search-projection-backend/src/apply/sql.rs",
      "../search-projection-backend/src/contents.rs",
      "../search-projection-backend/src/document.rs",
      "../search-projection-backend/src/embedding.rs",
      "../search-projection-backend/src/envelope.rs",
      "../search-projection-backend/src/fields.rs",
      "../search-projection-backend/src/items.rs",
      "../search-projection-backend/src/lib.rs",
      "../search-projection-backend/src/localized.rs",
      "../search-projection-backend/src/references.rs",
      "../search-projection-backend/src/run.rs",
      "../search-projection-backend/src/search_text.rs",
      "../search-projection-backend/src/structures.rs",
      "Cargo.toml",
      "examples/search_projection_runner_parity.rs",
      "src/envelope.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/postgres/statements.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(searchWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete search writer but not a sibling consumer of its session", () => {
    const files = searchWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, searchWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/postgres/statements.rs", "examples/search_projection_runner_parity.rs"])
      expect(member(report, searchWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = searchWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_search_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["../search-projection-backend/src/apply/sql.rs", "WHERE blueprint_id = $1", "WHERE blueprint_id <> $1"],
    [
      "../search-projection-backend/src/apply/sql.rs",
      "last_global_position <= $3::bigint",
      "last_global_position < $3::bigint",
    ],
    ["../search-projection-backend/src/apply/cascade.rs", "ids.truncate(BUDGET)", "ids.truncate(BUDGET + 1)"],
    ["src/lib.rs", "version: 9", "version: 8"],
    ["src/postgres/statements.rs", "statement.columns().is_empty()", "false"],
    [runnerRelative + "/src/postgres/handler.rs", "SET cursor_id", "SET completed"],
  ])("refuses the unchanged search writer manifest after changing %s: %s", (target, before, after) => {
    const files = searchWriterFiles();
    const path = posix.join(searchWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/search_projection_runner_parity.rs"])
      expectUnrecognizedRust(bad, searchWriterDir + "/" + path);
  });

  const pickerWriterDir = "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner";
  function pickerWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "../saved-list-picker-projection/Cargo.toml",
      "../saved-list-picker-projection/src/lib.rs",
      "Cargo.toml",
      "examples/picker_projection_runner_parity.rs",
      "src/envelope.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(pickerWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Saved List picker writer but not a sibling consumer of its session", () => {
    const files = pickerWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, pickerWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/envelope.rs", "examples/picker_projection_runner_parity.rs"])
      expect(member(report, pickerWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = pickerWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_saved_list_picker_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["../saved-list-picker-projection/src/lib.rs", "SET title = $2", "SET title = $3"],
    ["src/lib.rs", "version: 1,", "version: 2,"],
    ["src/postgres.rs", "(Bind::Int(i), &Type::INT4)", "(Bind::Int(i), _)"],
    [runnerRelative + "/src/postgres/handler.rs", "SET cursor_id", "SET completed"],
  ])("refuses the unchanged Saved List picker writer manifest after changing %s: %s", (target, before, after) => {
    const files = pickerWriterFiles();
    const path = posix.join(pickerWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/picker_projection_runner_parity.rs"])
      expectUnrecognizedRust(bad, pickerWriterDir + "/" + path);
  });

  const feedRowWriterDir =
    "bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-row-projection-runner";
  function feedRowWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "../feed-row-projection-backend/Cargo.toml",
      "../feed-row-projection-backend/src/apply.rs",
      "../feed-row-projection-backend/src/js.rs",
      "../feed-row-projection-backend/src/lib.rs",
      "../feed-row-projection-backend/src/row.rs",
      "Cargo.toml",
      "examples/feed_row_projection_runner_parity.rs",
      "src/envelope.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/postgres/statements.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(feedRowWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Google Shopping feed-row writer but not a sibling consumer of its session", () => {
    const files = feedRowWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, feedRowWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of [
      "src/postgres.rs",
      "src/postgres/statements.rs",
      "src/envelope.rs",
      "examples/feed_row_projection_runner_parity.rs",
    ])
      expect(member(report, feedRowWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = feedRowWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_feed_row_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["../feed-row-projection-backend/src/apply.rs", "LIMIT $3::integer", "LIMIT $3::bigint"],
    ["src/lib.rs", "version: 2,", "version: 3,"],
    ["src/postgres/statements.rs", "(&Type::INT4, Value::Number(n))", "(_, Value::Number(n))"],
    [runnerRelative + "/src/postgres/handler.rs", "SET cursor_id", "SET completed"],
  ])("refuses the unchanged feed-row writer manifest after changing %s: %s", (target, before, after) => {
    const files = feedRowWriterFiles();
    const path = posix.join(feedRowWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/feed_row_projection_runner_parity.rs"])
      expectUnrecognizedRust(bad, feedRowWriterDir + "/" + path);
  });

  const policyWriterDir = "infrastructure/platform-policy/native-projection-runner";
  function policyWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/policy_projection_runner_parity.rs",
      "src/lib.rs",
      "src/plan.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(policyWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete policy document writer but not a sibling consumer of its session", () => {
    const files = policyWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, policyWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/lib.rs", "examples/policy_projection_runner_parity.rs"])
      expect(member(report, policyWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = policyWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_platform_policy_projection_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/plan.rs", "WHERE document_id = $1", "WHERE document_id <> $1"],
    ["src/lib.rs", "version: 1,", "version: 2,"],
    ["src/postgres.rs", "(Bind::Version(v), &Type::INT8)", "(Bind::Version(v), _)"],
    ["../../bounded-context-runtime/native-projection-runner/src/postgres/source.rs", "*name == context", "true"],
  ])("refuses the unchanged policy document writer manifest after changing %s: %s", (target, before, after) => {
    const files = policyWriterFiles();
    const path = posix.join(policyWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/policy_projection_runner_parity.rs"])
      expectUnrecognizedRust(bad, policyWriterDir + "/" + path);
  });

  const standingWriterDir = "bounded-contexts/discovery/support/market-support/offer-standing-runner";
  function standingWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/offer_standing_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
      "../offer-standing-native/Cargo.toml",
      "../offer-standing-native/src/lib.rs",
    ]) {
      const path = posix.join(standingWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete offer-standing writer but not a sibling consumer of its session", () => {
    const files = standingWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, standingWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/lib.rs", "examples/offer_standing_runner_parity.rs"])
      expect(member(report, standingWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = standingWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_offer_standing_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["../offer-standing-native/src/lib.rs", "WHERE account_id = $1", "WHERE account_id <> $1"],
    ["src/lib.rs", "version: 1,", "version: 2,"],
    ["src/postgres.rs", "&[Type::TEXT, Type::BOOL, Type::INT4]", "&[Type::TEXT, Type::BOOL, Type::INT8]"],
    [
      "../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/postgres/realtime.rs",
      "-5927634652584768510",
      "-5927634652584768511",
    ],
    [
      "../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/js.rs",
      "'\\u{feff}'",
      "'\\u{0085}'",
    ],
  ])("refuses the unchanged offer-standing writer manifest after changing %s: %s", (target, before, after) => {
    const files = standingWriterFiles();
    const path = posix.join(standingWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/offer_standing_runner_parity.rs"])
      expectUnrecognizedRust(bad, standingWriterDir + "/" + path);
  });

  const alertPageWriterDir = "bounded-contexts/discovery/features/product-alerts/read-model/alert-page-runner";
  function alertPageWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/alert_page_runner_parity.rs",
      "src/lib.rs",
      "src/plan.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(alertPageWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete product-alert page writer but not a sibling consumer of its session", () => {
    const files = alertPageWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, alertPageWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/plan.rs", "examples/alert_page_runner_parity.rs"])
      expect(member(report, alertPageWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = alertPageWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_product_alert_page_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/plan.rs", "WHERE alert_id = $3", "WHERE alert_id <> $3"],
    ["src/lib.rs", "version: 1,", "version: 2,"],
    ["src/postgres.rs", "(Bind::Json(s), &Type::JSONB)", "(Bind::Json(s), _)"],
  ])("refuses the unchanged product-alert page writer manifest after changing %s: %s", (target, before, after) => {
    const files = alertPageWriterFiles();
    const path = posix.join(alertPageWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/alert_page_runner_parity.rs"])
      expectUnrecognizedRust(bad, alertPageWriterDir + "/" + path);
  });

  const notifyWriterDir =
    "bounded-contexts/discovery/features/product-alerts/integrations/notifications/notification-runner";
  function notifyWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/alert_notification_runner_parity.rs",
      "src/lib.rs",
      "src/plan.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(notifyWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete product-alert notification writer but not a sibling consumer of its session", () => {
    const files = notifyWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, notifyWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/plan.rs", "examples/alert_notification_runner_parity.rs"])
      expect(member(report, notifyWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = notifyWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_product_alert_notification_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/plan.rs", "Side::Listing => price <= threshold,", "Side::Listing => price < threshold,"],
    ["src/lib.rs", "version: 2,", "version: 1,"],
    ["src/postgres.rs", "(Bind::Big(v), &Type::INT8)", "(Bind::Big(v), _)"],
  ])(
    "refuses the unchanged product-alert notification writer manifest after changing %s: %s",
    (target, before, after) => {
      const files = notifyWriterFiles();
      const path = posix.join(notifyWriterDir, target);
      expect(files[path]).toContain(before);
      files[path] = files[path].replace(before, after);
      const bad = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      for (const path of ["Cargo.toml", "src/postgres.rs", "examples/alert_notification_runner_parity.rs"])
        expectUnrecognizedRust(bad, notifyWriterDir + "/" + path);
    },
  );

  const photoWriterDir = "bounded-contexts/discovery/support/market-support/listing-photo-runner";
  function photoWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/listing_photo_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(photoWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete listing photo writer but not a sibling consumer of its session", () => {
    const files = photoWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, photoWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/listing_photo_runner_parity.rs"])
      expect(member(report, photoWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = photoWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_listing_photo_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/postgres.rs", "ON CONFLICT (event_id) DO NOTHING", "ON CONFLICT (event_id) DO UPDATE SET notified = true"],
    ["src/lib.rs", "pub const WINDOW_MS: i64 = 5 * 60_000;", "pub const WINDOW_MS: i64 = 60 * 60_000;"],
    ["src/postgres.rs", "if !applied {", "if false && !applied {"],
  ])("refuses the unchanged listing photo writer manifest after changing %s: %s", (target, before, after) => {
    const files = photoWriterFiles();
    const path = posix.join(photoWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/listing_photo_runner_parity.rs"])
      expectUnrecognizedRust(bad, photoWriterDir + "/" + path);
  });

  const storageLocationWriterDir =
    "bounded-contexts/inventory/features/storage-locations/read-model/storage-location-runner";
  function storageLocationWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/storage_location_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(storageLocationWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete storage location writer but not a sibling consumer of its session", () => {
    const files = storageLocationWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, storageLocationWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/storage_location_runner_parity.rs"])
      expect(member(report, storageLocationWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = storageLocationWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_storage_location_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "WHERE storage_location_id = $1", "WHERE true OR storage_location_id = $1"],
    [
      "src/lib.rs",
      'pub const RESET_DELETE: &str = "DELETE FROM inventory_storage_locations";',
      'pub const RESET_DELETE: &str = "TRUNCATE inventory_storage_locations CASCADE";',
    ],
    ["src/postgres.rs", "if !handler.query(&children, &[]).await?.is_empty() {", "if false {"],
  ])("refuses the unchanged storage location writer manifest after changing %s: %s", (target, before, after) => {
    const files = storageLocationWriterFiles();
    const path = posix.join(storageLocationWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/storage_location_runner_parity.rs"])
      expectUnrecognizedRust(bad, storageLocationWriterDir + "/" + path);
  });

  const turnaroundPublicationWriterDir =
    "bounded-contexts/inventory/features/turnaround/read-model/turnaround-publication-runner";
  function turnaroundPublicationWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/turnaround_publication_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(turnaroundPublicationWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete turnaround publication writer but not a sibling consumer of its session", () => {
    const files = turnaroundPublicationWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, turnaroundPublicationWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/turnaround_publication_runner_parity.rs"])
      expect(member(report, turnaroundPublicationWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = turnaroundPublicationWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_turnaround_publication_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "ON CONFLICT (event_id) DO NOTHING", "ON CONFLICT (event_id) DO UPDATE SET at = now()"],
    [
      "src/lib.rs",
      'LISTING_STREAM_PREFIX: &str = "marketplace.listing-"',
      'LISTING_STREAM_PREFIX: &str = "marketplace."',
    ],
    ["src/postgres.rs", "map_err(|_| Error::State)", "map_err(|_| Error::Handler)"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged turnaround publication writer manifest after changing %s: %s", (target, before, after) => {
    const files = turnaroundPublicationWriterFiles();
    const path = posix.join(turnaroundPublicationWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/turnaround_publication_runner_parity.rs"])
      expectUnrecognizedRust(bad, turnaroundPublicationWriterDir + "/" + path);
  });

  const reservationWriterDir = "bounded-contexts/inventory/features/reservations/read-model/reservation-runner";
  function reservationWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/reservation_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(reservationWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete reservation writer but not a sibling consumer of its session", () => {
    const files = reservationWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, reservationWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/reservation_runner_parity.rs"])
      expect(member(report, reservationWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = reservationWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_reservation_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "WHERE reservation_request_id = $1", "WHERE true OR reservation_request_id = $1"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', "STREAM_PREFIXES: &[&str] = &[]"],
    ["src/postgres.rs", "map_err(|_| Error::State)", "map_err(|_| Error::Handler)"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged reservation writer manifest after changing %s: %s", (target, before, after) => {
    const files = reservationWriterFiles();
    const path = posix.join(reservationWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/reservation_runner_parity.rs"])
      expectUnrecognizedRust(bad, reservationWriterDir + "/" + path);
  });

  const affectedLineWriterDir =
    "bounded-contexts/platform-operations/features/support-requests/integrations/source/affected-line-amount-runner";
  function affectedLineWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/affected_line_amount_runner_parity.rs",
      "src/lib.rs",
      "src/plan.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(affectedLineWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete affected line amount group writer but not a sibling consumer of its sessions", () => {
    const files = affectedLineWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, affectedLineWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/lib.rs", "examples/affected_line_amount_runner_parity.rs"])
      expect(member(report, affectedLineWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = affectedLineWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_support_affected_line_amount_runner::postgres::run_group_fenced;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/postgres.rs", "WHERE order_id = $1 AND line_id = $2", "WHERE order_id = $1 OR line_id = $2"],
    ["src/lib.rs", "version: 1,", "version: 2,"],
    [
      "src/postgres.rs",
      "matches!(*ty, Type::TEXT | Type::NUMERIC)",
      "matches!(*ty, Type::TEXT | Type::NUMERIC | Type::JSONB)",
    ],
  ])("refuses the unchanged affected line amount writer manifest after changing %s: %s", (target, before, after) => {
    const files = affectedLineWriterFiles();
    const path = posix.join(affectedLineWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/affected_line_amount_runner_parity.rs"])
      expectUnrecognizedRust(bad, affectedLineWriterDir + "/" + path);
  });

  const itemDetailWriterDir = "bounded-contexts/discovery/features/item-detail/read-model/item-detail-runner";
  const marketWriterDir = "bounded-contexts/discovery/support/market-support/market-projection-runner";
  const marketWriterTargets = [
    "Cargo.toml",
    "examples/market_projection_runner_parity.rs",
    "src/lib.rs",
    "src/decode.rs",
    "src/listing_json.rs",
    "src/tests.rs",
    "src/postgres.rs",
    "src/postgres/bind.rs",
    "src/postgres/catalog.rs",
    "src/postgres/checkout.rs",
    "src/postgres/identity.rs",
    "src/postgres/inventory.rs",
    "src/postgres/market.rs",
    "src/postgres/marketplace.rs",
    "src/postgres/marketplace/sql.rs",
    "src/postgres/ordering.rs",
    "../../../../../infrastructure/event-core-postgres/native-review-scoring/Cargo.toml",
    "../../../../../infrastructure/event-core-postgres/native-review-scoring/src/lib.rs",
  ];
  function marketWriterFiles() {
    const files = feedRowWriterFiles();
    for (const target of marketWriterTargets) {
      const path = posix.join(marketWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete market group writer but not a sibling consumer of its sessions", () => {
    const files = marketWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, marketWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/postgres/catalog.rs", "examples/market_projection_runner_parity.rs"])
      expect(member(report, marketWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = marketWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_market_projection_runner::postgres::run_group_fenced;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [
      "../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/postgres/measures.rs",
      "WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version <= $3",
      "WHERE checkpoint_key = $1",
    ],
    ["src/postgres/catalog.rs", "WHERE listing.catalog_catalog_item_id = $1", "WHERE true"],
    ["src/postgres/marketplace/sql.rs", "discovery_market_account_reviews", "discovery_market_accounts"],
    ["src/lib.rs", "pub const REVISION: u32 = 2;", "pub const REVISION: u32 = 3;"],
    ["../../../../../infrastructure/event-core-postgres/native-review-scoring/src/lib.rs", "fn ", "fn  "],
    [
      "../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/measures.rs",
      "|| !digest",
      "|| digest",
    ],
  ])("refuses the unchanged market group writer manifest after changing %s: %s", (target, before, after) => {
    const files = marketWriterFiles();
    const path = posix.join(marketWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/market_projection_runner_parity.rs"])
      expectUnrecognizedRust(bad, marketWriterDir + "/" + path);
  });
  it("refuses the market group writer when the feed row writer it calls is not bound", () => {
    const files = marketWriterFiles();
    const path = posix.join(feedRowWriterDir, "src/postgres.rs");
    files[path] = files[path].replace("pub async fn refresh_listing", "pub(crate) async fn refresh_listing");
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(bad, marketWriterDir + "/Cargo.toml");
  });
  function itemDetailWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/item_detail_runner_parity.rs",
      "src/lib.rs",
      "src/page.rs",
      "src/plan.rs",
      "src/postgres.rs",
      "src/sql.rs",
      "src/tests.rs",
      "../../../search/read-model/search-projection-backend/Cargo.toml",
      "../../../search/read-model/search-projection-backend/src/lib.rs",
      "../../../search/read-model/search-projection-backend/src/localized.rs",
      "../../../search/read-model/search-projection-backend/src/envelope.rs",
      "../../../search/read-model/search-projection-backend/src/run.rs",
    ]) {
      const path = posix.join(itemDetailWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete item-detail writer but not a sibling consumer of its session", () => {
    const files = itemDetailWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, itemDetailWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/page.rs", "examples/item_detail_runner_parity.rs"])
      expect(member(report, itemDetailWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = itemDetailWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_discovery_item_detail_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/sql.rs", "WHERE catalog_item_id = ANY($1)", "WHERE catalog_item_id <> ANY($1)"],
    ["src/lib.rs", "version: 3,", "version: 2,"],
    ["src/postgres.rs", "const UNHANDLED: &'static [&'static str] = &UNHANDLED;", ""],
    ["../../../search/read-model/search-projection-backend/src/localized.rs", "pub fn decode", "pub(crate) fn decode"],
  ])("refuses the unchanged item-detail writer manifest after changing %s: %s", (target, before, after) => {
    const files = itemDetailWriterFiles();
    const path = posix.join(itemDetailWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/item_detail_runner_parity.rs"])
      expectUnrecognizedRust(bad, itemDetailWriterDir + "/" + path);
  });

  const allocationWriterDir =
    "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner";
  function allocationWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "../channel-allocation-projection/Cargo.toml",
      "../channel-allocation-projection/src/lib.rs",
      "../channel-allocation-projection/src/tests.rs",
      "Cargo.toml",
      "examples/channel_allocation_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
    ]) {
      const path = posix.join(allocationWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete channel allocation writer but not a sibling consumer of its session", () => {
    const files = allocationWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, allocationWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/lib.rs", "examples/channel_allocation_runner_parity.rs"])
      expect(member(report, allocationWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = allocationWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_channel_allocation_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [
      "../channel-allocation-projection/src/lib.rs",
      "allocation_revision < EXCLUDED.allocation_revision",
      "allocation_revision <= EXCLUDED.allocation_revision",
    ],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', "STREAM_PREFIXES: &[&str] = &[]"],
    ["src/postgres.rs", "map_err(|_| Error::State)", "map_err(|_| Error::Handler)"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/postgres/handler.rs", "SET cursor_id", "SET completed"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged channel allocation writer manifest after changing %s: %s", (target, before, after) => {
    const files = allocationWriterFiles();
    const path = posix.join(allocationWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/channel_allocation_runner_parity.rs"])
      expectUnrecognizedRust(bad, allocationWriterDir + "/" + path);
  });

  const holdWriterDir = "bounded-contexts/inventory/features/holds/read-model/hold-runner";
  function holdWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/hold_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(holdWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete hold writer but not a sibling consumer of its session", () => {
    const files = holdWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, holdWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/hold_runner_parity.rs"])
      expect(member(report, holdWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = holdWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_hold_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "WHERE inventory_holds.last_stream_version < $11", "WHERE true"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    ["src/lib.rs", '("23503", "inventory_holds_item_id_fkey")', '("23514", "inventory_holds_item_id_fkey")'],
    ["src/postgres.rs", "return Err(Error::State);", "return Ok(());"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged hold writer manifest after changing %s: %s", (target, before, after) => {
    const files = holdWriterFiles();
    const path = posix.join(holdWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/hold_runner_parity.rs"])
      expectUnrecognizedRust(bad, holdWriterDir + "/" + path);
  });

  const restockDecisionWriterDir =
    "bounded-contexts/inventory/features/restock-decisions/read-model/restock-decision-runner";
  function restockDecisionWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/restock_decision_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(restockDecisionWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete restock decision writer but not a sibling consumer of its session", () => {
    const files = restockDecisionWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, restockDecisionWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/restock_decision_runner_parity.rs"])
      expect(member(report, restockDecisionWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = restockDecisionWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_restock_decision_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "AND inventory_restock_decisions.status = 'pending'", "AND true"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    [
      "src/lib.rs",
      '("23503", "inventory_restock_decisions_item_id_fkey")',
      '("23514", "inventory_restock_decisions_item_id_fkey")',
    ],
    ["src/postgres.rs", "return Err(Error::State);", "return Ok(());"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged restock decision writer manifest after changing %s: %s", (target, before, after) => {
    const files = restockDecisionWriterFiles();
    const path = posix.join(restockDecisionWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/restock_decision_runner_parity.rs"])
      expectUnrecognizedRust(bad, restockDecisionWriterDir + "/" + path);
  });

  const itemWriterDir = "bounded-contexts/inventory/features/inventory-items/read-model/item-runner";
  function itemWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/item_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(itemWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete item writer but not a sibling consumer of its session", () => {
    const files = itemWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, itemWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/item_runner_parity.rs"])
      expect(member(report, itemWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = itemWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_item_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "WHERE inventory_items.last_stream_version < $9", "WHERE true"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    [
      "src/lib.rs",
      '("23503", "inventory_items_storage_location_id_fkey")',
      '("23514", "inventory_items_storage_location_id_fkey")',
    ],
    ["src/postgres.rs", "return Err(Error::State);", "return Ok(());"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged item writer manifest after changing %s: %s", (target, before, after) => {
    const files = itemWriterFiles();
    const path = posix.join(itemWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/item_runner_parity.rs"])
      expectUnrecognizedRust(bad, itemWriterDir + "/" + path);
  });

  const recoveredItemWriterDir = "bounded-contexts/inventory/features/recovered-items/read-model/recovered-item-runner";
  function recoveredItemWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/recovered_item_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(recoveredItemWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete recovered item writer but not a sibling consumer of its session", () => {
    const files = recoveredItemWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, recoveredItemWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/recovered_item_runner_parity.rs"])
      expect(member(report, recoveredItemWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = recoveredItemWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_recovered_item_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "WHERE inventory_recovered_items.last_stream_version < EXCLUDED.last_stream_version", "WHERE true"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    ["src/lib.rs", "pub const ACTOR_BIND: usize = 3;", "pub const ACTOR_BIND: usize = 2;"],
    ["src/postgres.rs", "return Err(Error::State);", "return Ok(());"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
    [
      runnerRelative + "/src/postgres/source.rs",
      "WHERE event_id = $1 AND global_position = $2::bigint",
      "WHERE event_id = $1",
    ],
  ])("refuses the unchanged recovered item writer manifest after changing %s: %s", (target, before, after) => {
    const files = recoveredItemWriterFiles();
    const path = posix.join(recoveredItemWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/recovered_item_runner_parity.rs"])
      expectUnrecognizedRust(bad, recoveredItemWriterDir + "/" + path);
  });

  const itemLedgerWriterDir = "bounded-contexts/inventory/features/inventory-items/read-model/item-ledger-runner";
  function itemLedgerWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/item_ledger_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(itemLedgerWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete item ledger writer but not a sibling consumer of its session", () => {
    const files = itemLedgerWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, itemLedgerWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/item_ledger_runner_parity.rs"])
      expect(member(report, itemLedgerWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = itemLedgerWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_item_ledger_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "ON CONFLICT (ledger_entry_id) DO NOTHING", "ON CONFLICT DO NOTHING"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    ["src/lib.rs", "AND kind = 'hold-placed'", "AND kind <> 'hold-placed'"],
    ["src/postgres.rs", "return Err(Error::State);", "return Ok(());"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
    [
      runnerRelative + "/src/postgres/source.rs",
      "SELECT performed_by_user_id, for_account_id, tenant_id FROM",
      "SELECT performed_by_user_id, tenant_id, for_account_id FROM",
    ],
  ])("refuses the unchanged item ledger writer manifest after changing %s: %s", (target, before, after) => {
    const files = itemLedgerWriterFiles();
    const path = posix.join(itemLedgerWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/item_ledger_runner_parity.rs"])
      expectUnrecognizedRust(bad, itemLedgerWriterDir + "/" + path);
  });

  const turnaroundWriterDir = "bounded-contexts/inventory/features/turnaround/read-model/turnaround-runner";
  function turnaroundWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/turnaround_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(turnaroundWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete turnaround writer but not a sibling consumer of its session", () => {
    const files = turnaroundWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, turnaroundWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/turnaround_runner_parity.rs"])
      expect(member(report, turnaroundWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = turnaroundWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_turnaround_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/lib.rs", "ON CONFLICT (event_id) DO NOTHING", "ON CONFLICT (event_id) DO UPDATE SET recorded_at = now()"],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', 'STREAM_PREFIXES: &[&str] = &["inventory"]'],
    ["src/postgres.rs", "Refusal::Throws(_) => Error::Handler", "Refusal::Throws(_) => Error::State"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged turnaround writer manifest after changing %s: %s", (target, before, after) => {
    const files = turnaroundWriterFiles();
    const path = posix.join(turnaroundWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/turnaround_runner_parity.rs"])
      expectUnrecognizedRust(bad, turnaroundWriterDir + "/" + path);
  });

  const checkoutCatalogWriterDir = "bounded-contexts/checkout/features/cart/integrations/catalog/catalog-item-runner";
  const catalogMirrorRelative = "../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror";
  function checkoutCatalogWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/catalog_item_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
      ...["Cargo.toml", "src/lib.rs", "src/js.rs", "src/measures.rs", "src/schema.rs", "src/sql.rs", "src/text.rs"].map(
        (file) => posix.join(catalogMirrorRelative, file),
      ),
    ]) {
      const path = posix.join(checkoutCatalogWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Checkout catalog mirror writer but not a sibling consumer of its session", () => {
    const files = checkoutCatalogWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, checkoutCatalogWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/tests.rs", "examples/catalog_item_runner_parity.rs"])
      expect(member(report, checkoutCatalogWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = checkoutCatalogWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_checkout_catalog_item_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [catalogMirrorRelative + "/src/sql.rs", "AND product_schema IS DISTINCT FROM $2::jsonb", "AND true"],
    [
      catalogMirrorRelative + "/src/lib.rs",
      'ITEM_STREAM_PREFIX: &str = "catalog.item-"',
      'ITEM_STREAM_PREFIX: &str = "catalog."',
    ],
    [catalogMirrorRelative + "/src/schema.rs", "Some(_) => Err(Refusal::Schema),", "Some(_) => Ok(Vec::new()),"],
    [catalogMirrorRelative + "/src/text.rs", 'eq_ignore_ascii_case("jp")', 'eq_ignore_ascii_case("xx")'],
    [catalogMirrorRelative + "/Cargo.toml", 'ryu-js = "1"', 'ryu-js = "0.2"'],
    ["src/lib.rs", 'retired: "archived",', 'retired: "retired",'],
    ["src/postgres.rs", "Some(Reset::ReplayOnly)", "Some(Reset::GenerationCutover)"],
    ["src/postgres.rs", "if params.len() != values.len()", "if false"],
    ["../" + runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged Checkout catalog mirror writer manifest after changing %s: %s", (target, before, after) => {
    const files = checkoutCatalogWriterFiles();
    const path = posix.join(checkoutCatalogWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/catalog_item_runner_parity.rs"])
      expectUnrecognizedRust(bad, checkoutCatalogWriterDir + "/" + path);
  });

  const collectionsCatalogWriterDir =
    "bounded-contexts/collections/features/saved-lists/integrations/catalog/catalog-product-runner";
  function collectionsCatalogWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/catalog_product_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
      ...["Cargo.toml", "src/lib.rs", "src/js.rs", "src/measures.rs", "src/schema.rs", "src/sql.rs", "src/text.rs"].map(
        (file) => posix.join(catalogMirrorRelative, file),
      ),
    ]) {
      const path = posix.join(collectionsCatalogWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Collections catalog mirror writer but not a sibling consumer of its session", () => {
    const files = collectionsCatalogWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, collectionsCatalogWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/tests.rs", "examples/catalog_product_runner_parity.rs"])
      expect(member(report, collectionsCatalogWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = collectionsCatalogWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_collections_catalog_product_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [catalogMirrorRelative + "/src/sql.rs", "AND product_schema IS DISTINCT FROM $2::jsonb", "AND true"],
    [catalogMirrorRelative + "/src/lib.rs", "Some(_) => return Err(Refusal::Subtitle),", "Some(_) => None,"],
    ["src/lib.rs", 'archived: "missing",', 'archived: "archived",'],
    ["src/lib.rs", "refresh_on_publish: true,", "refresh_on_publish: false,"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::ReplayOnly)"],
    ["src/postgres.rs", "if params.len() != values.len()", "if false"],
    ["../" + runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])(
    "refuses the unchanged Collections catalog mirror writer manifest after changing %s: %s",
    (target, before, after) => {
      const files = collectionsCatalogWriterFiles();
      const path = posix.join(collectionsCatalogWriterDir, target);
      expect(files[path]).toContain(before);
      files[path] = files[path].replace(before, after);
      const bad = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      for (const path of ["Cargo.toml", "src/postgres.rs", "examples/catalog_product_runner_parity.rs"])
        expectUnrecognizedRust(bad, collectionsCatalogWriterDir + "/" + path);
    },
  );

  const catalogItemWriterDir =
    "bounded-contexts/inventory/features/inventory-items/integrations/catalog/catalog-item-runner";
  function catalogItemWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/catalog_item_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/schema.rs",
      "src/sql.rs",
      "src/tests.rs",
      "src/text.rs",
    ]) {
      const path = posix.join(catalogItemWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete catalog mirror writer but not a sibling consumer of its session", () => {
    const files = catalogItemWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, catalogItemWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/catalog_item_runner_parity.rs"])
      expect(member(report, catalogItemWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = catalogItemWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_catalog_item_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    ["src/sql.rs", "FOR UPDATE OF fence", "FOR SHARE OF fence"],
    ["src/sql.rs", "AND product_schema IS DISTINCT FROM $2::jsonb", "AND true"],
    ["src/lib.rs", 'ITEM_STREAM_PREFIX: &str = "catalog.item-"', 'ITEM_STREAM_PREFIX: &str = "catalog."'],
    ["src/postgres.rs", "Some(Reset::ReplayOnly)", "Some(Reset::GenerationCutover)"],
    ["src/postgres.rs", "if params.len() != values.len()", "if false"],
    ["src/schema.rs", "Some(_) => Err(Refusal::Schema),", "Some(_) => Ok(Vec::new()),"],
    ["src/text.rs", 'eq_ignore_ascii_case("jp")', 'eq_ignore_ascii_case("xx")'],
    // One level deeper than the other writers.
    ["../" + runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged catalog mirror writer manifest after changing %s: %s", (target, before, after) => {
    const files = catalogItemWriterFiles();
    const path = posix.join(catalogItemWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/catalog_item_runner_parity.rs"])
      expectUnrecognizedRust(bad, catalogItemWriterDir + "/" + path);
  });

  const marketplaceCatalogWriterDir =
    "bounded-contexts/marketplace/features/listings/integrations/supply/catalog-item-runner";
  function marketplaceCatalogWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/catalog_item_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/sql.rs",
      "src/tests.rs",
      ...["Cargo.toml", "src/lib.rs", "src/js.rs", "src/measures.rs", "src/schema.rs", "src/sql.rs", "src/text.rs"].map(
        (file) => posix.join(catalogMirrorRelative, file),
      ),
    ]) {
      const path = posix.join(marketplaceCatalogWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Marketplace catalog mirror writer but not a sibling consumer of its session", () => {
    const files = marketplaceCatalogWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, marketplaceCatalogWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "src/tests.rs", "examples/catalog_item_runner_parity.rs"])
      expect(member(report, marketplaceCatalogWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = marketplaceCatalogWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_marketplace_catalog_item_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [catalogMirrorRelative + "/src/sql.rs", "AND product_schema IS DISTINCT FROM $2::jsonb", "AND true"],
    [catalogMirrorRelative + "/src/lib.rs", "Some(_) => return Err(Refusal::Subtitle),", "Some(_) => None,"],
    [catalogMirrorRelative + "/src/measures.rs", '"stackable-height", "non-stackable"', '"stackable-height", "loose"'],
    ["src/sql.rs", "WHERE value <> $2", "WHERE value = $2"],
    ["src/lib.rs", 'retired: "retired",', 'retired: "archived",'],
    [
      "src/lib.rs",
      'CATEGORY_STREAM_PREFIX: &str = "catalog.category-"',
      'CATEGORY_STREAM_PREFIX: &str = "catalog.category"',
    ],
    ["src/postgres.rs", "Some(Reset::ReplayOnly)", "Some(Reset::GenerationCutover)"],
    ["src/postgres.rs", "sql::RESET_PARTS", "sql::PURGE"],
    ["src/postgres.rs", "if params.len() != values.len()", "if false"],
    ["../" + runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])(
    "refuses the unchanged Marketplace catalog mirror writer manifest after changing %s: %s",
    (target, before, after) => {
      const files = marketplaceCatalogWriterFiles();
      const path = posix.join(marketplaceCatalogWriterDir, target);
      expect(files[path]).toContain(before);
      files[path] = files[path].replace(before, after);
      const bad = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      for (const path of ["Cargo.toml", "src/postgres.rs", "examples/catalog_item_runner_parity.rs"])
        expectUnrecognizedRust(bad, marketplaceCatalogWriterDir + "/" + path);
    },
  );

  const holdCollisionWriterDir = "bounded-contexts/inventory/features/hold-collisions/read-model/hold-collision-runner";
  function holdCollisionWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/hold_collision_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(holdCollisionWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete hold collision writer but not a sibling consumer of its session", () => {
    const files = holdCollisionWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, holdCollisionWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/hold_collision_runner_parity.rs"])
      expect(member(report, holdCollisionWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = holdCollisionWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_inventory_hold_collision_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [
      "src/lib.rs",
      "inventory_hold_collisions.last_stream_version < EXCLUDED.last_stream_version",
      "inventory_hold_collisions.last_stream_version <= EXCLUDED.last_stream_version",
    ],
    ["src/lib.rs", 'STREAM_PREFIXES: &[&str] = &["inventory."]', "STREAM_PREFIXES: &[&str] = &[]"],
    ["src/postgres.rs", "map_err(|_| Error::State)", "map_err(|_| Error::Handler)"],
    ["src/postgres.rs", "Some(Reset::TruncateOwnedTables)", "Some(Reset::GenerationCutover)"],
    [runnerRelative + "/src/recovery.rs", "WHERE contype = 'f'", "WHERE contype = 'c'"],
  ])("refuses the unchanged hold collision writer manifest after changing %s: %s", (target, before, after) => {
    const files = holdCollisionWriterFiles();
    const path = posix.join(holdCollisionWriterDir, target);
    expect(files[path]).toContain(before);
    files[path] = files[path].replace(before, after);
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const path of ["Cargo.toml", "src/postgres.rs", "examples/hold_collision_runner_parity.rs"])
      expectUnrecognizedRust(bad, holdCollisionWriterDir + "/" + path);
  });

  const checkoutSupplyWriterDir =
    "bounded-contexts/checkout/features/cart/integrations/inventory/inventory-supply-runner";
  function checkoutSupplyWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/inventory_supply_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(checkoutSupplyWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Checkout inventory supply writer but not a sibling consumer of its session", () => {
    const files = checkoutSupplyWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, checkoutSupplyWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/inventory_supply_runner_parity.rs"])
      expect(member(report, checkoutSupplyWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = checkoutSupplyWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_checkout_inventory_supply_runner::postgres::run_once;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [
      "src/lib.rs",
      "checkout_supply_items.last_stream_version < EXCLUDED.last_stream_version",
      "checkout_supply_items.last_stream_version <= EXCLUDED.last_stream_version",
    ],
    ["src/lib.rs", "AND o.inventory_item_id = supply.item_id", "AND o.listing_id IS NOT NULL"],
    ["src/lib.rs", "return Err(Refusal::ObjectBind(name))", "Some(String::new())"],
    ["src/postgres.rs", "if returned.is_empty()", "if returned.is_empty() && false"],
    ["src/postgres.rs", "Some(Reset::ReplayOnly)", "Some(Reset::TruncateOwnedTables)"],
  ])(
    "refuses the unchanged Checkout inventory supply writer manifest after changing %s: %s",
    (target, before, after) => {
      const files = checkoutSupplyWriterFiles();
      const path = posix.join(checkoutSupplyWriterDir, target);
      expect(files[path]).toContain(before);
      files[path] = files[path].replace(before, after);
      const bad = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      for (const path of ["Cargo.toml", "src/postgres.rs", "examples/inventory_supply_runner_parity.rs"])
        expectUnrecognizedRust(bad, checkoutSupplyWriterDir + "/" + path);
    },
  );

  const checkoutSellerAccountsWriterDir =
    "bounded-contexts/checkout/features/cart/integrations/identity/seller-accounts-runner";
  function checkoutSellerAccountsWriterFiles() {
    const files = writerFiles();
    for (const target of [
      "Cargo.toml",
      "examples/seller_accounts_runner_parity.rs",
      "src/lib.rs",
      "src/postgres.rs",
      "src/slug.rs",
      "src/tests.rs",
    ]) {
      const path = posix.join(checkoutSellerAccountsWriterDir, target);
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    }
    return files;
  }
  it("binds the complete Checkout seller accounts writer but not a sibling consumer of its session", () => {
    const files = checkoutSellerAccountsWriterFiles();
    const report = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, checkoutSellerAccountsWriterDir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
    for (const path of ["src/postgres.rs", "examples/seller_accounts_runner_parity.rs"])
      expect(member(report, checkoutSellerAccountsWriterDir + "/" + path)?.class).toBe("rust-validated-seam-writer");
    const sibling = checkoutSellerAccountsWriterDir + "/examples/unbound.rs";
    const bad = scanNativeFixture({
      ...files,
      [sibling]: "use chase_sets_checkout_seller_accounts_runner::postgres::run_group_fenced;",
    });
    expectUnrecognizedRust(bad, sibling);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
  });
  it.each([
    [
      "src/lib.rs",
      "WHERE checkout_seller_accounts.status_stream_version < EXCLUDED.status_stream_version",
      "WHERE checkout_seller_accounts.status_stream_version <= EXCLUDED.status_stream_version",
    ],
    ["src/lib.rs", "Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),", "Some(Value::Object(_)) => None,"],
    ["src/postgres.rs", "returned.filter(|a| !a.is_empty())", "returned"],
    [
      "src/postgres.rs",
      "Err(Stop::Poison(_)) => return Err(Error::Handler),",
      "Err(Stop::Poison(_)) => return Ok(()),",
    ],
    ["src/slug.rs", "fn ", "fn  "],
  ])(
    "refuses the unchanged Checkout seller accounts writer manifest after changing %s: %s",
    (target, before, after) => {
      const files = checkoutSellerAccountsWriterFiles();
      const path = posix.join(checkoutSellerAccountsWriterDir, target);
      expect(files[path]).toContain(before);
      files[path] = files[path].replace(before, after);
      const bad = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
      for (const path of ["Cargo.toml", "src/postgres.rs", "examples/seller_accounts_runner_parity.rs"])
        expectUnrecognizedRust(bad, checkoutSellerAccountsWriterDir + "/" + path);
    },
  );

  const itemPageDir = "bounded-contexts/discovery/features/item-detail/read-model/item-page-backend";
  const itemPageManifest = `${itemPageDir}/Cargo.toml`;
  const itemPageSource = `${itemPageDir}/src/postgres.rs`;
  const itemPageExample = `${itemPageDir}/examples/native_item_page_parity.rs`;
  const itemPageStatements = [
    "src/lib.rs",
    "src/item_page.sql",
    "src/sql/contents.sql",
    "src/sql/included_in.sql",
    "src/sql/listing_window.sql",
    "src/sql/market_summary.sql",
    "src/sql/offer_window.sql",
    "src/sql/product_listings.sql",
    "src/sql/product_offers.sql",
  ].map((target) => `${itemPageDir}/${target}`);

  function itemPageFiles() {
    const repo = new URL("../../", import.meta.url);
    const paths = [itemPageManifest, ...itemPageStatements, itemPageSource, itemPageExample];
    return {
      ...nativeFiles(),
      ...Object.fromEntries(paths.map((path) => [path, readFileSync(new URL(path, repo), "utf8")])),
    };
  }

  it("recognizes the exact item page reader at its Cargo dependency path", () => {
    const report = scanNativeFixture(itemPageFiles());

    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(member(report, itemPageManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, itemPageSource)?.class).toBe("rust-validated-seam-consumer");
    expect(member(report, itemPageExample)?.class).toBe("rust-validated-seam-consumer");
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
  });

  it.each([
    ["listing window bound", "src/sql/listing_window.sql", "LIMIT 25", "LIMIT 26"],
    ["page lookup parameter", "src/lib.rs", "read_fixed(read, PAGE, reference)", "read_fixed(read, PAGE, key)"],
  ])("refuses the item page reader when only its executed statements change: %s", (_name, target, before, after) => {
    const files = nativeFiles(true);
    const path = `${itemPageDir}/${target}`;
    const original = files[path];
    files[path] = original.replace(before, after);
    expect(files[path]).not.toBe(original);

    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, ownerSource)?.class).toBe("rust-validated-seam-owner");
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
    expectUnrecognizedRust(report, itemPageManifest);
    expectUnrecognizedRust(report, itemPageSource);
    expectUnrecognizedRust(report, itemPageExample);
    for (const path of [adapterManifest, adapterMain, adapterExample]) expectUnrecognizedRust(report, path);
  });

  it("refuses the item page reader when a pinned statement file is missing", () => {
    const missing = `${itemPageDir}/src/sql/contents.sql`;
    const files = itemPageFiles();
    delete files[missing];

    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expectUnrecognizedRust(report, itemPageManifest);
    expectUnrecognizedRust(report, itemPageSource);
  });

  it("does not admit a raw client added next to the reviewed item page example", () => {
    const sibling = `${itemPageDir}/examples/raw.rs`;
    const report = scanNativeFixture({ ...itemPageFiles(), [sibling]: rawRustClient });

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, itemPageExample)?.class).toBe("rust-validated-seam-consumer");
    expectUnrecognizedRust(report, sibling);
  });

  it("does not let the intact Corten adapter bind to a verified item page reader at its dependency path", () => {
    // The exact item page reader sits where the unchanged adapter manifest
    // resolves its suggestion dependency; the second valid binding cannot substitute for the first.
    const files = nativeFiles(true);
    for (const path of [consumerManifest, consumerSql, consumerSource, consumerExample]) delete files[path];
    for (const [path, content] of Object.entries(itemPageFiles())) {
      if (path.startsWith(`${itemPageDir}/`)) files[path.replace(itemPageDir, consumerDir)] = content;
    }

    const report = scanNativeFixture(files);

    expect(managedPostgresClientPolicyFailures(report)).toEqual(["indeterminate-members"]);
    expect(member(report, consumerManifest)?.class).toBe("rust-bound-manifest");
    expect(member(report, consumerSource)?.class).toBe("rust-validated-seam-consumer");
    for (const path of [adapterManifest, adapterMain, adapterExample]) expectUnrecognizedRust(report, path);
  });

  const registryDir = new URL("./managed-postgres-writers/", import.meta.url);
  const registered = readdirSync(registryDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => parseRegisteredWriter(name, readFileSync(new URL(name, registryDir), "utf8")));
  const registeredByCrate = new Map(registered.map((writer) => [writer.crate, writer]));
  // The crate's own files and those of every registered crate it is bound through.
  function registeredFiles(writer, files = writerFiles()) {
    for (const path of consumerPaths(writer))
      files[path] = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
    for (const crate of writer.through)
      if (registeredByCrate.has(crate)) registeredFiles(registeredByCrate.get(crate), files);
    return files;
  }
  const consumerPaths = (writer) =>
    ["Cargo.toml", ...Object.keys(writer.consumers)].map((target) => posix.join(writer.dir, target));

  it("registers every writer file for a tracked crate of the same name", () => {
    expect(registered.length).toBeGreaterThan(0);
    for (const writer of registered) {
      const manifest = readFileSync(new URL("../../" + writer.dir + "/Cargo.toml", import.meta.url), "utf8");
      expect(manifest).toMatch(new RegExp(String.raw`^name = "${writer.crate}"$`, "mu"));
      // A crate whose parity example lives in a sibling crate has no examples folder.
      const folders = ["src", "examples", "tests"].filter((folder) =>
        existsSync(new URL("../../" + writer.dir + "/" + folder + "/", import.meta.url)),
      );
      const sources = folders.flatMap((folder) =>
        readdirSync(new URL("../../" + writer.dir + "/" + folder + "/", import.meta.url), { recursive: true })
          .filter((name) => String(name).endsWith(".rs"))
          .map((name) => folder + "/" + String(name).replaceAll("\\", "/")),
      );
      expect(Object.keys(writer.consumers).sort()).toEqual(sources.sort());
    }
  });

  it.each(registered.map((writer) => [writer.crate, writer]))(
    "binds the registered %s writer but not a sibling consumer of its session",
    (crate, writer) => {
      const files = registeredFiles(writer);
      const report = scanNativeFixture(files);
      expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
      expect(member(report, writer.dir + "/Cargo.toml")?.class).toBe("rust-bound-writer-manifest");
      for (const target of Object.keys(writer.consumers))
        expect(member(report, writer.dir + "/" + target)?.class).toBe("rust-validated-seam-writer");
      const sibling = writer.dir + "/examples/unbound.rs";
      const bad = scanNativeFixture({ ...files, [sibling]: `use ${crate.replaceAll("-", "_")}::postgres;` });
      expectUnrecognizedRust(bad, sibling);
      expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    },
  );

  it.each(
    registered.flatMap((writer) =>
      ["Cargo.toml", ...Object.keys(writer.consumers)].map((target) => [writer.crate, target, writer]),
    ),
  )("refuses the registered %s writer after a change to %s", (crate, target, writer) => {
    const files = registeredFiles(writer);
    const path = posix.join(writer.dir, target);
    files[path] += "\n// changed\n";
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const member of consumerPaths(writer).filter((p) => p.endsWith("Cargo.toml") || p.endsWith("/postgres.rs")))
      expectUnrecognizedRust(bad, member);
  });

  // The crates of the native platform API, which are bound through each other.
  const composed = registered.filter(({ through }) => through.join() !== "chase-sets-projection-runner");

  it("binds a crate that is no runner through every pinned crate its manifest depends on", () => {
    expect(composed.map(({ crate }) => crate)).toContain("chase-sets-platform-api");
    const known = ["chase-sets-managed-postgres", "chase-sets-projection-runner", ...registeredByCrate.keys()];
    for (const { dir, through } of composed) {
      const manifest = readFileSync(new URL("../../" + dir + "/Cargo.toml", import.meta.url), "utf8");
      const named = Array.from(manifest.matchAll(/^([\w-]+) = \{ path = /gmu), ([, name]) => name);
      expect(named.filter((name) => known.includes(name)).sort()).toEqual(through);
    }
  });

  it.each(
    composed.flatMap((writer) =>
      writer.through
        .filter((crate) => registeredByCrate.has(crate))
        .map((crate) => [writer.crate, crate, writer, registeredByCrate.get(crate)]),
    ),
  )("refuses the unchanged %s once %s is no longer bound", (_crate, _through, writer, through) => {
    const files = registeredFiles(writer);
    files[through.dir + "/src/lib.rs"] += "\n// changed\n";
    const bad = scanNativeFixture(files);
    expect(managedPostgresClientPolicyFailures(bad)).toEqual(["indeterminate-members"]);
    for (const { dir } of [writer, through]) expectUnrecognizedRust(bad, dir + "/Cargo.toml");
  });

  it.each([
    ["a name that is not a crate", "Chase-Sets-X.json", {}],
    ["a missing manifest", "chase-sets-x-runner.json", { manifest: undefined }],
    ["a short digest", "chase-sets-x-runner.json", { manifest: "ab" }],
    ["a parent directory", "chase-sets-x-runner.json", { dir: "bounded-contexts/../scripts" }],
    ["an absolute directory", "chase-sets-x-runner.json", { dir: "/etc" }],
    ["an unknown key", "chase-sets-x-runner.json", { statements: {} }],
    ["no postgres source", "chase-sets-x-runner.json", { consumers: { "src/lib.rs": "a".repeat(64) } }],
    ["nothing to be bound through", "chase-sets-x-api.json", { through: [] }],
    ["a crate to be bound through twice", "chase-sets-x-api.json", { through: ["chase-sets-a", "chase-sets-a"] }],
    ["a driver to be bound through", "chase-sets-x-api.json", { through: ["tokio-postgres"] }],
    [
      "a consumer outside src, examples and tests",
      "chase-sets-x-runner.json",
      { consumers: { "src/lib.rs": "a".repeat(64), "src/postgres.rs": "a".repeat(64), "../x.rs": "a".repeat(64) } },
    ],
  ])("rejects a writer registration with %s", (_label, fileName, change) => {
    const entry = {
      dir: "bounded-contexts/x/runner",
      manifest: "a".repeat(64),
      consumers: { "src/lib.rs": "a".repeat(64), "src/postgres.rs": "a".repeat(64) },
      ...change,
    };
    expect(() => parseRegisteredWriter(fileName, JSON.stringify(entry))).toThrow(
      "invalid managed Postgres writer registration",
    );
  });
});

describe("managed Postgres client policy inventory (#7313)", () => {
  it("partitions every tracked file and admits the canonical shapes with their execution locations", () => {
    const root = fixtureRepo();
    const { status, stdout, report } = runGuard(root);

    expect(status, stdout).toBe(0);
    expect(report.derivation).toMatchObject({
      command: "pnpm run check:managed-postgres-client-policy",
      source: managedPostgresClientPolicySource,
      head: git(root, ["rev-parse", "HEAD"]).trim(),
      version: managedPostgresClientPolicyVersion,
    });
    const tracked = git(root, ["ls-files", "-z", "--cached"]).split("\0").filter(Boolean);
    expect(report.total).toBe(tracked.length);
    expect(report.scanned).toBe(report.total);
    expect(report.handled + report.indeterminate).toBe(report.total);
    expect(Object.values(report.classes).reduce((sum, count) => sum + count, 0)).toBe(report.total);
    expect([report.indeterminate, report.unsafe]).toEqual([0, 0]);
    expect(stdout).toContain(`scanned ${report.total}/${report.total}`);

    expect(member(report, "lib/pool.ts").class).toBe("validated-seam-owner");
    expect(member(report, "app/main.ts")).toMatchObject({
      class: "validated-seam-consumer",
      locations: ["pod:managed-authority"],
    });
    expect(member(report, "tools/runner-client.mjs")).toMatchObject({
      class: "validated-seam-consumer",
      locations: ["github-runner:managed-authority"],
    });
    expect(member(report, "tools/grant.mjs")).toMatchObject({
      class: "validated-seam-consumer",
      locations: ["terraform-runner:managed-authority"],
    });
    // A runner job without the managed URL producer reaches only local databases.
    expect(member(report, "tools/sandbox-client.mjs")).toMatchObject({
      class: "runner-local-tool",
      locations: ["github-runner"],
    });
    // The ops job selects `report`; the other dispatch entry stays a local tool.
    expect(member(report, "tools/report.mjs").locations).toEqual(["github-runner:managed-authority"]);
    expect(member(report, "tools/local-measure.mjs")).toMatchObject({
      class: "local-tool",
      locations: ["operator-invoked"],
    });
    expect(member(report, "tools/runner-client.mjs").reachability).toEqual([
      ".github/workflows/ops.yml#jobs.managed (entrypoint github-runner:managed-authority)",
      "tools/runner-client.mjs (command tools/runner-client.mjs)",
    ]);
  });

  const bypasses = [
    {
      name: "aliased pg in pod code",
      files: {
        "app/main.ts":
          'import { Client as Conn } from "pg";\nawait new Conn({ connectionString: process.env.DATABASE_URL }).connect();',
      },
      path: "app/main.ts",
      reason: "seam-bypass-driver",
      location: "pod:managed-authority",
    },
    {
      name: "raw pg behind a pod command that runs an ignored build output",
      files: {
        "package.json": JSON.stringify({
          name: "fixture",
          scripts: { ...JSON.parse(base["package.json"]).scripts, serve: "node dist/worker.js" },
        }),
        "deploy/values.yaml": `${base["deploy/values.yaml"]}\n  worker:\n    command: "pnpm run serve"`,
        "app/worker.ts":
          'import pg from "pg";\nawait new pg.Client({ connectionString: process.env.DATABASE_URL }).connect();',
      },
      path: "app/worker.ts",
      reason: "seam-bypass-driver",
      location: "pod:managed-authority",
    },
    {
      name: "default pg in a managed runner client",
      files: {
        "tools/runner-client.mjs":
          'import pg from "pg";\nawait new pg.Pool({ connectionString: process.env.DATABASE_URL }).query("select 1");',
      },
      path: "tools/runner-client.mjs",
      reason: "seam-bypass-driver",
      location: "github-runner:managed-authority",
    },
    {
      name: "dynamic pg",
      files: {
        "tools/runner-client.mjs":
          'const { default: pg } = await import("pg");\nawait new pg.Client(process.env.DATABASE_URL).connect();',
      },
      path: "tools/runner-client.mjs",
      reason: "seam-bypass-driver",
    },
    {
      name: "shared-pool call",
      files: {
        "tools/shared.mjs":
          'import pg from "pg";\nexport const sharedPool = (url) => new pg.Pool({ connectionString: url });',
        "tools/runner-client.mjs":
          'import { sharedPool } from "./shared.mjs";\nawait sharedPool(process.env.DATABASE_URL).query("select 1");',
      },
      path: "tools/shared.mjs",
      reason: "seam-bypass-driver",
      chainEnd: "tools/shared.mjs (import ./shared.mjs)",
    },
    {
      name: "copied parser, even off every entrypoint",
      files: {
        "tools/parser.mjs": [
          'import { readFileSync } from "node:fs";',
          "export function ssl(url) {",
          "  const parsed = new URL(url);",
          '  return { ca: readFileSync(parsed.searchParams.get("sslrootcert"), "utf8") };',
          "}",
        ].join("\n"),
      },
      path: "tools/parser.mjs",
      reason: "copied-parser",
    },
    {
      name: "bare psql in a managed workflow step",
      files: {
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          '      - run: psql "$DATABASE_URL_CATALOG" -c "select 1"',
        ),
      },
      path: ".github/workflows/ops.yml",
      reason: "bare-postgres-cli psql",
    },
    {
      name: "bare pg_dump through a package script",
      files: {
        "package.json": JSON.stringify({
          name: "fixture",
          scripts: { ...JSON.parse(base["package.json"]).scripts, backup: 'pg_dump --dbname "$DATABASE_URL"' },
        }),
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          "      - run: pnpm run backup",
        ),
      },
      path: "package.json",
      reason: "bare-postgres-cli pg_dump",
    },
    {
      name: "bare pg_restore spawned by a managed runner client",
      files: {
        "tools/runner-client.mjs":
          'import { spawnSync } from "node:child_process";\nspawnSync("pg_restore", ["--dbname", process.env.DATABASE_URL, "dump"]);',
      },
      path: "tools/runner-client.mjs",
      reason: "bare-postgres-cli pg_restore",
    },
    {
      name: "Terraform local-exec",
      files: {
        "infra/main.tf": base["infra/main.tf"].replace(
          '"node tools/grant.mjs"',
          '"psql \\"$GRANT_URL\\" -f grants.sql"',
        ),
      },
      path: "infra/main.tf",
      reason: "bare-postgres-cli psql",
      location: "terraform-runner:managed-authority",
    },
    {
      name: "inline program in a managed workflow step",
      files: {
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          [
            "      - run: |",
            "          node --input-type=module <<'NODE'",
            '          import pg from "pg";',
            "          await new pg.Client(process.env.DATABASE_URL_CATALOG).connect();",
            "          NODE",
          ].join("\n"),
        ),
      },
      path: ".github/workflows/ops.yml",
      reason: "seam-bypass-driver",
    },
    {
      name: "reusable action",
      files: {
        ".github/actions/query/action.yml": [
          "name: query",
          "runs:",
          "  using: composite",
          "  steps:",
          "    - shell: bash",
          '      run: psql "$DATABASE_URL_CATALOG" -c "select 1"',
        ].join("\n"),
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          "      - uses: ./.github/actions/query",
        ),
      },
      path: ".github/actions/query/action.yml",
      reason: "bare-postgres-cli psql",
    },
    {
      name: "test-library script run by a managed job",
      files: {
        "tools/runner-client.mjs": [
          'import test from "node:test";',
          'import pg from "pg";',
          'test("reads", async () => { await new pg.Client(process.env.DATABASE_URL).connect(); });',
        ].join("\n"),
      },
      path: "tools/runner-client.mjs",
      reason: "seam-bypass-driver",
      location: "github-runner:managed-authority",
    },
    {
      name: "test-library helper imported by a managed runner client",
      files: {
        "tools/helper.mjs": [
          'import { vi } from "vitest";',
          'import pg from "pg";',
          "export const open = (url) => new pg.Pool({ connectionString: url });",
        ].join("\n"),
        "tools/runner-client.mjs":
          'import { open } from "./helper.mjs";\nawait open(process.env.DATABASE_URL).query("select 1");',
      },
      path: "tools/helper.mjs",
      reason: "seam-bypass-driver",
      chainEnd: "tools/helper.mjs (import ./helper.mjs)",
    },
    {
      name: "kubectl exec psql against a managed URL in a workflow step",
      files: {
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          '      - run: kubectl exec deploy/api -- psql "$DATABASE_URL_CATALOG" -c "select 1"',
        ),
      },
      path: ".github/workflows/ops.yml",
      reason: "in-container-cli-target psql",
    },
    {
      name: "kubectl exec psql argv with a managed URL",
      files: {
        "tools/runner-client.mjs": [
          'import { spawnSync } from "node:child_process";',
          'spawnSync("kubectl", ["exec", "deploy/api", "--", "psql", process.env.DATABASE_URL, "-c", "select 1"]);',
        ].join("\n"),
      },
      path: "tools/runner-client.mjs",
      reason: "in-container-cli-target psql",
      location: "github-runner:managed-authority",
    },
    {
      name: "kubectl exec psql with an attached host flag in a workflow step",
      files: {
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          '      - run: kubectl exec sample -- psql -hsynthetic-managed.invalid -c "select 1"',
        ),
      },
      path: ".github/workflows/ops.yml",
      reason: "in-container-cli-target psql",
    },
    {
      name: "kubectl exec psql argv with an attached short host flag",
      files: {
        "tools/runner-client.mjs": [
          'import { spawnSync } from "node:child_process";',
          'spawnSync("kubectl", ["exec", "sample", "--", "psql", "-hsynthetic-managed.invalid", "-c", "select 1"]);',
        ].join("\n"),
      },
      path: "tools/runner-client.mjs",
      reason: "in-container-cli-target psql",
      location: "github-runner:managed-authority",
    },
    {
      name: "kubectl exec psql argv with an attached long host flag",
      files: {
        "tools/runner-client.mjs": [
          'import { spawnSync } from "node:child_process";',
          'spawnSync("kubectl", ["exec", "sample", "--", "psql", "--host=synthetic-managed.invalid", "-c", "select 1"]);',
        ].join("\n"),
      },
      path: "tools/runner-client.mjs",
      reason: "in-container-cli-target psql",
      location: "github-runner:managed-authority",
    },
    {
      name: "require producer",
      files: { "tools/urls.mjs": "export const url = (host) => `postgresql://app@${host}:25060/app?sslmode=require`;" },
      path: "tools/urls.mjs",
      reason: "tls-downgrade sslmode=require",
    },
    {
      name: "rejectUnauthorized:false",
      files: {
        "app/main.ts":
          'import { createPgPool } from "../lib/pool.ts";\nexport const ssl = { rejectUnauthorized: false };\ncreatePgPool("");',
      },
      path: "app/main.ts",
      reason: "tls-downgrade rejectUnauthorized: false",
    },
  ];

  it.each(bypasses)("fails the real entrypoint for $name", ({ files, path, reason, location, chainEnd }) => {
    const { status, stderr, report } = runGuard(fixtureRepo(files));

    expect(status).toBe(1);
    const flagged = member(report, path);
    expect(flagged?.class, stderr).toBe("unsafe");
    expect(flagged.reasons).toContain(reason);
    if (location) expect(flagged.locations).toContain(location);
    if (chainEnd) expect(flagged.reachability.at(-1)).toBe(chainEnd);
    expect(stderr).toContain(`unsafe: ${path}`);
    expect(report.unsafe).toBeGreaterThan(0);
    expect(managedPostgresClientPolicyFailures(report)).toContain("unsafe-members");
  });

  it("classifies by code shape, not by file name or directory (renamed-file control)", () => {
    const renamed = fixtureRepo({
      "zz/any-name.mjs":
        'import pg from "pg";\nawait new pg.Pool({ connectionString: process.env.DATABASE_URL }).query("select 1");',
      ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
        "tools/runner-client.mjs",
        "zz/any-name.mjs",
      ),
    });
    expect(member(runGuard(renamed).report, "zz/any-name.mjs")).toMatchObject({
      class: "unsafe",
      reasons: ["seam-bypass-driver"],
    });

    // Moving the seam owner keeps every consumer classified: the owner is the
    // unique module defining the validated factories.
    const moved = fixtureRepo();
    mkdirSync(join(moved, "elsewhere"), { recursive: true });
    renameSync(join(moved, "lib/pool.ts"), join(moved, "elsewhere/connections.ts"));
    for (const path of ["app/main.ts", "tools/runner-client.mjs", "tools/report.mjs", "tools/grant.mjs"]) {
      const text = readFileSync(join(moved, path), "utf8").replace("../lib/pool.ts", "../elsewhere/connections.ts");
      writeFileSync(join(moved, path), text);
    }
    git(moved, ["add", "-A"]);
    git(moved, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "move"]);
    const { status, report } = runGuard(moved);
    expect(status).toBe(0);
    expect(member(report, "elsewhere/connections.ts").class).toBe("validated-seam-owner");
    expect(member(report, "app/main.ts").class).toBe("validated-seam-consumer");

    // A second definer is not an owner: both stay INDETERMINATE.
    const duplicate = runGuard(fixtureRepo({ "copy/pool.ts": base["lib/pool.ts"] }));
    expect(duplicate.status).toBe(1);
    expect(member(duplicate.report, "copy/pool.ts")).toMatchObject({
      class: "INDETERMINATE",
      reasons: ["duplicate-trust-owner"],
    });
  });

  it("follows a tsconfig wildcard alias literally, even when the specifier holds `$` patterns", () => {
    const root = fixtureRepo({
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@fixture/*": ["drivers/*"] } } }),
      "drivers/$&raw.mjs":
        'import pg from "pg";\nawait new pg.Pool({ connectionString: process.env.DATABASE_URL }).query("select 1");',
      "tools/runner-client.mjs": 'import "@fixture/$&raw.mjs";',
    });
    expect(member(runGuard(root).report, "drivers/$&raw.mjs")).toMatchObject({
      class: "unsafe",
      reasons: ["seam-bypass-driver"],
    });
  });

  it("reads a container's `cd <package> && exec node` launch as that package's own build output", () => {
    const launch = "cd services/worker && exec node --enable-source-maps dist/main.js";
    const worker = {
      "services/worker/package.json": JSON.stringify({ name: "worker", scripts: { build: "tsc" } }),
      "services/worker/src/main.ts": base["app/main.ts"].replace("../lib/", "../../../lib/"),
      "deploy/values.yaml": `${base["deploy/values.yaml"]}\n  worker:\n    command: "${launch}"`,
      "compose.yml": `services:\n  worker:\n    command: ["sh", "-lc", "${launch}"]`,
    };
    const raw = 'import pg from "pg";\nnew pg.Client({ connectionString: process.env.DATABASE_URL });';

    // The root package's undeployed raw client stays outside the pod.
    const { status, stderr, report } = runGuard(fixtureRepo(worker));
    expect(status, stderr).toBe(0);
    expect(member(report, "services/worker/src/main.ts")).toMatchObject({
      class: "validated-seam-consumer",
      locations: ["compose-container", "pod:managed-authority"],
    });

    // The launched package's own raw client is still refused.
    const bypass = runGuard(fixtureRepo({ ...worker, "services/worker/src/raw.ts": raw }));
    expect(bypass.status).toBe(1);
    expect(member(bypass.report, "services/worker/src/raw.ts")).toMatchObject({
      class: "unsafe",
      reasons: ["seam-bypass-driver"],
    });

    // Anything but one built program of a tracked package is still read from the repository root.
    for (const command of [
      launch.replace("worker", "worker/src"),
      launch.replace("services/worker", "services/../services/worker"),
      launch.replace("--enable-source-maps", "--require ../../tools/local-measure.mjs"),
      launch.replace("--enable-source-maps", "--import=../../tools/local-measure.mjs"),
      launch.replace("--enable-source-maps", "--enable-source-maps --import /tmp/client.mjs"),
      `${launch} ../../tools/local-measure.mjs`,
      `${launch}; node dist/other.js`,
      `${launch}\\nnode dist/other.js`,
    ]) {
      const wide = runGuard(
        fixtureRepo({ ...worker, "deploy/values.yaml": worker["deploy/values.yaml"].replace(launch, command) }),
      );
      expect(wide.status, command).toBe(1);
      expect(member(wide.report, "tools/local-measure.mjs"), command).toMatchObject({ class: "unsafe" });
    }
  });

  it("fails the command when only the rust client rule refuses a file, and names its line", () => {
    const { status, stdout, stderr, report } = runGuard(
      fixtureRepo({
        "native/Cargo.lock":
          '[[package]]\nname = "sqlx"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
      }),
    );

    expect(managedPostgresClientPolicyFailures(report)).toEqual([]);
    expect(status).toBe(1);
    expect(stdout).toContain("rust client rule: read 1 files; violations 1");
    expect(stderr).toContain("rust-client-rule: native/Cargo.lock:2: sqlx is a PostgreSQL client");
    expect(stderr).toContain("managed-postgres-client-policy failed: rust-client-rule");
  });

  it("fails instead of passing vacuously when a trust anchor disappears", () => {
    const withoutProducer = runGuard(fixtureRepo({}, { removals: ["lib/url-producer.mjs"] }));
    expect(withoutProducer.status).toBe(1);
    expect(withoutProducer.report.trustAnchors.runnerUrlProducer).toEqual([]);
    expect(withoutProducer.stderr).toContain("runner-url-producer-not-unique");

    const withoutSeam = runGuard(fixtureRepo({}, { removals: ["lib/pool.ts"] }));
    expect(withoutSeam.status).toBe(1);
    expect(managedPostgresClientPolicyFailures(withoutSeam.report)).toContain("validated-seam-not-unique");
  });

  it("keeps safe controls green: local-socket in-container CLIs, local tools and tests", () => {
    const { status, stderr, report } = runGuard(
      fixtureRepo({
        // Managed jobs whose container execs name no connection target reach only the container's own socket.
        ".github/workflows/ops.yml": base[".github/workflows/ops.yml"].replace(
          "      - run: node tools/runner-client.mjs",
          [
            '      - run: docker exec "$POSTGRES_CONTAINER" psql -U postgres -c "select 1"',
            '      - run: kubectl exec deploy/preview-postgres -c postgres -- psql --username postgres -c "select 1"',
            "      - run: kubectl exec deploy/preview-postgres -c postgres -- psql -h/var/run/postgresql -U postgres",
            "      - run: kubectl exec deploy/preview-postgres -c postgres -- psql --host=/var/run/postgresql -U postgres",
            "      - run: node tools/snapshot.mjs",
          ].join("\n"),
        ),
        "tools/snapshot.mjs": [
          'import { spawnSync } from "node:child_process";',
          "const statements = ['SHOW max_connections'];",
          'spawnSync("kubectl", ["exec", "deployment/preview-postgres", "--container", "postgres", "--", "psql",',
          '  "--username", "postgres", "-h", "/var/run/postgresql", ...statements.flatMap((s) => ["--command", s])]);',
        ].join("\n"),
        "tools/compose.mjs": [
          'import { spawnSync } from "node:child_process";',
          'spawnSync("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "postgres"]);',
        ].join("\n"),
        "tools/client.test.mjs": [
          'import { it } from "vitest";',
          'import pg from "pg";',
          'it("refuses", () => new pg.Client({ ssl: { rejectUnauthorized: false } }));',
        ].join("\n"),
      }),
    );

    expect(status, stderr).toBe(0);
    expect(member(report, ".github/workflows/ops.yml").class).toBe("in-container-cli");
    expect(member(report, "tools/snapshot.mjs")).toMatchObject({
      class: "in-container-cli",
      locations: ["github-runner:managed-authority"],
    });
    expect(member(report, "tools/compose.mjs").class).toBe("in-container-cli");
    expect(member(report, "tools/client.test.mjs")).toMatchObject({ class: "test-tool", locations: ["test-runner"] });
  });

  it("treats prose and data as data-only and unknown executable grammars as INDETERMINATE", () => {
    const data = runGuard(
      fixtureRepo({
        "docs/runbook.md":
          '```sh\npsql "postgresql://app@db?sslmode=require"\n```\n\n```js\nimport pg from "pg";\n```\n',
        "fixtures/urls.csv": "postgresql://app@db?sslmode=require\n",
      }),
    );
    expect(data.status).toBe(0);
    expect(data.report.classes["data-only"]).toBeGreaterThanOrEqual(2);
    expect(member(data.report, "docs/runbook.md")).toBeUndefined();

    const unknown = runGuard(fixtureRepo({ "tools/export.py": "import psycopg2\npsycopg2.connect('')\n" }));
    expect(unknown.status).toBe(1);
    expect(member(unknown.report, "tools/export.py")).toMatchObject({
      class: "INDETERMINATE",
      reasons: ["client-shape-in-unsupported-grammar"],
    });
    expect(unknown.report.handled + unknown.report.indeterminate).toBe(unknown.report.total);
  });

  it("reads only the git ls-files -z --cached source, so clean and built trees inventory identically", () => {
    const root = fixtureRepo();
    const clean = scanManagedPostgresClientPolicy({ repoRoot: root, head: "fixture" });

    // Build outputs, generated files and untracked scratch carry raw clients but are not tracked.
    for (const [path, content] of Object.entries({
      "dist/main.js": 'import pg from "pg";\nnew pg.Pool({ ssl: { rejectUnauthorized: false } });',
      "generated/urls.mjs": "export const url = 'postgresql://db?sslmode=require';",
      "scratch.mjs": 'import pg from "pg";\nnew pg.Client("postgresql://db?sslmode=prefer");',
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const built = scanManagedPostgresClientPolicy({ repoRoot: root, head: "fixture" });

    expect(git(root, ["status", "--porcelain", "--ignored"])).toMatch(/dist\//u);
    expect(built).toEqual(clean);
    expect(built.derivation.source).toBe("git ls-files -z --cached --stage");
    expect(built.total).toBe(git(root, ["ls-files", "-z", "--cached"]).split("\0").filter(Boolean).length);
  });

  it("flags the superseded drill parser and require-mode pool shapes", () => {
    const { status, report } = runGuard(
      fixtureRepo({
        "tools/drill.mjs": [
          "export function injectorShell() {",
          "  return `node --input-type=module <<'NODE'",
          'import pg from "pg";',
          'import { readFileSync } from "node:fs";',
          "const url = new URL(process.env.DATABASE_URL);",
          'const ca = readFileSync(url.searchParams.get("sslrootcert"), "utf8");',
          "await new pg.Client({ connectionString: url.toString(), ssl: { ca } }).connect();",
          "NODE`;",
          "}",
        ].join("\n"),
        "lib/legacy-pool.ts": [
          'import pg from "pg";',
          "export const legacy = (url: string) =>",
          '  new pg.Pool({ connectionString: url, ssl: url.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined });',
        ].join("\n"),
      }),
    );

    expect(status).toBe(1);
    expect(member(report, "tools/drill.mjs")).toMatchObject({ class: "unsafe", reasons: ["copied-parser"] });
    expect(member(report, "lib/legacy-pool.ts").reasons).toContain("tls-downgrade rejectUnauthorized: false");
  });
});
