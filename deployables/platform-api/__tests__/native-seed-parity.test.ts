import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootstrapPlatformAdminPassword } from "@chase-sets/auth/server";
import {
  catalogProviderIntegrationProfileVersions,
  seedCatalogProviderIntegrationProfileVersions,
  seededProductMeasureProfiles,
  seedProductMeasureProfiles,
  seedTcgdexCatalogIntegrationProfile,
} from "@chase-sets/catalog/server";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformAdminIdentity, type IdentityServices } from "@chase-sets/identity/server";
import { apiContextRegistry } from "../src/context-registry";
import { parityConfig } from "./native-parity/config";
import { recordWorkerStartRows } from "../src/worker-start-rows";
import { createDatabases, sides, type Databases, type Side } from "./native-parity/databases";
import { composeTypeScriptApi } from "./native-parity/hosts";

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
  catalog: [
    ...appending,
    "SELECT, INSERT, UPDATE ON catalog_product_measure_profiles",
    "SELECT (blueprint_id, catalog_item_id) ON catalog_items",
    `SELECT, INSERT, UPDATE ON catalog_item_display_identity_recompute_work, catalog_product_content_types,
      catalog_product_content_inclusion_policies`,
    "SELECT, INSERT, UPDATE ON catalog_provider_integration_profile_versions",
    `SELECT (provider_key, profile_key, profile_version), INSERT, DELETE ON catalog_provider_profile_version_sections,
      catalog_provider_profile_version_section_diagnostics`,
  ],
  ...Object.fromEntries(
    policyContexts.map((context) => [
      context,
      [
        ...appending,
        "SELECT ON platform_policy_documents, platform_policy_document_history",
        ...(context === "settlement" ? ["SELECT, INSERT ON settlement_marketplace_label_postage_activation"] : []),
      ],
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
      ["identity", "auth", "marketplace", "catalog", ...policyContexts],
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
      told(made).map((line) => `[native-seed] ${line}`),
    );
    const missing = made.reduce((sum, count) => sum + count, 0);
    if (missing > 0) expect(output).not.toContain("nothing was missing");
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

  it("makes none of a policy whose document is stored under another id, with empty tables", async () => {
    await forgetPolicies("native");
    await typescriptPolicies("native");
    for (const context of policyContexts)
      for (const sql of [
        "INSERT INTO event_store_streams SELECT stream_id || '-earlier', current_version, updated_at FROM event_store_streams",
        "UPDATE event_store_events SET stream_id = stream_id || '-earlier'",
        "DELETE FROM event_store_streams WHERE stream_id NOT LIKE '%-earlier'",
      ])
        await databases.on("native", context).query(sql);
    const before = await policiesOf("native");
    expect(counts(before)).toEqual(policies);
    await runs([0, 0, 0]);
    expect(await policiesOf("native")).toEqual(before);
  });

  it("leaves a policy alone of which anything is stored, and makes the others", async () => {
    const fee = "commercial-terms.marketplace-sales-fee-schedule";
    const terms = databases.on("native", "commercial-terms");
    for (const status of ["active", "inactive"]) {
      await forgetPolicies("native");
      await typescriptPolicies("native");
      await terms.query(
        `DELETE FROM event_store_streams WHERE stream_id IN
          (SELECT stream_id FROM event_store_events WHERE payload->>'policyKey' <> $1)`,
        [fee],
      );
      await terms.query("UPDATE event_store_events SET payload = jsonb_set(payload, '{status}', to_jsonb($1::text))", [
        status,
      ]);
      await runs([1, 0, 0]);
      const { rows } = await terms.query<{ status: string }>(
        "SELECT payload->>'status' AS status FROM event_store_events WHERE payload->>'policyKey' = $1",
        [fee],
      );
      expect(rows).toEqual([{ status }]);
      expect(counts(await policiesOf("native"))).toEqual(policies);
    }
  });

  it("makes them once when several begin at the same time", async () => {
    for (const side of sides) await forgetPolicies(side);
    await typescriptPolicies("typescript");
    const all = await Promise.all([command({}), typescriptPolicies("native"), command({})]);
    expect([all[0].isFine, all[2].isFine]).toEqual([true, true]);
    expect(await policiesOf("native")).toEqual(await policiesOf("typescript"));
  });

  it("fails where a policy was not stored and nobody else stored it", async () => {
    await forgetPolicies("native");
    const terms = databases.on("native", "commercial-terms");
    const { rows } = await terms.query<{ name: string }>("SELECT current_database() AS name");
    const database = '"' + rows[0]?.name + '"';
    const other = await terms.connect();
    try {
      await terms.query("ALTER DATABASE " + database + " SET lock_timeout = '500ms'");
      // The policies can be read, and a document waits until its time is up. The store then tells of a conflict.
      await other.query("BEGIN");
      await other.query("LOCK TABLE event_store_events IN SHARE MODE");
      const { isFine, output } = await command({});
      expect(isFine).toBe(false);
      expect(output).toContain("the first policies of Commercial Terms: commercial-terms.");
      expect(output).toContain("not stored, and by nobody else");
    } finally {
      await other.query("ROLLBACK");
      other.release();
      await terms.query("ALTER DATABASE " + database + " RESET lock_timeout");
    }
    expect(counts(await policiesOf("native"))).toEqual({ ...policies, "commercial-terms": 0 });
    await runs([2, 0, 0]);
  });

  /** What a worker has to find when it starts. */
  const startRows = async (side: Side) => {
    const rows = [
      databases.on(side, "marketplace").query("SELECT * FROM event_configuration_store_identity"),
      databases.on(side, "settlement").query("SELECT * FROM settlement_marketplace_label_postage_activation"),
    ];
    return (await Promise.all(rows)).map(({ rows: found }) => found);
  };
  /** The same without what each side makes for itself: a random incarnation and the moment. */
  const kindsOf = (rows: Awaited<ReturnType<typeof startRows>>) =>
    rows.map((found) =>
      found.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [
            name,
            ["incarnation", "activated_at"].includes(name) ? Boolean(value) : value,
          ]),
        ),
      ),
    );
  const typescriptRows = (side: Side) =>
    recordWorkerStartRows(
      { marketplace: databases.on(side, "marketplace"), settlement: databases.on(side, "settlement") } as never,
      "public",
    );

  it("writes the two rows a worker needs once, and leaves those of the other alone", async () => {
    for (const side of sides) {
      await databases.on(side, "marketplace").query("DELETE FROM event_configuration_store_identity");
      await databases.on(side, "settlement").query("DELETE FROM settlement_marketplace_label_postage_activation");
    }
    expect(await command({ CHASE_SETS_RUNTIME_PROFILE: "landing" })).toMatchObject({ isFine: true });
    expect(await startRows("native")).toEqual([[], []]);

    const begun = Date.now();
    await typescriptRows("typescript");
    expect(await command({})).toMatchObject({ isFine: true });
    const made = await startRows("native");
    expect(kindsOf(made)).toEqual(kindsOf(await startRows("typescript")));
    expect(made.map((rows) => rows.length)).toEqual([1, 1]);
    const [{ activated_at: counts }] = made[1] as [{ activated_at: Date }];
    expect(Math.abs(counts.getTime() - begun)).toBeLessThan(120_000);

    await typescriptRows("native");
    expect(await command({ CHASE_SETS_RUNTIME_PROFILE: "public" })).toMatchObject({ isFine: true });
    expect(await startRows("native")).toEqual(made);

    // One database may hold several contexts, and the first of them names it.
    await databases
      .on("native", "marketplace")
      .query("UPDATE event_configuration_store_identity SET store_id = 'identity'");
    const named = await startRows("native");
    await typescriptRows("native");
    expect(await command({})).toMatchObject({ isFine: true });
    expect(await startRows("native")).toEqual(named);

    // A profile nobody knows is refused before anything is written.
    await databases.on("native", "marketplace").query("DELETE FROM event_configuration_store_identity");
    expect((await command({ CHASE_SETS_RUNTIME_PROFILE: "another" })).isFine).toBe(false);
    expect((await startRows("native"))[0]).toEqual([]);
    expect((await command({})).isFine).toBe(true);
  });

  it("fails where label postage counts from another policy's moment, as TypeScript does", async () => {
    const settlement = databases.on("native", "settlement");
    await settlement.query("UPDATE settlement_marketplace_label_postage_activation SET policy_version = 'another'");
    const before = await startRows("native");
    await expect(typescriptRows("native")).rejects.toThrow("policy version is invalid");
    const refused = await command({});
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain("when label postage counts from:");
    expect(await startRows("native")).toEqual(before);
    await settlement.query("DELETE FROM settlement_marketplace_label_postage_activation");
  });

  /** How the Catalog reads its providers, without the times that are a run's own. */
  const profilesOf = async (side: Side) => {
    const tables = [
      ["catalog_provider_integration_profile_versions", "provider_key, profile_key, profile_version"],
      ["catalog_provider_profile_version_sections", "provider_key, profile_key, profile_version, section_key"],
      [
        "catalog_provider_profile_version_section_diagnostics",
        "provider_key, profile_key, profile_version, section_key, diagnostic_index",
      ],
    ] as const;
    const rows = tables.map(async ([table, order]) => {
      const { rows: found } = await databases
        .on(side, "catalog")
        .query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${order}`);
      return found.map(({ row }) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, /_at$/u.test(name) ? Boolean(value) : value]),
        ),
      );
    });
    return await Promise.all(rows);
  };
  const typescriptProfiles = (side: Side) =>
    seedCatalogProviderIntegrationProfileVersions(databases.on(side, "catalog") as never);
  const profiles = "catalog_provider_integration_profile_versions";
  const sections = "catalog_provider_profile_version_sections";
  async function changeProfiles(sql: string, binds: unknown[] = []) {
    for (const side of sides) await databases.on(side, "catalog").query(sql, binds);
  }
  /** Both bootstraps, each on its own side, and what the native one told of the profiles. */
  async function loadProfiles() {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await typescriptProfiles("typescript");
    const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
    log.mockRestore();
    const { isFine, output } = await command({});
    expect(isFine).toBe(true);
    expect(await profilesOf("native")).toEqual(await profilesOf("typescript"));
    const told = output.split("\n").filter((line) => line.includes("built-in-not-activated"));
    expect(told.map((line) => JSON.parse(line.slice(line.indexOf("{"))) as unknown)).toEqual(lines);
    return { lines, output };
  }

  it("stores the provider profiles of this release over what an earlier one stored", async () => {
    await changeProfiles(`TRUNCATE ${profiles} CASCADE`);
    const all = catalogProviderIntegrationProfileVersions.length;
    expect((await loadProfiles()).output).toContain(`${all} provider profiles of this release stored`);
    expect((await profilesOf("native"))[0]).toHaveLength(all);

    // An earlier release had other words, another version in force and an end of its own.
    await changeProfiles(`TRUNCATE ${sections} CASCADE`);
    await changeProfiles(`UPDATE ${profiles} SET profile_json = jsonb_set(profile_json, '{displayName}', '"Earlier"')`);
    await changeProfiles(
      `UPDATE ${profiles} SET profile_version = '2020.01.01' WHERE active AND provider_key IN ('mtgjson', 'scrydex')`,
    );
    await changeProfiles(`UPDATE ${profiles} SET active = false, lifecycle = 'retired', retired_at = now(),
      activated_at = NULL WHERE provider_key = 'tcgdex'`);
    expect((await loadProfiles()).lines).toEqual([]);
    const ended = (await profilesOf("native"))[0]?.filter((row) => row.profile_version === "2020.01.01");
    expect(ended?.length).toBeGreaterThan(3);
    expect(ended?.every((row) => row.lifecycle === "deprecated" && !row.active)).toBe(true);
    // Only what is stored again says since when it is active, which the next run does for what this one made.
    await loadProfiles();
    const before = await profilesOf("native");
    await loadProfiles();
    expect(await profilesOf("native")).toEqual(before);
  });

  it("leaves an operator's version as it is, and active where it is", async () => {
    const audit = JSON.stringify({ createdAt: "2026-12-01T00:00:00.000Z", createdByUserId: "usr_1" });
    await changeProfiles(`TRUNCATE ${sections} CASCADE`);
    // One that has the name of a version of the release, and one of its own in force for the same profile.
    await changeProfiles(
      `UPDATE ${profiles} SET authoring_audit_json = $1::jsonb, profile_json = jsonb_set(profile_json, '{displayName}',
        '"Theirs"') WHERE provider_key = 'lorcast' AND active`,
      [audit],
    );
    await changeProfiles(
      `UPDATE ${profiles} SET profile_version = '2027.01.01', authoring_audit_json = $1::jsonb
        WHERE provider_key = 'mtgjson' AND active`,
      [audit],
    );
    const { lines } = await loadProfiles();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => (line as { firstLoad: boolean }).firstLoad)).toBe(true);
    const [rows] = await profilesOf("native");
    const active = rows?.filter((row) => row.provider_key === "mtgjson" && row.active);
    expect(active?.map((row) => row.profile_version)).toEqual(lines.map(() => "2027.01.01"));
    const again = (await loadProfiles()).lines as { firstLoad: boolean }[];
    expect(again.map(({ firstLoad }) => firstLoad)).toEqual(lines.map(() => false));
  });

  it("stores no profile where an operator has left nothing in force", async () => {
    await changeProfiles(
      `UPDATE ${profiles} SET active = false, lifecycle = 'deprecated' WHERE provider_key = 'lorcast'`,
    );
    await changeProfiles(`UPDATE ${profiles} SET profile_json = '{}' WHERE provider_key = 'ygoprodeck'`);
    const before = await profilesOf("native");
    await expect(typescriptProfiles("typescript")).rejects.toThrow("requires an active profile row");
    const refused = await command({});
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain("how the Catalog reads its providers: no version of lorcast:");
    expect(await profilesOf("native")).toEqual(before);
    await changeProfiles(`TRUNCATE ${profiles} CASCADE`);
    await loadProfiles();
  });

  /** The sizes the Catalog's products begin with: their events, and the rows made of them. */
  const measuresOf = async (side: Side) => {
    const catalog = databases.on(side, "catalog");
    const events = await catalog.query(
      `SELECT stream_id, stream_version, event_type, payload FROM event_store_events
        WHERE stream_id LIKE 'catalog.product-measure-profile-%' ORDER BY stream_id, stream_version`,
    );
    const rows = await catalog.query<{ row: Record<string, unknown> }>(
      "SELECT to_jsonb(t) - 'updated_at' AS row FROM catalog_product_measure_profiles t ORDER BY profile_id",
    );
    return { events: events.rows, rows: rows.rows.map(({ row }) => row) };
  };
  const typescriptMeasures = (side: Side) =>
    seedProductMeasureProfiles(api[side].runtime.services.catalog as Parameters<typeof seedProductMeasureProfiles>[0]);
  /** Both bootstraps, each on its own side, and how many the native one made. */
  async function makeMeasures(made: number) {
    await typescriptMeasures("typescript");
    const { isFine, output } = await command({});
    expect(isFine).toBe(true);
    expect(output).toContain(`[native-seed] ${made} first product measures made`);
    const all = await measuresOf("native");
    expect(all).toEqual(await measuresOf("typescript"));
    return all;
  }

  it("makes each first product measure once, and its row from its events", async () => {
    for (const side of sides) {
      await databases.on(side, "catalog").query("TRUNCATE event_store_streams CASCADE");
      await databases.on(side, "catalog").query("TRUNCATE catalog_product_measure_profiles");
    }
    const count = seededProductMeasureProfiles().length;
    const made = await makeMeasures(count);
    expect([made.events.length, made.rows.length]).toEqual([count, count]);

    // Another release wrote its own values over the rows, and lost one.
    for (const side of sides) {
      await databases
        .on(side, "catalog")
        .query("UPDATE catalog_product_measure_profiles SET precedence = 7, name = 'Other'");
      await databases
        .on(side, "catalog")
        .query("DELETE FROM catalog_product_measure_profiles WHERE profile_id = 'pmp_seed_magic_raw_single'");
    }
    expect(await makeMeasures(0)).toEqual(made);
    await typescriptMeasures("native");
    expect(await measuresOf("native")).toEqual(made);
  });

  it("makes no product measure whose key another has, and leaves one that was archived", async () => {
    const mine = "catalog.product-measure-profile-pmp_seed_magic_raw_single";
    const theirs = "catalog.product-measure-profile-pmp_theirs";
    for (const side of sides) {
      const catalog = databases.on(side, "catalog");
      // An operator's profile has the key of one the environment never had.
      await catalog.query(
        "INSERT INTO event_store_streams SELECT $2, current_version, updated_at FROM event_store_streams WHERE stream_id = $1",
        [mine, theirs],
      );
      await catalog.query(
        `UPDATE event_store_events SET stream_id = $2,
          payload = jsonb_set(payload, '{profile,profileId}', '"pmp_theirs"') WHERE stream_id = $1`,
        [mine, theirs],
      );
      await catalog.query("DELETE FROM event_store_streams WHERE stream_id = $1", [mine]);
      await catalog.query(
        "UPDATE catalog_product_measure_profiles SET profile_id = 'pmp_theirs' WHERE profile_id = 'pmp_seed_magic_raw_single'",
      );
      const { productMeasureProfiles } = api[side].runtime.services.catalog as {
        productMeasureProfiles: { changeProfile: (change: unknown, context: unknown) => Promise<unknown> };
      };
      await productMeasureProfiles.changeProfile(
        {
          profileId: "pmp_seed_pokemon_raw_single",
          command: { type: "ArchiveProductMeasureProfile" },
          acceptedProfileIds: seededProductMeasureProfiles().map(({ profileId }) => profileId),
        },
        { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId: "acc_1" } },
      );
    }
    const { rows } = await makeMeasures(0);
    expect(rows.find((row) => row.profile_id === "pmp_seed_pokemon_raw_single")?.status).toBe("archived");
    expect(rows.find((row) => row.profile_id === "pmp_seed_magic_raw_single")).toBeUndefined();
  });

  const own =
    "^catalog\\.(dimension|field|reference-type|reference-record|alias|component|blueprint|category|display-template)-";
  const recordsOf = async (side: Side) => {
    const { rows } = await databases.on(side, "catalog").query(
      `SELECT stream_id, stream_version::integer AS version, event_type, payload FROM event_store_events
        WHERE stream_id ~ $1 ORDER BY stream_id COLLATE "C", stream_version`,
      [own],
    );
    return rows;
  };
  async function typescriptRecords(side: Side) {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await seedTcgdexCatalogIntegrationProfile(databases.on(side, "catalog") as never);
    } finally {
      log.mockRestore();
    }
  }
  /** Both bootstraps, each on its own side, and how many records the native one wrote to. */
  async function makeRecords(changed: number) {
    await typescriptRecords("typescript");
    const { isFine, output } = await command({});
    expect(output).toContain(`[native-seed] ${changed} of the Catalog's first records made or changed`);
    expect(isFine).toBe(true);
    const all = await recordsOf("native");
    expect(all).toEqual(await recordsOf("typescript"));
    return all;
  }
  async function changeRecords(sql: string, binds: unknown[] = []) {
    for (const side of sides) await databases.on(side, "catalog").query(sql, binds);
  }
  /** Leaves a stream as it was after so many events. */
  async function cutOff(stream: string, version: number) {
    await changeRecords("DELETE FROM event_store_events WHERE stream_id = $1 AND stream_version > $2", [
      stream,
      version,
    ]);
    await changeRecords("UPDATE event_store_streams SET current_version = $2 WHERE stream_id = $1", [stream, version]);
  }

  it("makes the Catalog's first records once, with the events TypeScript makes them with", async () => {
    await changeRecords("TRUNCATE event_store_streams CASCADE");
    const made = await makeRecords(153);
    expect(made.length).toBeGreaterThan(300);
    expect(await makeRecords(0)).toEqual(made);
    // Each finds what the other has made.
    await typescriptRecords("native");
    expect(await recordsOf("native")).toEqual(made);
  });

  it("goes on with records a bootstrap had begun, and adds what a release says more of one", async () => {
    for (const [stream, version] of [
      ["catalog.dimension-dim_seed_condition", 3],
      ["catalog.field-fld_seed_card_number", 1],
      ["catalog.component-cmp_seed_single_card_product_resolution", 2],
      ["catalog.category-ctg_seed_pokemon_tcg", 1],
    ] as const) {
      await cutOff(stream, version);
    }
    const drafts = await databases.on("native", "catalog").query<{ stream_id: string }>(
      `SELECT stream_id FROM event_store_events WHERE event_type = 'catalog.blueprint.dimensions-set'
        ORDER BY stream_id LIMIT 2`,
    );
    const [draft, eased] = drafts.rows.map(({ stream_id }) => stream_id) as [string, string];
    await cutOff(draft, 2);
    await changeRecords(
      `UPDATE event_store_events SET payload = replace(payload::text, '"required": false', '"required": true')::jsonb
        WHERE stream_id = $1 AND event_type = 'catalog.blueprint.fields-set'`,
      [eased],
    );
    // Before its events said how a want for an option is satisfied, and with a name that is a plain text.
    await changeRecords(
      `UPDATE event_store_events SET payload = jsonb_set(payload - 'optionMatching', '{name}', '"Their Form"')
        WHERE event_type = 'catalog.dimension.created' AND payload->>'optionMatching' = 'or-better'`,
    );
    await changeRecords(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{attributeKeys}', '["their-own", "set-code"]')
        WHERE event_type = 'catalog.reference-type.created'`,
    );
    await changeRecords(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{attributes}',
          (payload->'attributes') - 'abbreviation' || '{"tcgdex-set-id": "sv8.5", "Zeta": [1.50, null], "alpha": "Theirs"}')
        WHERE event_type = 'catalog.reference-record.created' AND payload->>'typeKey' = 'expansion'`,
    );
    // Proposed for another reason, and refused.
    await changeRecords(
      `UPDATE event_store_events SET payload = payload || '{"reviewStatus": "rejected", "evidence": {}}'
        WHERE event_type = 'catalog.alias.proposed' AND payload->>'aliasText' = 'D23'`,
    );
    await typescriptRecords("typescript");
    const { isFine, output } = await command({});
    expect(isFine).toBe(true);
    const after = await recordsOf("native");
    expect(after).toEqual(await recordsOf("typescript"));
    const count = Number(/\[native-seed\] (\d+) of the Catalog's first records/u.exec(output)?.[1]);
    expect(count).toBeGreaterThan(15);
    expect(count).toBeLessThan(153);
    expect(await makeRecords(0)).toEqual(after);
  });

  it("has display templates and content types as this release has them, whatever was there", async () => {
    const rowsOf = async (side: Side) => {
      const tables = [
        "catalog_item_display_identity_recompute_work",
        "catalog_product_content_types",
        "catalog_product_content_inclusion_policies",
      ].map(async (table) => {
        const { rows } = await databases
          .on(side, "catalog")
          .query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY 1`);
        // The times are a run's own.
        return rows.map(({ row }) =>
          Object.fromEntries(Object.entries(row).map(([name, value]) => [name, /_at$/u.test(name) || value])),
        );
      });
      return await Promise.all(tables);
    };
    const same = async () => {
      const rows = await rowsOf("native");
      expect(rows).toEqual(await rowsOf("typescript"));
      return rows;
    };
    await changeRecords("INSERT INTO catalog_items (catalog_item_id) VALUES ('itm_first'), ('itm_second')");
    await makeRecords(0);
    const [queue, types, kinds] = await same();
    expect([queue?.length, types?.length, kinds?.length]).toEqual([0, 4, 4]);

    const [changed, begun] = [
      catalogSeedIds.displayTemplates.pokemonSingleCardDefault,
      catalogSeedIds.displayTemplates.pokemonPromoCard,
    ].map((id) => `catalog.display-template-${id}`) as [string, string];
    await changeRecords(
      `UPDATE event_store_events SET payload = payload || '{"priority": 7, "titleTemplate": "{item.title}"}'
        WHERE stream_id = $1 AND stream_version = 1`,
      [changed],
    );
    await cutOff(begun, 1);
    await changeRecords("UPDATE catalog_product_content_types SET sort_order = 1, status = 'x' WHERE key = 'card'");
    await changeRecords("DELETE FROM catalog_product_content_inclusion_policies WHERE key = 'optional'");
    const all = (await makeRecords(2)) as { stream_id: string; event_type: string }[];
    const kindsOf = (stream: string) =>
      all.filter(({ stream_id }) => stream_id === stream).map(({ event_type }) => event_type.split(".").at(-1));
    expect(kindsOf(changed)).toEqual(["created", "published", "revised"]);
    expect(kindsOf(begun)).toEqual(["created", "published"]);
    const after = await same();
    expect(after[0]?.map((row) => [row.catalog_item_id, row.reason, row.status])).toEqual([
      ["itm_first", "seed-template-reconciled", "pending"],
      ["itm_second", "seed-template-reconciled", "pending"],
    ]);
    expect(after.slice(1)).toEqual([types, kinds]);

    await changeRecords("DELETE FROM catalog_item_display_identity_recompute_work");
    await makeRecords(0);
    expect((await same())[0]).toEqual([]);

    // The template of a Blueprint is for that Blueprint's items, and for those of the one it was for before.
    const [own, other] = [catalogSeedIds.blueprints.pokemonCardSingle, "bpr_other"];
    await changeRecords(
      "INSERT INTO catalog_items (catalog_item_id, blueprint_id) VALUES ('itm_other', $1), ('itm_own', $2)",
      [other, own],
    );
    for (const [said, queued] of [
      [{ priority: 7 }, ["itm_own"]],
      [{ target: { kind: "blueprint", id: other } }, ["itm_other", "itm_own"]],
    ] as const) {
      await changeRecords(
        `UPDATE event_store_events SET payload = payload || $2::jsonb WHERE stream_id = $1
          AND stream_version = (SELECT max(stream_version) FROM event_store_events WHERE stream_id = $1)`,
        [changed, JSON.stringify(said)],
      );
      await makeRecords(1);
      expect((await same())[0]?.map((row) => row.catalog_item_id)).toEqual(queued);
      await changeRecords("DELETE FROM catalog_item_display_identity_recompute_work");
    }
    await changeRecords("DELETE FROM catalog_items");
  });

  it("takes the known duplicate of a record out of use, unless something rests on it", async () => {
    const [canonical, duplicate] = ["ref_seed_expansion_surging_sparks", "ref_tcgdex_expansion_sv08"];
    const [from, to] = [canonical, duplicate].map((id) => `catalog.reference-record-${id}`);
    for (const side of sides) {
      const services = api[side].runtime.services.catalog as {
        referenceData: { referenceRecordCommandHandler: (input: unknown) => Promise<unknown> };
      };
      const context = { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId: "acc_1" } };
      const {
        rows: [row],
      } = await databases.on(side, "catalog").query<{ attributes: unknown }>(
        `SELECT payload->'attributes' AS attributes FROM event_store_events WHERE stream_id = $1
          AND payload ? 'attributes' ORDER BY stream_version DESC LIMIT 1`,
        [from],
      );
      for (const sent of [
        {
          type: "CreateReferenceRecord",
          referenceRecordId: duplicate,
          typeKey: "expansion",
          key: "sv08",
          name: { defaultLocale: "en", values: { en: "Surging Sparks" } },
          attributes: row?.attributes,
        },
        { type: "PublishReferenceRecord" },
      ]) {
        await services.referenceData.referenceRecordCommandHandler({ streamId: to, command: sent, context });
      }
      // Somebody accepted a provider's name for it.
      await databases.on(side, "catalog").query(
        `INSERT INTO event_store_streams (stream_id, current_version, updated_at)
            VALUES ('catalog.provider-scope-mapping-1', 2, now())`,
      );
      await databases.on(side, "catalog").query(
        `INSERT INTO event_store_events SELECT (jsonb_populate_record(event, jsonb_build_object(
            'event_id', gen_random_uuid(), 'stream_id', 'catalog.provider-scope-mapping-1',
            'stream_version', version, 'event_type', 'catalog.provider-scope-mapping.' || kind,
            'global_position', nextval('event_store_events_global_position_seq'),
            'payload', jsonb_build_object('scopeRecordId', $2::text, 'reviewStatus', kind)))).*
          FROM event_store_events AS event, (VALUES (1, 'proposed'), (2, 'accepted')) AS made (version, kind)
          WHERE event.stream_id = $1 AND event.stream_version = 1`,
        [from, duplicate],
      );
    }
    await expect(typescriptRecords("typescript")).rejects.toThrow("still owns 1 accepted");
    const refused = await command({});
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain(`the Catalog's first records: ${duplicate}: still has 1 accepted mappings`);
    await changeRecords(
      `UPDATE event_store_events SET payload = payload || '{"reviewStatus": "revoked"}'
        WHERE stream_id = 'catalog.provider-scope-mapping-1' AND stream_version = 2`,
    );
    const ended = (await makeRecords(1)).filter((event) => (event as { stream_id: string }).stream_id === to);
    expect(ended.map((event) => (event as { event_type: string }).event_type).at(-1)).toBe(
      "catalog.reference-record.deprecated",
    );
    await makeRecords(0);
  });

  it("stops at a record that is no longer in use, or whose key another has", async () => {
    const component = "catalog.component-cmp_seed_single_card_identity";
    for (const [kind, told] of [
      ["catalog.component.deprecated", "is no longer in use"],
      ["catalog.component.archived", "is no longer in use"],
    ] as const) {
      await changeRecords("UPDATE event_store_events SET event_type = $2 WHERE stream_id = $1 AND stream_version = 8", [
        component,
        kind,
      ]);
      await expect(typescriptRecords("typescript")).rejects.toThrow("terminal status");
      const refused = await command({});
      expect(refused.isFine).toBe(false);
      expect(refused.output).toContain(`${component}: Component single-card-identity ${told}`);
    }
    await changeRecords("UPDATE event_store_events SET event_type = $2 WHERE stream_id = $1 AND stream_version = 8", [
      component,
      "catalog.component.activated",
    ]);
    const field = "catalog.field-fld_seed_card_number";
    await changeRecords("DELETE FROM event_store_streams WHERE stream_id = $1", [field]);
    await changeRecords(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{key}', '"card-number"')
        WHERE event_type = 'catalog.field.created' AND payload->>'key' = 'rarity'`,
    );
    const before = await recordsOf("native");
    await expect(typescriptRecords("typescript")).rejects.toThrow("but found id");
    const refused = await command({});
    expect(refused.isFine).toBe(false);
    expect(refused.output).toContain("Field card-number has its key from another record");
    expect(await recordsOf("native")).toEqual(before);
    await changeRecords(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{key}', '"rarity"')
        WHERE event_type = 'catalog.field.created' AND payload->>'fieldId' <> 'fld_seed_card_number'
          AND payload->>'key' = 'card-number'`,
    );
    await makeRecords(1);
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

  it("finds nothing missing where the TypeScript bootstrap has made all of it", async () => {
    await forget("native");
    await forgetPolicies("native");
    await databases
      .on("native", "catalog")
      .query("TRUNCATE event_store_streams, catalog_product_measure_profiles CASCADE");
    await typescriptPolicies("native");
    await typescriptProfiles("native");
    await typescriptRecords("native");
    await typescriptMeasures("native");
    await typescriptRows("native");
    expect(await typescript("native")).toBe(true);
    const nothing = await native();
    expect(nothing.output).toContain("[native-seed] done: nothing was missing.");
    expect(nothing.isFine).toBe(true);

    await databases
      .on("native", "identity")
      .query("DELETE FROM event_store_streams WHERE stream_id = $1", [membership]);
    await databases.on("native", "marketplace").query("DELETE FROM event_configuration_store_identity");
    await databases.on("native", "settlement").query("DELETE FROM settlement_marketplace_label_postage_activation");
    const three = await native();
    expect(three.output).toContain("2 of the two rows a worker starts with made");
    expect(three.output).toContain("[native-seed] done: 3 missing, there now.");
    expect(three.isFine).toBe(true);
  });

  it("tells no setting", () => {
    expect(said.length).toBeGreaterThan(10);
    const secrets = [first, second, email, email.toLowerCase(), "postgresql:"];
    for (const output of said) expect(secrets.filter((secret) => output.includes(secret))).toHaveLength(0);
  });
});
