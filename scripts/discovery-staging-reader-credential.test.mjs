import assert from "node:assert/strict";
import { test } from "vitest";
import {
  createDiscoveryStagingReaderCredentialPorts,
  scramSha256Verifier,
} from "./discovery-staging-reader-credential.mjs";
import { discoveryStagingReaderRole } from "./discovery-staging-reader-provision.mjs";

const scope = {
  approvedClusterId: "00000000-0000-0000-0000-000000000001",
  scopeRevision: "a".repeat(64),
  credentialRevision: "discovery-suggestion-reader-0000000000000001",
};
const target = {
  environment: "staging",
  stateKey: "landing/staging.tfstate",
  clusterId: scope.approvedClusterId,
  database: "chase_sets_staging_discovery",
  connectionMode: "direct",
  transport: "verified-managed",
  scopeRevision: scope.scopeRevision,
  host: "staging-fixture.db.ondigitalocean.com",
  port: 25060,
};
const runnerCaPath = "/runner/verified-ca.crt";
const podCaPath = "/var/run/secrets/chase-sets/managed-postgres/ca.crt";

function fixture({
  changedAck,
  loseSecret,
  loseRole,
  loseReader,
  loseSibling,
  roleCommand = "CREATE",
  ...overrides
} = {}) {
  const trace = [];
  const siblingUrls = [];
  let secretUrl;
  const client = {
    async query(sql) {
      trace.push("create-role");
      const match =
        /^CREATE ROLE (\S+) LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '(SCRAM-SHA-256\$4096:([^$]+)\$[^']+)'$/u.exec(
          sql,
        );
      assert.ok(match);
      const password = new URL(secretUrl).password;
      assert.ok(!sql.includes(password));
      assert.equal(match[1], discoveryStagingReaderRole);
      assert.ok(match[2] === scramSha256Verifier(password, Buffer.from(match[3], "base64")));
      if (loseRole) throw new Error(sql);
      return { command: roleCommand };
    },
  };
  const reader = {
    async query(sql) {
      trace.push(`reader-query:${sql}`);
      return { rows: [] };
    },
    async end() {
      trace.push("close-reader");
    },
  };
  const ports = createDiscoveryStagingReaderCredentialPorts(
    { scope, target, runnerCaPath, ...overrides },
    {
      async createImmutableSecret(manifest) {
        trace.push("create-secret");
        assert.deepEqual(Object.keys(manifest.stringData), ["DISCOVERY_SUGGESTION_DATABASE_URL"]);
        secretUrl = manifest.stringData.DISCOVERY_SUGGESTION_DATABASE_URL;
        assert.deepEqual(manifest.metadata, { namespace: "chase-sets-platform", name: scope.credentialRevision });
        assert.equal(manifest.immutable, true);
        assert.equal(manifest.type, "Opaque");
        if (loseSecret) throw new Error(secretUrl);
        return {
          ...manifest.metadata,
          immutable: true,
          matchesRequest: true,
          uid: "uid",
          resourceVersion: "1",
          ...changedAck,
        };
      },
      async connectReader(url) {
        const local = new URL(url);
        assert.ok(local.searchParams.get("sslrootcert") === runnerCaPath);
        if (local.pathname !== `/${target.database}`) {
          trace.push(`open-sibling:${local.pathname.slice(1)}`);
          siblingUrls.push(local);
          if (loseSibling) throw new Error(url);
          return { name: local.pathname.slice(1) };
        }
        trace.push("open-reader");
        if (loseReader) throw new Error(url);
        local.searchParams.set("sslrootcert", podCaPath);
        assert.ok(local.toString() === secretUrl);
        return reader;
      },
    },
  );
  return {
    ports,
    client,
    reader,
    trace,
    siblingUrls,
    secretUrl: () => new URL(secretUrl),
    create: () => ports.createReaderRole(client, discoveryStagingReaderRole, scope.credentialRevision),
    login: () => ports.openReader(scope),
  };
}

test("seals the dedicated TLS URL before CREATE ROLE and verifies with the same password", async () => {
  const f = fixture();
  assert.equal(f.ports.secretReceipt(), undefined);
  await assert.rejects(f.login(), { message: "discovery-reader-credential-login-refused" });
  await f.create();
  assert.deepEqual(f.ports.secretReceipt(), { name: scope.credentialRevision, uid: "uid", resourceVersion: "1" });
  const url = f.secretUrl();
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, target.host);
  assert.equal(url.port, String(target.port));
  assert.equal(url.pathname, `/${target.database}`);
  assert.equal(url.username, discoveryStagingReaderRole);
  assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(url.password));
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    sslmode: "verify-full",
    sslrootcert: podCaPath,
    uselibpqcompat: "true",
  });
  const opened = await f.login();
  await opened.client.query("SELECT 1");
  assert.deepEqual(f.trace.at(-1), "reader-query:SELECT 1");
  assert.deepEqual(opened, {
    client: { query: opened.client.query, end: opened.client.end },
    target: {
      environment: "staging",
      stateKey: "landing/staging.tfstate",
      clusterId: scope.approvedClusterId,
      database: target.database,
      connectionMode: "direct",
      transport: "verified-managed",
      scopeRevision: scope.scopeRevision,
      credentialRevision: scope.credentialRevision,
    },
  });
  await assert.rejects(f.login(), { message: "discovery-reader-credential-login-refused" });
  await assert.rejects(f.create(), { message: "discovery-reader-credential-create-refused" });
  assert.deepEqual(f.trace, ["create-secret", "create-role", "open-reader", "reader-query:SELECT 1"]);
});

test("opens sibling sessions with the same login only while the Discovery reader session is open", async () => {
  const f = fixture();
  await assert.rejects(f.ports.openReaderSibling(scope, "postgres"), {
    message: "discovery-reader-credential-sibling-refused",
  });
  await f.create();
  await assert.rejects(f.ports.openReaderSibling(scope, "postgres"), {
    message: "discovery-reader-credential-sibling-refused",
  });
  const opened = await f.login();
  const sibling = await f.ports.openReaderSibling(scope, "postgres");
  assert.deepEqual(sibling, {
    client: { name: "postgres" },
    target: { ...opened.target, database: "postgres" },
  });
  assert.ok(Object.isFrozen(sibling.target));
  const [url] = f.siblingUrls;
  const secret = f.secretUrl();
  assert.equal(url.username, discoveryStagingReaderRole);
  assert.equal(url.password, secret.password);
  assert.equal(url.host, secret.host);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    sslmode: "verify-full",
    sslrootcert: runnerCaPath,
    uselibpqcompat: "true",
  });
  for (const [observed, name] of [
    [scope, "chase_sets_staging_discovery"],
    [scope, "Postgres"],
    [scope, "postgres?sslmode=disable"],
    [scope, "a".repeat(64)],
    [scope, undefined],
    [{ ...scope, credentialRevision: "other-revision" }, "template1"],
    [{ ...scope, scopeRevision: "b".repeat(64) }, "template1"],
  ]) {
    await assert.rejects(f.ports.openReaderSibling(observed, name), {
      message: "discovery-reader-credential-sibling-refused",
    });
  }
  await opened.client.end();
  await assert.rejects(f.ports.openReaderSibling(scope, "template1"), {
    message: "discovery-reader-credential-sibling-refused",
  });
  assert.deepEqual(f.trace, ["create-secret", "create-role", "open-reader", "open-sibling:postgres", "close-reader"]);
});

test("a failed sibling connection reports a fixed reason without connector text", async () => {
  const f = fixture({ loseSibling: true });
  await f.create();
  await f.login();
  await assert.rejects(f.ports.openReaderSibling(scope, "template1"), {
    message: "discovery-reader-credential-sibling-unconfirmed",
  });
});

test.each([
  { environment: "production" },
  { stateKey: "landing/production.tfstate" },
  { clusterId: "00000000-0000-0000-0000-000000000002" },
  { scopeRevision: "b".repeat(64) },
  { connectionMode: "pooled" },
  { host: "127.0.0.1" },
  { host: "host.db.ondigitalocean.com@example.invalid" },
  { port: 0 },
])("refuses mismatched staging authority before any I/O: %j", (change) => {
  assert.throws(() => fixture({ target: { ...target, ...change } }), {
    message: "discovery-reader-credential-binding-refused",
  });
});

test.each([
  { loseSecret: true },
  { changedAck: { immutable: false } },
  { changedAck: { matchesRequest: false } },
  { changedAck: { name: "another-revision" } },
  { changedAck: { namespace: "other-namespace" } },
  { changedAck: { uid: "" } },
  { changedAck: { resourceVersion: "" } },
])("never reaches role SQL or retries after an unconfirmed Secret: %j", async (options) => {
  const f = fixture(options);
  await assert.rejects(f.create(), { message: "discovery-reader-credential-create-unconfirmed" });
  assert.equal(f.ports.secretReceipt(), undefined);
  await assert.rejects(f.create(), { message: "discovery-reader-credential-create-refused" });
  await assert.rejects(f.login(), { message: "discovery-reader-credential-login-refused" });
  assert.deepEqual(f.trace, ["create-secret"]);
});

test.each([{ loseRole: true }, { roleCommand: "SELECT" }])(
  "does not surface role SQL or expose the verifier login on a lost role receipt: %j",
  async (options) => {
    const f = fixture(options);
    await assert.rejects(f.create(), { message: "discovery-reader-credential-create-unconfirmed" });
    assert.deepEqual(f.ports.secretReceipt(), { name: scope.credentialRevision, uid: "uid", resourceVersion: "1" });
    await assert.rejects(f.login(), { message: "discovery-reader-credential-login-refused" });
    assert.deepEqual(f.trace, ["create-secret", "create-role"]);
  },
);

test("confuses neither role nor credential revision and never emits connector error text", async () => {
  const f = fixture({ loseReader: true });
  await assert.rejects(f.ports.createReaderRole(f.client, "other-role", scope.credentialRevision), {
    message: "discovery-reader-credential-create-refused",
  });
  await assert.rejects(f.ports.createReaderRole(f.client, discoveryStagingReaderRole, "other-revision"), {
    message: "discovery-reader-credential-create-refused",
  });
  await f.create();
  await assert.rejects(f.ports.openReader({ ...scope, credentialRevision: "other-revision" }), {
    message: "discovery-reader-credential-login-refused",
  });
  await assert.rejects(f.login(), { message: "discovery-reader-credential-login-unconfirmed" });
  await assert.rejects(f.login(), { message: "discovery-reader-credential-login-refused" });
  assert.deepEqual(f.trace, ["create-secret", "create-role", "open-reader"]);
});

test("the SCRAM verifier is the one PostgreSQL computes, by the RFC 7677 example", () => {
  const salt = "W22ZaJ0SNY7soEsUEjb6gQ==";
  assert.equal(
    scramSha256Verifier("pencil", Buffer.from(salt, "base64")),
    `SCRAM-SHA-256$4096:${salt}$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=`,
  );
});

test("the SCRAM verifier depends on password and salt and never contains the password", () => {
  const salt = Buffer.alloc(16, 7);
  const verifier = scramSha256Verifier("synthetic-password", salt);
  assert.match(verifier, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/u);
  assert.ok(!verifier.includes("synthetic-password"));
  assert.equal(scramSha256Verifier("synthetic-password", salt), verifier);
  assert.notEqual(scramSha256Verifier("synthetic-password"), verifier);
});
