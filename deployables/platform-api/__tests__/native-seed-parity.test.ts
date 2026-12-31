import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootstrapPlatformAdminPassword } from "@chase-sets/auth/server";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformAdminIdentity, type IdentityServices } from "@chase-sets/identity/server";
import { apiContextRegistry } from "../src/context-registry";
import { parityConfig } from "./native-parity/config";
import { createDatabases, sides, type Databases, type Side } from "./native-parity/databases";
import { composeTypeScriptApi } from "./native-parity/hosts";
import { administration, authorityOf, authoritySetting } from "./native-parity/identity-authority";

const config = parityConfig();
type AuthServices = Parameters<typeof bootstrapPlatformAdminPassword>[0];
type Settings = Readonly<Record<string, string>>;

const [first, second] = [0, 1].map(() => randomBytes(18).toString("base64url")) as [string, string];
/** Too easy to guess for a new one. */
const weak = "password";
const email = "Operator@Example.test";
const named = { displayName: "Platform  Grace Operator", accountName: "Parity Platform" };
const [membership, user] = ["identity.membership-mbr_platform_admin", "identity.user-usr_platform_admin"];

/** The contexts whose policies are there from the first bootstrap on, and how many each has. */
const policies = { "commercial-terms": 2, settlement: 3, "public-presence": 1 } as const;
type PolicyContext = keyof typeof policies;
const policyContexts = Object.keys(policies) as PolicyContext[];

const appending = [
  "SELECT, INSERT ON event_store_events",
  "SELECT, INSERT, UPDATE ON event_store_streams",
  "USAGE ON SEQUENCE event_store_events_global_position_seq",
];
/** What it takes to close, at its source and where it was given, a grant that rests on a role. */
const closing = [
  "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
  "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
];
const grants = {
  identity: [...appending, ...closing],
  auth: [
    `SELECT (credential_id, user_id, secret_hash, set_aside_at, updated_at), INSERT,
      UPDATE (user_id, secret_hash, updated_at) ON identity_password_credentials`,
  ],
  marketplace: closing,
  ...Object.fromEntries(
    policyContexts.map((context) => [
      context,
      [...appending, "SELECT ON platform_policy_documents, platform_policy_document_history"],
    ]),
  ),
};

describe.skipIf(!config)("what every bootstrap makes sure of, done by both", { timeout: 300_000 }, () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  const said: string[] = [];
  let databases: Databases;
  let api: Readonly<Record<Side, ReturnType<typeof composeTypeScriptApi>>>;
  let addresses: Settings;

  beforeAll(async () => {
    if (!config) return;
    databases = await createDatabases(
      config,
      ["identity", "auth", "marketplace", ...policyContexts],
      grants,
      async () => {},
    );
    cleanups.push(databases.close);
    const directory = await mkdtemp(join(tmpdir(), "native-seed-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const certificates = await createCertificates(directory);
    const ca = join(directory, "native-seed-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    cleanups.push(() => proxy.close());
    addresses = { ...databases.nativeUrls(proxy.port, ca), CHASE_SETS_DEV_POSTGRES_CA: ca };
    api = {
      typescript: composeTypeScriptApi(databases.urls.typescript),
      native: composeTypeScriptApi(databases.urls.native),
    };
    for (const side of sides) cleanups.push(api[side].close);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  const identityOf = (side: Side) => api[side].runtime.services.identity as IdentityServices;
  const authOf = (side: Side) => api[side].runtime.services.auth as AuthServices;

  /** As the TypeScript bootstrap does, on either side's databases. Whether it went well. */
  async function typescript(side: Side, password = first): Promise<boolean> {
    try {
      const { userId, credentialId } = await bootstrapPlatformAdminIdentity(identityOf(side), { email, ...named });
      await bootstrapPlatformAdminPassword(authOf(side), { userId, credentialId, password });
      return true;
    } catch {
      return false;
    }
  }

  /** The command, on the native side's databases. */
  async function command(settings: Settings): Promise<Readonly<{ isFine: boolean; output: string }>> {
    const child = spawn(config?.binary ?? "", ["seed"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, DEPLOYMENT_ENVIRONMENT: "test", ...addresses, ...settings },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    said.push(output);
    return { isFine: code === 0, output };
  }
  const administrator = (password = first): Settings => ({
    PLATFORM_ADMIN_EMAIL: email,
    PLATFORM_ADMIN_PASSWORD: password,
    PLATFORM_ADMIN_DISPLAY_NAME: named.displayName,
    PLATFORM_ADMIN_ACCOUNT_NAME: named.accountName,
  });
  const native = (password = first) => command(administrator(password));

  /** All that a side has stored, without the ids and times that are its own. */
  async function stored(side: Side) {
    const events = await databases.on(side, "identity").query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(e) - ARRAY['global_position', 'event_id', 'occurred_at', 'recorded_at'] AS row
        FROM event_store_events e ORDER BY stream_id, stream_version`,
    );
    const heads = async (context: "identity" | "marketplace") =>
      (
        await databases
          .on(side, context)
          .query("SELECT role, key, sequence::int FROM event_configuration_journal_heads ORDER BY role, key")
      ).rows;
    const passwords = await databases
      .on(side, "auth")
      .query("SELECT credential_id, user_id, set_aside_at FROM identity_password_credentials");
    return {
      events: events.rows.map(({ row }) => JSON.stringify(row).replace(/("verifiedAt": ?)"[^"]+"/u, '$1"then"')),
      closed: [await heads("identity"), await heads("marketplace")],
      passwords: passwords.rows,
    };
  }
  const history = async (side: Side) => {
    const { rows } = await databases
      .on(side, "identity")
      .query<{ event_id: string }>("SELECT event_id FROM event_store_events ORDER BY global_position");
    return rows.map(({ event_id }) => event_id);
  };
  async function hash(side: Side): Promise<string | null> {
    const { rows } = await databases
      .on(side, "auth")
      .query<{ secret_hash: string }>("SELECT secret_hash FROM identity_password_credentials");
    return rows[0]?.secret_hash ?? null;
  }
  /** Both have stored the same, and TypeScript takes the password that either has stored. */
  async function same(password = first) {
    expect(await stored("native")).toEqual(await stored("typescript"));
    for (const side of sides) {
      const { valid } = await authOf(side).auth.verifyPassword(password, await hash(side));
      expect([side, valid]).toEqual([side, true]);
    }
  }
  /** As if nobody had ever been made. */
  async function forget(side: Side) {
    await databases.on(side, "identity").query("TRUNCATE event_store_streams CASCADE");
    await databases.on(side, "auth").query("TRUNCATE identity_password_credentials CASCADE");
  }
  const change = (side: Side, command: Record<string, unknown>) =>
    identityOf(side).memberships.commandHandler({
      streamId: membership,
      command: { ...command, assignmentAuthority: { type: "platform-bootstrap" } } as never,
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
      } as never,
    });

  /** The policies, as the TypeScript bootstrap makes sure of them on either side's databases. */
  async function typescriptPolicies(side: Side) {
    for (const context of policyContexts) {
      const { module } = apiContextRegistry.find(({ contextName }) => contextName === context) ?? {};
      const seed = (module?.reconcileBootstrapState ?? module?.seed) as (
        pool: unknown,
        services: unknown,
        options: unknown,
      ) => Promise<unknown>;
      await seed(databases.on(side, context), api[side].runtime.services[context], {
        enabledDataProfiles: ["critical-bootstrap"],
      });
    }
  }
  /** The policies' events and streams, without the ids and times that are a run's own. */
  async function policiesOf(side: Side) {
    const all = policyContexts.map(async (context) => {
      const pool = databases.on(side, context);
      const events = await pool.query(
        `SELECT to_jsonb(e) - ARRAY['global_position', 'event_id', 'occurred_at', 'recorded_at'] AS row
          FROM event_store_events e ORDER BY stream_id, stream_version`,
      );
      const streams = await pool.query("SELECT stream_id, current_version FROM event_store_streams ORDER BY stream_id");
      return [context, events.rows, streams.rows] as const;
    });
    return await Promise.all(all);
  }
  async function forgetPolicies(side: Side) {
    for (const context of policyContexts) {
      await databases.on(side, context).query("TRUNCATE event_store_streams CASCADE");
      await databases.on(side, context).query("TRUNCATE platform_policy_documents");
    }
  }
  const counts = (all: Awaited<ReturnType<typeof policiesOf>>) =>
    Object.fromEntries(all.map(([context, events]) => [context, events.length]));
  const told = ([terms, payouts, waves]: readonly [number, number, number]) => [
    `${terms} first policies of Commercial Terms made`,
    `${payouts} first policies of Settlement made`,
    `${waves} first policies of Public Presence made`,
  ];
  async function runs(made: readonly [number, number, number]) {
    const { isFine, output } = await command({});
    expect(output.split("\n").filter((line) => line.includes("first policies"))).toEqual(
      told(made).map((line) => `[seed] ${line}`),
    );
    expect(isFine).toBe(true);
  }

  it("makes the first policies once, whether or not the tables show them", async () => {
    await typescriptPolicies("typescript");
    await runs([2, 3, 1]);
    const made = await policiesOf("native");
    expect(counts(made)).toEqual(policies);
    expect(made).toEqual(await policiesOf("typescript"));

    // No projection has run, so the tables are still empty.
    await runs([0, 0, 0]);
    await typescriptPolicies("native");
    expect(await policiesOf("native")).toEqual(made);
  });

  it("leaves a policy alone that has a document in force, and makes the others", async () => {
    const insert = `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status,
        value, effective_from, created_at, updated_at)
      VALUES ('someone-elses', $1, $2, 'any', $3, '{}', '2026-01-01T00:00:00Z', now(), now())`;
    const fee = "commercial-terms.marketplace-sales-fee-schedule";
    for (const status of ["active", "retired"])
      for (const side of sides) {
        await forgetPolicies(side);
        await databases.on(side, "commercial-terms").query(insert, [fee, "commercial-terms", status]);
        if (side === "typescript") await typescriptPolicies(side);
        else await runs([status === "active" ? 1 : 2, 3, 1]);
      }
    expect(await policiesOf("native")).toEqual(await policiesOf("typescript"));
    expect(counts(await policiesOf("native"))).toEqual(policies);
  });

  it("makes them once when several begin at the same time", async () => {
    for (const side of sides) await forgetPolicies(side);
    await typescriptPolicies("typescript");
    const all = await Promise.all([command({}), typescriptPolicies("native"), command({})]);
    expect([all[0].isFine, all[2].isFine]).toEqual([true, true]);
    expect(await policiesOf("native")).toEqual(await policiesOf("typescript"));
  });

  it("is made once, with the same events and a password both can check", async () => {
    expect(await typescript("typescript")).toBe(true);
    const made = await native();
    expect(made.isFine).toBe(true);
    expect(made.output).toContain("(account made, user made, membership made)");
    await same();
    expect((await stored("native")).events).toHaveLength(5);

    const before = await history("native");
    const again = await native();
    expect(again).toMatchObject({ isFine: true });
    expect(again.output).toContain("the administrator was there");
    expect(await typescript("native")).toBe(true);
    expect(await history("native")).toEqual(before);
    await same();
  });

  it("goes on with what TypeScript has made, all of it or a part", async () => {
    for (const [gone, told] of [
      [[], "the administrator was there"],
      [[membership], "(membership made)"],
      [[user, membership], "(user made, membership made)"],
    ] as const) {
      for (const side of sides) {
        await forget(side);
        expect(await typescript(side)).toBe(true);
        await databases.on(side, "identity").query("DELETE FROM event_store_streams WHERE stream_id = ANY($1)", [gone]);
      }
      const before = await history("native");
      expect(await typescript("typescript")).toBe(true);
      const finished = await native();
      expect(finished).toMatchObject({ isFine: true });
      expect(finished.output).toContain(told);
      expect((await history("native")).slice(0, before.length)).toEqual(before);
      await same();
    }
  });

  it("gets the settings' password with each release, and no weak one that is new", async () => {
    expect(await typescript("typescript", second)).toBe(true);
    expect(await native(second)).toMatchObject({ isFine: true });
    await same(second);

    const before = await hash("native");
    expect(await typescript("typescript", weak)).toBe(false);
    const refused = await native(weak);
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain("too short or too easy to guess");
    expect(await hash("native")).toBe(before);
    await same(second);

    // Chosen before weak ones were refused: it stays, and is hashed anew.
    for (const side of sides) {
      const old = await authOf(side).auth.hashPassword(weak);
      await databases.on(side, "auth").query("UPDATE identity_password_credentials SET secret_hash = $1", [old]);
    }
    expect(await typescript("typescript", weak)).toBe(true);
    expect(await native(weak)).toMatchObject({ isFine: true });
    await same(weak);
  });

  it("gets the role back, unless the membership has ended", async () => {
    for (const side of sides) await change(side, { type: "ChangeMembershipRole", roleKey: "viewer" });
    expect(await typescript("typescript")).toBe(true);
    const repaired = await native();
    expect(repaired).toMatchObject({ isFine: true });
    expect(repaired.output).toContain("(role given back)");
    await same();

    for (const side of sides) await change(side, { type: "RevokeMembership" });
    expect(await typescript("typescript")).toBe(true);
    expect(await native()).toMatchObject({ isFine: true });
    await same();

    for (const side of sides) {
      await change(side, { type: "ReinstateMembership" });
      await change(side, { type: "ChangeMembershipRole", roleKey: "viewer" });
      await change(side, { type: "RevokeMembership" });
    }
    const before = await history("native");
    expect(await typescript("typescript")).toBe(false);
    const refused = await native();
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain("Only active memberships can change roles.");
    expect(await history("native")).toEqual(before);
    await same();
  });

  it("records who may give capabilities once for each revision", async () => {
    /** As the start of the TypeScript API does. */
    const started = async (side: Side, settings: Settings) => {
      for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
      const { runtime, close } = composeTypeScriptApi(databases.urls[side]);
      try {
        await (runtime.services.identity as IdentityServices).accountCapabilities.initializeAdministrationAuthority();
        return true;
      } catch {
        return false;
      } finally {
        await close();
        vi.unstubAllEnvs();
      }
    };
    const of = (revision: number, change = {}) => ({
      ...administration,
      [authoritySetting]: authorityOf(revision, change),
    });
    const other = { adminUserIds: ["usr_01H00000000000000000000009"] };
    for (const [settings, isFine, told] of [
      [of(1), true, "recorded who may give capabilities"],
      [of(1), true, "was recorded already"],
      [of(1, other), false, "another authority was recorded with this revision"],
      [of(3), true, "recorded who may give capabilities"],
      [of(2), true, "a later release said"],
    ] as const) {
      expect(await started("typescript", settings)).toBe(isFine);
      const recorded = await command(settings);
      expect(recorded).toMatchObject({ isFine });
      expect(recorded.output).toContain(told);
      await same();
      const before = await history("native");
      expect(await started("native", settings)).toBe(isFine);
      expect(await history("native")).toEqual(before);
    }
    expect(await started("native", of(4))).toBe(true);
    expect((await command(of(4))).output).toContain("was recorded already");
  });

  it("tells no setting", () => {
    expect(said.length).toBeGreaterThan(10);
    const secrets = [first, second, email, email.toLowerCase(), "postgresql:", ...Object.values(administration)];
    for (const output of said) expect(secrets.filter((secret) => output.includes(secret))).toHaveLength(0);
  });
});
