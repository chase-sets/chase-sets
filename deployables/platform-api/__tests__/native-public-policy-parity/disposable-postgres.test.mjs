import assert from "node:assert/strict";
import test from "node:test";
import {
  database,
  reader,
  ownerNames,
  targets,
  verifyReader,
  seedOwner,
  checkQueryRows,
  seedRows,
  seedSql,
  start,
  switchAt,
  expiry,
} from "./disposable-postgres.mjs";
import { home } from "./pipe.mjs";

const keys = (owner) => {
  const prefix = `PUBLIC_POLICY_PARITY_${owner.toUpperCase()}`;
  return { url: prefix + "_URL", nonce: prefix + "_NONCE" };
};

const env = Object.fromEntries(
  ownerNames.flatMap((owner, index) => {
    const { url, nonce } = keys(owner);
    return [
      [url, `postgresql://${reader(owner)}:${"abcdef"[index].repeat(64)}@127.0.0.1:49152/${database(owner)}`],
      [nonce, "abcdef"[index + 3].repeat(64)],
    ];
  }),
);

void test("all three loopback bindings and distinct synthetic credentials are required before connecting", () => {
  const admitted = targets(env);
  assert.deepEqual(
    admitted.map(({ owner }) => owner),
    ownerNames,
  );
  assert.equal(admitted[0].marker, `public-policy-parity:commercial:${env[keys("commercial").nonce]}`);
  const { url, nonce } = keys("settlement");
  for (const change of [
    { [url]: env[url].replace("127.0.0.1", "localhost") },
    { [url]: env[url].replace("127.0.0.1", "staging.invalid") },
    { [url]: env[url].replace("49152", "5432") },
    { [url]: env[url].replace("49152", "65536") },
    { [url]: env[url].replace("49152", "49153") },
    { [url]: env[url].replace(reader("settlement"), "postgres") },
    { [url]: env[url].replace(database("settlement"), database("commercial")) },
    { [url]: env[url] + "?options=wrong" },
    { [url]: env[url] + "\n" },
    { [nonce]: env[nonce] + "\n" },
    { [nonce]: "b".repeat(64) },
    { [nonce]: env[keys("commercial").nonce] },
    { PGOPTIONS: "-c role=untrusted" },
    { [url]: undefined },
  ]) {
    assert.throws(() => targets({ ...env, ...change }), /Refused/u);
  }
});

void test("marker, ownership, identity, cross-owner CONNECT and strict reader rights must all match", async () => {
  const { owner, marker } = targets(env)[1];
  const row = {
    database: database(owner),
    reader: reader(owner),
    login: reader(owner),
    marker,
    major: 18,
    table_owner: seedOwner,
    database_owner: seedOwner,
    allowed: [database(owner)],
    read_only: true,
    ordinary_login: true,
    no_create: true,
    resolved: true,
    can_read: true,
    no_writes: true,
    no_history: true,
  };
  const verify = (rows) =>
    verifyReader(
      {
        async query(_sql, params) {
          assert.deepEqual(params, [ownerNames.map(database)]);
          return { rows };
        },
      },
      { owner, marker },
    );
  await verify([row]);
  for (const update of [
    { database: database("commercial") },
    { reader: reader("operations") },
    { login: seedOwner },
    { marker: "" },
    { major: 16 },
    { table_owner: reader(owner) },
    { database_owner: reader(owner) },
    { allowed: [] },
    { allowed: [database(owner), database("operations")] },
    ...["read_only", "ordinary_login", "no_create", "resolved", "can_read", "no_writes", "no_history"].map((key) => ({
      [key]: false,
    })),
  ]) {
    await assert.rejects(verify([{ ...row, ...update }]), /Refused/u);
  }
  await assert.rejects(verify([]), /Refused/u);
  await assert.rejects(verify([row, row]), /Refused/u);
});

void test("seed plan binds owner, effective endpoints and every query-order decoy", () => {
  const oracle = {
    at: start,
    home,
    cases: [
      {
        name: "effective owner revisions, two futures and private fields",
        status: 200,
        rows: Object.fromEntries(
          Object.keys(home).map((key) => [
            key,
            [
              [{ value: "it's current", effective_from: start, effective_until: switchAt }],
              [{ value: "future", effective_from: expiry, effective_until: null }],
            ],
          ]),
        ),
      },
    ],
  };
  for (const [owner, length] of [
    ["commercial", 14],
    ["settlement", 21],
    ["operations", 14],
  ]) {
    const rows = seedRows(oracle, owner);
    assert.equal(rows.length, length);
    const key = Object.keys(home).find((candidate) => home[candidate] === owner);
    const tags = ["future", "z-current", "a-tie", "zz-older", "previous"];
    const ordered = tags.map((tag) => rows.find(({ document_id }) => document_id === `${tag}:${key}`));
    assert.equal(checkQueryRows(ordered, key), ordered);
    assert.throws(() => checkQueryRows([...ordered].reverse(), key));
    assert.throws(() => checkQueryRows(ordered.slice(1), key));
    assert.throws(() => checkQueryRows([...ordered, rows.find(({ status }) => status === "inactive")], key));
    assert.equal(ordered[0].effective_from, switchAt);
    assert.equal(ordered[0].effective_until, expiry);
    assert.equal(ordered[1].effective_until, switchAt);
    const source = seedSql("-- schema marker", oracle, owner);
    assert.match(source, /it''s current/u);
    assert.ok(source.includes(`current_database() <> '${database(owner)}'`));
    assert.ok(source.includes(`'public-policy-parity:${owner}:'`));
    assert.ok(source.indexOf("disposable policy fixture seed refused") < source.indexOf("-- schema marker"));
    assert.ok(source.indexOf("-- schema marker") < source.indexOf("INSERT INTO public.platform_policy_documents"));
    assert.match(source, /COMMIT;\n$/u);
  }
  assert.throws(() => seedSql("-- schema marker", oracle, "unknown"));
});
