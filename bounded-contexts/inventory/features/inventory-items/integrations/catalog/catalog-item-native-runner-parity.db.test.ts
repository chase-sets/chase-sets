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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as inventory } from "../../../../index";

const name = "catalog_item_runner_parity";
const identity = "inventory-catalog-item-projection";
const key = identity + ":catalog:v5";
const leaseName = "projection-group:inventory." + identity;
// The manifest's order, which the subscription keeps.
const eventTypes = [
  "catalog.catalog-item.created",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.published",
  "catalog.catalog-item.display-identity-resolved",
  "catalog.catalog-item.external-catalog-item-reference-linked",
  "catalog.catalog-item.external-catalog-item-reference-unlinked",
  "catalog.catalog-item.external-product-reference-linked",
  "catalog.catalog-item.external-product-reference-unlinked",
  "catalog.catalog-item.gtin-linked",
  "catalog.catalog-item.gtin-unlinked",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
  "catalog.blueprint.created",
  "catalog.blueprint.revised",
  "catalog.blueprint.dimensions-set",
  "catalog.blueprint.product-resolution-rules-set",
  "catalog.blueprint.published",
  "catalog.dimension.created",
  "catalog.dimension.revised",
  "catalog.dimension.option-added",
  "catalog.dimension.option-revised",
];
// The incumbent's handler order: the shared mirror's, then Inventory's own.
const handlerOrder = [
  "catalog.catalog-item.created",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
  "catalog.blueprint.created",
  "catalog.blueprint.revised",
  "catalog.blueprint.dimensions-set",
  "catalog.blueprint.product-resolution-rules-set",
  "catalog.blueprint.published",
  "catalog.dimension.created",
  "catalog.dimension.revised",
  "catalog.dimension.option-added",
  "catalog.dimension.option-revised",
  "catalog.catalog-item.display-identity-resolved",
  "catalog.catalog-item.external-product-reference-linked",
  "catalog.catalog-item.external-catalog-item-reference-linked",
  "catalog.catalog-item.external-product-reference-unlinked",
  "catalog.catalog-item.external-catalog-item-reference-unlinked",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.gtin-linked",
  "catalog.catalog-item.gtin-unlinked",
];
const mirrored = [
  "inventory_catalog_items",
  "inventory_catalog_blueprints",
  "inventory_catalog_dimensions",
  "inventory_catalog_dimension_options",
  "inventory_catalog_external_catalog_item_references",
  "inventory_catalog_external_product_references",
  "inventory_catalog_gtins",
];
const roles = ["catalog_source_reader", "catalog_target_writer", "catalog_lease_writer"] as const;
const schemas = [
  "catalog_events",
  "catalog_native",
  "catalog_control",
  "catalog_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_CATALOG_ITEM_RUNNER_URL,
    marker = process.env.INVENTORY_CATALOG_ITEM_RUNNER_MARKER,
    binary = process.env.INVENTORY_CATALOG_ITEM_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_CATALOG_ITEM_RUNNER_PG_MAJOR ?? "18";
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
  // Inventory's full schema: the mirror and channel SKU link tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(inventory));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO catalog_source_reader",
  );
  // A pass writes the mirror, reads and locks channel SKU fences and reopens
  // links; the replay-only reset clears only the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${mirrored.join(",")} TO catalog_target_writer;
        GRANT SELECT,UPDATE ON inventory_channel_sku_links,inventory_channel_sku_fences TO catalog_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO catalog_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO catalog_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO catalog_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO catalog_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Inventory's Catalog subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = inventory.createServices(createProjectionAwarePool(target), {});
  const matches = inventory.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(handlerOrder);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("inventory", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 5,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = inventory.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...inventory,
          eventSubscriptions: inventory.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the catalog mirror lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=5`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them and jsonb as stored text.
async function mirror(db: PgQueryable) {
  const rows = async (sql: string) => (await db.query(sql)).rows;
  return {
    items: await rows(
      `SELECT catalog_item_id,language_code,title,subtitle,blueprint_id,status,product_schema::text AS product_schema,
        card_variant,card_number,updated_at::text AS updated_at FROM inventory_catalog_items ORDER BY catalog_item_id`,
    ),
    blueprints: await rows(
      `SELECT blueprint_id,name,dimension_rules::text AS dimension_rules,canonical_dimension_order::text AS canonical_dimension_order,
        status,updated_at::text AS updated_at FROM inventory_catalog_blueprints ORDER BY blueprint_id`,
    ),
    dimensions: await rows(
      "SELECT dimension_id,name,updated_at::text AS updated_at FROM inventory_catalog_dimensions ORDER BY dimension_id",
    ),
    options: await rows(
      `SELECT option_id,dimension_id,code,label_i18n::text AS label_i18n,label,updated_at::text AS updated_at,applies_when::text AS applies_when
        FROM inventory_catalog_dimension_options ORDER BY option_id`,
    ),
    productReferences: await rows(
      `SELECT provider_key,external_key,catalog_item_id,selected_options::text AS selected_options,updated_at::text AS updated_at
        FROM inventory_catalog_external_product_references ORDER BY provider_key,external_key`,
    ),
    itemReferences: await rows(
      `SELECT provider_key,external_key,catalog_item_id,updated_at::text AS updated_at
        FROM inventory_catalog_external_catalog_item_references ORDER BY provider_key,external_key`,
    ),
    gtins: await rows(
      "SELECT gtin,catalog_item_id,product_form,updated_at::text AS updated_at FROM inventory_catalog_gtins ORDER BY gtin",
    ),
    links: await rows(
      `SELECT account_id,sku_id,state,reason,catalog_item_id,dimension_id,question_options::text AS question_options,product_id,
        attempts,claim_generation,next_attempt_at::text AS next_attempt_at,revision,updated_at::text AS updated_at
        FROM inventory_channel_sku_links ORDER BY account_id,sku_id`,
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
// runner records a fixed rejection, the incumbent its own message.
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
        if (!(await done)) throw new Error("catalog mirror runner exited without receipt");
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
  "replays stored Catalog facts natively with the incumbent's mirror, schemas, card evidence reopenings, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog item fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_catalog_fixture",
        audit: { performedByUserId: "usr_catalog", forAccountId: "acc_catalog" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const item = (id: string) => "catalog.item-" + id;
      const blueprint = (id: string) => "catalog.blueprint-" + id;
      const dimension = (id: string) => "catalog.dimension-" + id;
      // Channel SKU links the card evidence reopens: two decided for itm_1,
      // one already matching, and one for another item.
      for (const db of [native, inc]) {
        await db.query(
          `INSERT INTO inventory_channel_sku_fences (account_id,provider_key,sku_id)
           VALUES ('acc_1','tcgplayer','11'),('acc_1','tcgplayer','12'),('acc_1','tcgplayer','13'),('acc_2','tcgplayer','21')`,
        );
        await db.query(
          `INSERT INTO inventory_channel_sku_links (account_id,provider_key,sku_id,connection_id,evidence_digest,listing,state,reason,
             catalog_item_id,dimension_id,question_options,product_id,next_attempt_at,updated_at)
           VALUES ('acc_1','tcgplayer','11','con','${"a".repeat(64)}','{}','matched',NULL,'itm_1',NULL,'[]','itm_1::',
                    '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
                  ('acc_1','tcgplayer','12','con','${"b".repeat(64)}','{}','needs-you','printing','itm_1','dim_finish','["opt_holo"]',NULL,
                    '2026-01-01T00:00:00Z','2099-01-01T00:00:00Z'),
                  ('acc_1','tcgplayer','13','con','${"c".repeat(64)}','{}','matching',NULL,'itm_1',NULL,'[]',NULL,
                    '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
                  ('acc_2','tcgplayer','21','con','${"d".repeat(64)}','{}','matched',NULL,'itm_2',NULL,'[]','itm_2::',
                    '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
        );
      }
      const ts = (db = inc, c = otherControl, owner = "catalog-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await mirror(native)).toEqual(await mirror(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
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
        // Dimensions and options: localized names in jsonb's key order (`en`
        // before ` en`, so the later ` en` wins), a missing name, option
        // labels as text, as an entry list with repeated locales, as a map
        // with regional locales, and `label ?? labels`.
        await appendTo(dimension("dim_finish"), "catalog.dimension.created", {
          dimensionId: "dim_finish",
          name: { defaultLocale: "en", values: { en: "Finish", " en": " Surface ", "zh-hant-tw": "x" } },
        });
        await appendTo(dimension("dim_grade"), "catalog.dimension.created", {
          dimensionId: "dim_grade",
          name: "Grade",
        });
        await appendTo(dimension("dim_lang"), "catalog.dimension.created", { dimensionId: "dim_lang" });
        await appendTo(dimension("dim_finish"), "catalog.dimension.option-added", {
          optionId: "opt_holo",
          code: "holo",
          label: " Holo ",
          // Kept by the revision below, which does not name them.
          appliesWhen: [{ dimensionId: "dim_grade", optionIds: ["opt_psa"] }, { dimensionId: "dim_lang" }],
        });
        await appendTo(dimension("dim_finish"), "catalog.dimension.option-added", {
          optionId: "opt_rev",
          code: "rev",
          labels: [
            { locale: "EN", value: "Rev" },
            { locale: "ja", value: "R" },
            { locale: "en", value: " Reverse " },
            { locale: "fr" },
            7,
          ],
        });
        await appendTo(dimension("dim_grade"), "catalog.dimension.option-added", {
          optionId: "opt_psa",
          code: "psa-10",
          label: { values: { "EN-us": "PSA 10", "sr-latn": "x", de: "  " } },
          appliesWhen: [],
        });
        // Blueprints: rules with a required flag, an applicability clause and a
        // missing option; an order with a number and an unnamed dimension; a
        // blueprint whose rules are not an array.
        await appendTo(blueprint("bp_cards"), "catalog.blueprint.created", { blueprintId: "bp_cards", name: "Cards" });
        await appendTo(blueprint("bp_cards"), "catalog.blueprint.dimensions-set", {
          dimensionRules: [
            { dimensionId: "dim_finish", required: true, allowedOptionIds: ["opt_holo", "opt_rev", "opt_missing"] },
            {
              dimensionId: "dim_grade",
              appliesWhen: [{ dimensionId: "dim_finish", optionIds: ["opt_holo"] }, { dimensionId: "dim_lang" }],
              allowedOptionIds: ["opt_psa"],
              weight: 1.5e300,
            },
          ],
        });
        await appendTo(blueprint("bp_cards"), "catalog.blueprint.product-resolution-rules-set", {
          canonicalDimensionOrder: ["dim_finish", 4, "dim_grade", "dim_unnamed"],
        });
        await appendTo(blueprint("bp_cards"), "catalog.blueprint.published", {});
        await appendTo(blueprint("bp_flat"), "catalog.blueprint.created", {
          blueprintId: "bp_flat",
          name: { values: {} },
        });
        await appendTo(blueprint("bp_flat"), "catalog.blueprint.dimensions-set", { dimensionRules: "none" });
        // Items: created with localized text, a numeric id and a blank
        // subtitle; assigned, published, renamed by display identity,
        // retired and archived.
        await appendTo(item("itm_1"), "catalog.catalog-item.created", {
          itemId: "itm_1",
          languageCode: null,
          title: { values: { en: " Pikachu " } },
          subtitle: "  Base Set ",
        });
        await appendTo(item("itm_2"), "catalog.catalog-item.created", {
          itemId: "itm_2",
          languageCode: "ja",
          title: "Raichu",
          subtitle: "   ",
        });
        await appendTo(item("42"), "catalog.catalog-item.created", { itemId: 42, title: "Numbered" });
        await appendTo(item("itm_1"), "catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_cards" });
        await appendTo(item("itm_2"), "catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_flat" });
        await appendTo(item("42"), "catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_none" });
        await appendTo(item("itm_1"), "catalog.catalog-item.published", {});
        await appendTo(item("itm_2"), "catalog.catalog-item.display-identity-resolved", {
          catalogItemId: "itm_2",
          title: "Raichu Holo",
          subtitle: " Jungle ",
        });
        await appendTo(item("42"), "catalog.catalog-item.retired", {});
        await appendTo(item("42"), "catalog.catalog-item.archived", {});
        // A dimension rename and an option revision refresh every assigned item's schema.
        await appendTo(dimension("dim_grade"), "catalog.dimension.revised", { name: "Grading" });
        await appendTo(dimension("dim_finish"), "catalog.dimension.option-revised", {
          optionId: "opt_holo",
          code: "holo",
          label: null,
          labels: "Holofoil",
        });
        await appendTo(blueprint("bp_cards"), "catalog.blueprint.revised", {
          name: { values: { en: "Trading cards" } },
        });
        // References, GTINs and card evidence: a change reopens the item's
        // decided links once; the same value, a blank value and another field do not.
        await appendTo(item("itm_1"), "catalog.catalog-item.external-product-reference-linked", {
          providerKey: "pricing",
          externalKey: 77,
          selectedOptions: [{ dimensionId: "dim_finish", optionId: "opt_holo" }],
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.external-product-reference-linked", {
          providerKey: "pricing",
          externalKey: "x",
          selectedOptions: "none",
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.external-catalog-item-reference-linked", {
          providerKey: "pricing",
          externalKey: "c1",
        });
        await appendTo(item("itm_2"), "catalog.catalog-item.external-catalog-item-reference-linked", {
          providerKey: "pricing",
          externalKey: "c2",
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.external-product-reference-unlinked", {
          providerKey: "pricing",
          externalKey: "x",
        });
        await appendTo(item("itm_2"), "catalog.catalog-item.external-catalog-item-reference-unlinked", {
          providerKey: "pricing",
          externalKey: "c2",
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.gtin-linked", { gtin: "0001", productForm: "single" });
        await appendTo(item("itm_2"), "catalog.catalog-item.gtin-linked", { gtin: "0002" });
        await appendTo(item("itm_2"), "catalog.catalog-item.gtin-unlinked", { gtin: "0002" });
        await appendTo(item("itm_1"), "catalog.catalog-item.field-value-set", {
          fieldId: "fld_seed_card_variant",
          value: " Holo ",
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.field-value-set", {
          fieldId: "fld_seed_card_variant",
          value: "Holo",
        });
        await appendTo(item("itm_2"), "catalog.catalog-item.field-value-set", {
          fieldId: "fld_seed_card_number",
          value: "  ",
        });
        await appendTo(item("itm_2"), "catalog.catalog-item.field-value-set", {
          fieldId: "fld_seed_card_number",
          value: 58,
        });
        await appendTo(item("itm_1"), "catalog.catalog-item.field-value-set", { fieldId: "fld_other", value: "x" });
        // An unsubscribed type is read by neither side.
        await appendTo(item("itm_1"), "catalog.catalog-item.metadata-revised", { title: "ignored" });
        note("a", await probe());
        await ts();
        await parity();
        const rows = await mirror(native);
        expect(rows.links.map((l) => [l.sku_id, l.state, l.claim_generation])).toEqual([
          ["11", "matching", "1"],
          ["12", "matching", "1"],
          ["13", "matching", "0"],
          ["21", "matched", "0"],
        ]);
        expect(rows.dimensions.find((d) => d.dimension_id === "dim_finish")?.name).toBe("Surface");
        const schema = JSON.parse(rows.items.find((i) => i.catalog_item_id === "itm_1")!.product_schema as string);
        expect(schema.dimensions[1].dimensionName).toBe("Grading");
        expect(schema.dimensions[0].allowedOptions[0].label).toBe("Holofoil");
        console.info("a: mirror rows, localized text, schemas and their refreshes, references, GTINs, card evidence");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await appendTo(item("itm_2"), "catalog.catalog-item.published", {});
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-incumbent" });
        await appendTo(item("itm_2"), "catalog.catalog-item.field-value-cleared", { fieldId: "fld_seed_card_number" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay in place and
        // settle revision 1, as the incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 with the incumbent's mirror");

        // An operator's rebuild replays even a current group.
        const kept = await mirror(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await mirror(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The incumbent's own throws (a stream without the prefix, a locale
        // normalizeLocaleCode rejects, a subtitle without trim) and PostgreSQL
        // rejections (a missing dimension id or option code) quarantine their
        // streams on both sides, deferring a stream's later facts, while
        // another stream keeps moving.
        await appendTo("catalog.thing-itm_1", "catalog.catalog-item.published", {});
        await appendTo(blueprint("bp_jp"), "catalog.blueprint.created", {
          blueprintId: "bp_jp",
          name: { values: { jp: "x" } },
        });
        await appendTo(item("itm_s"), "catalog.catalog-item.display-identity-resolved", {
          catalogItemId: "itm_s",
          title: "T",
          subtitle: 5,
        });
        await appendTo(dimension("dim_none"), "catalog.dimension.created", { name: "No id" });
        await appendTo(dimension("dim_none"), "catalog.dimension.created", { dimensionId: "dim_none", name: "Later" });
        await appendTo(dimension("dim_finish"), "catalog.dimension.option-added", { optionId: "opt_nocode" });
        await appendTo(item("itm_1"), "catalog.catalog-item.gtin-linked", { gtin: "0003" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: blueprint("bp_jp") }));
        note("d-retry-none", await probe({ retry: item("itm_none") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "catalog-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(blueprint("bp_jp"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: thrown errors and PostgreSQL rejections quarantine the same streams; retries match");

        // An array bound directly, which node-postgres binds as a PostgreSQL
        // array literal, and stored rules the native schema build refuses
        // (the incumbent throws on the null rule and quarantines): the native
        // runner stalls the group at the first without writing, and the
        // incumbent applies both its own way on handback.
        {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await appendTo(item("itm_1"), "catalog.catalog-item.gtin-linked", { gtin: ["a", "b"] });
          await appendTo(blueprint("bp_flat"), "catalog.blueprint.dimensions-set", { dimensionRules: [null] });
          note("c-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no row.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await mirror(native)).gtins.map((g) => g.gtin)).not.toContain('{"a","b"}');
          note("c-incumbent", String((await ts(native, control, "catalog-incumbent")).processed));
          note("c-resume", await probe());
          await ts();
          await parity();
          expect((await mirror(native)).gtins.map((g) => g.gtin)).toContain('{"a","b"}');
        }
        console.info(
          "c: an array bind and an unsupported rule shape stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the array fact in
        // history: both replay in place and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("e: replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 40 39",
        "b-incumbent=1",
        "b-native=applied 42 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 42 0",
        "g-steps=reset,completed",
        "g-after=applied 42 0",
        "d=applied 49 7",
        'd-blocked=[["catalog.blueprint-bp_jp",0],["catalog.dimension-dim_finish",0],["catalog.dimension-dim_none",1],["catalog.item-itm_s",0],["catalog.thing-itm_1",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        "c-native=page refused",
        "c-incumbent=2",
        "c-resume=applied 51 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-catalog-item-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);
