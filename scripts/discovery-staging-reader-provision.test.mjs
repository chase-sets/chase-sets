import assert from "node:assert/strict";
import { test } from "vitest";
import { discoveryStagingReaderRole, provisionDiscoveryStagingReader } from "./discovery-staging-reader-provision.mjs";

const scope = {
  approvedClusterId: "00000000-0000-0000-0000-000000000001",
  scopeRevision: "a".repeat(64),
  credentialRevision: "discovery-suggestion-reader-0000000000000001",
};
const absent = {
  outcome: "clean_absent_reader",
  baseline: { reader_present: false, source_relations_present: true, public_database_temporary: false },
};
const installed = {
  outcome: "compliant_existing_reader",
  baseline: { ...absent.baseline, reader_present: true },
};
const no = (reason) => ({ outcome: "refused", reason });

function fixture(options = {}) {
  const trace = [];
  const target = {
    environment: "staging",
    stateKey: "landing/staging.tfstate",
    clusterId: scope.approvedClusterId,
    database: "chase_sets_staging_discovery",
    connectionMode: "direct",
    transport: "verified-managed",
    scopeRevision: scope.scopeRevision,
  };
  let reads = 0;
  let revalidations = 0;
  const owner = {
    async query(sql, params) {
      const verb = sql.split(" ")[0];
      trace.push(verb);
      if (verb === "ROLLBACK" && options.loseRollback) throw new Error("private rollback detail");
      if (verb === "COMMIT" && options.loseCommit) throw new Error("private commit detail");
      if (verb === "BEGIN" && options.unknownBegin) return { command: "SELECT" };
      if (verb === "WITH") {
        assert.match(sql, /a\.grantee = 0/u);
        assert.match(sql, /d\.datallowconn AND d\.datname <> current_database\(\)/u);
        if (options.siblingUnknown) throw new Error("private catalog detail");
        return {
          rows: [
            {
              siblingDatabases: 2,
              publicConnect: options.siblingPublicConnect || options.siblingPublicCreate ? 1 : 0,
              publicConnectAndTemporary: 0,
              publicConnectAndCreate: options.siblingPublicCreate ? 1 : 0,
            },
          ],
        };
      }
      if (verb === "SELECT") {
        if (sql.includes("pg_try_advisory_xact_lock")) {
          assert.deepEqual(params, ["discovery-suggestion-reader-view-lifecycle"]);
          return { rows: [{ ok: !options.busy }] };
        }
        if (sql.includes("has_any_column_privilege")) {
          assert.deepEqual(params, [
            discoveryStagingReaderRole,
            ["discovery_suggestion_items", "discovery_suggestion_vocabulary_candidates"],
          ]);
          trace.push("installer-boundary");
          return { rows: [{ ok: !options.installerDenied }] };
        }
        assert.match(sql, /pg_stat_ssl/u);
        assert.match(sql, /d\.datdba/u);
        assert.match(sql, /rolcreaterole/u);
        assert.deepEqual(params, ["fixture_role_admin"]);
        return { rows: [{ ok: !options.ownerNotQualified }] };
      }
      if (verb === "GRANT") {
        assert.ok(
          [
            `GRANT CONNECT ON DATABASE chase_sets_staging_discovery TO ${discoveryStagingReaderRole}`,
            `GRANT USAGE ON SCHEMA public TO ${discoveryStagingReaderRole}`,
          ].includes(sql),
        );
      }
      return { command: verb };
    },
    async end() {
      trace.push("close-owner");
      if (options.loseOwnerClose) throw new Error("private close detail");
    },
  };
  const dependencies = {
    async openOwner() {
      trace.push("open-owner");
      return { client: owner, target: { ...target, principal: "fixture_role_admin", ...options.ownerTarget } };
    },
    async readAcl(client) {
      assert.equal(client, owner);
      trace.push("read-acl");
      return (reads++ === 0 ? options.before : options.after) ?? (reads === 1 ? absent : installed);
    },
    async createReaderRole(client, role, credentialRevision) {
      assert.equal(client, owner);
      assert.equal(role, discoveryStagingReaderRole);
      assert.equal(credentialRevision, scope.credentialRevision);
      trace.push("create-reader");
      if (options.loseCreation) throw new Error("private creation detail");
    },
    async revalidateScope() {
      trace.push("revalidate-scope");
      return ++revalidations === options.driftAt ? null : scope.scopeRevision;
    },
    async openReader() {
      trace.push("open-reader");
      return {
        target: { ...target, credentialRevision: scope.credentialRevision, ...options.readerTarget },
        client: {
          async query(sql) {
            if (sql.includes("array_agg")) {
              trace.push("list-siblings");
              assert.match(sql, /has_database_privilege\(session_user, d\.oid, 'CONNECT'\)/u);
              if (options.siblingListLost) throw new Error("private catalog detail");
              return { rows: [{ names: options.siblings ?? ["defaultdb", "postgres", "template1"] }] };
            }
            trace.push("read-reader-session");
            assert.match(sql, /pg_stat_ssl/u);
            assert.match(sql, /session_user = 'cs_staging_discovery_suggestion_reader'/u);
            assert.doesNotMatch(sql, /pg_database/u);
            return { rows: [{ ok: !options.readerDenied }] };
          },
          async end() {
            trace.push("close-reader");
          },
        },
      };
    },
    async openReaderSibling(observed, name) {
      assert.deepEqual(observed, scope);
      trace.push(`open-sibling:${name}`);
      if (options.loseSibling === name) throw new Error("private connection detail");
      return {
        target: {
          ...target,
          database: name,
          credentialRevision: scope.credentialRevision,
          ...(options.siblingTarget?.[name] ?? {}),
        },
        client: {
          async query(sql, params) {
            if (sql.includes("pg_stat_ssl")) {
              assert.deepEqual(params, [name]);
              assert.match(sql, /transaction_read_only'\) = 'on'/u);
              assert.match(sql, /session_user = 'cs_staging_discovery_suggestion_reader'/u);
              trace.push(`sibling-session:${name}`);
              return { rows: [{ ok: options.siblingSessionDenied !== name }] };
            }
            assert.equal(params, undefined);
            for (const rule of [
              /has_function_privilege\(session_user, p\.oid, 'EXECUTE'\)/u,
              /pg_largeobject_metadata/u,
              /has_server_privilege/u,
              /pg_user_mappings/u,
              /pg_auth_members/u,
            ]) {
              assert.match(sql, rule);
            }
            trace.push(`sibling-privileges:${name}`);
            return { rows: [{ ok: options.siblingDenied !== name }] };
          },
          async end() {
            trace.push(`close-sibling:${name}`);
            if (options.loseSiblingClose === name) throw new Error("private close detail");
          },
        },
      };
    },
  };
  return { trace, run: (input = scope) => provisionDiscoveryStagingReader(input, dependencies) };
}

test("a named role is created in the locked owner transaction before a separately bound fresh login", async () => {
  const { run, trace } = fixture();
  assert.deepEqual(await run(), { outcome: "provisioned", reason: null });
  assert.deepEqual(trace, [
    "open-owner",
    "BEGIN",
    "SET",
    "SET",
    "SET",
    "SELECT",
    "SELECT",
    "revalidate-scope",
    "read-acl",
    "WITH",
    "create-reader",
    "GRANT",
    "GRANT",
    "revalidate-scope",
    "read-acl",
    "SELECT",
    "SELECT",
    "installer-boundary",
    "COMMIT",
    "close-owner",
    "open-reader",
    "read-reader-session",
    "list-siblings",
    ...["defaultdb", "postgres", "template1"].flatMap((name) => [
      `open-sibling:${name}`,
      `sibling-session:${name}`,
      `sibling-privileges:${name}`,
      `close-sibling:${name}`,
    ]),
    "close-reader",
  ]);
});

test("PUBLIC CONNECT on a sibling is admitted and checked as the reader, not refused before creation", async () => {
  const { run, trace } = fixture({ siblingPublicConnect: true });
  assert.deepEqual(await run(), { outcome: "provisioned", reason: null });
  assert.ok(trace.includes("create-reader") && trace.includes("sibling-privileges:postgres"));
  const none = fixture({ siblings: [] });
  assert.deepEqual(await none.run(), { outcome: "provisioned", reason: null });
  assert.deepEqual(none.trace.slice(-3), ["read-reader-session", "list-siblings", "close-reader"]);
});

test("wrong input or authority opens no writer transaction", async () => {
  const invalid = fixture();
  assert.deepEqual(await invalid.run({ ...scope, credentialRevision: "not-an-immutable-name" }), no("input-refused"));
  assert.deepEqual(invalid.trace, []);
  const wrongTarget = fixture({ ownerTarget: { environment: "production" } });
  assert.deepEqual(await wrongTarget.run(), no("target-refused"));
  assert.deepEqual(wrongTarget.trace, ["open-owner", "close-owner"]);
  const unknownBegin = fixture({ unknownBegin: true });
  assert.deepEqual(await unknownBegin.run(), no("transaction-refused"));
  assert.deepEqual(unknownBegin.trace, ["open-owner", "BEGIN", "close-owner"]);
});

test("busy scope, insufficient owner, PUBLIC TEMP and an existing login never attempt creation", async () => {
  for (const [options, reason] of [
    [{ busy: true }, "busy"],
    [{ ownerNotQualified: true }, "owner-session-refused"],
    [{ driftAt: 1 }, "scope-changed"],
    [
      { before: { outcome: "blocked", baseline: { public_database_temporary: true, reader_present: false } } },
      "target-public-temp",
    ],
    [{ before: { outcome: "blocked", baseline: { public_database_create: true } } }, "target-public-create"],
    [{ before: { outcome: "unknown", reasons: ["raw catalog detail"] } }, "acl-refused"],
    [{ before: installed }, "reader-already-exists"],
    [{ siblingPublicCreate: true }, "sibling-public-create"],
    [{ siblingUnknown: true }, "sibling-acl-unknown"],
  ]) {
    const { run, trace } = fixture(options);
    assert.deepEqual(await run(), no(reason));
    assert.ok(!trace.includes("create-reader") && !trace.includes("COMMIT"));
    assert.deepEqual(trace.slice(-2), ["ROLLBACK", "close-owner"]);
  }
});

test("post-create scope drift, a changed shared ACL or a credential error rolls back", async () => {
  for (const [options, reason] of [
    [{ driftAt: 2 }, "scope-changed"],
    [
      { after: { ...installed, baseline: { ...installed.baseline, source_relations_present: false } } },
      "reader-acl-refused",
    ],
    [{ loseCreation: true }, "role-create-refused"],
    [{ installerDenied: true }, "reader-boundary-refused"],
  ]) {
    const { run, trace } = fixture(options);
    assert.deepEqual(await run(), no(reason));
    assert.ok(trace.includes("create-reader") && !trace.includes("COMMIT") && !trace.includes("open-reader"));
    assert.deepEqual(trace.slice(-2), ["ROLLBACK", "close-owner"]);
  }
});

test("an unacknowledged COMMIT or ROLLBACK never reports success or opens the reader", async () => {
  const commit = fixture({ loseCommit: true });
  assert.deepEqual(await commit.run(), { outcome: "uncertain", reason: "commit-unconfirmed" });
  assert.deepEqual(commit.trace.slice(-2), ["COMMIT", "close-owner"]);
  const rollback = fixture({ loseRollback: true, driftAt: 2 });
  assert.deepEqual(await rollback.run(), { outcome: "uncertain", reason: "rollback-unconfirmed" });
  assert.deepEqual(rollback.trace.slice(-2), ["ROLLBACK", "close-owner"]);
});

test("an acknowledged commit is not replayable when fresh identity, credential revision or close is unverified", async () => {
  for (const options of [{ readerDenied: true }, { readerTarget: { credentialRevision: "another" } }]) {
    const { run, trace } = fixture(options);
    assert.deepEqual(await run(), { outcome: "committed-unverified", reason: "reader-login-unconfirmed" });
    assert.equal(trace.filter((entry) => entry === "COMMIT").length, 1);
    assert.equal(trace.at(-1), "close-reader");
    assert.equal(trace.includes("read-reader-session"), !options.readerTarget);
  }
  const close = fixture({ loseOwnerClose: true });
  assert.deepEqual(await close.run(), { outcome: "committed-unverified", reason: "owner-close-unconfirmed" });
  assert.deepEqual(close.trace.slice(-2), ["COMMIT", "close-owner"]);
});

test("a sibling granting more than admission, or one the reader cannot inspect, leaves the role committed-unverified", async () => {
  for (const options of [
    { siblingDenied: "postgres" },
    { siblingSessionDenied: "template1" },
    { loseSibling: "defaultdb" },
    { loseSiblingClose: "postgres" },
    { siblingListLost: true },
    { siblings: ["Mixed-Case"] },
    { siblings: ["chase_sets_staging_discovery"] },
    { siblings: ["postgres", "postgres"] },
    { siblings: "postgres" },
    { siblingTarget: { postgres: { database: "template1" } } },
    { siblingTarget: { template1: { environment: "production" } } },
    { siblingTarget: { defaultdb: { credentialRevision: "another" } } },
  ]) {
    const { run, trace } = fixture(options);
    assert.deepEqual(await run(), { outcome: "committed-unverified", reason: "reader-sibling-privilege-refused" });
    assert.equal(trace.filter((entry) => entry === "COMMIT").length, 1);
    assert.equal(trace.at(-1), "close-reader");
    const opened = trace.filter((entry) => entry.startsWith("open-sibling:")).map((entry) => entry.slice(13));
    const closed = trace.filter((entry) => entry.startsWith("close-sibling:")).map((entry) => entry.slice(14));
    assert.deepEqual(
      closed,
      opened.filter((name) => name !== options.loseSibling),
    );
    // The first refusal stops the check; no sibling is opened twice and none after it.
    assert.equal(new Set(opened).size, opened.length);
  }
});
