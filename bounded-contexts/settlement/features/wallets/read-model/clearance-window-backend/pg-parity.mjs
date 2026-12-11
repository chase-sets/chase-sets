import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const key = "settlement.clearance-window";
const reviewedSql = "c39105b21d65fc26c1327080f8a7414d0ecbd21dc7db09e62640655f5c34bb87";
const name = "settlement_clearance_parity";
const role = "clearance_parity_reader";
const first = "2026-12-01T00:00:00.000Z";
const next = "2026-12-03T00:00:00.000Z";
const end = "2026-12-05T00:00:00.000Z";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function checkedQuery(message) {
  if (
    message?.kind !== "query" ||
    typeof message.sql !== "string" ||
    digest(message.sql) !== reviewedSql ||
    !Array.isArray(message.params) ||
    message.params.length !== 1 ||
    message.params[0] !== key
  ) {
    throw new Error("Refused unexpected Settlement parity SQL or bindings.");
  }
  return { sql: message.sql, params: [key] };
}

function checkedConnection(input, nonce) {
  const expected =
    /^postgresql:\/\/clearance_parity_reader:[a-f0-9]{64}@127\.0\.0\.1:[1-9][0-9]{3,4}\/settlement_clearance_parity$/u;
  if (typeof input !== "string" || !expected.test(input) || !/^[a-f0-9]{64}$/u.test(nonce ?? "")) {
    throw new Error("Expected an independently marked literal-loopback Settlement fixture.");
  }
  const port = Number(new URL(input).port);
  if (port <= 5432 || port > 65535) throw new Error("Expected a nondefault ephemeral fixture port.");
  return `settlement-clearance-parity:${nonce}`;
}

async function verifyDatabase(queryable, marker) {
  const { rows } = await queryable.query(
    `SELECT current_database() AS database, current_user AS owner, session_user AS login,
       shobj_description(oid, 'pg_database') AS marker,
       current_setting('server_version_num')::int / 10000 AS major,
       current_schema() = 'public' AND to_regclass('platform_policy_documents') =
         to_regclass('public.platform_policy_documents') AS expected_relation,
       has_table_privilege('public.platform_policy_documents', 'SELECT') AS can_read,
       NOT has_table_privilege('public.platform_policy_documents', 'INSERT,UPDATE,DELETE,TRUNCATE') AS no_writes,
       NOT has_table_privilege('public.platform_policy_document_history', 'SELECT') AS no_history
     FROM pg_database WHERE datname = current_database()`,
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row.database !== name ||
    row.owner !== role ||
    row.login !== role ||
    row.marker !== marker ||
    row.major !== 18 ||
    !row.expected_relation ||
    !row.can_read ||
    !row.no_writes ||
    !row.no_history
  ) {
    throw new Error("Settlement fixture identity or reader privileges did not match.");
  }
}

async function readThroughRust(executable, queryable, at) {
  const child = spawn(executable, ["--pipe"], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    // Report early pipe closure using the exit and result checks.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let queries = 0;
  let value;
  try {
    child.stdin.write(JSON.stringify({ at }) + "\n");
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (value !== undefined) throw new Error("Unexpected output after Settlement parity result.");
      if (message?.kind === "result" && message.window) {
        if (queries !== 2) throw new Error("Expected two actual Settlement queries before the result.");
        value = message.window;
        child.stdin.end();
      } else {
        if (++queries > 2) throw new Error("Unexpected extra Settlement query.");
        const { sql, params } = checkedQuery(message);
        const { rows } = await queryable.query(sql, params);
        child.stdin.write(JSON.stringify({ rows }) + "\n");
      }
    }
    if ((await closed) !== 0 || value === undefined) throw new Error("Settlement worker did not return a result.");
    return value;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}

const rule = (baseClearanceDays, extendedClearanceDays, highValueThresholdAmount) => ({
  baseClearanceDays,
  extendedClearanceDays,
  highValueThresholdAmount,
});
const current = { value: rule(3, 9, "300.50"), effectiveFrom: first };
const future = { value: rule(4, 10, "350.00"), effectiveFrom: next };
const scenarios = [
  [first, { current, upcoming: [{ ...future, effectiveUntil: end }] }],
  [next, { current: future, upcoming: [] }],
  [end, { current: { value: rule(2, 7, "250.00"), effectiveFrom: null }, upcoming: [] }],
];

async function compare(executable, queryable, makeIncumbent) {
  const source = makeIncumbent(queryable).find((candidate) => candidate.policyKey === key);
  assert.ok(source, "incumbent Settlement owner no longer exposes the clearance window");
  for (const [at, expected] of scenarios) {
    assert.deepEqual(await source.read(at), expected, "incumbent fixture does not select its expected rows");
    assert.deepEqual(await readThroughRust(executable, queryable, at), expected, "Rust selected different rows");
  }
}

async function preflight(executable, makeIncumbent) {
  const nonce = "c".repeat(64);
  const uri = `postgresql://${role}:${nonce}@127.0.0.1:49153/${name}`;
  assert.equal(checkedConnection(uri, nonce), `settlement-clearance-parity:${nonce}`);
  for (const invalid of [
    uri.replace("127.0.0.1", "localhost"),
    uri.replace("127.0.0.1", "staging.invalid"),
    uri.replace("49153", "5432"),
    uri.replace(role, "postgres"),
    uri + "?options=wrong",
  ]) {
    assert.throws(() => checkedConnection(invalid, nonce), /fixture/);
  }
  assert.throws(() => checkedConnection(uri, ""), /fixture/);
  for (const invalid of [
    { kind: "query", sql: "SELECT 1", params: [key] },
    { kind: "query", sql: "SELECT 1", params: ["settlement.payout-fee"] },
  ]) {
    assert.throws(() => checkedQuery(invalid), /Refused unexpected/);
  }
  const receipt = {
    database: name,
    owner: role,
    login: role,
    marker: `settlement-clearance-parity:${nonce}`,
    major: 18,
    expected_relation: true,
    can_read: true,
    no_writes: true,
    no_history: true,
  };
  const supply = (row) => ({ query: async () => ({ rows: [row] }) });
  await verifyDatabase(supply(receipt), receipt.marker);
  for (const changed of [
    { database: "postgres" },
    { owner: "postgres" },
    { login: "postgres" },
    { marker: null },
    { major: 17 },
    { expected_relation: false },
    { can_read: false },
    { no_writes: false },
    { no_history: false },
  ]) {
    await assert.rejects(() => verifyDatabase(supply({ ...receipt, ...changed }), receipt.marker), /identity/);
  }
  const fixture = [
    { value: rule(4, 10, "350"), effective_from: new Date(next), effective_until: new Date(end) },
    { value: rule("0x3", [9], "0300.5"), effective_from: new Date(first), effective_until: new Date(next) },
  ];
  const queryable = {
    async query(sql, params) {
      assert.deepEqual(params, [key]);
      if (digest(sql) === reviewedSql) {
        // Negative bind control uses the exact emitted statement, not a fake second SELECT.
        assert.throws(
          () => checkedQuery({ kind: "query", sql, params: ["settlement.payout-fee"] }),
          /Refused unexpected/,
        );
      }
      return { rows: fixture };
    },
  };
  await compare(executable, queryable, makeIncumbent);
  process.stdout.write("Settlement pipe, loopback and fixed-statement refusal controls passed; no database used.\n");
}

let phase = "arguments";

async function main() {
  const [mode, executable, expectedHash, root] = process.argv.slice(2);
  if (
    !["--preflight", "--db"].includes(mode) ||
    !executable ||
    !isAbsolute(executable) ||
    !/^[a-f0-9]{64}$/u.test(expectedHash ?? "") ||
    !root ||
    !isAbsolute(root)
  ) {
    throw new Error("Expected mode, an absolute fixture binary, its SHA-256 and an exact installed checkout.");
  }
  phase = "binary identity";
  if (digest(await readFile(executable)) !== expectedHash)
    throw new Error("Settlement fixture binary digest mismatch.");
  phase = "target admission";
  const marker =
    mode === "--db"
      ? checkedConnection(process.env.SETTLEMENT_CLEARANCE_PARITY_URL, process.env.SETTLEMENT_CLEARANCE_PARITY_NONCE)
      : undefined;
  phase = "incumbent import";
  const { createSettlementPublicPolicySources } = await import(
    pathToFileURL(join(root, "bounded-contexts/settlement/support/runtime-support/public-policy-sources.ts")).href
  );
  if (!marker) {
    phase = "offline controls";
    return preflight(executable, createSettlementPublicPolicySources);
  }
  phase = "fixture reader admission";
  const { createPgPool } = await import(pathToFileURL(join(root, "infrastructure/event-core-postgres/pool.ts")).href);
  const pool = createPgPool(process.env.SETTLEMENT_CLEARANCE_PARITY_URL, {
    max: 1,
    connectionTimeoutMillis: 2_000,
    statementTimeoutMillis: 2_000,
  });
  try {
    await verifyDatabase(pool, marker);
    phase = "live parity";
    await compare(executable, pool, createSettlementPublicPolicySources);
    process.stdout.write(
      "Settlement disposable PG18 parity: three exact current, upcoming and fallback comparisons passed.\n",
    );
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  // Keep the URL, marker, server diagnostics and raw fixture rows out of the log.
  process.stderr.write(`Settlement clearance parity refused or failed at ${phase}.\n`);
  process.exitCode = 1;
});
