import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  binaryBindings,
  planSearchParity,
  postgresArtifactDigests,
  postgresEnvironment,
  snapshotProofBinary,
  verifySearchExecutionParityReport,
  verifySearchParityReport,
  verifySearchPostgresParityReport,
} from "./search-parity-suite.mjs";

const discovery = fileURLToPath(new URL("../", import.meta.url));
const runner = fileURLToPath(new URL("./search-parity-suite.mjs", import.meta.url));
const plan = planSearchParity();

void test("pins each executable, test file and Rust comparison to the current local stack", () => {
  const examples = plan.builds.flatMap(({ manifest, examples }) =>
    examples.map((example) => resolve(discovery, dirname(manifest), "examples", example + ".rs")),
  );
  assert.equal(examples.length, 15);
  assert.equal(new Set(examples).size, examples.length);
  assert(examples.every((path) => existsSync(path)));
  assert.equal(plan.suites.length, 14);
  assert.equal(
    plan.suites.reduce((sum, suite) => sum + suite.tests, 0),
    44,
  );
  for (const { file, tests, proofs, variables } of plan.suites) {
    assert(!file.endsWith(".db.test.ts"));
    const source = readFileSync(resolve(discovery, file), "utf8");
    assert.equal([...source.matchAll(/^it(?:\.skipIf)?\(/gm)].length, tests, file);
    assert.equal([...source.matchAll(/^it\.skipIf\(/gm)].length, proofs.length, file);
    for (const proof of proofs) assert(source.includes(JSON.stringify(proof)), proof);
    const names = [...source.matchAll(/process\.env\.(DISCOVERY_SEARCH_\w+_PARITY_BINARY)/g)].map(([, name]) => name);
    // The rank-based fixture has a separate manual comparator probe. This
    // runner supplies only its rank-based executable, never a comparator.
    const manual =
      file === "features/search/read-model/search-facet-group-parity.test.ts"
        ? ["DISCOVERY_SEARCH_COLLATION_PARITY_BINARY"]
        : [];
    assert.deepEqual(names, [...variables, ...manual], file);
  }
});

void test("plans absolute executable bindings and refuses relative or missing locations", () => {
  const location = resolve(discovery, "not-a-build-output-directory");
  const request = resolve(location, "request");
  const bindings = binaryBindings({ read: location, request });
  assert.equal(Object.keys(bindings).length, 15);
  assert.equal(
    bindings.DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY,
    resolve(request, process.platform === "win32" ? "search_execution_parity.exe" : "search_execution_parity"),
  );
  assert.throws(() => binaryBindings({ read: "relative", request: location }), /absolute Rust example/);
  const missing = spawnSync(process.execPath, [runner, location, location], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing required Rust example: DISCOVERY_SEARCH_PAGING_PARITY_BINARY/);
  assert.equal(missing.stdout, "");
});

void test("--plan has no build, database or Vitest dependency", () => {
  const dry = spawnSync(process.execPath, [runner, "--plan"], { encoding: "utf8" });
  assert.equal(dry.status, 0);
  assert.deepEqual(JSON.parse(dry.stdout), plan);
  assert.equal(dry.stderr, "");
});

function completeReport() {
  return {
    success: true,
    numTotalTests: 44,
    numPassedTests: 44,
    testResults: plan.suites.map(({ file, tests, proofs }) => ({
      name: resolve(discovery, file),
      assertionResults: Array.from({ length: tests }, (_, i) => ({
        status: "passed",
        title: proofs[i] ?? "incumbent control " + i,
      })),
    })),
  };
}

void test("accepts only a complete report; skipped or substituted proofs cannot look green", () => {
  assert.equal(verifySearchParityReport(completeReport(), discovery), 44);
  for (const mutate of [
    (report) => {
      report.numPassedTests--;
    },
    (report) => {
      report.testResults[0].assertionResults[0].status = "pending";
    },
    (report) => {
      report.testResults[0].assertionResults[0].title = "not the Rust comparison";
    },
    (report) => {
      report.testResults[0].name = report.testResults[1].name;
    },
    (report) => {
      report.testResults[0].name = resolve(discovery, "unexpected.db.test.ts");
    },
    (report) => {
      report.testResults.pop();
    },
  ]) {
    const report = completeReport();
    mutate(report);
    assert.throws(() => verifySearchParityReport(report, discovery));
  }
});

void test("execution-only mode requires the mounted case and does not accept relative or missing binaries", () => {
  const file = resolve(discovery, "features/search/read-model/search-execution-parity.test.ts");
  const report = completeReport();
  report.testResults = report.testResults.filter(({ name }) => name === file);
  report.numTotalTests = report.numPassedTests = 15;
  assert.equal(verifySearchExecutionParityReport(report, discovery), 15);
  assert.throws(() => verifySearchParityReport(report, discovery), /Unexpected parity test count/);

  const assertion = report.testResults[0].assertionResults.find(({ title }) =>
    title.startsWith("matches mounted item-search responses"),
  );
  assert(assertion);
  assertion.title = "substituted parity case";
  assert.throws(() => verifySearchExecutionParityReport(report, discovery), /Missing Rust comparison/);
  assertion.status = "skipped";
  assert.throws(() => verifySearchExecutionParityReport(report, discovery));

  for (const [binary, refusal] of [
    ["relative", /absolute search_execution_parity binary/],
    [
      resolve(discovery, "not-a-build-output"),
      /Missing required Rust example: DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY/,
    ],
  ]) {
    const run = spawnSync(process.execPath, [runner, "--execution", binary], { encoding: "utf8", env: {} });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, refusal);
  }
});

void test("PostgreSQL mode requires explicit admission and only forwards the fixture-specific input", () => {
  const location = resolve(discovery, "not-a-build-output-directory");
  const flags = [runner, "--postgres", location, location];
  const denied = spawnSync(process.execPath, flags, { encoding: "utf8", env: {} });
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, "");
  assert.match(denied.stderr, /requires explicit opt-in/);
  assert.throws(() => postgresEnvironment({ DISCOVERY_LEXICAL_POSTGRES_PARITY: "1" }), /fixture URL/);
  const dedicated = {
    DISCOVERY_LEXICAL_POSTGRES_PARITY: "1",
    DISCOVERY_LEXICAL_PARITY_TEST_URL: "synthetic-fixture-url",
  };
  assert.deepEqual(
    postgresEnvironment({
      // Only the dedicated pair passes; any inherited key, such as a generic database URL, stays behind.
      ...process.env,
      INHERITED_CALLER_SETTING: "must-not-forward",
      ...dedicated,
      DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY: "must-not-forward",
    }),
    dedicated,
  );
  const receipts = {
    DISCOVERY_SEARCH_LEXICAL_PARITY_SHA256: "A".repeat(64),
    DISCOVERY_SEARCH_EXECUTION_PARITY_SHA256: "b".repeat(64),
  };
  const missingDigest = spawnSync(process.execPath, flags, { encoding: "utf8", env: dedicated });
  assert.equal(missingDigest.status, 1);
  assert.match(missingDigest.stderr, /Missing or invalid Rust example digest: DISCOVERY_SEARCH_LEXICAL_PARITY_SHA256/);
  assert.throws(
    () => postgresArtifactDigests({ ...receipts, DISCOVERY_SEARCH_EXECUTION_PARITY_SHA256: "not-a-digest" }),
    /DISCOVERY_SEARCH_EXECUTION_PARITY_SHA256/,
  );
  assert.deepEqual(postgresArtifactDigests(receipts), {
    DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY: "a".repeat(64),
    DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY: "b".repeat(64),
  });
  const noBinary = spawnSync(process.execPath, flags, { encoding: "utf8", env: { ...dedicated, ...receipts } });
  assert.equal(noBinary.status, 1);
  assert.equal(noBinary.stdout, "");
  assert.match(noBinary.stderr, /Missing required Rust example: DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY/);
  assert(!noBinary.stderr.includes(dedicated.DISCOVERY_LEXICAL_PARITY_TEST_URL));
});

void test("snapshots only a verified binary and refuses a mixed build without retaining its bytes", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "discovery-search-binary-test-"));
  const source = resolve(dir, "shared-example");
  const exact = resolve(dir, "verified-example");
  const rejected = resolve(dir, "rejected-example");
  try {
    const original = Buffer.alloc(65_537, 42);
    const digest = createHash("sha256").update(original).digest("hex");
    writeFileSync(source, original);
    assert.equal(snapshotProofBinary(source, exact, digest), exact);
    writeFileSync(source, "a replacement from another build");
    assert.deepEqual(readFileSync(exact), original);
    assert.throws(() => snapshotProofBinary(source, rejected, digest), /does not match its verified build digest/);
    assert(!existsSync(rejected));
    assert.throws(() => snapshotProofBinary(source, exact, digest), { code: "EEXIST" });
    assert.deepEqual(readFileSync(exact), original);
  } finally {
    for (const file of [source, exact, rejected]) rmSync(file, { force: true });
    rmdirSync(dir);
  }
});

void test("the PostgreSQL command refuses a mismatched second example before starting tests", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "discovery-search-mixed-build-test-"));
  const bindings = binaryBindings({ read: dir, request: dir });
  const lexical = bindings.DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY;
  const execution = bindings.DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY;
  try {
    writeFileSync(lexical, "verified lexical example", { mode: 0o700 });
    writeFileSync(execution, "example from a different build", { mode: 0o700 });
    const result = spawnSync(process.execPath, [runner, "--postgres", dir, dir], {
      encoding: "utf8",
      env: {
        TMP: dir,
        TEMP: dir,
        TMPDIR: dir,
        DISCOVERY_LEXICAL_POSTGRES_PARITY: "1",
        DISCOVERY_LEXICAL_PARITY_TEST_URL: "synthetic-fixture-url",
        DISCOVERY_SEARCH_LEXICAL_PARITY_SHA256: createHash("sha256").update(readFileSync(lexical)).digest("hex"),
        DISCOVERY_SEARCH_EXECUTION_PARITY_SHA256: "b".repeat(64),
      },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Rust example does not match its verified build digest/);
    assert.deepEqual(readdirSync(dir).sort(), [lexical, execution].map((file) => basename(file)).sort());
  } finally {
    for (const file of [lexical, execution]) rmSync(file, { force: true });
    rmdirSync(dir);
  }
});

void test("PostgreSQL mode cannot take credit for a skipped, renamed, or non-DB test", () => {
  const file = "features/search/read-model/search-lexical-postgres.db.test.ts";
  const title =
    "matches Rust lexical statements and item-search responses to real seeded Discovery rows in a read-only snapshot";
  const elsewhere = "matches mounted item search through the restricted native PostgreSQL reader";
  const source = readFileSync(resolve(discovery, file), "utf8");
  for (const named of [title, elsewhere]) assert(source.includes(JSON.stringify(named)));
  assert.equal(source.match(/^(it|test)\b/gm)?.length, 2, "Name each case of the file in the suite.");
  const report = {
    success: true,
    numTotalTests: 2,
    numPassedTests: 1,
    testResults: [
      {
        name: resolve(discovery, file),
        assertionResults: [
          { status: "passed", title },
          { status: "skipped", title: elsewhere },
        ],
      },
    ],
  };
  assert.equal(verifySearchPostgresParityReport(report, discovery), 1);
  const clone = () => structuredClone(report);
  const skipped = clone();
  skipped.testResults[0].assertionResults[0].status = "skipped";
  assert.throws(() => verifySearchPostgresParityReport(skipped, discovery));
  const missing = clone();
  missing.testResults[0].assertionResults.pop();
  assert.throws(() => verifySearchPostgresParityReport(missing, discovery));
  const unnamed = clone();
  unnamed.testResults[0].assertionResults[1].title = "a case nobody named";
  assert.throws(() => verifySearchPostgresParityReport(unnamed, discovery));
  const renamed = clone();
  renamed.testResults[0].assertionResults[0].title = "incumbent only";
  assert.throws(() => verifySearchPostgresParityReport(renamed, discovery), /Missing Rust comparison/);
  const wrongFile = clone();
  wrongFile.testResults[0].name = resolve(discovery, plan.suites[0].file);
  assert.throws(() => verifySearchPostgresParityReport(wrongFile, discovery), /Unexpected or duplicate/);
  assert.throws(() => verifySearchPostgresParityReport(completeReport(), discovery), /Unexpected parity test count/);
});
