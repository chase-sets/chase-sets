import assert from "node:assert/strict";
import { test } from "vitest";
import { readDiscoveryStagingReaderSiblingAcl } from "./discovery-staging-reader-sibling-acl.mjs";

const noPublic = { siblingDatabases: 2, publicConnect: 0, publicConnectAndTemporary: 0, publicConnectAndCreate: 0 };

test("reads only bounded PUBLIC ACL aggregates including default database grants", async () => {
  const counts = { ...noPublic, publicConnect: 2, publicConnectAndTemporary: 1 };
  let reads = 0;
  const receipt = await readDiscoveryStagingReaderSiblingAcl({
    query(sql, ...rest) {
      reads++;
      assert.deepEqual(rest, []);
      assert.match(sql, /d\.datallowconn AND d\.datname <> current_database\(\)/u);
      assert.match(sql, /aclexplode\(COALESCE\(d\.datacl, pg_catalog\.acldefault\('d', d\.datdba\)\)\)/u);
      assert.match(sql, /ON a\.grantee = 0/u);
      assert.match(sql, /WHERE current_database\(\) = 'chase_sets_staging_discovery'$/u);
      assert.doesNotMatch(sql, /\b(?:GRANT|REVOKE|ALTER|INSERT|UPDATE|DELETE)\b/u);
      return { rows: [counts] };
    },
  });
  assert.equal(reads, 1);
  assert.deepEqual(receipt, { outcome: "public-connect-present", counts });
  assert.deepEqual(await readDiscoveryStagingReaderSiblingAcl({ query: () => ({ rows: [noPublic] }) }), {
    outcome: "no-public-connect",
    counts: noPublic,
  });
});

test("wrong database, row shape, counts and read errors reveal no database identities", async () => {
  for (const rows of [
    [],
    [noPublic, noPublic],
    [{ ...noPublic, publicConnect: "0" }],
    [{ ...noPublic, publicConnect: 3 }],
    [{ ...noPublic, publicConnectAndTemporary: 1 }],
    [{ ...noPublic, publicConnectAndCreate: 1 }],
    [{ ...noPublic, siblingDatabases: -1 }],
    [{ ...noPublic, unexpected: "synthetic-sibling-name" }],
  ]) {
    assert.deepEqual(await readDiscoveryStagingReaderSiblingAcl({ query: () => ({ rows }) }), { outcome: "unknown" });
  }
  assert.deepEqual(
    await readDiscoveryStagingReaderSiblingAcl({
      query() {
        throw new Error("synthetic-sibling-name");
      },
    }),
    { outcome: "unknown" },
  );
});
