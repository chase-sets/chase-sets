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
  localProjectionCheckpointKey,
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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";

const name = "catalog_item_runner_parity";
const identity = "catalog-item-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.catalog-item.archived",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.category-removed",
  "catalog.catalog-item.created",
  "catalog.catalog-item.draft-removed",
  "catalog.catalog-item.external-catalog-item-reference-linked",
  "catalog.catalog-item.external-catalog-item-reference-unlinked",
  "catalog.catalog-item.external-product-reference-linked",
  "catalog.catalog-item.external-product-reference-unlinked",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.gtin-linked",
  "catalog.catalog-item.gtin-unlinked",
  "catalog.catalog-item.image-fallback-cleared",
  "catalog.catalog-item.image-fallback-set",
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.metadata-revised",
  "catalog.catalog-item.product-asset-sets-set",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.tags-set",
];
const roles = ["item_source_reader", "item_target_writer", "item_lease_writer"] as const;
const schemas = ["item_events", "item_native", "item_control", "item_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CATALOG_ITEM_RUNNER_URL,
    marker = process.env.CATALOG_ITEM_RUNNER_MARKER,
    binary = process.env.CATALOG_ITEM_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_ITEM_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_item_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_item_runner_parity$/u.test(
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
    throw new Error("invalid catalog item runner fixture");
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
          [name, "catalog-item-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(catalogModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO item_source_reader",
  );
  // A pass writes the four tables (draft removal and unlinks delete);
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker. No realtime grant: the
  // handler set records no patch.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_items,catalog_external_catalog_item_references,catalog_external_product_references,catalog_item_gtins TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO item_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO item_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own catalog item subscription from its handler
// set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("catalog", target, source, {
    subscriptionName: "catalog." + identity,
    handlerKind: "projection",
    sourceContextName: "catalog",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["catalog."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("catalog", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Catalog builds its groups from context.json plus code-defined ones.
  const groups = catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...catalogModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the catalog item lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// The checkpoint position and recovery marker, without the lease owner and token.
async function progress(db: PgQueryable) {
  const { pos, marker } = (await checkpoint(db)) ?? {};
  return { pos, marker };
}
// Timestamps as the server renders them; jsonb as its normalized text.
async function rows(db: PgQueryable) {
  const q = async (sql: string) => (await db.query(sql)).rows;
  return {
    items: await q(
      `SELECT catalog_item_id,language_code,title_i18n::text AS title_i18n,title,subtitle_i18n::text AS subtitle_i18n,subtitle,
        description_i18n::text AS description_i18n,description,blueprint_id,status,field_values::text AS field_values,
        category_ids::text AS category_ids,tags::text AS tags,image_urls::text AS image_urls,product_asset_sets::text AS product_asset_sets,
        image_fallback::text AS image_fallback,updated_at::text AS updated_at,source_stream_version::text AS source_stream_version
        FROM catalog_items ORDER BY catalog_item_id`,
    ),
    products: await q(
      "SELECT provider_key,external_key,catalog_item_id,selected_options::text AS selected_options,updated_at::text AS updated_at FROM catalog_external_product_references ORDER BY provider_key,external_key",
    ),
    references: await q(
      "SELECT provider_key,external_key,catalog_item_id,updated_at::text AS updated_at FROM catalog_external_catalog_item_references ORDER BY provider_key,external_key",
    ),
    gtins: await q(
      "SELECT gtin,catalog_item_id,product_form,updated_at::text AS updated_at FROM catalog_item_gtins ORDER BY gtin",
    ),
  };
}
async function outboxCount(db: PgQueryable) {
  return (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM realtime_projection_outbox")).rows[0]!.n;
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
      [identity],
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-item-runner-"));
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
        if (!(await done)) throw new Error("catalog item runner exited without receipt");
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
  "replays stored catalog item facts natively with the incumbent's rows, references, GTINs, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog item fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_item_fixture",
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
      const stream = (id: string) => "catalog.item-" + id;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.catalog-item.created", {
          itemId: id,
          title: "Title " + id,
          description: "About " + id,
          ...payload,
        } as JsonObject);
      const change = (id: string, type: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.catalog-item." + type, payload as JsonObject);
      const item = async (db: PgQueryable, id: string) => (await rows(db)).items.find((r) => r.catalog_item_id === id);
      const ts = (db = inc, c = otherControl, owner = "catalog-item-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-item-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        // Product Measures gates on this checkpoint and the seed drains the
        // group by name, so both sides must agree on it and its recovery marker.
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        // The handler set records no realtime patch on either side.
        expect([await outboxCount(native), await outboxCount(inc)]).toEqual([0, 0]);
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
        note("empty", await probe());
        // An item through its whole lifecycle: string texts revised with an
        // empty subtitle and a null description and code;
        // a blueprint; field values replaced, valueless and cleared;
        // categories added once, numeric and removed by text; tags, image
        // URLs, asset sets (a non-array is []), a fallback set, cleared and
        // set to null; references and GTINs moved between items; a draft
        // removed with its references; changes to an item never created; a
        // second creation, with a stored map passed through unnormalized,
        // that keeps the archived status; a creation on
        // another stream family; and facts the stream and type filters skip.
        await create("i_a", { languageCode: "EN-us", subtitle: " Sub " });
        await change("i_a", "metadata-revised", {
          title: "Revised",
          subtitle: "",
          description: null,
          languageCode: null,
        });
        await change("i_a", "blueprint-assigned", { blueprintId: "bp_1" });
        await change("i_a", "field-value-set", { fieldId: "f1", value: 1 });
        await change("i_a", "field-value-set", { fieldId: "f1", value: { n: 1.5, s: "x" } });
        await change("i_a", "field-value-set", { fieldId: "f2" });
        await change("i_a", "field-value-set", { fieldId: "f3", value: null });
        await change("i_a", "field-value-cleared", { fieldId: "f2" });
        await change("i_a", "category-assigned", { categoryId: "c1" });
        await change("i_a", "category-assigned", { categoryId: "c1" });
        await change("i_a", "category-assigned", { categoryId: 7 });
        await change("i_a", "category-assigned", { categoryId: "c2" });
        await change("i_a", "category-removed", { categoryId: "7" });
        await change("i_a", "tags-set", { tags: ["holo", "1st"] });
        await change("i_a", "image-urls-set", { imageUrls: ["https://cdn.example/a.png"] });
        await change("i_a", "product-asset-sets-set", { productAssetSets: { a: 1 } });
        await change("i_a", "product-asset-sets-set", { productAssetSets: [{ productId: "p", assets: [] }] });
        await change("i_a", "image-fallback-set", { imageFallback: { kind: "art", b: [1] } });
        await change("i_a", "image-fallback-cleared");
        await change("i_a", "image-fallback-set", { imageFallback: null });
        await create("i_b", {
          title: { defaultLocale: "fr", values: { fr: "Titre" } },
          subtitle: { defaultLocale: null, values: { null: "N" } },
          description: 0,
        });
        await change("i_a", "external-product-reference-linked", {
          providerKey: "prov",
          externalKey: "x1",
          selectedOptions: [{ dimensionId: "d", optionId: "o" }],
        });
        await change("i_a", "external-product-reference-linked", { providerKey: "prov", externalKey: "x2" });
        await change("i_a", "external-catalog-item-reference-linked", { providerKey: "prov", externalKey: "y1" });
        await change("i_b", "external-catalog-item-reference-linked", { providerKey: "prov", externalKey: "y1" });
        await change("i_a", "external-product-reference-unlinked", { providerKey: "prov", externalKey: "x2" });
        await change("i_b", "external-catalog-item-reference-unlinked", { providerKey: "prov", externalKey: "none" });
        await change("i_a", "gtin-linked", { gtin: "0001", productForm: "booster-box" });
        await change("i_b", "gtin-linked", { gtin: "0001", productForm: null });
        await change("i_a", "gtin-linked", { gtin: "0002" });
        await change("x", "gtin-unlinked", { gtin: "0002" }, "catalog.gtins-x");
        await change("i_a", "published");
        await change("i_a", "retired");
        await create("i_c");
        await change("i_c", "external-product-reference-linked", { providerKey: "prov", externalKey: "x3" });
        await change("i_c", "gtin-linked", { gtin: "0003" });
        await change("i_c", "draft-removed");
        await change("i_missing", "published");
        await change("i_missing", "tags-set", { tags: [] });
        await create("i_a", { title: { defaultLocale: "en", values: { en: " Raw ", fr: "F" } } });
        await create("i_d", {}, "catalog.items-i_d");
        await create("i_z", {}, "catalogs.item-i_z");
        await change("i_a", "viewed");
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.items.map((r) => r.catalog_item_id)).toEqual(["i_a", "i_b", "i_d"]);
        expect(await item(native, "i_a")).toMatchObject({
          language_code: "en",
          title_i18n: '{"values": {"en": " Raw ", "fr": "F"}, "defaultLocale": "en"}',
          title: " Raw ",
          subtitle_i18n: null,
          subtitle: null,
          description: "About i_a",
          blueprint_id: "bp_1",
          status: "archived",
          field_values: '[{"value": {"n": 1.5, "s": "x"}, "fieldId": "f1"}, {"value": null, "fieldId": "f3"}]',
          category_ids: '["c1", "c2"]',
          tags: '["holo", "1st"]',
          product_asset_sets: '[{"assets": [], "productId": "p"}]',
          image_fallback: "null",
        });
        expect(await item(native, "i_b")).toMatchObject({
          title_i18n: '{"values": {"fr": "Titre"}, "defaultLocale": "fr"}',
          title: "Titre",
          subtitle: "N",
          description_i18n: "0",
          description: "",
        });
        expect(a.products.map((r) => [r.external_key, r.catalog_item_id, r.selected_options])).toEqual([
          ["x1", "i_a", '[{"optionId": "o", "dimensionId": "d"}]'],
        ]);
        expect(a.references.map((r) => [r.external_key, r.catalog_item_id])).toEqual([["y1", "i_b"]]);
        expect(a.gtins.map((r) => [r.gtin, r.catalog_item_id, r.product_form])).toEqual([["0001", "i_b", null]]);
        console.info("a: lifecycle, texts, fields, categories, references, GTINs, removal and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await change("i_b", "tags-set", { tags: ["set_b"] });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-item-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-item-incumbent" });
        await change("i_b", "published");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-item-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-item-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await leased(otherControl, "catalog-item-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        expect((await rows(native)).items.map((r) => r.catalog_item_id)).toEqual(
          replayed.items.map((r) => r.catalog_item_id),
        );
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: no title (deferring a later revision), a code that cannot be
        // normalized, a status change under another stream family, a numeric
        // title, undefined tags on an existing row, a GTIN and a reference for
        // an item never created, and no item id. Each quarantines its stream
        // while i_b keeps moving.
        await create("q1", { title: undefined });
        await change("q1", "metadata-revised", { title: "Later" });
        await create("q2", { languageCode: "jp" });
        await change("q3", "published", {}, "catalog.itemx-q3");
        await create("q4", { title: 5 });
        await create("q5");
        await change("q5", "tags-set");
        await change("q6", "gtin-linked", { gtin: "0006" });
        await change("q7", "external-product-reference-linked", { providerKey: "prov", externalKey: "x7" });
        await create("q8", { itemId: undefined });
        await change("i_b", "retired");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "catalog-item-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // A page without a read: what its handlers write goes out with the ledger's last
        // statements, and only there PostgreSQL refuses the second fact's. That fact alone is
        // quarantined, and the ones around it are applied.
        await create("w1");
        await change("w2", "gtin-linked", { gtin: "0007" });
        await change("w1", "tags-set", { tags: ["kept"] });
        note("w", await probe());
        await ts();
        await parity();
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(stream("w2"));
        expect(await item(native, "w1")).toMatchObject({ tags: '["kept"]' });
        console.info("w: a write refused after its handler returned is its own fact's failure");

        // An array and an object resolved as a title, a code outside ASCII
        // that JavaScript case-maps to a valid tag ("en-ſt" to "en-ST") and a
        // default locale naming an inherited property: the incumbent writes
        // each; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, id, extra, stored] of [
          ["c", "k_c", { title: { values: { en: ["x"] } } }, { title: '{"x"}' }],
          ["o", "k_o", { title: { values: { en: { a: 1 } } } }, { title: '{"a":1}' }],
          ["u", "k_u", { languageCode: "en-ſt" }, { language_code: "en-ST" }],
          [
            "r",
            "k_r",
            { title: { defaultLocale: "constructor", values: {} } },
            { title: "function Object() { [native code] }" },
          ],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await create(id, extra);
          stalledAt[label] = at;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the row unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await item(native, id)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "catalog-item-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await item(native, id)).toMatchObject(stored);
        }
        console.info(
          "c, o, u, r: array, object, foreign-code and inherited-key shapes stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-item-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt.c! - 1));
        expect((await ledger(native)).filter((row) => row.global_position === String(stalledAt.c))).toMatchObject([
          { status: "transient" },
        ]);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // The stream and type filters pass over two facts.
  "a=applied 43 41",
  "b-incumbent=1",
  "b-native=applied 45 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 45 0",
  "g-steps=reset,completed",
  "g-after=applied 45 0",
  // Three throws, five rejections, q5's creation, the revision q1 defers and i_b's change.
  "d=applied 56 11",
  'd-blocked=[["catalog.item-q1",1],["catalog.item-q2",0],["catalog.item-q4",0],["catalog.item-q5",0],["catalog.item-q6",0],["catalog.item-q7",0],["catalog.item-q8",0],["catalog.itemx-q3",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "w=applied 59 3",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 60 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 61 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 62 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 63 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-item-projection' cannot complete rebuild with blocked streams.",
];
