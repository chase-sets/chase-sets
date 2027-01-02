import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const discovery = fileURLToPath(new URL("../", import.meta.url));
const read = "features/search/read-model";
const api = "features/search/api";
const prefixes = {
  read: read + "/search-paging",
  request: api + "/search-request",
};
const postgresSuite = {
  file: read + "/search-lexical-postgres.db.test.ts",
  tests: 1,
  proofs: [
    "matches Rust lexical statements and item-search responses to real seeded Discovery rows in a read-only snapshot",
  ],
  // Needs the native reader and a login of its own, which this command does not have.
  elsewhere: ["matches mounted item search through the restricted native PostgreSQL reader"],
};
const executionBinary = "DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY";
const postgresBinaries = ["DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY", executionBinary];
const executionSuite = {
  file: read + "/search-execution-parity.test.ts",
  tests: 15,
  binaries: [["EXECUTION", "request", "search_execution_parity"]],
  proofs: [
    "compares Rust page reads and results with the incumbent through the recording port",
    "replays Rust search reads and rejects rows that changed",
    "keeps newest cursor bytes and both SQL boundary fields across a timestamp tie",
    "matches mounted item-search responses and their SQL traces in Rust",
    "replays correction terms and both lists before accepting the corrected response",
  ],
};

function readCase(file, tests, env, example, ...proofs) {
  return { file: read + "/" + file + "-parity.test.ts", tests, binaries: [[env, "read", example]], proofs };
}

const suites = [
  readCase("search-paging", 1, "PAGING", "paging_parity", "plans the same lexical pages and cursors as the incumbent"),
  readCase(
    "search-lexical",
    3,
    "LEXICAL",
    "lexical_parity",
    "compiles the same complete lexical list and count statements as the incumbent",
    "compiles the same category-count statements as the incumbent",
  ),
  readCase(
    "search-lexical-page",
    2,
    "LEXICAL_PAGE",
    "lexical_page_parity",
    "assembles the same visible lexical search page as the incumbent",
  ),
  readCase(
    "structured-lookup",
    1,
    "STRUCTURED_LOOKUP",
    "structured_lookup_parity",
    "plans Discovery's incumbent natural-key lookup, or leaves lexical retrieval in charge",
  ),
  readCase(
    "search-bulk-cart",
    2,
    "BULK_CART",
    "bulk_cart_parity",
    "matches the incumbent preview and all four bound statements in Rust",
  ),
  readCase(
    "search-semantic-rescue",
    2,
    "SEMANTIC_RESCUE",
    "semantic_rescue_parity",
    "matches the incumbent vector, summary and rescue outcomes in Rust",
  ),
  readCase(
    "search-correction",
    2,
    "CORRECTION",
    "search_correction_parity",
    "matches incumbent correction predicates and exact term lookups in Rust",
  ),
  readCase(
    "search-facet-summary",
    3,
    "FACET_SUMMARY",
    "facet_summary_parity",
    "compiles the exact incumbent facet-summary SQL and bindings",
  ),
  readCase(
    "search-facet-value",
    3,
    "FACET_VALUE",
    "facet_value_parity",
    "compiles the exact incumbent value SQL/bindings and renders identical rows",
  ),
  readCase(
    "search-facet-group",
    3,
    "FACET_GROUP",
    "facet_group_parity",
    "matches the incumbent read order and response with the same collation",
  ),
  executionSuite,
  readCase(
    "search-interpretation",
    2,
    "INTERPRETATION",
    "search_interpretation_parity",
    "matches incumbent phrase, explicit-filter and qualified-grade decisions in Rust",
  ),
  readCase("search-text", 2, "TEXT", "search_text_parity", "matches the incumbent raw text preparation in Rust"),
  {
    file: api + "/search-request-parity.test.ts",
    tests: 3,
    binaries: [
      ["REQUEST", "request", "request_parity"],
      ["READ_INPUT", "request", "read_input_parity"],
    ],
    proofs: [
      "gives the Rust decoder the same inputs as both mounted Discovery search routes",
      "hands off the same effective retrieval inputs as the incumbent",
    ],
  },
];

const binaryEnv = (suffix) => "DISCOVERY_SEARCH_" + suffix + "_PARITY_BINARY";

export function planSearchParity() {
  return {
    builds: Object.entries(prefixes).map(([crate, path]) => ({
      manifest: path + "/Cargo.toml",
      examples: suites.flatMap(({ binaries }) =>
        binaries.filter(([, owner]) => owner === crate).map(([, , example]) => example),
      ),
    })),
    suites: suites.map(({ file, tests, binaries, proofs }) => ({
      file,
      tests,
      proofs,
      variables: binaries.map(([suffix]) => binaryEnv(suffix)),
    })),
  };
}

export function binaryBindings(directories) {
  for (const dir of Object.values(directories)) assert(isAbsolute(dir), "Use absolute Rust example directories.");
  return Object.fromEntries(
    suites.flatMap(({ binaries }) =>
      binaries.map(([suffix, crate, example]) => [
        binaryEnv(suffix),
        join(directories[crate], example + (process.platform === "win32" ? ".exe" : "")),
      ]),
    ),
  );
}

function verifyReport(report, root, selection) {
  const expected = new Map(selection.map((suite) => [normalize(resolve(root, suite.file)), suite]));
  assert.equal(report.success, true, "Parity test runner did not report success.");
  const tests = selection.reduce((sum, suite) => sum + suite.tests, 0);
  const elsewhere = selection.reduce((sum, suite) => sum + (suite.elsewhere?.length ?? 0), 0);
  assert.equal(report.numTotalTests, tests + elsewhere, "Unexpected parity test count.");
  assert.equal(report.numPassedTests, tests, "A parity case was skipped or did not pass.");
  assert.equal(report.testResults.length, expected.size, "Unexpected parity file count.");
  for (const result of report.testResults) {
    const path = normalize(result.name);
    const suite = expected.get(path);
    assert(suite, "Unexpected or duplicate parity result file.");
    expected.delete(path);
    const isElsewhere = ({ title, status }) => suite.elsewhere?.includes(title) && status !== "passed";
    const cases = result.assertionResults.filter((test) => !isElsewhere(test));
    assert.equal(cases.length, suite.tests, suite.file);
    assert.equal(result.assertionResults.length - cases.length, suite.elsewhere?.length ?? 0, suite.file);
    assert(
      cases.every(({ status }) => status === "passed"),
      suite.file,
    );
    for (const title of suite.proofs) {
      assert(
        cases.some((test) => test.title === title),
        "Missing Rust comparison: " + title,
      );
    }
  }
  assert.equal(expected.size, 0, "A parity result file is missing.");
  return report.numPassedTests;
}

export function verifySearchParityReport(report, root = discovery) {
  return verifyReport(report, root, suites);
}

export function verifySearchExecutionParityReport(report, root = discovery) {
  return verifyReport(report, root, [executionSuite]);
}

export function verifySearchPostgresParityReport(report, root = discovery) {
  return verifyReport(report, root, [postgresSuite]);
}

export function postgresEnvironment(env) {
  assert(env.DISCOVERY_LEXICAL_POSTGRES_PARITY === "1", "Disposable PostgreSQL parity requires explicit opt-in.");
  const testUrl = env.DISCOVERY_LEXICAL_PARITY_TEST_URL;
  assert(typeof testUrl === "string" && testUrl.length > 0, "Missing the dedicated PostgreSQL parity fixture URL.");
  return {
    DISCOVERY_LEXICAL_POSTGRES_PARITY: "1",
    DISCOVERY_LEXICAL_PARITY_TEST_URL: testUrl,
  };
}

export function postgresArtifactDigests(env) {
  return Object.fromEntries(
    postgresBinaries.map((binary) => {
      const name = binary.replace(/_BINARY$/, "_SHA256");
      const value = env[name];
      assert(
        typeof value === "string" && /^[a-f0-9]{64}$/i.test(value),
        "Missing or invalid Rust example digest: " + name,
      );
      return [binary, value.toLowerCase()];
    }),
  );
}

export function snapshotProofBinary(source, copy, digest) {
  copyFileSync(source, copy, constants.COPYFILE_EXCL);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    const fd = openSync(copy, "r");
    try {
      for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0; ) {
        hash.update(buffer.subarray(0, size));
      }
    } finally {
      closeSync(fd);
    }
    assert(hash.digest("hex") === digest, "Rust example does not match its verified build digest.");
    chmodSync(copy, 0o700);
    return copy;
  } catch (error) {
    rmSync(copy, { force: true });
    throw error;
  }
}

function run({ selection, bindings, extraEnv, artifactDigests, verify }) {
  for (const [name, binary] of Object.entries(bindings)) {
    assert(statSync(binary, { throwIfNoEntry: false })?.isFile(), "Missing required Rust example: " + name);
    accessSync(binary, constants.X_OK);
  }
  const dir = mkdtempSync(join(tmpdir(), "discovery-search-parity-"));
  const report = join(dir, "result.json");
  const copies = [];
  try {
    // Use verified copies, not the shared targets that another build can replace.
    const binaries = artifactDigests
      ? Object.fromEntries(
          Object.entries(bindings).map(([name, binary]) => {
            const copy = snapshotProofBinary(binary, join(dir, name + extname(binary)), artifactDigests[name]);
            copies.push(copy);
            return [name, copy];
          }),
        )
      : bindings;
    const require = createRequire(import.meta.url);
    const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    // No generic database, provider, or caller-injected binary environment is inherited.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(PATH|SYSTEMROOT|SYSTEMDRIVE|USERPROFILE|HOME|TMP|TEMP|TMPDIR|LANG|LC_ALL|LC_COLLATE|CI|CHASE_SETS_LANE_MODE)$/i.test(
          name,
        ),
      ),
    );
    const test = spawnSync(
      process.execPath,
      [
        vitest,
        "run",
        "--config",
        "tests/vitest.config.mjs",
        "--pool=threads",
        "--maxWorkers=1",
        "--no-file-parallelism",
        "--reporter=default",
        "--reporter=json",
        "--outputFile=" + report,
        ...selection.map(({ file }) => file),
      ],
      { cwd: discovery, stdio: "inherit", env: { ...env, ...extraEnv, ...binaries }, timeout: 180_000 },
    );
    if (test.error) throw test.error;
    assert.equal(test.status, 0, "Search parity test process did not pass.");
    return verify(JSON.parse(readFileSync(report, "utf8")));
  } finally {
    rmSync(report, { force: true });
    for (const copy of copies) rmSync(copy, { force: true });
    rmdirSync(dir);
  }
}

function cli(args) {
  if (args.length === 1 && args[0] === "--plan") {
    process.stdout.write(JSON.stringify(planSearchParity(), null, 2) + "\n");
    return;
  }
  if (args[0] === "--execution") {
    const binary = args[1];
    assert(
      args.length === 2 && isAbsolute(binary),
      "Pass --execution and the absolute search_execution_parity binary.",
    );
    const count = run({
      selection: [executionSuite],
      bindings: { [executionBinary]: binary },
      verify: verifySearchExecutionParityReport,
    });
    process.stdout.write("Discovery search: " + count + " execution parity cases passed without skips.\n");
    return;
  }
  const postgres = args[0] === "--postgres";
  const directories = postgres ? args.slice(1) : args;
  assert(
    directories.length === 2,
    "Pass --plan, --execution with the absolute binary, or [--postgres] with the absolute paging and request example directories.",
  );
  const bindings = binaryBindings({ read: directories[0], request: directories[1] });
  if (postgres) {
    const extraEnv = postgresEnvironment(process.env);
    const selected = Object.fromEntries(postgresBinaries.map((name) => [name, bindings[name]]));
    run({
      selection: [postgresSuite],
      bindings: selected,
      extraEnv,
      artifactDigests: postgresArtifactDigests(process.env),
      verify: verifySearchPostgresParityReport,
    });
    process.stdout.write("Discovery search: the disposable PostgreSQL parity fixture passed.\n");
    return;
  }
  const count = run({ selection: suites, bindings, verify: verifySearchParityReport });
  process.stdout.write("Discovery search: " + count + " non-DB parity cases passed without skips.\n");
}

// Build the selected examples with both locked manifests at the same head.
// Only --postgres with the dedicated fixture environment runs DB proof.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "Discovery parity failed.") + "\n");
    process.exitCode = 1;
  }
}
