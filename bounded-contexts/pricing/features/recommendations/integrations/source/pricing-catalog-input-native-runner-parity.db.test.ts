import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../../index";

const name = "pricing_catalog_input_runner_parity";
const projection = "pricing-catalog-input-projection";
const key = projection + ":catalog:v8";
const leaseName = "projection-group:pricing." + projection;
// The manifest subscription's order.
const eventTypes = [
  "catalog.category.created",
  "catalog.category.revised",
  "catalog.category.published",
  "catalog.category.deprecated",
  "catalog.category.archived",
  "catalog.catalog-item.created",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.display-identity-resolved",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
  "catalog.catalog-item.external-product-reference-linked",
  "catalog.catalog-item.external-product-reference-unlinked",
  "catalog.catalog-item.external-catalog-item-reference-linked",
  "catalog.catalog-item.external-catalog-item-reference-unlinked",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.category-removed",
  "catalog.reference-record.created",
  "catalog.reference-record.revised",
  "catalog.reference-record.published",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.archived",
];
const roles = [
  "pricing_catalog_input_source_reader",
  "pricing_catalog_input_target_writer",
  "pricing_catalog_input_lease_writer",
] as const;
const schemas = [
  "pricing_catalog_input_events",
  "pricing_catalog_input_native",
  "pricing_catalog_input_control",
  "pricing_catalog_input_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_CATALOG_INPUT_RUNNER_URL,
    marker = process.env.PRICING_CATALOG_INPUT_RUNNER_MARKER,
    binary = process.env.PRICING_CATALOG_INPUT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_CATALOG_INPUT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_catalog_input_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_catalog_input_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid pricing catalog input runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "pricing-catalog-input-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Pricing's full schema: the six catalog input tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO pricing_catalog_input_source_reader",
  );
  // A pass inserts, updates and deletes in the six tables; replay-only recovery
  // truncates nothing. The reset clears the subscription's ledger, checkpoint
  // and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON pricing_catalog_item_inputs,pricing_catalog_category_inputs,pricing_catalog_reference_inputs,pricing_catalog_reference_records,pricing_external_product_reference_inputs,pricing_external_catalog_item_reference_inputs TO pricing_catalog_input_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO pricing_catalog_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO pricing_catalog_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO pricing_catalog_input_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO pricing_catalog_input_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Pricing's catalog input subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const matches = pricingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "pricing.catalog-input-projection",
    handlerKind: "projection",
    sourceContextName: "catalog",
    subscriptionVersion: 8,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("pricing", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventSubscriptions: pricingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the pricing catalog input lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=8`,
    [key, projection],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
// Every column of the six tables, times as the server renders them.
async function rows(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    items: await all(
      `SELECT catalog_item_id,language_code,title,subtitle,status,category_ids,product_line_reference_id,product_line_name,product_line_version,slug,
        updated_at::text AS updated_at FROM pricing_catalog_item_inputs ORDER BY catalog_item_id`,
    ),
    categories: await all(
      "SELECT category_id,name,status,updated_at::text AS updated_at,last_stream_version FROM pricing_catalog_category_inputs ORDER BY category_id",
    ),
    references: await all(
      `SELECT catalog_item_id,field_id,reference_id,updated_at::text AS updated_at,last_stream_version FROM pricing_catalog_reference_inputs
        ORDER BY catalog_item_id,field_id`,
    ),
    records: await all(
      `SELECT reference_id,type_key,name,relationships::text AS relationships,status,updated_at::text AS updated_at,last_stream_version
        FROM pricing_catalog_reference_records ORDER BY reference_id`,
    ),
    products: await all(
      `SELECT provider_key,external_key,catalog_item_id,catalog_product_key,selected_options::text AS selected_options,updated_at::text AS updated_at
        FROM pricing_external_product_reference_inputs ORDER BY provider_key,external_key`,
    ),
    externalItems: await all(
      `SELECT provider_key,external_key,catalog_item_id,updated_at::text AS updated_at FROM pricing_external_catalog_item_reference_inputs
        ORDER BY provider_key,external_key`,
    ),
  };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pricing-catalog-input-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("pricing catalog input runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "replays stored Catalog facts into Pricing's catalog, category, reference and external reference inputs natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing pricing catalog input fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_pricing_catalog_input_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const category = (
        id: string,
        type: string,
        data: Record<string, unknown> = {},
        streamId = "catalog.category-" + id,
      ) => appendTo(streamId, "catalog.category." + type, data as JsonObject);
      const item = (id: string, type: string, data: Record<string, unknown> = {}, streamId = "catalog.item-" + id) =>
        appendTo(streamId, "catalog.catalog-item." + type, data as JsonObject);
      const reference = (
        id: string,
        type: string,
        data: Record<string, unknown> = {},
        streamId = "catalog.reference-record-" + id,
      ) => appendTo(streamId, "catalog.reference-record." + type, data as JsonObject);
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "pricing-catalog-input-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "pricing-catalog-input-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "pricing-catalog-input-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // Categories: a localized name, a revision, each status, and a status
        // for a category Pricing never saw. Reference records: a product line
        // and a set that is part of it, a record whose payload names its own
        // id, and a later revision that renames the line. Items: localized
        // and plain titles, a display identity, every status, duplicate and
        // removed categories, set references by either key that resolve and
        // then clear the product line, and external item and product
        // references with untrimmed, unsorted options. Another Catalog type
        // passes by.
        await category("cat_a", "created", {
          categoryId: "cat_a",
          name: { defaultLocale: "en", values: { en: " Pok\u00e9mon ", "ja-jp": "\u30dd\u30b1\u30e2\u30f3" } },
        });
        await category("cat_a", "revised", { name: "Pok\u00e9mon TCG" });
        await category("cat_a", "published");
        await category("cat_b", "created", { categoryId: "cat_b", name: "Magic" });
        await category("cat_b", "deprecated");
        await category("cat_c", "archived");
        await reference("ref_line", "created", {
          typeKey: "product-line",
          name: "Scarlet & Violet",
          relationships: [],
        });
        await reference("ref_set", "created", {
          typeKey: "set",
          name: { values: { en: "Obsidian Flames" } },
          relationships: [{ relationshipType: "part-of", referenceId: "ref_line", weight: 1e21 }],
        });
        await reference("ref_set", "published");
        await item("ci_a", "created", {
          itemId: "ci_a",
          languageCode: "en",
          title: { values: { en: "Charizard ex" } },
          subtitle: "Obsidian Flames 125/197",
        });
        await item("ci_a", "field-value-set", { fieldId: "set", value: { referenceId: "ref_set" } });
        await item("ci_a", "display-identity-resolved", {
          catalogItemId: "ci_a",
          title: "Charizard ex",
          subtitle: " Special Illustration Rare ",
          languageCode: "en",
        });
        await item("ci_a", "published");
        await item("ci_a", "category-assigned", { categoryId: "cat_a" });
        await item("ci_a", "category-assigned", { categoryId: "cat_a" });
        await item("ci_a", "category-assigned", { categoryId: "cat_b" });
        await item("ci_a", "category-removed", { categoryId: "cat_b" });
        await item("ci_b", "created", { itemId: "ci_b", title: "Pikachu", subtitle: null });
        await item("ci_b", "field-value-set", { fieldId: "set", value: { reference_record_id: "ref_set" } });
        await item("ci_b", "field-value-cleared", { fieldId: "set" });
        await item("ci_b", "retired");
        await item("ci_c", "created", { itemId: "ci_c", title: "Caf\u00e9 & Booster Box" });
        await item("ci_c", "archived");
        await reference("ref_line", "revised", {
          typeKey: "product-line",
          name: "Scarlet & Violet Series",
          relationships: [],
        });
        await reference("ref_x", "created", {
          referenceRecordId: "ref_y",
          typeKey: "rarity",
          name: "Rare",
          relationships: "none",
        });
        await item("ci_a", "external-catalog-item-reference-linked", { providerKey: "ebay", externalKey: "501" });
        await item("ci_b", "external-catalog-item-reference-linked", { providerKey: "ebay", externalKey: "502" });
        await item("ci_b", "external-catalog-item-reference-unlinked", { providerKey: "ebay", externalKey: "502" });
        await item("ci_a", "external-product-reference-linked", {
          providerKey: "ebay",
          externalKey: "9001",
          selectedOptions: [
            { dimensionId: " finish ", optionId: "Holofoil" },
            { dimensionId: "condition", optionId: "NM" },
            { dimensionId: "Language", optionId: "en" },
            { dimensionId: "x" },
          ],
        });
        await item("ci_a", "external-product-reference-linked", { providerKey: "ebay", externalKey: "9002" });
        await item("ci_a", "external-product-reference-unlinked", { providerKey: "ebay", externalKey: "9002" });
        await item("ci_a", "renamed", { title: "x" });
        // Several lines at once: the nearest counts, then the lowest id. The
        // two sets that are part of each other end the walk.
        await reference("ref_line_2", "created", { typeKey: "product-line", name: "Second", relationships: [] });
        await reference("ref_line_1", "created", { typeKey: "product-line", name: "First", relationships: [] });
        await reference("ref_loop", "created", {
          typeKey: "set",
          name: "Loop",
          relationships: [
            { relationshipType: "part-of", referenceId: "ref_back" },
            { relationshipType: "part-of", referenceId: "ref_line" },
          ],
        });
        await reference("ref_back", "created", {
          typeKey: "set",
          name: "Back",
          relationships: [{ relationshipType: "part-of", referenceId: "ref_loop" }],
        });
        await item("ci_c", "field-value-set", { fieldId: "set", value: { referenceId: "ref_back" } });
        await item("ci_c", "field-value-set", { fieldId: "line", value: { referenceId: "ref_line_2" } });
        await item("ci_c", "field-value-set", { fieldId: "other", value: { referenceId: "ref_line_1" } });
        // A field of a card Pricing never saw.
        await item("ci_unseen", "field-value-set", { fieldId: "set", value: { referenceId: "ref_set" } });
        await reference("ref_set", "deprecated");
        await reference("ref_y", "archived");
        note("a", await probe());
        await ts("a");
        await parity();
        const a = await rows(native);
        expect(a.items.map((r) => [r.catalog_item_id, r.status, r.category_ids, r.product_line_name])).toEqual([
          ["ci_a", "active", ["cat_a"], "Scarlet & Violet Series"],
          ["ci_b", "archived", [], null],
          ["ci_c", "archived", [], "First"],
        ]);
        expect(a.products.map((p) => p.catalog_product_key)).toEqual([
          "ci_a::condition:NM|finish:Holofoil|Language:en",
        ]);
        console.info("a: categories, references, product lines, items and external references");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await item("ci_c", "display-identity-resolved", {
          catalogItemId: "ci_c",
          title: "Booster Box",
          subtitle: "Sealed",
        });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "pricing-catalog-input-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await category("cat_b", "published");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "pricing-catalog-input-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        // A replay re-applies the item facts over the kept rows. The product
        // line refresh that stamped ci_a's time on the first pass changes
        // nothing the second time, so an item's time may move back to its
        // last other write, on both sides alike; every other column is kept.
        const settledRows = async () => {
          const r = await rows(native);
          return { ...r, items: r.items.map(({ updated_at: _, ...rest }) => rest) };
        };
        const kept = await settledRows();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await settledRows()).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await settledRows()).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The incumbent's throws and PostgreSQL's rejections, each on its own
        // stream: a stream without the category prefix, a locale key
        // normalizeLocaleCode refuses, a display subtitle that is a number, an
        // item id that is not text, and a category id and a reference type
        // the tables refuse. A later fact on q1's stream is deferred. Each
        // quarantines its stream while ci_a keeps moving.
        await category("q1", "revised", { name: "x" }, "catalog.cat-q1");
        await category("q1", "published", {}, "catalog.cat-q1");
        await item("q2", "created", { itemId: "q2", title: { values: { jp: "x" } } });
        await item("q3", "display-identity-resolved", { catalogItemId: "ci_a", title: "x", subtitle: 5 });
        await item("q4", "created", { itemId: 4, title: "x" });
        await category("q5", "created", { name: "x" });
        await reference("q6", "created", { name: "x", relationships: [] });
        await item("ci_a", "category-assigned", { categoryId: "cat_c" });
        note("d", await probe());
        await ts("d");
        await parity();
        // DISTINCT leaves the set's order to the planner; both sides agree above.
        const categories = (await rows(native)).items.find((r) => r.catalog_item_id === "ci_a")!
          .category_ids as string[];
        expect([...categories].sort()).toEqual(["cat_a", "cat_c"]);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: "catalog.item-q2" }));
        note("d-retry-none", await probe({ retry: "catalog.item-none_blocked" }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "pricing-catalog-input-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream("catalog.item-q2", ctx)).state),
            ),
          ),
        );
        await parity();
        console.info(
          "d: the incumbent's throws and PostgreSQL's rejections quarantine the same streams; retries match",
        );

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filter passes over one fact.
        "a=applied 42 41",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 44 1",
        "r=applied 44 43",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 44 0",
        "g-steps=reset,completed",
        "g-after=applied 44 0",
        // Six throws and rejections, the fact q1 defers and ci_a's category.
        "d=applied 52 8",
        'd-blocked=[["catalog.category-q5",0],["catalog.cat-q1",1],["catalog.item-q2",0],["catalog.item-q3",0],["catalog.item-q4",0],["catalog.reference-record-q6",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'pricing.pricing-catalog-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
