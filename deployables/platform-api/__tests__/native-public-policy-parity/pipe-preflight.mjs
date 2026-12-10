import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

// The Rust bytes are the reviewed fixed owner statement, not a query supplied by the fixture JSON.
const reviewedSql = "c39105b21d65fc26c1327080f8a7414d0ecbd21dc7db09e62640655f5c34bb87";
const home = {
  "commercial-terms.marketplace-sales-fee-schedule": "commercial",
  "commercial-terms.checkout-processing-fee": "commercial",
  "settlement.clearance-window": "settlement",
  "settlement.payout-bounds": "settlement",
  "settlement.payout-fee": "settlement",
  "platform-operations.rate-limits": "operations",
  "platform-operations.support-deadlines": "operations",
};
const path = "/api/public-presence/policy-values?asOf=1999-01-01&policyKey=internal";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function admittedQuery(message) {
  const { kind, owner, sql, params } = message ?? {};
  if (
    kind !== "query" ||
    typeof sql !== "string" ||
    digest(sql) !== reviewedSql ||
    !Array.isArray(params) ||
    params.length !== 1 ||
    typeof params[0] !== "string" ||
    !Object.hasOwn(home, params[0]) ||
    home[params[0]] !== owner
  ) {
    throw new Error("Refused an unreviewed owner read.");
  }
  return { owner, sql, params };
}

function checkedSource(rows, counts) {
  return (query) => {
    const key = query.params[0];
    const next = counts.get(key) ?? 0;
    assert.ok(next < 2 && next < rows[key].length, "unexpected owner read count");
    counts.set(key, next + 1);
    return rows[key][next];
  };
}

async function request(executable, inputs, execute) {
  const child = spawn(executable, ["--pipe"], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdin.on("error", () => {
    // Early closure still has to pass the exit and result checks.
  });
  let result;
  let reads = 0;
  try {
    child.stdin.write(JSON.stringify(inputs) + "\n");
    for await (const line of lines) {
      const message = JSON.parse(line);
      assert.ok(!result, "unexpected output after HTTP result");
      if (message.kind === "result") {
        result = message;
        child.stdin.end();
      } else {
        assert.ok(++reads <= 14, "unexpected extra owner read");
        const rows = await execute(admittedQuery(message));
        child.stdin.write(JSON.stringify({ rows }) + "\n");
      }
    }
    assert.equal(await closed, 0, "fixture executable did not exit cleanly");
    assert.ok(result, "fixture executable returned no response");
    return result;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}

async function evaluate(executable, fixture) {
  assert.deepEqual(fixture.home, home);
  assert.equal(fixture.path, path);
  assert.equal(fixture.at, "2026-12-01T00:00:00.000Z");
  let controls = 0;
  const outcomes = new Map();
  for (const test of fixture.cases) {
    for (const method of ["GET", "HEAD"]) {
      const counts = new Map();
      const source = checkedSource(test.rows, counts);
      const result = await request(executable, { method, path, home, at: fixture.at }, (query) => {
        if (controls === 0) {
          // Use an actual Rust frame as the positive control so these tests
          // can't drift to a different reviewed statement or owner.
          for (const replacement of [
            { kind: "result" },
            { owner: "unknown" },
            { owner: query.owner === "settlement" ? "commercial" : "settlement" },
            { sql: query.sql.replace("status = 'active'", "status = 'inactive'") },
            { params: [] },
            { params: [query.params[0], "extra"] },
            { params: [[query.params[0]]] },
            { params: ["private.unlisted"] },
            { params: ["__proto__"] },
          ]) {
            const before = counts.size;
            assert.throws(() => source(admittedQuery({ kind: "query", ...query, ...replacement })), /unreviewed/u);
            assert.equal(counts.size, before);
            controls++;
          }
        }
        return source(query);
      });
      assert.equal(result.status, test.status, test.name);
      assert.equal(result.contentType, test.contentType, test.name);
      assert.equal(result.cacheControl, test.status === 200 ? test.cacheControl : "private, no-cache", test.name);
      assert.deepEqual(result.body, method === "HEAD" ? null : test.body, test.name);
      if (test.status === 200) {
        assert.deepEqual(
          [...counts].sort(),
          Object.keys(home)
            .sort()
            .map((key) => [key, 2]),
        );
      } else {
        assert.equal(counts.get(test.failureKey), test.failureReads, test.name);
      }
      outcomes.set(test.status, (outcomes.get(test.status) ?? 0) + 1);
    }
  }
  assert.deepEqual(
    outcomes,
    new Map([
      [200, 4],
      [400, 10],
      [500, 10],
    ]),
  );
  assert.equal(controls, 9);
  process.stdout.write(
    "Public policy pipe: 24 HTTP comparisons, all seven owner keys, 9 refusal controls; no database.\n",
  );
}

async function main() {
  const [executable, expectedBinary, oracle, expectedOracle, ...extra] = process.argv.slice(2);
  assert.ok(
    !extra.length &&
      isAbsolute(executable ?? "") &&
      isAbsolute(oracle ?? "") &&
      /^[a-f0-9]{64}$/u.test(expectedBinary ?? "") &&
      /^[a-f0-9]{64}$/u.test(expectedOracle ?? ""),
    "expected exact binary and incumbent oracle with SHA-256 digests",
  );
  assert.equal(digest(await readFile(executable)), expectedBinary, "binary mismatch");
  const json = await readFile(oracle);
  assert.equal(digest(json), expectedOracle, "incumbent oracle mismatch");
  await evaluate(executable, JSON.parse(json));
}

main().catch((error) => {
  // Only this synthetic no-connection command can reach this path.
  process.stderr.write(`Public policy pipe preflight failed: ${error.message}\n`);
  process.exitCode = 1;
});
