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

const name = "catalog_admin_item_runner_parity";
const identity = "catalog-admin-catalog-item-projection";
const adminIdentity = identity;
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
// The projections whose tables the handlers read, run by their incumbents on each target.
const sourceIdentities = [
  "catalog-item-projection",
  "catalog-blueprint-projection",
  "catalog-category-projection",
  "catalog-field-projection",
  "catalog-reference-data-projection",
  "catalog-display-template-projection",
];
const eventTypes = [
  "catalog.blueprint.archived",
  "catalog.blueprint.deprecated",
  "catalog.blueprint.published",
  "catalog.blueprint.revised",
  "catalog.catalog-item.aliases-resolved",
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
  "catalog.catalog-item.image-fallback-cleared",
  "catalog.catalog-item.image-fallback-set",
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.metadata-revised",
  "catalog.catalog-item.product-asset-sets-set",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.tags-set",
  "catalog.category.archived",
  "catalog.category.created",
  "catalog.category.deprecated",
  "catalog.category.published",
  "catalog.category.revised",
  "catalog.display-template.archived",
  "catalog.display-template.created",
  "catalog.display-template.deprecated",
  "catalog.display-template.published",
  "catalog.display-template.revised",
  "catalog.field.activated",
  "catalog.field.archived",
  "catalog.field.configured",
  "catalog.field.created",
  "catalog.field.deprecated",
  "catalog.reference-record.aliases-resolved",
  "catalog.reference-record.archived",
  "catalog.reference-record.created",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.published",
  "catalog.reference-record.revised",
];
const roles = ["item_source_reader", "item_target_writer", "item_lease_writer"] as const;
const schemas = ["item_events", "item_native", "item_control", "item_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CATALOG_ADMIN_ITEM_RUNNER_URL,
    marker = process.env.CATALOG_ADMIN_ITEM_RUNNER_MARKER,
    binary = process.env.CATALOG_ADMIN_ITEM_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_ADMIN_ITEM_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_admin_item_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_admin_item_runner_parity$/u.test(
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
    throw new Error("invalid catalog admin item runner fixture");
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
          [name, "catalog-admin-item-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql(catalogModule));
    // The handlers read item and reference record histories from the event
    // store beside their read model, which one Catalog database holds.
    await target.query("ALTER TABLE event_store_events RENAME TO event_store_events_unused");
    await target.query("CREATE VIEW event_store_events AS SELECT * FROM item_events.event_store_events");
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO item_source_reader",
  );
  // A pass reads histories, items and what their pages and display identities
  // name; writes a created item's parent row, identities, recompute work, both
  // pages and the realtime outbox; and recovery truncates the pages. The reset
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON event_store_events,catalog_blueprints,catalog_fields,catalog_categories,catalog_reference_records,catalog_display_templates,catalog_item_aliases,catalog_reference_record_aliases,catalog_external_product_references,catalog_external_catalog_item_references TO item_target_writer;
        GRANT SELECT,INSERT ON catalog_items TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON catalog_item_display_identities,catalog_item_display_identity_recompute_work TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON catalog_admin_catalog_item_list_pages,catalog_admin_catalog_item_detail_pages TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO item_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO item_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO item_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO item_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each Catalog subscription from its handler set: the admin
// item pages', and the projections' whose tables it reads. The runner reads its
// source from a separate schema here so the native side can hold a read-only
// source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, identity = adminIdentity) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  const admin = identity === adminIdentity;
  if (admin) {
    expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
    expect(set.inlineApply).not.toBe(true);
    // The handler set lists its handlers' types; the worker's local
    // subscription defaults the prefix to the context's own.
    expect(set.eventTypes).toEqual(eventTypes);
    expect(set.streamPrefixes).toBeUndefined();
  }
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
  expect(runner.checkpointKey).toBe(identity + ":catalog:v1");
  const groups = admin ? catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity) : [];
  if (admin) expect(groups).toHaveLength(1);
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
  if (admin)
    expect(group).toMatchObject({
      resetStrategy: "truncate-owned-tables",
      projectionRevision: 1,
      ownedTables: ["catalog_admin_catalog_item_list_pages", "catalog_admin_catalog_item_detail_pages"],
    });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the lease " + lease);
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
// Every column of the tables a pass writes but the recompute work's `now()`
// times. Timestamps as the server renders them; jsonb as its normalized text.
const written = {
  items: ["catalog_items", "catalog_item_id", []],
  list: ["catalog_admin_catalog_item_list_pages", "catalog_item_id", []],
  detail: ["catalog_admin_catalog_item_detail_pages", "catalog_item_id", []],
  identities: ["catalog_item_display_identities", "catalog_item_id,language_code", []],
  work: [
    "catalog_item_display_identity_recompute_work",
    "catalog_item_id",
    ["available_at", "created_at", "updated_at"],
  ],
} as const;
type StoredRow = Record<string, string | null>;
async function rows(db: PgQueryable) {
  const out = {} as Record<keyof typeof written, StoredRow[]>;
  for (const [label, [table, order, clocks]] of Object.entries(written)) {
    const { rows: columns } = await db.query<{ name: string }>(
      `SELECT attname AS name FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped
        AND attname<>ALL($2::text[]) ORDER BY attname`,
      [table, clocks],
    );
    expect(columns.length).toBeGreaterThan(8);
    out[label as keyof typeof written] = (
      await db.query<StoredRow>(
        `SELECT ${columns.map((c) => `${c.name}::text AS ${c.name}`).join(",")} FROM ${table} ORDER BY ${order}`,
      )
    ).rows;
  }
  return out;
}
// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
type Told = Awaited<ReturnType<typeof outbox>>[number];
/** Facts of an item that may leave their refresh and their patch to the next one. */
const leaves = (kind: string) =>
  kind.startsWith("catalog.catalog-item.") && !/\.(created|aliases-resolved|draft-removed)$/u.test(kind);
type Patch = Readonly<{ changes: readonly Readonly<{ value: Readonly<{ eventType: string }> }>[] }>;
const kindOf = (told: Told) => String((told.payload as Patch).changes[0]?.value.eventType);
/**
 * The incumbent's patches without those that the native runner left to the item's next one, which it
 * has to have told or left in turn, and how many it left.
 */
function toldAtLast(incumbents: readonly Told[], natives: readonly Told[]) {
  const id = (told: Told) => told.position + " " + told.patch_key;
  const told = new Set(natives.map(id));
  let left = 0;
  const kept = incumbents.filter((patch, i) => {
    if (told.has(id(patch))) return true;
    const next = incumbents.slice(i + 1).find((later) => later.patch_key === patch.patch_key);
    const isLeft =
      next !== undefined &&
      leaves(kindOf(patch)) &&
      leaves(kindOf(next)) &&
      kindOf(next) !== "catalog.catalog-item.metadata-revised";
    if (isLeft) left += 1;
    return !isLeft;
  });
  return { kept, left };
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications WHERE projection_key=$1 ORDER BY global_position",
      [key],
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-admin-item-runner-"));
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
        if (!(await done)) throw new Error("catalog admin item runner exited without receipt");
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
  "refreshes admin catalog item pages and display identities natively with the incumbent's rows, realtime patches, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog admin item fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const targets = [
        [inc, otherControl],
        [native, control],
      ] as const;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_admin_item_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      type Payload = Record<string, unknown>;
      async function appendTo(streamId: string, type: string, payload: Payload) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const text = (id: string) => ({ key: "key_" + id, name: "Name " + id, description: "About " + id });
      const english = (en: string) => ({ defaultLocale: "en", values: { en } });
      const itemStream = (id: string) => "catalog.item-" + id;
      const create = (id: string, payload: Payload = {}, streamId = itemStream(id)) =>
        appendTo(streamId, "catalog-item.created", {
          itemId: id,
          languageCode: "en",
          title: "Title " + id,
          subtitle: null,
          description: "About " + id,
          ...payload,
        });
      const change = (id: string, type: string, payload: Payload = {}, streamId = itemStream(id)) =>
        appendTo(streamId, "catalog-item." + type, payload);
      const setField = (id: string, fieldId: string, value?: unknown) =>
        change(id, "field-value-set", { fieldId, value });
      const field = (id: string, key: string, type = "created") =>
        appendTo("catalog.field-" + id, "field." + type, {
          fieldId: id,
          ...text(id),
          key,
          valueType: "string",
          behavior: { filterable: false, searchable: false, sortable: false },
          ...(type === "configured" ? { name: "Configured " + id } : {}),
        });
      const category = (id: string, type = "created", payload: Payload = {}) =>
        appendTo("catalog.category-" + id, "category." + type, {
          categoryId: id,
          ...text(id),
          parentCategoryId: null,
          displayOrder: 1,
          ...payload,
        });
      const blueprint = (id: string, type = "created", payload: Payload = {}) =>
        appendTo("catalog.blueprint-" + id, "blueprint." + type, { blueprintId: id, ...text(id), ...payload });
      const record = (id: string, type = "created", payload: Payload = {}) =>
        appendTo("catalog.reference-record-" + id, "reference-record." + type, {
          referenceRecordId: id,
          typeKey: "expansion",
          key: id,
          name: english("Record " + id),
          description: "",
          attributes: {},
          relationships: [],
          ...payload,
        });
      const template = (id: string, type = "created", payload: Payload = {}) =>
        appendTo("catalog.display-template-" + id, "display-template." + type, {
          displayTemplateId: id,
          key: "key_" + id,
          name: english("Name " + id),
          description: english("About " + id),
          target: { kind: "global" },
          priority: 0,
          titleTemplate: "{item.title}",
          subtitleTemplate: null,
          requiredFieldKeys: [],
          ...payload,
        });
      // An accepted alias on both sides: the alias review projections are not
      // part of this fixture, only the tables the handlers read.
      const alias = async (table: string, target: Payload, aliasText: string, aliasType: string) => {
        const row: Payload = {
          alias_hash: table + aliasText,
          ...target,
          alias_text: aliasText,
          normalized_alias_text: aliasText.toLowerCase(),
          alias_language_code: "en",
          alias_type: aliasType,
          confidence: "exact",
          review_status: "accepted",
          provider_key: "prov",
          source_category: "c",
          source_profile_key: "p",
          source_profile_version: "1",
          mapping_fingerprint: "m",
          policy_version: "1",
        };
        const names = Object.keys(row);
        for (const [db] of targets)
          await db.query(
            `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
            Object.values(row),
          );
      };
      // The admin pages' incumbent on a target, under its own lease.
      const ts = (db: PgTransactionalPool = inc, c: PgQueryable = otherControl) =>
        leased(c, "catalog-admin-item-incumbent", (ctx) =>
          incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      // The same, answering a throw's message instead of throwing it.
      const tsMessage = (db: PgTransactionalPool = inc, c: PgQueryable = otherControl) =>
        ts(db, c).then(
          (r) => "processed " + r.processed,
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      // The source projections' incumbents, which write what the pages read.
      const sources = async () => {
        for (const [db, c] of targets)
          for (const sourceIdentity of sourceIdentities)
            await leased(
              c,
              "catalog-source-incumbent",
              (ctx) => incumbent(db, source, sourceIdentity).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
              "projection-group:catalog." + sourceIdentity,
            );
      };
      for (const [db, c] of targets) {
        await leased(c, "catalog-admin-item-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
        for (const sourceIdentity of sourceIdentities)
          await leased(
            c,
            "catalog-source-setup",
            (ctx) => rebuildProjectionGroup(incumbent(db, source, sourceIdentity).group, ctx),
            "projection-group:catalog." + sourceIdentity,
          );
      }
      // A replay finds most patches recorded already. It records those that the first run left to a
      // later fact where that one is in another transaction now, and the newest of them leads its topic.
      let isReplayed = false;
      const headOf = (head: Awaited<ReturnType<typeof heads>>[number]) =>
        isReplayed && head.topic === "catalog:admin:catalog-items" ? { topic: head.topic } : head;
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        const told = await outbox(native);
        expect(told).toEqual(toldAtLast(await outbox(inc), told).kept);
        expect((await heads(native)).map(headOf)).toEqual((await heads(inc)).map(headOf));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const stored = async (table: keyof typeof written, id: string) =>
        (await rows(native))[table].find((r) => r.catalog_item_id === id);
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
      const sync = (db: PgTransactionalPool, c: PgQueryable) =>
        leased(c, "catalog-admin-item-incumbent", (ctx) => syncProjectionGroup(incumbent(db, source).group, ctx)).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        // Both sides apply what is stored and must agree.
        const both = async (label: string) => {
          note(label, await probe());
          note(label + "-incumbent", await tsMessage());
          await parity();
        };
        note("empty", await probe());
        // Fields, categories, two related records, a blueprint, a blueprint
        // and a global template; an item through its whole lifecycle, one
        // with other locales, a snake-case reference and two aliases, a draft
        // removed, one whose creation names no id, a creation under another
        // stream family, and facts the stream and type filters skip.
        await field("fld_name", "card-name");
        await field("fld_num", "card-number");
        await field("fld_set", "expansion");
        await category("cat_a");
        await category("cat_b", "created", { name: { defaultLocale: "fr", values: { fr: "Carte" } } });
        await record("ref_series", "created", { typeKey: "series", name: english("Original") });
        await record("ref_set", "created", {
          name: { defaultLocale: "en", values: { en: "Base Set", ja: "B" } },
          attributes: { "printed-card-count": 102, nested: { n: 1.5 } },
          relationships: [
            { relationshipType: "series", referenceId: "ref_series", extra: true },
            { relationshipType: "series", referenceId: "ref_gone" },
          ],
        });
        await blueprint("bp_a");
        await blueprint("bp_a", "published");
        await template("tpl_card", "created", {
          target: { kind: "blueprint", id: "bp_a" },
          titleTemplate: "{field.card-name} {field.card-number}[/{reference.expansion.attributes.printed-card-count}]",
          subtitleTemplate: "{reference.expansion.name}: {reference.series.name}",
          requiredFieldKeys: ["card-name", "card-number", "expansion"],
        });
        await template("tpl_card", "published");
        await template("tpl_all");
        await template("tpl_all", "published");
        await create("i_a", { subtitle: " Sub " });
        await change("i_a", "blueprint-assigned", { blueprintId: "bp_a" });
        await setField("i_a", "fld_name", english(" Charizard "));
        await setField("i_a", "fld_num", 5);
        await setField("i_a", "fld_num", 4);
        await setField("i_a", "fld_set", { referenceId: "ref_set" });
        await setField("i_a", "fld_lost");
        await setField("i_a", "fld_gone", { n: 1.5, e: 1e21, s: "\u00e9\u2028" });
        await change("i_a", "field-value-cleared", { fieldId: "fld_none" });
        await change("i_a", "category-assigned", { categoryId: "cat_b" });
        await change("i_a", "category-assigned", { categoryId: "cat_a" });
        await change("i_a", "category-assigned", { categoryId: "cat_gone" });
        await change("i_a", "category-removed", { categoryId: "cat_none" });
        await change("i_a", "tags-set", { tags: ["holo", "1st"] });
        await change("i_a", "image-urls-set", { imageUrls: ["https://cdn.example/a.png"] });
        await change("i_a", "product-asset-sets-set", { productAssetSets: [{ productId: "p", assets: [] }] });
        await change("i_a", "image-fallback-set", { imageFallback: { kind: "art", b: [1] } });
        await change("i_a", "external-product-reference-linked", {
          providerKey: "prov",
          externalKey: "x1",
          selectedOptions: [{ dimensionId: "d", optionId: "o" }],
        });
        await change("i_a", "external-catalog-item-reference-linked", { providerKey: "prov", externalKey: "y1" });
        await change("i_a", "external-catalog-item-reference-linked", { providerKey: "prov", externalKey: "y2" });
        await change("i_a", "external-catalog-item-reference-unlinked", { providerKey: "prov", externalKey: "y2" });
        await change("i_a", "published", { blueprintId: "bp_a" });
        await create("i_b", {
          languageCode: "EN-gb",
          title: { defaultLocale: "fr", values: { fr: "Titre", en: "T" } },
        });
        await setField("i_b", "fld_set", { reference_record_id: "ref_series" });
        await setField("i_b", "fld_late", { referenceId: "ref_late" });
        await change("i_b", "metadata-revised", {
          title: { defaultLocale: "ja", values: { ja: "\u65e7\u88cf" } },
          subtitle: english("Second"),
          description: null,
          languageCode: "ja",
        });
        await change("i_b", "category-assigned", { categoryId: "cat_b" });
        await create("i_c");
        await change("i_c", "tags-set", { tags: ["gone"] });
        await change("i_c", "draft-removed");
        await create("i_d", { itemId: " " });
        await create("i_e", {}, "catalog.elsewhere-i_e");
        await create("i_z", {}, "catalogs.item-i_z");
        await change("i_a", "gtin-linked", { gtin: "0001", productForm: null });
        await change("i_a", "viewed");
        await sources();
        await both("a");
        expect(await quarantineDetail(native)).toMatchObject({ blocked: [], poison: [] });
        expect(await stored("list", "i_a")).toMatchObject({
          title: "Charizard 4/102",
          display_template_key: "key_tpl_card",
        });
        expect(await stored("detail", "i_a")).toMatchObject({
          status: "active",
          blueprint: '{"name": "Name bp_a", "blueprintId": "bp_a"}',
          tags: '["holo", "1st"]',
        });
        const detail = String((await stored("detail", "i_a"))!.field_values);
        for (const part of ['"fieldName": "Name fld_set"', '"fieldName": "fld_gone"', '"name": "Original"', "ref_gone"])
          expect(detail).toContain(part);
        expect(await stored("identities", "i_a")).toMatchObject({ resolution_status: "resolved" });
        expect(await stored("detail", "i_c")).toBeUndefined();
        // The incumbent's creation restores a removed draft's parent row.
        expect(await stored("items", "i_c")).toMatchObject({ status: "draft" });
        const patches = (await outbox(inc)).length;
        expect(patches).toBeGreaterThan(40);
        // The rest is left to a later fact of the same item, as `parity` has checked.
        expect((await outbox(native)).length).toBeLessThan(patches);
        expect((await outbox(native)).length).toBeGreaterThan(30);
        console.info("a: lifecycle, texts, fields, categories, references, templates, removal and filters");

        // Items whose facts the pages apply before the item projection does:
        // the creation writes the parent row, later facts read the history.
        await create("i_g", { title: "Early" });
        await change("i_g", "blueprint-assigned", { blueprintId: "bp_a" });
        await setField("i_g", "fld_name", "Early Bird");
        await both("p");
        expect(await stored("items", "i_g")).toMatchObject({ blueprint_id: null, source_stream_version: "1" });
        expect(await stored("list", "i_g")).toMatchObject({ blueprint_id: "bp_a", source_stream_version: "3" });
        await sources();
        console.info("p: pages ahead of the item projection come from the item's history");

        // A blueprint fact that would rewrite a page from an item row behind
        // it: both wait on it as transient, then refresh once the item
        // projection catches up.
        await change("i_g", "tags-set", { tags: ["late"] });
        await blueprint("bp_a", "revised", { name: "Card" });
        note("w-native", await probe());
        note("w-incumbent", await tsMessage());
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient" });
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await stored("list", "i_g")).toMatchObject({
          tags: '["late"]',
          blueprint: '{"name": "Name bp_a", "blueprintId": "bp_a"}',
        });
        await sources();
        await both("w-resume");
        expect(await stored("list", "i_g")).toMatchObject({
          tags: '["late"]',
          blueprint: '{"name": "Card", "blueprintId": "bp_a"}',
        });
        console.info("w: both wait for the item projection, then refresh");

        // Each dependents lookup on its own: blank what the page shows, then
        // send one fact only that lookup reaches the item through. The rows'
        // times gain microseconds, which node-postgres reads as whole
        // milliseconds.
        const sub = "+ interval '0.000789 seconds'";
        for (const [db] of targets) {
          await db.query(`UPDATE catalog_items SET updated_at = updated_at ${sub}`);
          await db.query(`UPDATE catalog_external_product_references SET updated_at = updated_at ${sub}`);
        }
        await alias(
          "catalog_reference_record_aliases",
          { reference_record_id: "ref_set", type_key: "expansion" },
          "Base",
          "set-equivalent",
        );
        await alias(
          "catalog_item_aliases",
          { catalog_item_id: "i_b", target_field: "title" },
          "Second Title",
          "official-equivalent",
        );
        await alias("catalog_item_aliases", { catalog_item_id: "i_b", target_field: "title" }, "Roman", "romanization");
        for (const [label, id, column, append, shown] of [
          ["blueprint", "i_a", "blueprint", () => blueprint("bp_a", "deprecated"), '"name": "Card"'],
          ["category", "i_b", "categories", () => category("cat_b", "revised", { name: "Kind" }), '"name": "Kind"'],
          [
            "field",
            "i_a",
            "field_values",
            () => field("fld_num", "card-number", "configured"),
            '"fieldName": "Configured fld_num"',
          ],
          [
            "related",
            "i_a",
            "field_values",
            () => record("ref_series", "revised", { typeKey: "series", name: english("First") }),
            '"name": "First"',
          ],
          [
            "late",
            "i_b",
            "field_values",
            () => record("ref_late", "created", { typeKey: "late" }),
            '"name": "Record ref_late"',
          ],
          ["record-alias", "i_a", "field_values", () => record("ref_set", "aliases-resolved"), "ref_set"],
          ["item-alias", "i_b", "categories", () => change("i_b", "aliases-resolved"), "cat_b"],
        ] as const) {
          for (const [db] of targets)
            await db.query(
              `UPDATE catalog_admin_catalog_item_detail_pages SET ${column} = ${column === "blueprint" ? "NULL" : "'[]'::jsonb"} WHERE catalog_item_id = $1`,
              [id],
            );
          await append();
          await sources();
          await both("d-" + label);
          expect(String((await stored("detail", id))![column])).toContain(shown);
        }
        expect(
          (
            await native.query(
              `SELECT extract(microseconds FROM i.updated_at)::bigint % 1000 AS sub, p.updated_at = date_trunc('milliseconds', i.updated_at) AS whole
              FROM catalog_items i JOIN catalog_admin_catalog_item_detail_pages p USING (catalog_item_id) WHERE catalog_item_id = 'i_a'`,
            )
          ).rows,
        ).toEqual([{ sub: "789", whole: true }]);
        note(
          "d-titles",
          JSON.stringify([(await stored("list", "i_a"))!.subtitle, (await stored("list", "i_b"))!.title]),
        );
        console.info("d: each dependents lookup alone restores the page it names, with aliases");

        // A template change queues its Blueprint's items and rewrites no page;
        // the next refresh shows it.
        await template("tpl_card", "revised", {
          target: { kind: "blueprint", id: "bp_a" },
          titleTemplate: "{field.card-name}",
        });
        await sources();
        await both("t");
        const renamed = (await rows(native)).work.filter((r) => r.reason === "display-template-changed");
        expect(renamed.map((r) => r.catalog_item_id)).toEqual(["i_a", "i_g"]);
        expect(await stored("list", "i_a")).toMatchObject({ title: "Charizard 4/102" });
        await blueprint("bp_a", "archived");
        await sources();
        await both("t-refresh");
        expect(await stored("list", "i_a")).toMatchObject({ title: "Charizard" });
        console.info("t: a template change queues recompute work only");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await change("i_b", "tags-set", { tags: ["b"] });
        await sources();
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-item-incumbent" });
        await ts();
        await change("i_b", "retired");
        await sources();
        const handedBack = await token(control);
        await both("b-native");
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-item-native" });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker truncates both page tables and replays every
        // fact, as the incumbent's sync does on its target.
        for (const [db] of targets) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "UPDATE catalog_admin_catalog_item_list_pages SET title = 'tampered', source_stream_version = 999",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await sync(inc, otherControl));
        await parity();
        expect(await stored("list", "i_a")).toMatchObject({ title: "Charizard" });
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncating replay settles revision 1");

        // An operator's rebuild truncates and replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await leased(otherControl, "catalog-admin-item-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await ts();
        await parity();
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: a stored creation with a null title read back from history,
        // one with no language (NULL in a page), a status change and a
        // blueprint under other stream families, a language that cannot be
        // normalized, a change to an item never created, and a reference
        // whose relationships hold null. A change to i_d, whose creation names
        // a blank id, does not match its history either. Each quarantines its
        // stream while i_b keeps moving.
        await create("q1", { title: null });
        await change("q1", "published");
        await change("q1", "tags-set", { tags: [] });
        await create("q2", { languageCode: undefined });
        await change("q2", "published");
        await change("q3", "published", {}, "catalog.itemx-q3");
        await create("q4", { languageCode: "jp" });
        await change("q5", "tags-set", { tags: [] });
        await appendTo("catalog.blueprints-q", "blueprint.revised", text("q"));
        // The only item naming this record is created after it, so the item is
        // held for it and the record is not.
        await record("ref_bad", "created", { relationships: [null] });
        await create("q6");
        await setField("q6", "fld_set", { referenceId: "ref_bad" });
        await change("q6", "tags-set", { tags: ["deferred"] });
        await change("i_d", "tags-set", { tags: ["blank"] });
        await change("i_b", "tags-set", { tags: ["moving"] });
        await sources();
        await both("q");
        expect(await stored("detail", "i_b")).toMatchObject({ tags: '["moving"]' });
        expect(await stored("detail", "i_d")).toMatchObject({ tags: "[]" });
        note(
          "q-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry re-applies the same fact: one still fails, and
        // one succeeds with its deferred fact once its record is repaired.
        const retry = async (label: string, id: string) => {
          note(label, await probe({ retry: itemStream(id) }));
          const retried = await leased(otherControl, "catalog-admin-item-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(itemStream(id), ctx),
          );
          note(label + "-incumbent", String(retried.state));
          await parity();
        };
        await retry("q-retry", "q4");
        await record("ref_bad", "revised");
        await sources();
        await both("q-repaired");
        await retry("q-resolved", "q6");
        expect(await stored("detail", "q6")).toMatchObject({ tags: '["deferred"]' });
        console.info("q: throws and rejections quarantine the same streams; retries match");

        // An array title and a numeric record id: the incumbent writes each;
        // the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        const stalledAt: number[] = [];
        for (const [label, append] of [
          ["k-title", () => create("k_c", { title: ["x"] })],
          ["k-record", () => record("k_r", "created", { referenceRecordId: 7 })],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = await quarantineDetail(native);
          const at = await append();
          stalledAt.push(at);
          const rowsBefore = await rows(native);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect(await quarantineDetail(native)).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control)).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await stored("list", "k_c")).toMatchObject({ title: "x" });
        console.info("k: array and number shapes stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: the native replay stops at the first stalled fact, and
        // neither side completes a rebuild over a blocked stream.
        for (const [db] of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        isReplayed = true;
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt[0]! - 1));
        for (const [db, c] of targets) note("e-incumbent", await sync(db, c));
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await generation(native)).toEqual(stalledGeneration);
        // The rows are edited directly here, standing in for retries after a fix.
        for (const [db, c] of targets) {
          await db.query("UPDATE event_projection_blocked_streams SET state='resolved' WHERE projection_key=$1", [key]);
          note("e-resolved", await sync(db, c));
        }
        expect(await generation(native)).toEqual({ state: "active", rebuilding: false, projection_revision: 1 });
        expect(await generation(inc)).toEqual(await generation(native));
        await parity();
        console.info("e: a replay over stalled facts stops natively and completes on handback");

        // A blueprint fact skips an item without a page, whose creation is
        // still ahead in a replay. Then one refresh of more items than the
        // runner reads at a time. The first reaches ref_deep only through ref_top: alone it shows no
        // alias of it, and it shows one once the last item of the same
        // refresh names ref_deep itself.
        await record("ref_deep", "created", { typeKey: "series" });
        await record("ref_top", "created", {
          relationships: [{ relationshipType: "series", referenceId: "ref_deep" }],
        });
        await alias(
          "catalog_reference_record_aliases",
          { reference_record_id: "ref_deep", type_key: "series" },
          "Deep",
          "set-equivalent",
        );
        await blueprint("bp_many");
        await template("tpl_many", "created", {
          target: { kind: "blueprint", id: "bp_many" },
          titleTemplate: "{reference.series.name}",
        });
        await template("tpl_many", "published");
        const many = async (from: number, to: number) => {
          for (const [db] of targets)
            await db.query(
              `INSERT INTO catalog_items (catalog_item_id,title,blueprint_id,field_values,updated_at)
                SELECT 'm_' || lpad(n::text, 4, '0'), 'Many', 'bp_many',
                  jsonb_build_array(jsonb_build_object('fieldId', 'fld_set', 'value', jsonb_build_object('referenceId', CASE n WHEN 1100 THEN 'ref_deep' ELSE 'ref_top' END))),
                  '2026-12-01T00:00:00Z'
                FROM generate_series($1::int, $2::int) n`,
              [from, to],
            );
        };
        const paged = async () => {
          for (const [db] of targets)
            await db.query(
              `INSERT INTO catalog_admin_catalog_item_list_pages (catalog_item_id)
                SELECT catalog_item_id FROM catalog_items WHERE blueprint_id = 'bp_many' ON CONFLICT DO NOTHING`,
            );
        };
        await many(1, 1);
        await blueprint("bp_many", "revised");
        await sources();
        await both("c-unpaged");
        expect(await stored("list", "m_0001")).toBeUndefined();
        // Queued by its template's own facts; a refresh would say "blueprint-changed".
        expect(await stored("work", "m_0001")).toMatchObject({ reason: "display-template-changed" });
        await paged();
        await blueprint("bp_many", "revised");
        await sources();
        await both("c-alone");
        expect(await stored("list", "m_0001")).toMatchObject({ title: "Record ref_deep" });
        await many(2, 1100);
        await paged();
        await blueprint("bp_many", "deprecated");
        await sources();
        await both("c-many");
        expect(await stored("list", "m_0001")).toMatchObject({ title: "Deep (Record ref_deep)" });
        expect((await rows(native)).list.filter((r) => r.title === "Deep (Record ref_deep)")).toHaveLength(1100);
        console.info("c: a refresh in chunks sees the aliases every item of it names");

        // The rest of what an item's history folds, and creations that name no
        // field or category.
        await create("i_h");
        const options = (...ids: string[]) => ids.map((id) => ({ dimensionId: "d" + id, optionId: "o" + id }));
        const product = (externalKey: string, linked: string, selectedOptions: Payload[]) =>
          change("i_h", "external-product-reference-" + linked, { providerKey: "prov", externalKey, selectedOptions });
        await product("h1", "linked", options("2", "1"));
        await product("h2", "linked", options("3"));
        await product("h2", "unlinked", options("3"));
        await change("i_h", "image-fallback-set", { imageFallback: { kind: "art" } });
        await change("i_h", "image-fallback-cleared");
        await change("i_h", "blueprint-assigned", { blueprintId: "bp_a" });
        await change("i_h", "published");
        await template("tpl_null", "created", { target: { kind: "blueprint", id: null }, priority: 9 });
        await template("tpl_null", "published");
        await change("i_h", "tags-set", { tags: ["h"] });
        await create("i_twice");
        await change("i_twice", "external-product-reference-linked", {
          providerKey: "prov",
          externalKey: "h3",
          selectedOptions: options("2", "1", "2"),
        });
        await appendTo("catalog.field-h", "field.created", { ...text("h"), fieldId: undefined });
        await appendTo("catalog.category-h", "category.created", { ...text("h"), categoryId: undefined });
        await both("h");
        const shown = String((await stored("detail", "i_h"))!.external_product_references);
        expect(shown).toMatch(/d1.*d2/u);
        expect(shown).not.toContain("h2");
        await sources();
        await blueprint("bp_a", "revised");
        await both("h-refresh");
        expect(await stored("list", "i_h")).toMatchObject({ tags: '["h"]' });
        note(
          "h-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.filter((b) => b.state !== "resolved").map((b) => b.stream_id),
          ),
        );
        console.info(
          "h: unlinked references, option order, a repeated dimension, cleared fallbacks and absent ids match",
        );

        // Consecutive facts of one item in a page: the native runner refreshes the
        // item for its creation and for the last one only. Every refresh stores
        // identities with one statement, which a trigger counts.
        for (const [i, [db]] of targets.entries()) {
          const schema = i === 0 ? "item_incumbent" : "item_native";
          await db.query(`CREATE TABLE refreshes (n int NOT NULL);
            INSERT INTO refreshes VALUES (0);
            CREATE FUNCTION count_refresh() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
              $$ BEGIN UPDATE ${schema}.refreshes SET n = n + 1; RETURN NULL; END $$;
            CREATE TRIGGER count_refresh AFTER INSERT ON catalog_item_display_identities
              FOR EACH STATEMENT EXECUTE FUNCTION count_refresh()`);
        }
        // Both sides apply what is stored; the refreshes of each.
        const refreshes = async (label: string) => {
          for (const [db] of targets) await db.query("UPDATE refreshes SET n = 0");
          await both(label);
          const [incumbents, natives] = await Promise.all(
            targets.map(async ([db]) => (await db.query<{ n: number }>("SELECT n FROM refreshes")).rows[0]!.n),
          );
          return { incumbents, natives };
        };
        const left = async () => toldAtLast(await outbox(inc), await outbox(native)).left;
        const leftBefore = await left();
        const imported = async (id: string) => {
          await create(id);
          await change(id, "blueprint-assigned", { blueprintId: "bp_a" });
          await setField(id, "fld_name", "Imported " + id);
          await setField(id, "fld_num", 7);
          await setField(id, "fld_set", { referenceId: "ref_set" });
          await change(id, "category-assigned", { categoryId: "cat_a" });
          await change(id, "image-urls-set", { imageUrls: ["https://cdn.example/r.png"] });
          await change(id, "image-fallback-set", { imageFallback: { kind: "art" } });
        };
        await imported("r_a");
        await imported("r_b");
        expect(await refreshes("r-run")).toEqual({ incumbents: 16, natives: 4 });
        // Each tells of itself when it is created and once more at its last fact.
        expect((await left()) - leftBefore).toBe(12);
        expect(await stored("list", "r_a")).toMatchObject({ title: "Imported r_a", source_stream_version: "8" });
        // Queued by the last fact that can change the item's identity, not by the last.
        expect(await stored("work", "r_a")).toMatchObject({
          source_event_type: "catalog.catalog-item.category-assigned",
        });
        // The same with the item projection ahead of the pages.
        await imported("r_c");
        await sources();
        expect(await refreshes("r-ahead")).toEqual({ incumbents: 8, natives: 2 });
        // Another stream's fact in between, and a revision that gives the item another
        // language: the identity in the language before it is the one just before it.
        await change("r_a", "tags-set", { tags: ["one"] });
        await change("r_b", "tags-set", { tags: ["two"] });
        await change("r_a", "tags-set", { tags: ["three"] });
        await setField("r_a", "fld_num", 8);
        // An identity has the time of its fact, to the millisecond, and the two are compared below.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await change("r_a", "metadata-revised", { title: "Umbenannt", languageCode: "de" });
        await change("r_a", "tags-set", { tags: ["four"] });
        expect(await refreshes("r-language")).toEqual({ incumbents: 6, natives: 4 });
        const languages = (await rows(native)).identities.filter((r) => r.catalog_item_id === "r_a");
        expect(languages.map((r) => r.language_code)).toEqual(["de", "en"]);
        expect(languages[0]!.resolved_at).not.toBe(languages[1]!.resolved_at);
        // A value naming a record that a later fact of the run replaces: the version that
        // still names it is refreshed too.
        await setField("r_b", "fld_set", { reference_record_id: "ref_series" });
        await setField("r_b", "fld_num", 9);
        await setField("r_b", "fld_set", { referenceId: "ref_set" });
        await change("r_b", "tags-set", { tags: ["five"] });
        expect(await refreshes("r-replaced")).toEqual({ incumbents: 4, natives: 2 });
        // The same with a record that refuses the item: the fact that names it is
        // quarantined on both sides, though the one after it would repair the item.
        await record("ref_worse", "created", { relationships: [null] });
        await change("r_c", "tags-set", { tags: ["kept"] });
        await setField("r_c", "fld_set", { referenceId: "ref_worse" });
        await setField("r_c", "fld_set", { referenceId: "ref_set" });
        await change("r_b", "tags-set", { tags: ["after"] });
        await sources();
        await both("r-refused");
        expect((await quarantineDetail(native)).blocked.find((b) => b.stream_id === itemStream("r_c"))).toMatchObject({
          first_blocked_stream_version: "10",
          deferred_event_count: 1,
        });
        expect(await stored("detail", "r_c")).toMatchObject({ tags: '["kept"]' });
        expect(await stored("detail", "r_b")).toMatchObject({ tags: '["after"]' });
        console.info("r: consecutive facts of one item refresh it once, with the incumbent's rows and quarantine");

        // A realtime patch whose outbox row, topic or topic head the database refuses: the
        // native runner sends those statements without waiting for each answer, and the
        // first refusal decides. A refusal quarantines the item's stream on both sides; one
        // that asks for another try does not.
        for (const [i, [db]] of targets.entries()) {
          const schema = i === 0 ? "item_incumbent" : "item_native";
          await db.query(`CREATE FUNCTION refuse_patch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
              DECLARE patched text;
              BEGIN
                SELECT patch_key INTO patched FROM ${schema}.realtime_projection_outbox WHERE outbox_id = NEW.outbox_id;
                IF patched LIKE '%-' || TG_ARGV[0] THEN RAISE EXCEPTION 'refused'; END IF;
                IF patched LIKE '%-s-busy' AND TG_ARGV[0] = 's-head' THEN RAISE EXCEPTION 'busy' USING ERRCODE = '40001'; END IF;
                RETURN NULL;
              END $$;
            CREATE TRIGGER refuse_patch AFTER INSERT ON realtime_projection_outbox
              FOR EACH ROW EXECUTE FUNCTION refuse_patch('s-row');
            CREATE TRIGGER refuse_patch AFTER INSERT ON realtime_projection_outbox_topics
              FOR EACH ROW EXECUTE FUNCTION refuse_patch('s-topic');
            CREATE TRIGGER refuse_patch AFTER INSERT OR UPDATE ON realtime_projection_topic_heads
              FOR EACH ROW EXECUTE FUNCTION refuse_patch('s-head')`);
        }
        for (const id of ["s-row", "s-topic", "s-head", "s-after"]) await create(id);
        await both("s-refused");
        note(
          "s-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => b.stream_id).filter((s) => String(s).includes("-s-")),
          ),
        );
        const refused = await quarantineDetail(native);
        await create("s-busy");
        note("s-busy", await probe());
        note("s-busy-incumbent", await tsMessage());
        for (const [db] of targets) expect(await quarantineDetail(db)).toEqual(refused);
        for (const [db] of targets) await db.query("DROP FUNCTION refuse_patch CASCADE");
        await both("s-resume");
        await retry("s-retry", "s-head");
        console.info("s: a patch's refused statement quarantines its stream, and a passing failure is tried again");

        // A template's fact queues the items it is for: those of its Blueprint, or every item.
        for (const [db] of targets)
          await db.query(`INSERT INTO catalog_items (catalog_item_id,title,blueprint_id,updated_at) VALUES
            ('v_none','V',NULL,'2026-12-01T00:00:00Z'),('v_one','V','bp_one','2026-12-01T00:00:00Z'),
            ('v_three','V','bp_three','2026-12-01T00:00:00Z'),('v_two','V','bp_two','2026-12-01T00:00:00Z')`);
        const unqueue = async () => {
          for (const [db] of targets) await db.query("DELETE FROM catalog_item_display_identity_recompute_work");
        };
        const noteQueued = async (label: string) => {
          const queued = (await rows(native)).work.map((r) => String(r.catalog_item_id));
          const own = queued.filter((id) => id.startsWith("v_"));
          note(label + "-queued", own.join(" ") + (queued.length > own.length ? " and others" : ""));
        };
        const only = (id: string) => ({ target: { kind: "blueprint", id } });
        const ends = (id: string, type: string) =>
          appendTo("catalog.display-template-" + id, "display-template." + type, {});
        for (const [label, append] of [
          ["created", () => template("tpl_v", "created", only("bp_one"))],
          ["published", () => ends("tpl_v", "published")],
          ["moved", () => template("tpl_v", "revised", only("bp_two"))],
          ["again", () => template("tpl_v", "revised", only("bp_two"))],
          ["wider", () => template("tpl_v", "revised", { target: { kind: "category", id: "cat_a" } })],
          ["back", () => template("tpl_v", "revised", only("bp_one"))],
          ["deprecated", () => ends("tpl_v", "deprecated")],
          ["archived", () => ends("tpl_v", "archived")],
          ["of-nobody", () => template("tpl_nobody", "created", only("bp_nobody"))],
          ["without-id", () => template("tpl_blank", "created", { target: { kind: "blueprint" } })],
          ["empty-id", () => template("tpl_empty", "created", only(""))],
          ["without-creation", () => ends("tpl_unmade", "published")],
        ] as const) {
          await unqueue();
          await append();
          await sources();
          await both("v-" + label);
          await noteQueued("v-" + label);
        }
        // Each fact of a run goes by what the template was for then, not by what it is for now.
        await unqueue();
        await template("tpl_w", "created", only("bp_one"));
        await template("tpl_w", "revised", only("bp_two"));
        await template("tpl_w", "revised", only("bp_three"));
        await ends("tpl_w", "deprecated");
        await sources();
        await both("v-at-once");
        await noteQueued("v-at-once");
        // One fact by the incumbent on the native target, and the next one by the runner again.
        await unqueue();
        await template("tpl_w", "revised", only("bp_one"));
        await sources();
        note("v-incumbent", String((await ts(native, control)).processed));
        await ts();
        await noteQueued("v-incumbent");
        await ends("tpl_w", "archived");
        await sources();
        await both("v-native");
        await noteQueued("v-native");
        console.info("v: a template queues the items it is for");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused pass is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS: string[] = [
  "empty=applied 0 0",
  "a=applied 48 44",
  "a-incumbent=processed 44",
  "p=applied 51 3",
  "p-incumbent=processed 3",
  "w-native=page refused",
  "w-incumbent=Catalog Item source projection is behind admin pages for: i_g.",
  "w-resume=applied 53 1",
  "w-resume-incumbent=processed 1",
  "d-blueprint=applied 54 1",
  "d-blueprint-incumbent=processed 1",
  "d-category=applied 55 1",
  "d-category-incumbent=processed 1",
  "d-field=applied 56 1",
  "d-field-incumbent=processed 1",
  "d-related=applied 57 1",
  "d-related-incumbent=processed 1",
  "d-late=applied 58 1",
  "d-late-incumbent=processed 1",
  "d-record-alias=applied 59 1",
  "d-record-alias-incumbent=processed 1",
  "d-item-alias=applied 60 1",
  "d-item-alias-incumbent=processed 1",
  'd-titles=["Base (Base Set): First","Second Title (旧裏)"]',
  "t=applied 61 1",
  "t-incumbent=processed 1",
  "t-refresh=applied 62 1",
  "t-refresh-incumbent=processed 1",
  "b-incumbent=1",
  "b-native=applied 64 1",
  "b-native-incumbent=processed 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 64 0",
  "g-steps=reset,completed",
  "g-after=applied 64 0",
  "q=applied 79 15",
  "q-incumbent=processed 15",
  'q-blocked=[["catalog.blueprints-q",0],["catalog.item-i_d",0],["catalog.item-q1",1],["catalog.item-q2",0],["catalog.item-q4",0],["catalog.item-q5",0],["catalog.item-q6",2],["catalog.itemx-q3",0]]',
  "q-retry=still blocked",
  "q-retry-incumbent=still-blocked",
  "q-repaired=applied 80 1",
  "q-repaired-incumbent=processed 1",
  "q-resolved=resolved",
  "q-resolved-incumbent=resolved",
  "k-title-native=page refused",
  "k-title-incumbent=1",
  "k-title-resume=applied 81 0",
  "k-record-native=page refused",
  "k-record-incumbent=1",
  "k-record-resume=applied 82 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-admin-catalog-item-projection' cannot complete rebuild with blocked streams.",
  "e-incumbent=Projection group 'catalog.catalog-admin-catalog-item-projection' cannot complete rebuild with blocked streams.",
  "e-resolved=completed",
  "e-resolved=completed",
  "c-unpaged=applied 88 5",
  "c-unpaged-incumbent=processed 5",
  "c-alone=applied 89 1",
  "c-alone-incumbent=processed 1",
  "c-many=applied 90 1",
  "c-many-incumbent=processed 1",
  "h=applied 105 15",
  "h-incumbent=processed 15",
  "h-refresh=applied 106 1",
  "h-refresh-incumbent=processed 1",
  'h-blocked=["catalog.item-i_twice"]',
  "r-run=applied 122 16",
  "r-run-incumbent=processed 16",
  "r-ahead=applied 130 8",
  "r-ahead-incumbent=processed 8",
  "r-language=applied 136 6",
  "r-language-incumbent=processed 6",
  "r-replaced=applied 140 4",
  "r-replaced-incumbent=processed 4",
  "r-refused=applied 145 5",
  "r-refused-incumbent=processed 5",
  "s-refused=applied 149 4",
  "s-refused-incumbent=processed 4",
  's-blocked=["catalog.item-s-head","catalog.item-s-row","catalog.item-s-topic"]',
  "s-busy=page refused",
  "s-busy-incumbent=busy",
  "s-resume=applied 150 1",
  "s-resume-incumbent=processed 1",
  "s-retry=resolved",
  "s-retry-incumbent=resolved",
  "v-created=applied 151 1",
  "v-created-incumbent=processed 1",
  "v-created-queued=v_one",
  "v-published=applied 152 1",
  "v-published-incumbent=processed 1",
  "v-published-queued=v_one",
  "v-moved=applied 153 1",
  "v-moved-incumbent=processed 1",
  "v-moved-queued=v_one v_two",
  "v-again=applied 154 1",
  "v-again-incumbent=processed 1",
  "v-again-queued=v_two",
  "v-wider=applied 155 1",
  "v-wider-incumbent=processed 1",
  "v-wider-queued=v_none v_one v_three v_two and others",
  "v-back=applied 156 1",
  "v-back-incumbent=processed 1",
  "v-back-queued=v_none v_one v_three v_two and others",
  "v-deprecated=applied 157 1",
  "v-deprecated-incumbent=processed 1",
  "v-deprecated-queued=v_one",
  "v-archived=applied 158 1",
  "v-archived-incumbent=processed 1",
  "v-archived-queued=v_one",
  "v-of-nobody=applied 159 1",
  "v-of-nobody-incumbent=processed 1",
  "v-of-nobody-queued=",
  "v-without-id=applied 160 1",
  "v-without-id-incumbent=processed 1",
  "v-without-id-queued=v_none v_one v_three v_two and others",
  "v-empty-id=applied 161 1",
  "v-empty-id-incumbent=processed 1",
  "v-empty-id-queued=v_none v_one v_three v_two and others",
  "v-without-creation=applied 162 1",
  "v-without-creation-incumbent=processed 1",
  "v-without-creation-queued=v_none v_one v_three v_two and others",
  "v-at-once=applied 166 4",
  "v-at-once-incumbent=processed 4",
  "v-at-once-queued=v_one v_three v_two",
  "v-incumbent=1",
  "v-incumbent-queued=v_one v_three",
  "v-native=applied 168 1",
  "v-native-incumbent=processed 1",
  "v-native-queued=v_one v_three",
];
