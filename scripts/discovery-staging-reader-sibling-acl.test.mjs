import assert from "node:assert/strict";
import { test } from "vitest";
import {
  readDiscoveryStagingReaderSiblingAcl,
  readDiscoveryStagingSiblingConnectImpact,
} from "./discovery-staging-reader-sibling-acl.mjs";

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

const impact = {
  exposedDatabases: 4,
  directlyOwnedBySession: 1,
  outsideContextPrefixDatabases: 2,
  outsideContextPrefixSuperuserOwnedDatabases: 1,
  exposedTemplateDatabases: 1,
  nonOwnerPublicConnectGrantDatabases: 1,
  databasesWithPublicOnlyLogin: 3,
  publicOnlyLoginPairs: 7,
  observedConnectedPublicOnlyPairs: 2,
};

test("sizes preservation with inherited CONNECT excluded, without returning catalog identities", async () => {
  let reads = 0;
  const receipt = await readDiscoveryStagingSiblingConnectImpact(
    {
      query(sql, ...binds) {
        reads++;
        assert.deepEqual(binds, []);
        assert.match(sql, /a\.grantee = 0 AND a\.privilege_type = 'CONNECT'/u);
        assert.match(sql, /a\.grantee <> 0 AND a\.privilege_type = 'CONNECT'/u);
        assert.match(sql, /r\.rolcanlogin AND NOT r\.rolsuper/u);
        assert.match(sql, /pg_catalog\.pg_has_role\(r\.oid, g\.grantee, 'USAGE'\)/u);
        assert.match(sql, /a\.datid = p\.database_oid AND a\.usesysid = p\.role_oid/u);
        assert.match(sql, /datdba = session_user::regrole/u);
        assert.match(sql, /d\.datname::text !~ '\^chase_sets_staging_' AS outside_context_prefix/u);
        assert.match(sql, /owner_role\.oid = d\.datdba\s+WHERE d\.outside_context_prefix AND owner_role\.rolsuper/u);
        assert.match(sql, /WHERE datistemplate\) AS "exposedTemplateDatabases"/u);
        assert.match(sql, /a\.grantee = 0 AND a\.privilege_type = 'CONNECT' AND a\.grantor <> d\.datdba/u);
        assert.match(sql, /NOT EXISTS \(SELECT 1 FROM connect_grant WHERE grantee = 'pg_database_owner'::regrole\)/u);
        assert.doesNotMatch(sql.replace(/'[^']*'/gu, ""), /;|\b(?:GRANT|REVOKE|ALTER|INSERT|UPDATE|DELETE)\b/u);
        return { rows: [impact] };
      },
    },
    4,
  );
  assert.equal(reads, 1);
  assert.deepEqual(receipt, impact);
});

test("unknown or contradictory CONNECT impact never becomes a preservation plan", async () => {
  for (const rows of [
    [],
    [impact, impact],
    [{ ...impact, exposedDatabases: 3 }],
    [{ ...impact, directlyOwnedBySession: 5 }],
    [{ ...impact, outsideContextPrefixDatabases: 5 }],
    [{ ...impact, outsideContextPrefixSuperuserOwnedDatabases: 3 }],
    [{ ...impact, exposedTemplateDatabases: 5 }],
    [{ ...impact, nonOwnerPublicConnectGrantDatabases: 5 }],
    [{ ...impact, databasesWithPublicOnlyLogin: 0 }],
    [{ ...impact, publicOnlyLoginPairs: 2 }],
    [{ ...impact, observedConnectedPublicOnlyPairs: 8 }],
    [{ ...impact, observedConnectedPublicOnlyPairs: "2" }],
    [{ ...impact, rawRole: "synthetic-role" }],
  ]) {
    assert.equal(await readDiscoveryStagingSiblingConnectImpact({ query: () => ({ rows }) }, 4), null);
  }
  const empty = {
    ...impact,
    databasesWithPublicOnlyLogin: 0,
    publicOnlyLoginPairs: 0,
    observedConnectedPublicOnlyPairs: 0,
  };
  assert.deepEqual(await readDiscoveryStagingSiblingConnectImpact({ query: () => ({ rows: [empty] }) }, 4), empty);
  assert.equal(
    await readDiscoveryStagingSiblingConnectImpact(
      {
        query: () => {
          throw new Error("synthetic-role");
        },
      },
      4,
    ),
    null,
  );
});
