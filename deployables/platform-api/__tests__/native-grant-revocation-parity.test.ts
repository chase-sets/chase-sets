import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createAgentGrantRevocations,
  createLinkedPlatformAuthorizationStore,
  type RevocationActivationProof,
} from "@chase-sets/identity/server";
import { apiContextRegistry } from "../src/context-registry";
import { exportSchema } from "../src/schema-export";
import { parityConfig } from "./native-parity/config";
import { createDatabases, type Databases } from "./native-parity/databases";

const config = parityConfig();
const name = "activate-agent-grant-revocation";
const api = fileURLToPath(new URL("..", import.meta.url));
const release = "identity.agent-grant-revocation-release-v1";
const work = "identity_agent_grant_revocation_work";
const grants = { identity: [`SELECT ON event_store_events, event_store_streams, ${work}`] };
const image = `sha256:${"b".repeat(64)}`;
const by = (user: string, account: string) =>
  ({ tenantId: "tnt_identity", audit: { performedByUserId: user, forAccountId: account } }) as EventStoreContext;

type Settings = Readonly<Record<string, string>>;
type Told = Readonly<{ code: number | null; output: string; complaint: readonly string[] }>;
type Status = Readonly<{
  state: string;
  proof: RevocationActivationProof | null;
  activation: Readonly<Record<string, unknown>> | null;
  nonterminal: Readonly<{ count: number; oldestAgeMs: number | null; oldestSource: string | null }>;
}>;

function proof(): RevocationActivationProof {
  const replica = (role: "platform-api" | "platform-worker") => ({
    id: `parity-${role}`,
    uid: `uid-${role}`,
    role,
    commit: "a".repeat(40),
    digest: image,
    supportVersion: 1,
  });
  const replicas = [replica("platform-worker"), replica("platform-api")];
  return {
    environment: "staging",
    namespace: "parity",
    releaseCommit: "a".repeat(40),
    imageDigest: image,
    evidenceId: "parity-run",
    fenceId: "parity-fence",
    capturedAt: new Date().toISOString(),
    expectedReplicas: replicas.map(({ id }) => id),
    replicas,
  };
}

describe.skipIf(!config)("what a release asks of agents' revocations, told by both", { timeout: 300_000 }, () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let databases: Databases;
  let identity: PgTransactionalPool;
  let login: string;
  /** The same database with the same login: one goes through TLS, which the other does not ask of this cluster. */
  let addresses: Readonly<Record<"typescript" | "native", Settings>>;

  beforeAll(async () => {
    if (!config) return;
    databases = await createDatabases(config, ["identity"], grants, async () => {});
    cleanups.push(databases.close);
    identity = databases.on("native", "identity");
    const directory = await mkdtemp(join(tmpdir(), "native-revocation-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const certificates = await createCertificates(directory);
    const ca = join(directory, "native-revocation-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    cleanups.push(() => proxy.close());
    const url = databases.nativeUrls(proxy.port, ca).DATABASE_URL_IDENTITY ?? "";
    const plain = new URL(url);
    plain.hostname = "127.0.0.1";
    plain.port = config.url.port;
    plain.search = "";
    login = plain.username;
    addresses = {
      typescript: { DATABASE_URL_IDENTITY: plain.href },
      native: { DATABASE_URL_IDENTITY: url, CHASE_SETS_DEV_POSTGRES_CA: ca },
    };
  });
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  async function told(command: string, before: readonly string[], asked: readonly string[], env: Settings) {
    const child = spawn(command, [...before, ...asked], {
      cwd: api,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        DEPLOYMENT_ENVIRONMENT: "test",
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        ...env,
      },
    });
    const text = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"] as const)
      child[stream].on("data", (chunk: Buffer) => {
        text[stream] += chunk.toString();
      });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const complaint = text.stderr.split("\n").filter(Boolean);
    return { code, output: text.stdout, complaint } satisfies Told;
  }
  /** What `change` makes of both addresses, or none at all. */
  async function both(asked: readonly string[], change: (url: URL) => URL | null = (url) => url) {
    const env = (side: "typescript" | "native") => {
      const { DATABASE_URL_IDENTITY: url = "", ...rest } = addresses[side];
      const changed = change(new URL(url));
      return { ...rest, ...(changed ? { DATABASE_URL_IDENTITY: changed.href } : {}) };
    };
    const [typescript, native] = await Promise.all([
      told(process.execPath, ["--import", "tsx", `scripts/${name}.mts`], asked, env("typescript")),
      told(config?.binary ?? "", [name], asked, env("native")),
    ]);
    return { typescript, native };
  }

  /** The same is told, but for the moment it was asked, and nothing is stored by it. */
  async function status(): Promise<Status> {
    const before = await stored();
    const { typescript, native } = await both(["--status"]);
    expect([typescript.code, native.code, native.complaint]).toEqual([0, 0, []]);
    const [theirs, ours] = [typescript.output, native.output].map((text) => JSON.parse(text) as Status) as [
      Status,
      Status,
    ];
    const age = /"oldestAgeMs":-?\d+/u;
    expect(native.output.replace(age, "")).toBe(typescript.output.replace(age, ""));
    const [theirAge, ourAge] = [theirs.nonterminal.oldestAgeMs, ours.nonterminal.oldestAgeMs];
    if (theirAge === null || ourAge === null) expect(ourAge).toBe(theirAge);
    else expect(Math.abs(theirAge - ourAge)).toBeLessThan(60_000);
    expect(await stored()).toEqual(before);
    return ours;
  }
  /** The code, and that both say the same of it. */
  async function refused(...asked: Parameters<typeof both>) {
    const { typescript, native } = await both(...asked);
    expect([typescript.code, native.code]).toEqual([1, 1]);
    expect([typescript.output, native.output]).toEqual(["", ""]);
    expect(native.complaint).toEqual(typescript.complaint);
    return native.complaint[0];
  }
  async function stored() {
    const events = await identity.query("SELECT event_id FROM event_store_events ORDER BY global_position");
    const rows = await identity.query(`SELECT to_jsonb(w) AS row FROM ${work} w ORDER BY position`);
    return [events.rows, rows.rows];
  }
  const store = () => createPostgresEventStore({ pool: identity });
  const owner = () => createAgentGrantRevocations(identity, store());

  async function grant(grantId: string) {
    await createLinkedPlatformAuthorizationStore(identity).grant({
      authorizationId: grantId,
      accountId: "acc_parity",
      userId: "usr_parity",
      clientId: "client_parity",
      platformProfileUrl: "https://agent.example.test",
      scopes: ["dev.ucp.shopping.order:read"],
      accessTokenHash: `hash-${grantId}`,
      accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      grantedAt: "2026-10-12T00:00:00.000Z",
    });
  }

  it("is the same support", async () => {
    for (const asked of [["--support"], ["--support", "more"]]) {
      const { typescript, native } = await both(asked, () => null);
      expect(native).toEqual({ code: 0, output: '{"supportVersion":1}\n', complaint: [] });
      expect(typescript.output).toBe(native.output);
    }
  });

  it("reports the same of sign-ins that end together, and nothing when it is asked wrongly", async () => {
    const script = "report-session-generation-capability";
    const directory = await mkdtemp(join(tmpdir(), "native-capability-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "schema.json");
    await writeFile(file, exportSchema({ contexts: apiContextRegistry }));
    const pod = { CHASE_SETS_IMPLEMENTATION_SHA: "a".repeat(40), CHASE_SETS_DEPLOYMENT_INSTANCE: "parity-1" };
    const empty = { CHASE_SETS_IMPLEMENTATION_SHA: "", CHASE_SETS_DEPLOYMENT_INSTANCE: "" };
    for (const env of [pod, empty, {}]) {
      const typescript = await told(process.execPath, ["--import", "tsx", `scripts/${script}.mts`], [], env);
      const native = await told(config?.binary ?? "", [script, file], [], env);
      expect(native).toEqual(typescript);
      expect([native.code, native.complaint]).toEqual([0, []]);
      expect(native.output).toContain('"20261102_auth_session_generation"');
    }
    const native = await told(config?.binary ?? "", [script], [], pod);
    expect(native).toEqual({ code: 1, output: "", complaint: ["revocation_activation_arguments_invalid"] });
  });

  it("is dormant until somebody turns it on", async () => {
    const dormant = { state: "dormant", proof: null, activation: null };
    expect(await status()).toEqual({
      ...dormant,
      nonterminal: { count: 0, oldestAgeMs: null, oldestSource: null },
    });
    await identity.query(`INSERT INTO ${work} (account_id, grant_id) VALUES ('acc_parity', 'grant_none')`);
    expect(await status()).toEqual({
      ...dormant,
      nonterminal: { count: 1, oldestAgeMs: null, oldestSource: "unknown" },
    });
  });

  it("is turned on with its proof, and the oldest revocation has an age", async () => {
    for (const id of ["grant_one", "grant_two"]) await grant(id);
    const given = proof();
    await owner().activate(given, by("usr_identity_deployment", "acc_identity_deployment"), {
      revalidate: async () => ({ ...given, capturedAt: new Date().toISOString() }),
    });
    const first = await status();
    expect(first).toMatchObject({
      state: "activated",
      proof: given,
      activation: { streamVersion: 1 },
      nonterminal: { count: 1, oldestSource: "activation" },
    });
    expect(first.nonterminal.oldestAgeMs).toBeGreaterThan(0);

    for (const [grantId, attemptId] of [
      ["grant_one", "eea0342d-079b-460e-9dfe-06c42a0a8a70"],
      ["grant_two", "eea0342d-079b-460e-9dfe-06c42a0a8a71"],
    ] as const) {
      const context = by("usr_parity", "acc_parity");
      await owner().admit(
        {
          attemptId,
          tenantId: context.tenantId,
          accountId: "acc_parity",
          grantId,
          userId: "usr_parity",
          sessionId: "sess_parity",
          provenance: "session",
          reason: "account_consent_revoked",
          intent: "revoke",
          contractVersion: 1,
        },
        context,
      );
    }
    expect((await status()).nonterminal).toMatchObject({ count: 3, oldestSource: "activation" });
    await identity.query(`UPDATE ${work} SET completed = true WHERE grant_id = 'grant_none'`);
    await identity.query(
      "UPDATE event_store_events SET recorded_at = recorded_at - interval '1 hour' WHERE stream_id = $1",
      [revocation("grant_one")],
    );
    const second = await status();
    expect(second.nonterminal).toMatchObject({ count: 2, oldestSource: "admission" });
    expect(second.nonterminal.oldestAgeMs).toBeGreaterThan(3_600_000);

    await identity.query("UPDATE event_store_events SET event_type = event_type || '-not' WHERE stream_id = $1", [
      revocation("grant_one"),
    ]);
    expect((await status()).nonterminal).toEqual({ count: 2, oldestAgeMs: null, oldestSource: "unknown" });
    await identity.query(`UPDATE ${work} SET completed = true`);
    expect((await status()).nonterminal).toEqual({ count: 0, oldestAgeMs: null, oldestSource: null });
  });
  const revocation = (grantId: string) =>
    `identity.agent-grant-revocation-${createHash("sha256")
      .update(JSON.stringify(["acc_parity", grantId]))
      .digest("hex")}`;

  it("is refused where it was turned on without a proof that holds", async () => {
    const set = (payload: string) =>
      identity.query(`UPDATE event_store_events SET payload = ${payload} WHERE stream_id = $1`, [release]);
    const { rows } = await identity.query<{ payload: unknown }>(
      "SELECT payload FROM event_store_events WHERE stream_id = $1",
      [release],
    );
    for (const damage of [
      `jsonb_set(payload, '{proofDigest}', '"${"c".repeat(64)}"')`,
      "jsonb_set(payload, '{proof,environment}', '\"preview\"')",
      "jsonb_set(payload, '{reconciledDormantRequests}', '-1')",
      "payload || '{\"more\": 1}'",
    ]) {
      await set(damage);
      expect(await refused(["--status"])).toBe("revocation_support_floor");
      await set(`'${JSON.stringify(rows[0]?.payload)}'::jsonb`);
    }
    expect((await status()).state).toBe("activated");
  });

  it("is refused with the same code for the same trouble", async () => {
    const schema = "revocation_status_database_schema_missing";
    await identity.query(`REVOKE SELECT ON ${work} FROM ${login}`);
    expect(await refused(["--status"])).toBe("revocation_status_database_permission_denied");
    await identity.query(`GRANT SELECT ON ${work} TO ${login}`);
    await identity.query(`ALTER TABLE ${work} RENAME TO set_aside`);
    expect(await refused(["--status"])).toBe(schema);
    await identity.query(`ALTER TABLE set_aside RENAME TO ${work}`);
    await identity.query(`ALTER TABLE ${work} RENAME COLUMN position TO place`);
    expect(await refused(["--status"])).toBe(schema);
    await identity.query(`ALTER TABLE ${work} RENAME COLUMN place TO position`);

    const nobody = (url: URL) => Object.assign(url, { port: "9" });
    expect(await refused(["--status"], nobody)).toBe("revocation_status_database_connection_failed");
    expect(await refused(["--status"], () => null)).toBe("revocation_activation_database_missing");
    for (const asked of [["--status", "more"], ["--activate"]])
      expect(await refused(asked)).toBe("revocation_activation_arguments_invalid");
    expect((await status()).state).toBe("activated");
  });

  it("waits for a turning on that is under way, but not for ever", async () => {
    const holder = await identity.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [release]);
      expect(await refused(["--status"])).toBe("revocation_status_database_query_cancelled");
      const asked = both(["--status"]);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await holder.query("COMMIT");
      const { typescript, native } = await asked;
      expect([typescript.code, native.code]).toEqual([0, 0]);
    } finally {
      holder.release();
    }
  });

  it("tells a login that is refused apart, without the class of its code", async () => {
    const { typescript, native } = await both(["--status"], (url) => Object.assign(url, { password: "wrong" }));
    expect([typescript.code, native.code]).toEqual([1, 1]);
    expect(native.complaint[0]).toBe("revocation_status_database_auth_failed");
    expect(typescript.complaint[0]).toBe(native.complaint[0]);
    const [theirs, ours] = [typescript, native].map(({ complaint }) => JSON.parse(complaint[1] ?? "") as object);
    expect(theirs).toMatchObject({ sqlstateClass: "28" });
    expect(ours).toEqual({ ...theirs, sqlstateClass: "unknown" });
  });

  it("turns nothing on natively", async () => {
    const before = await stored();
    const native = await told(config?.binary ?? "", [name], [], addresses.native);
    expect([native.code, native.output]).toEqual([1, ""]);
    expect(native.complaint[0]).toContain("TypeScript");
    expect(native.complaint[1]).toBe("revocation_activation_refused");
    expect(await stored()).toEqual(before);
  });
});
