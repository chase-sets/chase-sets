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
import { module as discovery } from "../../../index";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { fixtureCaPath } from "../../search/read-model/native-suggestion-probe.test-support";
import { discoveryItemDetailSchemaMigrations, discoveryItemDetailSchemaSql } from "./schema";

const name = "detail_runner_parity";
const identity = "discovery-item-detail-projection";
const key = identity + ":catalog:v3";
const leaseName = "projection-group:discovery." + identity;
const roles = ["detail_source_reader", "detail_target_writer", "detail_lease_writer"] as const;
const schemas = ["detail_events", "detail_native", "detail_control", "detail_incumbent", "incumbent_control"] as const;
const owned = [
  "discovery_item_detail_catalog_items",
  "discovery_item_detail_catalog_blueprints",
  "discovery_item_detail_catalog_categories",
  "discovery_item_detail_catalog_fields",
  "discovery_item_detail_catalog_reference_records",
  "discovery_item_detail_catalog_dimensions",
  "discovery_item_detail_catalog_dimension_options",
  "discovery_item_detail_product_contents",
  "discovery_item_detail_pages",
] as const;
const tables = [...owned, "discovery_slug_redirects"] as const;

// The incumbent's event store replaces a row-mapping error with this generic
// read failure and keeps no cause.
function globalReadFailed(error: unknown): boolean {
  return error instanceof Error && error.message === "Failed to read global events from Postgres event store.";
}

function configuration() {
  const url = process.env.DISCOVERY_DETAIL_RUNNER_URL,
    marker = process.env.DISCOVERY_DETAIL_RUNNER_MARKER,
    binary = process.env.DISCOVERY_DETAIL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_DETAIL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/detail_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/detail_runner_parity$/u.test(url)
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
    throw new Error("invalid item detail runner fixture");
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
          [name, "detail-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) {
    await target.query(
      composeModuleSchemaSql({ schemaSql: discoveryItemDetailSchemaSql + "\n" + discoverySlugSchemaSql }),
    );
    // The deployed unique slug indexes.
    for (const migration of discoveryItemDetailSchemaMigrations)
      for (const statement of migration.statements) await target.query(statement);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO detail_source_reader",
  );
  // Redirects are remembered and repointed, never deleted.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${owned.join(",")} TO detail_target_writer;
        GRANT SELECT,INSERT,UPDATE ON discovery_slug_redirects TO detail_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO detail_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO detail_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO detail_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  expect(matches[0]!.projectionCascadeChunkSize).toBe(500);
  const runner = createSubscriptionRunner("discovery", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 3,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...discovery,
          eventSubscriptions: discovery.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the item detail lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=3`,
    [key, identity],
  );
  return rows[0];
}
// Every column of every owned table and the redirects, as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      tables
        .map((table) => `SELECT '${table}' AS kind, to_jsonb(t)::text AS value FROM ${table} t`)
        .join(" UNION ALL ") + " ORDER BY kind,value",
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
async function cursors(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,cascade_ordinal,cursor_id,completed FROM event_projection_cascade_progress ORDER BY event_id,cascade_ordinal",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "detail-runner-"));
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
      const probe = async (input: ProbeInput) => {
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
        if (!(await done)) throw new Error("item detail runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({})).toBe("pass refused");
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
  "replays stored Catalog facts natively with the incumbent's item pages, redirects, ledger, cascades, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing item detail fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_detail_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(streamId: string, type: string, payload: JsonObject = {}) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + type, payload }],
        });
        head = Number(fact!.globalPosition);
        return fact!;
      }
      const item = (id: string, type: string, payload: JsonObject = {}) =>
        append("catalog.item-" + id, "catalog-item." + type, payload);
      const ts = (db = inc, c = otherControl, owner = "detail-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "detail-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await cursors(native)).toEqual(await cursors(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      // Items whose only source is a mirror row, as a cascade's fan-out reads them.
      async function fanOut(category: string) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO discovery_item_detail_catalog_items(catalog_item_id,slug,title,category_ids,updated_at)
              SELECT $1::text||'-'||lpad(n::text,3,'0'),$1::text||'-'||lpad(n::text,3,'0'),'Fan',jsonb_build_array($1::text),'2025-01-01T00:00:00Z'
              FROM generate_series(501,1,-1) n`,
            [category],
          );
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({}));
        // Every handler: categories (plain and localized names), fields, a
        // reference graph with odd edges, ordered and unordered dimensions with
        // localized, tied and numeric options, a blueprint schema with an
        // unknown option and dimension, items through their whole lifecycle
        // (localized text, field values that reference records, categories,
        // images, fallbacks, a display identity that moves the slug), resolved
        // product contents, then revisions that fan out to the pages.
        await append("catalog.category-cat_box", "category.created", { categoryId: "cat_box", name: "Booster Boxes" });
        await append("catalog.category-cat_single", "category.created", {
          categoryId: "cat_single",
          name: { defaultLocale: "en", values: { en: "Singles", fr: "Cartes" } },
        });
        await append("catalog.category-cat_box", "category.published");
        await append("catalog.field-fld_set", "field.created", { fieldId: "fld_set", name: "Set" });
        await append("catalog.field-fld_rarity", "field.created", { fieldId: "fld_rarity", name: "Rarity" });
        await append("catalog.reference-record-ref_series", "reference-record.created", {
          referenceRecordId: "ref_series",
          typeKey: "series",
          key: "sv",
          name: "Scarlet & Violet",
          attributes: { era: 9 },
          relationships: [],
        });
        await append("catalog.reference-record-ref_set", "reference-record.created", {
          referenceRecordId: "ref_set",
          typeKey: "set",
          key: "sv04",
          name: { defaultLocale: "en", values: { en: "Paradox Rift" } },
          attributes: { code: "PAR", total: 182 },
          relationships: [
            { relationshipType: "series", referenceId: "ref_series" },
            { relationshipType: "missing", referenceId: "ref_absent" },
            { relationshipType: "odd", referenceId: 7 },
          ],
        });
        await append("catalog.reference-record-ref_set", "reference-record.published");
        await append("catalog.dimension-dim_finish", "dimension.created", {
          dimensionId: "dim_finish",
          name: "Finish",
          valueKind: "unordered",
        });
        await append("catalog.dimension-dim_finish", "dimension.option-added", {
          optionId: "opt_foil",
          code: "\u00c9clat",
          label: "Foil",
          displayOrder: 1,
          // Cleared by the revision below.
          appliesWhen: [{ dimensionId: "dim_grade", optionIds: ["opt_mint"] }],
        });
        await append("catalog.dimension-dim_finish", "dimension.option-added", {
          optionId: "opt_normal",
          code: "eclat",
          labels: [
            { locale: "en", value: "Normal" },
            { locale: "fr", value: "Normale" },
            { locale: "en", value: "Plain" },
          ],
          displayOrder: 1,
        });
        await append("catalog.dimension-dim_grade", "dimension.created", {
          dimensionId: "dim_grade",
          name: "Grade",
          valueKind: "ordered",
        });
        await append("catalog.dimension-dim_grade", "dimension.option-added", {
          optionId: "opt_mint",
          code: "mint",
          label: "Mint",
          displayOrder: 2,
          numericValue: 9.5,
          // Kept by the revision below, which does not name them.
          appliesWhen: [{ dimensionId: "dim_finish", optionIds: ["opt_foil"] }, { dimensionId: "dim_lang" }],
        });
        await append("catalog.dimension-dim_grade", "dimension.option-added", {
          optionId: "opt_near",
          code: "near",
          label: "Near Mint",
          numericValue: 0.30000000000000004,
        });
        await append("catalog.blueprint-bp_card", "blueprint.created", { blueprintId: "bp_card", name: "Card" });
        await append("catalog.blueprint-bp_card", "blueprint.dimensions-set", {
          dimensionRules: [
            { dimensionId: "dim_finish", required: true, allowedOptionIds: ["opt_normal", "opt_foil", "opt_ghost"] },
            {
              dimensionId: "dim_grade",
              appliesWhen: [{ dimensionId: "dim_finish", optionIds: ["opt_foil"] }],
              allowedOptionIds: ["opt_near", "opt_mint"],
            },
          ],
        });
        await append("catalog.blueprint-bp_card", "blueprint.product-resolution-rules-set", {
          canonicalDimensionOrder: ["dim_grade", "dim_finish", "dim_unknown"],
        });
        await append("catalog.blueprint-bp_card", "blueprint.published");
        await item("itm_one", "created", {
          itemId: "itm_one",
          title: "Iron Valiant ex",
          subtitle: "Paradox Rift",
          description: { defaultLocale: "en", values: { en: "A card", fr: "Une carte" } },
          languageCode: "en",
        });
        await item("itm_one", "blueprint-assigned", { blueprintId: "bp_card" });
        await item("itm_one", "field-value-set", { fieldId: "fld_set", value: { referenceId: "ref_set" } });
        await item("itm_one", "field-value-set", { fieldId: "fld_rarity", value: "Double Rare" });
        await item("itm_one", "field-value-set", { fieldId: "fld_gone", value: null });
        await item("itm_one", "field-value-cleared", { fieldId: "fld_gone" });
        await item("itm_one", "category-assigned", { categoryId: "cat_single" });
        await item("itm_one", "category-assigned", { categoryId: "cat_box" });
        await item("itm_one", "category-removed", { categoryId: "cat_box" });
        await item("itm_one", "tags-set", { tags: ["ex", "holo"] });
        await item("itm_one", "image-urls-set", { imageUrls: ["https://img.example/a.png"] });
        await item("itm_one", "product-asset-sets-set", {
          productAssetSets: [{ role: "front", urls: ["https://img.example/f.png"] }],
        });
        await item("itm_one", "image-fallback-set", { imageFallback: { kind: "placeholder", label: "Card" } });
        await item("itm_one", "published");
        await item("itm_one", "display-identity-resolved", {
          catalogItemId: "itm_one",
          title: "Iron Valiant ex",
          subtitle: "  Paradox Rift 25  ",
          badges: [{ kind: "rarity", label: "Double Rare" }],
          languageCode: "en",
        });
        await item("itm_one", "metadata-revised", { description: "Updated" });
        await item("itm_box", "created", {
          itemId: "itm_box",
          title: { defaultLocale: "en", values: { en: "Paradox Rift Booster Box" } },
        });
        await item("itm_box", "category-assigned", { categoryId: "cat_box" });
        await item("itm_box", "image-fallback-set", { imageFallback: { kind: "box" } });
        await item("itm_box", "image-fallback-cleared");
        await item("itm_box", "product-asset-sets-set", { productAssetSets: "not an array" });
        await append("catalog.product-contents-itm_box", "product-contents.resolved", {
          containerCatalogItemId: "itm_box",
          containerProductId: "prd_box",
          lines: [
            {
              lineId: "ln_1",
              containerCatalogItemId: "itm_box",
              containerProductId: "prd_box",
              containerSelectedOptions: null,
              containedCatalogItemId: "itm_one",
              containedSelectedOptions: [{ dimensionId: "dim_finish", optionId: "opt_foil" }],
              containedProductId: "prd_one",
              quantity: 36,
              contentTypeId: "pack",
              inclusionPolicyId: "pol_1",
              inclusionPolicyDisplayName: { defaultLocale: "en", values: { en: "Guaranteed" } },
              provenance: { source: "catalog" },
              resolutionStatus: "resolved",
              targetLifecycleStatus: "active",
            },
            {
              lineId: "ln_2",
              containerCatalogItemId: "itm_box",
              containerProductId: "prd_box",
              contentTypeId: "insert",
              contentTypeDisplayName: { defaultLocale: "en", values: { en: "Insert" } },
              quantity: null,
              resolutionStatus: "unresolved",
            },
          ],
          resolvedFactHash: "h1",
          resolverVersion: 2,
          resolvedAt: "2026-01-02T03:04:05.678Z",
        });
        await item("itm_two", "created", { itemId: "itm_two", title: "Retired Promo" });
        await item("itm_two", "blueprint-assigned", { blueprintId: "bp_card" });
        await item("itm_two", "retired");
        await item("itm_three", "created", { itemId: "itm_three", title: "Archived Promo", subtitle: "" });
        await item("itm_three", "archived");
        // Field values whose ids are not strings, or absent (each set drops the
        // entries whose id is absent or null, so each odd shape gets its own item),
        // and an empty blueprint id, which the incumbent treats as none.
        await item("itm_odd", "created", { itemId: "itm_odd", title: "Odd Fields" });
        await item("itm_odd", "blueprint-assigned", { blueprintId: "" });
        await item("itm_odd", "field-value-set", { fieldId: 5, value: "five" });
        await item("itm_odd", "field-value-set", { fieldId: true, value: 1 });
        await item("itm_odd", "field-value-set", { fieldId: "fld_set", value: { reference_record_id: "ref_set" } });
        await item("itm_null", "created", { itemId: "itm_null", title: "Null Field" });
        await item("itm_null", "field-value-set", { fieldId: null, value: "null id" });
        await item("itm_orphan", "created", { itemId: "itm_orphan", title: "Orphan Field" });
        await item("itm_orphan", "field-value-set", { value: "orphan" });
        // Revisions that fan out to the pages that read them.
        await append("catalog.field-fld_rarity", "field.configured", { name: "Rarity Tier" });
        await append("catalog.reference-record-ref_series", "reference-record.revised", {
          typeKey: "series",
          key: "sv",
          name: "SV",
          attributes: {},
          relationships: [],
        });
        await append("catalog.dimension-dim_finish", "dimension.option-revised", {
          optionId: "opt_foil",
          code: "\u00c9clat",
          label: "Holo Foil",
          displayOrder: 0,
          appliesWhen: [],
        });
        await append("catalog.dimension-dim_grade", "dimension.option-revised", {
          optionId: "opt_mint",
          code: "mint",
          label: "Mint",
          numericValue: 9.5,
          appliesWhen: null,
        });
        await append("catalog.dimension-dim_grade", "dimension.options-reordered", {
          optionIds: ["opt_mint", "opt_near", "opt_mint"],
        });
        await append("catalog.dimension-dim_grade", "dimension.revised", { name: "Condition", valueKind: "ordered" });
        await append("catalog.blueprint-bp_card", "blueprint.revised", { name: "Trading Card" });
        await append("catalog.category-cat_single", "category.revised", { name: "Single Cards" });
        await append("catalog.category-cat_single", "category.deprecated");
        await append("catalog.reference-record-ref_series", "reference-record.deprecated");
        await append("catalog.reference-record-ref_set", "reference-record.archived");
        // A type neither side reads.
        await item("itm_one", "renamed", { title: "Unread" });
        note("a", await probe({}));
        await ts();
        await parity();
        const pages = (
          await native.query<{ catalog_item_id: string; slug: string; status: string }>(
            "SELECT catalog_item_id,slug,status FROM discovery_item_detail_pages ORDER BY catalog_item_id",
          )
        ).rows;
        console.info("pages", JSON.stringify(pages));
        expect(pages.map((p) => p.catalog_item_id)).toEqual([
          "itm_box",
          "itm_null",
          "itm_odd",
          "itm_one",
          "itm_orphan",
          "itm_three",
          "itm_two",
        ]);
        const redirects = (
          await native.query<{ entity_kind: string }>(
            "SELECT entity_kind,slug,target_slug FROM discovery_slug_redirects ORDER BY 1,2",
          )
        ).rows;
        console.info("redirects", JSON.stringify(redirects));
        expect(redirects.map((r) => r.entity_kind)).toEqual(["category", "item"]);
        expect(
          (
            await native.query(
              "SELECT product_schema IS NOT NULL AS schema FROM discovery_item_detail_pages WHERE catalog_item_id='itm_one'",
            )
          ).rows,
        ).toEqual([{ schema: true }]);
        expect(
          (
            await native.query(
              `SELECT option->>'optionId' AS id,option->'appliesWhen' AS clauses FROM discovery_item_detail_pages,
                jsonb_array_elements(product_schema->'dimensions') AS dimension,jsonb_array_elements(dimension->'allowedOptions') AS option
                WHERE catalog_item_id='itm_one' AND option ? 'appliesWhen'`,
            )
          ).rows,
        ).toEqual([
          {
            id: "opt_mint",
            clauses: [
              { dimensionId: "dim_finish", optionIds: ["opt_foil"] },
              { dimensionId: "dim_lang", optionIds: [] },
            ],
          },
        ]);
        expect(
          (
            await native.query(
              "SELECT blueprint_id,blueprint,product_schema,jsonb_array_length(field_values) AS n FROM discovery_item_detail_pages WHERE catalog_item_id='itm_odd'",
            )
          ).rows,
        ).toEqual([{ blueprint_id: "", blueprint: null, product_schema: null, n: 3 }]);
        console.info("a: every handler, localized and numeric shapes, redirects, contents and fan-out revisions");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await item("itm_one", "tags-set", { tags: ["ex"] });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "detail-incumbent" });
        await item("itm_one", "metadata-revised", { description: "Handed back" });
        const handedBack = await token(control);
        note("b-native", await probe({}));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "detail-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker after rows were lost makes the native step
        // reset and replay the group over the kept rows, restoring them.
        const settled = await rows(native);
        await native.query("DELETE FROM discovery_item_detail_pages WHERE catalog_item_id IN ('itm_one','itm_box')");
        await native.query("DELETE FROM discovery_item_detail_product_contents");
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 8 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        note("c-steps", steps.join(","));
        expect(await rows(native)).toEqual(settled);
        note("c-current", await probe({ step: "recover" }));
        note("c-after", await probe({}));
        await parity();
        console.info("c: lost marker reset and replay restores deleted rows");

        // A numeric option id: the incumbent applies it (node-postgres sends the
        // number's text); the native runner stalls the group without writing,
        // then resumes after the incumbent applies it on handback.
        {
          const prior = await ledger(native);
          const at = Number(
            (
              await append("catalog.dimension-dim_grade", "dimension.options-reordered", {
                optionIds: ["opt_near", 7, "opt_mint"],
              })
            ).globalPosition,
          );
          note("d-native", await probe({}));
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          expect((await ledger(native)).slice(0, prior.length)).toEqual(prior);
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          note("d-incumbent", String((await ts(native, control)).processed));
          note("d-resume", await probe({}));
          await ts();
          await parity();
        }
        console.info("d: a port-only refusal stalls the native group; the incumbent applies it on handback");

        // A stored non-object payload fails the incumbent's row mapping; the
        // native read refuses the same page. Neither side writes until repaired.
        const bad = Number((await item("itm_one", "tags-set", { tags: ["bad"] })).globalPosition);
        await source.query("UPDATE event_store_events SET payload='[]'::jsonb WHERE global_position=$1", [bad]);
        const unread = { native: await ledger(native), inc: await ledger(inc) };
        note("f-native", await probe({}));
        note(
          "f-incumbent",
          await ts().then(
            (r) => "applied " + r.processed,
            (e: unknown) => (globalReadFailed(e) ? "global read failed" : "threw"),
          ),
        );
        expect({ native: await ledger(native), inc: await ledger(inc) }).toEqual(unread);
        await source.query(
          `UPDATE event_store_events SET payload='{"tags":["repaired"]}'::jsonb WHERE global_position=$1`,
          [bad],
        );
        note("f-repaired", await probe({}));
        await ts();
        await parity();
        console.info("f: a non-object payload stops both reads until repaired");

        // An item fact on a stream outside the item prefix (the incumbent's
        // stream id parse throws) and an option order and value PostgreSQL
        // rejects quarantine their streams on both sides; a later fact on a
        // quarantined stream is deferred while another stream moves on.
        await append("catalog.items-x", "catalog-item.tags-set", { tags: [] });
        await append("catalog.dimension-dim_bad", "dimension.created", { dimensionId: "dim_bad", name: "Bad" });
        await append("catalog.dimension-dim_bad", "dimension.option-added", {
          optionId: "opt_bad",
          code: "bad",
          label: "Bad",
          displayOrder: "lots",
        });
        await append("catalog.dimension-dim_bad", "dimension.option-added", {
          optionId: "opt_ok",
          code: "ok",
          label: "Ok",
        });
        await append("catalog.dimension-dim_value", "dimension.created", { dimensionId: "dim_value", name: "Value" });
        await append("catalog.dimension-dim_value", "dimension.option-added", {
          optionId: "opt_value",
          code: "value",
          label: "Value",
          numericValue: "abc",
        });
        // A handler-less lifecycle fact on a quarantined stream is neither
        // deferred nor claimed by a pass.
        await append("catalog.categories-x", "category.revised", { name: "Elsewhere" });
        const lifecycle = await append("catalog.categories-x", "category.published");
        await item("itm_one", "tags-set", { tags: ["moves on"] });
        note("e", await probe({}));
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("e-retry", await probe({ retry: "catalog.dimension-dim_bad" }));
        note("e-retry-none", await probe({ retry: "catalog.dimension-none" }));
        note(
          "e-retry-incumbent",
          (
            await leased(otherControl, "detail-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream("catalog.dimension-dim_bad", ctx),
            )
          ).state,
        );
        note("e-retry-unhandled", await probe({ retry: "catalog.categories-x" }));
        note(
          "e-retry-unhandled-incumbent",
          (
            await leased(otherControl, "detail-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream("catalog.categories-x", ctx),
            )
          ).state,
        );
        await parity();
        for (const db of [native, inc])
          expect(
            (await db.query("SELECT 1 FROM event_subscription_applications WHERE event_id=$1", [lifecycle.eventId]))
              .rows,
          ).toEqual([]);
        // A retry that resolves a stream reads past its handler-less fact
        // without claiming it, and applies the deferred fact after it.
        for (const db of [native, inc])
          await db.query(`CREATE FUNCTION reject_category() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.category_id='cat_fix' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='fixture constraint'; END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER reject_category BEFORE INSERT OR UPDATE ON discovery_item_detail_catalog_categories
              FOR EACH ROW EXECUTE FUNCTION reject_category()`);
        await append("catalog.category-cat_fix", "category.created", { categoryId: "cat_fix", name: "Fix" });
        const skipped = await append("catalog.category-cat_fix", "category.published");
        const deferred = await append("catalog.category-cat_fix", "category.revised", { name: "Fixed" });
        note("e-fix", await probe({}));
        await ts();
        await parity();
        for (const db of [native, inc])
          await db.query(
            "DROP TRIGGER reject_category ON discovery_item_detail_catalog_categories; DROP FUNCTION reject_category()",
          );
        note("e-fix-retry", await probe({ retry: "catalog.category-cat_fix" }));
        const fixed = await leased(otherControl, "detail-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream("catalog.category-cat_fix", ctx),
        );
        note("e-fix-retry-incumbent", `${fixed.state} ${fixed.inspectedEvents} ${fixed.appliedEvents}`);
        await parity();
        for (const db of [native, inc]) {
          expect(
            (await db.query("SELECT 1 FROM event_subscription_applications WHERE event_id=$1", [skipped.eventId])).rows,
          ).toEqual([]);
          expect(
            (await db.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [deferred.eventId]))
              .rows,
          ).toEqual([{ status: "applied" }]);
          expect(
            (await db.query("SELECT name FROM discovery_item_detail_catalog_categories WHERE category_id='cat_fix'"))
              .rows,
          ).toEqual([{ name: "Fixed" }]);
        }
        console.info("e: rejections quarantine the same streams; retries match");

        // A 501-item category cascade: each side refreshes one 500-item budget,
        // saves the same cursor with the claim started, then finishes.
        await fanOut("cat_fan");
        const fan = await append("catalog.category-cat_fan", "category.revised", { name: "Fan" });
        note("g-native", await probe({}));
        note("g-incumbent", String((await ts()).processed));
        await parity();
        expect(await cursors(native)).toEqual([
          {
            projection_key: key,
            event_id: fan.eventId,
            cascade_ordinal: 0,
            cursor_id: "cat_fan-500",
            completed: false,
          },
        ]);
        note("g-native-done", await probe({}));
        note("g-incumbent-done", String((await ts()).processed));
        await parity();
        expect(await cursors(native)).toEqual([]);
        expect(
          (await native.query("SELECT count(*)::int AS n FROM discovery_item_detail_pages WHERE title='Fan'")).rows,
        ).toEqual([{ n: 501 }]);
        console.info("g: a bounded 501-item category cascade lands on the incumbent's cursors and pages");

        // The native runner starts a cascade on its target and the incumbent
        // finishes it there from the native cursor.
        await fanOut("cat_mid");
        await append("catalog.category-cat_mid", "category.revised", { name: "Mid" });
        note("h-native", await probe({}));
        note("h-incumbent-native-target", String((await ts(native, control)).processed));
        note("h-incumbent", String((await ts()).processed));
        note("h-incumbent-done", String((await ts()).processed));
        await parity();
        expect(await cursors(native)).toEqual([]);
        note("h-after", await probe({}));
        await parity();
        console.info("h: the incumbent resumes a native cascade cursor on the native target");

        // Consecutive facts of one item in a page: the native runner refreshes the item's
        // page once for them, and lands on the rows, claims and quarantines of the
        // incumbent, which refreshes it after each.
        for (const db of [native, inc])
          await db.query(`CREATE TABLE refreshes (n int NOT NULL);
            INSERT INTO refreshes VALUES (0);
            CREATE FUNCTION count_refresh() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
              BEGIN
                IF NEW.tags @> '["refused"]' THEN RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='fixture overflow'; END IF;
                UPDATE refreshes SET n=n+1;
                RETURN NEW;
              END $$;
            CREATE TRIGGER count_refresh BEFORE INSERT ON discovery_item_detail_pages FOR EACH ROW EXECUTE FUNCTION count_refresh()`);
        const refreshes = async (label: string) => {
          for (const db of [native, inc]) await db.query("UPDATE refreshes SET n=0");
          note(label, await probe({}));
          note(label + "-incumbent", String((await ts()).processed));
          await parity();
          const [natives, incumbents] = await Promise.all(
            [native, inc].map(async (db) => (await db.query<{ n: number }>("SELECT n FROM refreshes")).rows[0]!.n),
          );
          return { incumbents, natives };
        };
        // As an import writes them. The display identity replaces the names of the
        // creation, so the page is refreshed as it stood before it, too.
        const imported = async (id: string) => {
          await item(id, "created", { itemId: id, title: "Run " + id, description: "New" });
          await item(id, "blueprint-assigned", { blueprintId: "bp_card" });
          await item(id, "field-value-set", { fieldId: "fld_set", value: { referenceId: "ref_set" } });
          await item(id, "field-value-set", { fieldId: "fld_rarity", value: "Rare" });
          await item(id, "category-assigned", { categoryId: "cat_single" });
          await item(id, "tags-set", { tags: ["run"] });
          await item(id, "image-urls-set", { imageUrls: ["https://img.example/run.png"] });
          await item(id, "product-asset-sets-set", { productAssetSets: [{ role: "front", urls: [] }] });
          await item(id, "image-fallback-set", { imageFallback: { kind: "placeholder" } });
          await item(id, "published");
          await item(id, "display-identity-resolved", { catalogItemId: id, title: "Shown " + id });
        };
        for (const id of ["run_a", "run_b", "run_c"]) await imported(id);
        expect(await refreshes("r-import")).toEqual({ incumbents: 33, natives: 6 });
        // Another stream's fact in between ends a run.
        for (const n of [1, 2]) {
          await item("run_a", "tags-set", { tags: ["apart " + n] });
          await item("run_b", "tags-set", { tags: ["apart " + n] });
        }
        expect(await refreshes("r-apart")).toEqual({ incumbents: 4, natives: 4 });
        // An archive in the middle.
        await item("run_a", "tags-set", { tags: ["kept"] });
        await item("run_a", "archived");
        await item("run_a", "metadata-revised", { description: "Archived" });
        await item("run_a", "published");
        expect(await refreshes("r-archived")).toEqual({ incumbents: 4, natives: 3 });
        // A fan-out between two of them, and one that comes right after them.
        await item("run_b", "tags-set", { tags: ["before"] });
        await item("run_b", "metadata-revised", { description: "Before" });
        await append("catalog.category-cat_single", "category.revised", { name: "Run Cards" });
        await item("run_b", "tags-set", { tags: ["after"] });
        await item("run_b", "metadata-revised", { description: "After" });
        const mixed = await refreshes("r-fan-out");
        expect(mixed.natives).toBe(mixed.incumbents);
        // More facts than a page holds, which is what a pass takes here: one refresh for each.
        for (let n = 0; n < 130; n++) await item("run_c", "field-value-set", { fieldId: "fld_" + n, value: "v" + n });
        expect(await refreshes("r-page")).toEqual({ incumbents: 100, natives: 1 });
        expect(await refreshes("r-page-rest")).toEqual({ incumbents: 30, natives: 1 });
        // A value the page refuses, which a later fact of the page would have replaced: the
        // fact that set it is quarantined on both sides, and the ones after it wait.
        await item("run_b", "metadata-revised", { description: "Applied" });
        await item("run_b", "tags-set", { tags: ["refused"] });
        await item("run_b", "field-value-cleared", { fieldId: "fld_rarity" });
        await item("run_b", "tags-set", { tags: ["repaired"] });
        await item("run_b", "image-fallback-cleared");
        // One that nothing replaces, in the middle of its run.
        await item("run_c", "metadata-revised", { description: "Applied" });
        await item("run_c", "tags-set", { tags: ["refused"] });
        await item("run_c", "image-fallback-cleared");
        expect(await refreshes("r-refused")).toEqual({ incumbents: 2, natives: 2 });
        note(
          "r-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked
              .filter((b) => String(b.stream_id).startsWith("catalog.item-run"))
              .map((b) => [b.stream_id, b.deferred_event_count]),
          ),
        );
        for (const db of [native, inc]) await db.query("DROP TRIGGER count_refresh ON discovery_item_detail_pages");
        for (const id of ["run_b", "run_c"]) {
          note("r-retry-" + id, await probe({ retry: "catalog.item-" + id }));
          await leased(otherControl, "detail-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream("catalog.item-" + id, ctx),
          );
        }
        await parity();
        console.info("r: one refresh for a run of an item's facts, and the incumbent's rows, claims and quarantines");

        // Options. The native runner writes the product schema alone, only for items whose
        // Blueprint allows the option, and leaves it to a later event of the Dimension that
        // covers the same Blueprints. The incumbent writes every page of the Dimension for each.
        const drainNative = async () => {
          for (let i = 0; i < 40; i++) if ((await probe({})).endsWith(" 0")) return;
          throw new Error("the native runner did not finish");
        };
        const drainIncumbent = async (db = inc, c = otherControl) => {
          for (let i = 0; i < 60; i++) if ((await ts(db, c)).processed === 0) return;
          throw new Error("the incumbent did not finish");
        };
        const settle = async () => {
          await drainNative();
          await drainIncumbent();
          await parity();
          expect(await cursors(native)).toEqual([]);
        };
        const option = (type: "added" | "revised", id: string, label: string, more: JsonObject = {}) =>
          append("catalog.dimension-dim_run", "dimension.option-" + type, {
            optionId: id,
            code: id,
            label,
            displayOrder: Number(id.slice(1)),
            ...more,
          });
        const allow = (blueprint: string, ...allowedOptionIds: string[]) =>
          append("catalog.blueprint-" + blueprint, "blueprint.dimensions-set", {
            dimensionRules: [{ dimensionId: "dim_run", allowedOptionIds }],
          });
        const fill = async (blueprint: string, count: number) => {
          await drainNative();
          await drainIncumbent();
          for (const db of [native, inc])
            await db.query(
              `INSERT INTO discovery_item_detail_catalog_items(catalog_item_id,slug,title,blueprint_id,category_ids,updated_at)
                SELECT $1::text||'-'||lpad(n::text,4,'0'),$1::text||'-'||lpad(n::text,4,'0'),'Option',$1,
                  jsonb_build_array('fill_'||$1::text),'2025-01-01T00:00:00Z'
                FROM generate_series($2::int,1,-1) n`,
              [blueprint, count],
            );
          // A Blueprint's own events write nothing of a page that is not there.
          await append("catalog.category-fill_" + blueprint, "category.revised", { name: "Filled" });
        };
        const showing = async (label: string) =>
          (
            await native.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_item_detail_pages WHERE product_schema::text LIKE $1",
              [`%"label": "${label}"%`],
            )
          ).rows[0]!.n;
        const written = async () => {
          for (const db of [native, inc]) await db.query("UPDATE refreshes SET n=0");
          await settle();
          const [natives, incumbents] = await Promise.all(
            [native, inc].map(async (db) => (await db.query<{ n: number }>("SELECT n FROM refreshes")).rows[0]!.n),
          );
          return { incumbents, natives };
        };
        await append("catalog.dimension-dim_run", "dimension.created", { dimensionId: "dim_run", name: "Run" });
        for (const id of ["g1", "g2", "g3"]) await option("added", id, "First " + id);
        for (const id of ["bp_a", "bp_b"])
          await append("catalog.blueprint-" + id, "blueprint.created", { blueprintId: id, name: id });
        await allow("bp_a", "g1", "g2");
        await allow("bp_b", "g1");
        await fill("bp_a", 301);
        await fill("bp_b", 300);
        await settle();
        expect([await showing("First g1"), await showing("First g2")]).toEqual([601, 301]);
        for (const db of [native, inc])
          await db.query(`CREATE OR REPLACE FUNCTION count_refresh() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
              BEGIN UPDATE refreshes SET n=n+1; RETURN NEW; END $$;
            CREATE TRIGGER count_refresh AFTER UPDATE ON discovery_item_detail_pages FOR EACH ROW EXECUTE FUNCTION count_refresh()`);

        const clauses = { appliesWhen: [{ dimensionId: "dim_finish", optionIds: ["opt_foil"] }] };
        // No Blueprint allows them.
        await option("added", "g4", "First g4");
        await option("revised", "g3", "Second g3", clauses);
        expect(await written()).toEqual({ incumbents: 1202, natives: 0 });
        // The second covers the first, and then not: one Blueprint allows only g1.
        await option("revised", "g2", "First g2", clauses);
        await option("revised", "g1", "First g1", clauses);
        expect(await written()).toEqual({ incumbents: 1202, natives: 601 });
        await option("revised", "g1", "Second g1");
        await option("revised", "g2", "Second g2");
        expect(await written()).toEqual({ incumbents: 1202, natives: 902 });
        expect([await showing("Second g1"), await showing("Second g2")]).toEqual([601, 301]);
        // Nothing new to show.
        await option("revised", "g1", "Second g1", clauses);
        expect(await written()).toEqual({ incumbents: 601, natives: 0 });
        // A reorder between them takes no refresh over, and does its own: one Blueprint's only
        // option keeps its place.
        await option("revised", "g2", "Third g2");
        await append("catalog.dimension-dim_run", "dimension.options-reordered", { optionIds: ["g2", "g1"] });
        await option("revised", "g1", "Third g1");
        expect(await written()).toEqual({ incumbents: 1803, natives: 1203 });
        // The Blueprint stops to allow the later option before its event: it refreshes its own items.
        await option("revised", "g2", "Fourth g2");
        await allow("bp_a", "g2");
        await option("revised", "g1", "Fourth g1");
        expect(await written()).toEqual({ incumbents: 1503, natives: 601 });
        expect([await showing("Fourth g1"), await showing("Fourth g2")]).toEqual([300, 301]);
        await allow("bp_a", "g1", "g2");
        // And one that no Blueprint allowed is shown once one does.
        await allow("bp_b", "g1", "g4");
        await settle();
        expect([await showing("Fourth g1"), await showing("First g4")]).toEqual([601, 300]);
        console.info("o: an option's event writes the schemas that show it, once for several");

        // The page ends between an event that left its refresh and the one that has it. Each
        // runtime can go on from there, and so can a rebuild.
        for (const [n, goOn] of [
          [5, () => drainIncumbent(native, control)],
          [6, drainNative],
          [
            7,
            async () => {
              // Neither runtime completes a rebuild over a fact that it refuses.
              const repair = (stream: string, type: string, change: JsonObject, as = type) =>
                source.query(
                  `UPDATE event_store_events SET payload=payload||$3::jsonb,event_type='catalog.'||$4
                    WHERE stream_id='catalog.'||$1 AND event_type='catalog.'||$2`,
                  [stream, type, JSON.stringify(change), as],
                );
              await repair("dimension-dim_grade", "dimension.options-reordered", {
                optionIds: ["opt_near", "opt_mint"],
              });
              await repair("dimension-dim_bad", "dimension.option-added", { displayOrder: 1 });
              await repair("dimension-dim_value", "dimension.option-added", { numericValue: 1 });
              for (const id of ["run_b", "run_c"])
                await repair("item-" + id, "catalog-item.tags-set", { tags: ["repaired"] });
              await repair("items-x", "catalog-item.tags-set", {}, "item.unread");
              await repair("categories-x", "category.revised", {}, "category.unread");
              await leased(otherControl, "detail-rebuild", (ctx) =>
                rebuildProjectionGroup(incumbent(inc, source).group, ctx),
              );
              await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
              let step = "";
              for (let i = 0; i < 60 && step !== "completed"; i++) step = await probe({ step: "recover" });
              expect(step).toBe("completed");
            },
          ],
        ] as const) {
          for (let i = 0; i < 99; i++) await item("run_a", "tags-set", { tags: [`${n} ${i}`] });
          const last = await option("revised", "g2", `Time ${n} g2`);
          await option("revised", "g1", `Time ${n} g1`);
          await probe({});
          expect((await checkpoint(native))!.pos).toBe(String(last.globalPosition));
          expect(await showing(`Time ${n} g2`)).toBe(0);
          await goOn();
          expect([await showing(`Time ${n} g1`), await showing(`Time ${n} g2`)]).toEqual([601, 301]);
          await settle();
        }
        console.info("o: the other runtime, a later pass or a rebuild does what was left");

        // An open cursor of an option no Blueprint allows, as the incumbent left it.
        await option("added", "g8", "First g8");
        await ts(native, control);
        expect(await cursors(native)).toMatchObject([{ cursor_id: "bp_b-0199", completed: false }]);
        expect((await written()).natives).toBe(0);
        // The native runner takes more than the budget's items of product schemas, and the
        // incumbent goes on from its cursor.
        await append("catalog.blueprint-bp_c", "blueprint.created", { blueprintId: "bp_c", name: "bp_c" });
        await allow("bp_c", "g3");
        await fill("bp_c", 5100);
        await settle();
        await option("revised", "g3", "Many");
        await probe({});
        expect(await cursors(native)).toMatchObject([{ cursor_id: "bp_c-5000", completed: false }]);
        await drainIncumbent(native, control);
        expect(await showing("Many")).toBe(5100);
        await settle();
        console.info("o: open cursors of either runtime");

        // A Blueprint's own events. The native runner writes what pages show of it alone, where
        // that changes, and once where the next event of the Blueprint shows it all.
        const rename = (blueprint: string, name: string) =>
          append("catalog.blueprint-" + blueprint, "blueprint.revised", { name });
        const named = async (name: string) =>
          (
            await native.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_item_detail_pages WHERE blueprint->>'name'=$1",
              [name],
            )
          ).rows[0]!.n;
        await allow("bp_a", "g1", "g2");
        await allow("bp_b", "g1");
        await settle();
        // Rules and a name together, in either order, and what follows from neither.
        await rename("bp_a", "Name 1");
        await allow("bp_a", "g1");
        expect(await written()).toEqual({ incumbents: 602, natives: 301 });
        await allow("bp_a", "g2");
        await rename("bp_a", "Name 2");
        await append("catalog.blueprint-bp_a", "blueprint.product-resolution-rules-set", {
          canonicalDimensionOrder: ["dim_run"],
        });
        await append("catalog.blueprint-bp_a", "blueprint.published");
        expect(await written()).toEqual({ incumbents: 1204, natives: 301 });
        expect([await named("Name 2"), await showing("Time 7 g2")]).toEqual([301, 301]);
        await rename("bp_a", "Name 2");
        await allow("bp_a", "g2");
        expect(await written()).toEqual({ incumbents: 602, natives: 0 });
        // Two Blueprints in turn.
        await allow("bp_a", "g3");
        await allow("bp_b", "g3");
        await allow("bp_a", "g1");
        await allow("bp_b", "g2");
        expect(await written()).toEqual({ incumbents: 1202, natives: 601 });
        expect([await showing("Time 7 g1"), await showing("Time 7 g2")]).toEqual([301, 300]);
        // Items that leave and join the Blueprint between two of its events.
        await allow("bp_a", "g3");
        await item("bp_a-0001", "blueprint-assigned", { blueprintId: "bp_b" });
        await item("bp_b-0001", "blueprint-assigned", { blueprintId: "bp_a" });
        await allow("bp_a", "g1", "g2");
        expect(await written()).toEqual({ incumbents: 604, natives: 303 });
        expect([await showing("Time 7 g1"), await showing("Time 7 g2")]).toEqual([301, 601]);
        // The page ends between the two.
        for (const goOn of [() => drainIncumbent(native, control), drainNative]) {
          for (let i = 0; i < 99; i++) await item("run_a", "tags-set", { tags: ["apart " + i] });
          const left = await allow("bp_a", "g3");
          await allow("bp_a", "g1");
          await probe({});
          expect((await checkpoint(native))!.pos).toBe(String(left.globalPosition));
          const before = await showing("Time 7 g1");
          expect(before).toBe(301);
          await goOn();
          expect([await showing("Time 7 g1"), await showing("Time 7 g2")]).toEqual([301, 300]);
          await settle();
        }
        // Each runtime goes on from the other's cursor.
        await allow("bp_c", "g1", "g3");
        await probe({});
        expect(await cursors(native)).toMatchObject([{ cursor_id: "bp_c-5000", completed: false }]);
        await drainIncumbent(native, control);
        expect(await showing("Time 7 g1")).toBe(5401);
        await settle();
        await allow("bp_c", "g3");
        await ts(native, control);
        expect(await cursors(native)).toMatchObject([{ cursor_id: "bp_c-0500", completed: false }]);
        await settle();
        expect(await showing("Time 7 g1")).toBe(301);
        console.info("b: a Blueprint's events write what pages show of it, once for several");
      });
      console.info("receipts", JSON.stringify(receipts), head);
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // 66 facts; the unread type is not read and the unhandled lifecycle facts are not claimed.
        "a=applied 66 65",
        "b-incumbent=1",
        "b-native=applied 68 1",
        "c-steps=reset,completed",
        "c-current=current",
        "c-after=applied 68 0",
        // A stalled fact fails the pass; nothing past it commits.
        "d-native=page refused",
        "d-incumbent=1",
        "d-resume=applied 69 0",
        "f-native=source refused",
        "f-incumbent=global read failed",
        "f-repaired=applied 70 1",
        "e=applied 79 9",
        'e-blocked=[["catalog.categories-x",0],["catalog.dimension-dim_bad",1],["catalog.dimension-dim_value",0],["catalog.items-x",0]]',
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-incumbent=still-blocked",
        "e-retry-unhandled=still blocked",
        "e-retry-unhandled-incumbent=still-blocked",
        // The rejected create blocks its stream; the retry applies it and the deferred revision, not the lifecycle fact.
        "e-fix=applied 82 3",
        "e-fix-retry=resolved 3 2",
        "e-fix-retry-incumbent=resolved 3 2",
        // One 500-item budget per pass; the checkpoint stays before the cascade.
        "g-native=applied 82 500",
        "g-incumbent=500",
        "g-native-done=applied 83 1",
        "g-incumbent-done=1",
        "h-native=applied 83 500",
        "h-incumbent-native-target=1",
        "h-incumbent=500",
        "h-incumbent-done=1",
        "h-after=applied 84 0",
        // Runs of an item's facts: the same facts applied on both sides, whatever each refreshed.
        "r-import=applied 117 33",
        "r-import-incumbent=33",
        "r-apart=applied 121 4",
        "r-apart-incumbent=4",
        "r-archived=applied 125 4",
        "r-archived-incumbent=4",
        "r-fan-out=applied 130 5",
        "r-fan-out-incumbent=5",
        "r-page=applied 230 100",
        "r-page-incumbent=100",
        "r-page-rest=applied 260 30",
        "r-page-rest-incumbent=30",
        // Two facts applied and two quarantined, with four waiting behind them.
        "r-refused=applied 268 8",
        "r-refused-incumbent=8",
        'r-blocked=[["catalog.item-run_b",3],["catalog.item-run_c",1]]',
        "r-retry-run_b=resolved 4 4",
        "r-retry-run_c=resolved 2 2",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
