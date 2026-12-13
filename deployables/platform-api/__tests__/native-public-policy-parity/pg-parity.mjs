import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  checkBody,
  checkQueryRows,
  expiry,
  keysFor,
  ownerNames,
  seedRows,
  seedSql,
  start,
  switchAt,
  targets,
  verifyReader,
} from "./disposable-postgres.mjs";
import { loadIncumbent } from "./incumbent-route.mjs";
import { digest, home, path, request } from "./pipe.mjs";

const incumbentStatement = "b877f863ebb1c8d47e1fe0ab18b2fb9746bc72e306caafc950d0f978fc3a3c79";
const receiptShape = (method, body) => ({
  kind: "result",
  status: 200,
  contentType: "application/json",
  cacheControl: "no-store",
  body: method === "HEAD" ? null : body,
});

function takeRead(counts, owner, params) {
  assert.ok(Array.isArray(params) && params.length === 1);
  const [key] = params;
  assert.ok(typeof key === "string" && Object.hasOwn(home, key) && home[key] === owner);
  const count = (counts.get(key) ?? 0) + 1;
  assert.ok(count <= 2, "owner exceeded two reads");
  counts.set(key, count);
  return key;
}

function complete(counts) {
  assert.equal(counts.size, 7);
  assert.ok([...counts.values()].every((count) => count === 2));
}

async function readIncumbent(incumbent, query, at, method) {
  assert.deepEqual(incumbent.home, home);
  const counts = new Map();
  const sources = Object.entries(incumbent.owners).flatMap(([owner, binding]) =>
    binding.bind({
      async query(sql, params) {
        const key = takeRead(counts, owner, params);
        assert.equal(digest(sql), incumbentStatement, "incumbent statement changed");
        return { rows: checkQueryRows(await query(owner, sql, params), key) };
      },
    }),
  );
  const response = await incumbent.mount(sources, at).request(path, { method });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Content-Type"), "application/json");
  complete(counts);
  if (method === "HEAD") {
    assert.equal(await response.text(), "");
    return receiptShape(method);
  }
  return receiptShape(method, await response.json());
}

async function compare(incumbent, oracle, query, executable) {
  for (const at of [start, switchAt, expiry]) {
    for (const method of ["GET", "HEAD"]) {
      const expected = await readIncumbent(incumbent, query, at, method);
      if (method === "GET") checkBody(expected.body, oracle, at);
      if (executable) {
        const counts = new Map();
        const actual = await request(executable, { at, method, path, home }, async ({ owner, sql, params }) => {
          const key = takeRead(counts, owner, params);
          return checkQueryRows(await query(owner, sql, params), key);
        });
        complete(counts);
        assert.deepEqual(actual, expected);
      }
    }
  }
}

async function verifySeed(pool, oracle, owner) {
  const { rows } = await pool.query(
    `SELECT document_id, policy_key, context_name, schema_summary, status, value,
            effective_from, effective_until, created_at, updated_at
       FROM public.platform_policy_documents`,
  );
  const order = (a, b) => a.document_id.localeCompare(b.document_id);
  // The Node client returns Date for timestamptz; the JSON pipe returns ISO strings.
  assert.deepEqual(JSON.parse(JSON.stringify(rows)).sort(order), seedRows(oracle, owner).sort(order));
}

async function offline(incumbent, oracle) {
  const data = Object.fromEntries(ownerNames.map((owner) => [owner, seedRows(oracle, owner)]));
  await compare(incumbent, oracle, async (owner, _sql, [key]) => {
    // No claim of SQL execution here. Supply the independently specified
    // ordered active set, including the poison rows that should not decode.
    const active = data[owner].filter((row) => row.policy_key === key && row.status === "active");
    const ids = ["future", "z-current", "a-tie", "zz-older", "previous"];
    assert.ok(keysFor(owner).includes(key));
    assert.equal(active.length, ids.length);
    return ids.map((id) => active.find(({ document_id }) => document_id === `${id}:${key}`));
  });
}

let phase = "arguments";

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  assert.ok(["--seed-plan", "--preflight", "--db"].includes(mode));
  const owner = mode === "--seed-plan" ? args.shift() : undefined;
  const [binary, binarySha] = mode === "--db" ? args.splice(0, 2) : [];
  const [root, oraclePath, oracleSha, ...extra] = args;
  assert.ok(!extra.length && isAbsolute(root ?? "") && isAbsolute(oraclePath ?? ""));
  assert.match(oracleSha ?? "", /^[a-f0-9]{64}$/u);
  phase = "artifact identity";
  const oracleBytes = await readFile(oraclePath);
  assert.equal(digest(oracleBytes), oracleSha);
  const oracle = JSON.parse(oracleBytes);
  assert.deepEqual(oracle.home, home);
  assert.equal(oracle.path, path);
  assert.equal(digest(oracle.statement), incumbentStatement);
  if (mode === "--db") {
    assert.ok(isAbsolute(binary ?? ""));
    assert.match(binarySha ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(digest(await readFile(binary)), binarySha);
  }
  phase = "target admission";
  const admitted = mode === "--db" ? targets(process.env) : [];
  phase = "incumbent import";
  const incumbent = await loadIncumbent(root);
  if (mode === "--seed-plan") {
    phase = "disposable seed rendering";
    assert.ok(ownerNames.includes(owner));
    const { platformPolicySchemaSql } = await incumbent.load("infrastructure/platform-policy/schema.ts");
    process.stdout.write(seedSql(platformPolicySchemaSql, oracle, owner));
  } else if (mode === "--preflight") {
    phase = "offline mounted seed control";
    await offline(incumbent, oracle);
    process.stdout.write(
      "Public-policy seed preflight: three windows, 3 GET and 3 bodyless HEAD through Hono; no database.\n",
    );
  } else {
    phase = "marked PG18 reader admission";
    const { createPgPool } = await incumbent.load("infrastructure/event-core-postgres/pool.ts");
    const pools = new Map();
    try {
      for (const target of admitted) {
        pools.set(
          target.owner,
          createPgPool(target.uri, {
            max: 1,
            connectionTimeoutMillis: 2_000,
            statementTimeoutMillis: 2_000,
          }),
        );
      }
      for (const target of admitted) {
        const pool = pools.get(target.owner);
        await verifyReader(pool, target);
        await verifySeed(pool, oracle, target.owner);
      }
      phase = "mounted PostgreSQL comparison";
      await compare(
        incumbent,
        oracle,
        async (owner, sql, params) => {
          try {
            return (await pools.get(owner).query(sql, params)).rows;
          } catch {
            // The shared Hono handler must not receive database diagnostics.
            throw new Error("The disposable policy read failed.");
          }
        },
        binary,
      );
      phase = "pool teardown";
    } finally {
      await Promise.all([...pools.values()].map((pool) => pool.end()));
    }
    process.stdout.write(
      "Public-policy PG18 parity: 3 GET and 3 bodyless HEAD pairs, real statements on all three fixture owners.\n",
    );
  }
}

main().catch(() => {
  process.stderr.write(`Public-policy fixture refused or failed at ${phase}.\n`);
  process.exitCode = 1;
});
