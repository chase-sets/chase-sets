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
import { syntheticPublication } from "@chase-sets/event-core-postgres/measure-publication-test-support";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalog } from "../../../index";

const name = "catalog_measure_resolution_runner_parity";
const projectionName = "catalog-product-measure-resolution";
const key = projectionName + ":catalog:v2";
const leaseName = "projection-group:catalog." + projectionName;
const eventTypes = [
  "catalog.catalog-item.published",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.category-removed",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
];
// The checkpoint the incumbent waits on before it reads an item's row.
const itemKey = "catalog-item-projection:catalog:v1";
const channel = "platform_event_store_commits";
const roles = [
  "catalog_measure_resolution_source_reader",
  "catalog_measure_resolution_target_writer",
  "catalog_measure_resolution_lease_writer",
] as const;
const schemas = [
  "catalog_measure_resolution_events",
  "catalog_measure_resolution_native",
  "catalog_measure_resolution_control",
  "catalog_measure_resolution_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_MEASURE_RESOLUTION_RUNNER_URL,
    marker = process.env.CATALOG_MEASURE_RESOLUTION_RUNNER_MARKER,
    binary = process.env.CATALOG_MEASURE_RESOLUTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_MEASURE_RESOLUTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_measure_resolution_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_measure_resolution_runner_parity$/u.test(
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
    throw new Error("invalid measure resolution runner fixture");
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
          [name, "catalog-measure-resolution-runner-parity:" + marker, roles, major],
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
  // Catalog's full schema, its event store among it: the reaction reads and
  // appends to Product Measure Publication streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(catalog));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO catalog_measure_resolution_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON catalog_items,catalog_blueprints,catalog_dimension_options,catalog_product_measure_profiles TO catalog_measure_resolution_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO catalog_measure_resolution_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO catalog_measure_resolution_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO catalog_measure_resolution_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO catalog_measure_resolution_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO catalog_measure_resolution_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO catalog_measure_resolution_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO catalog_measure_resolution_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Catalog's manifest and its Product
// Measure runtime; the runner reads its source from a separate schema here so
// the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalog.createServices(createProjectionAwarePool(target), {});
  const matches = catalog.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "catalog.product-measure-resolution",
    handlerKind: "reaction",
    sourceContextName: "catalog",
    subscriptionVersion: 2,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("catalog", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (catalog.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...catalog,
          eventSubscriptions: [],
          eventReactions: catalog.eventReactions?.filter((r) => r.reactionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the measure resolution lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=2`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      global_position: string;
      stream_id: string;
      event_type: string;
      payload: string;
      trace_id: string | null;
    }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; output_global_positions: string[] | null }>(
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
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-measure-resolution-runner-"));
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
        if (!(await done)) throw new Error("measure resolution runner exited without receipt");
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
  "publishes an item's Product measures natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing measure resolution fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const facts = createPostgresEventStore({ pool: source });
      const targets = [native, inc];
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_measure_resolution_fixture",
          audit: { performedByUserId: "usr_operator", forAccountId: "acc_operator" },
          ...extra,
        }) as EventStoreContext;
      const itemStream = (id: string) => "catalog.item-" + id;
      const publication = (id: string) => "catalog.product-measures-" + id;
      let head = 0;
      const append = async (id: string, type = "published", extra?: object, streamId = itemStream(id)) => {
        const [fact] = await facts.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: "catalog.catalog-item." + type, payload: {} }],
        });
        head = Number(fact!.globalPosition);
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of targets) await db.query(sql, values);
      };
      // What the Catalog Item projection records once it applied every fact so
      // far. Its rows are written here directly, the same on both targets.
      const itemsProjected = async () => {
        await onBoth(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
            VALUES ($1,'catalog-item-projection','catalog',1,$2,now())
            ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
          [itemKey, head],
        );
        await onBoth(
          `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
            VALUES ('subscription',$1,$2,now())
            ON CONFLICT (projection_kind,projection_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
          [itemKey, head],
        );
      };
      const happened = async (...input: Parameters<typeof append>) => {
        await append(...input);
        await itemsProjected();
      };
      type Row = Readonly<{ status?: string; blueprint?: string | null; categories?: unknown; fields?: unknown }>;
      const item = (
        id: string,
        { status = "active", blueprint = "bp_card", categories = ["cat_card"], fields = [] }: Row = {},
      ) =>
        onBoth(
          `INSERT INTO catalog_items (catalog_item_id,status,blueprint_id,category_ids,field_values) VALUES ($1,$2,$3,$4::text::jsonb,$5::text::jsonb)
            ON CONFLICT (catalog_item_id) DO UPDATE SET status=EXCLUDED.status,blueprint_id=EXCLUDED.blueprint_id,category_ids=EXCLUDED.category_ids,field_values=EXCLUDED.field_values`,
          [id, status, blueprint, JSON.stringify(categories), JSON.stringify(fields)],
        );
      const blueprint = (id: string, rules: unknown, order: unknown, status = "active") =>
        onBoth(
          `INSERT INTO catalog_blueprints (blueprint_id,key,name,status,dimension_rules,canonical_dimension_order)
            VALUES ($1,$1,$1,$2,$3::text::jsonb,$4::text::jsonb)
            ON CONFLICT (blueprint_id) DO UPDATE SET status=EXCLUDED.status,dimension_rules=EXCLUDED.dimension_rules,canonical_dimension_order=EXCLUDED.canonical_dimension_order`,
          [id, status, JSON.stringify(rules), JSON.stringify(order)],
        );
      const appliesWhen = async (dimension: string, option: string, clauses: unknown) => {
        await onBoth(
          "INSERT INTO catalog_dimensions (dimension_id,key,name) VALUES ($1,$1,$1) ON CONFLICT DO NOTHING",
          [dimension],
        );
        await onBoth(
          `INSERT INTO catalog_dimension_options (dimension_id,option_id,code,applies_when) VALUES ($1,$2,$2,$3::text::jsonb)
            ON CONFLICT (dimension_id,option_id) DO UPDATE SET applies_when=EXCLUDED.applies_when`,
          [dimension, option, JSON.stringify(clauses)],
        );
      };
      type Match = Readonly<{
        status?: string;
        blueprint?: string | null;
        categories?: unknown;
        options?: unknown;
        fields?: unknown;
        precedence?: number;
      }>;
      const snapshot = (measureVersion: string) => ({
        measureVersion,
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.012,
        unitWeightOunces: 0.07,
        physicalFlags: ["rigid"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "conservative-estimate",
      });
      const profile = (
        id: string,
        measures: unknown,
        {
          status = "active",
          blueprint = null,
          categories = [],
          options = [],
          fields = [],
          precedence = 100,
        }: Match = {},
      ) =>
        onBoth(
          `INSERT INTO catalog_product_measure_profiles (profile_id,key,name,status,match_blueprint_id,match_category_ids,match_selected_options,match_field_values,measure_snapshot,precedence)
            VALUES ($1,$1,$1,$2,$3,$4::text::jsonb,$5::text::jsonb,$6::text::jsonb,$7::text::jsonb,$8)
            ON CONFLICT (profile_id) DO UPDATE SET measure_snapshot=EXCLUDED.measure_snapshot`,
          [id, status, blueprint, ...[categories, options, fields, measures].map((v) => JSON.stringify(v)), precedence],
        );
      const ts = (db = inc, c = otherControl, owner = "catalog-measure-resolution-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      // The same, answering a throw's message instead of throwing it.
      const tsMessage = (...input: Parameters<typeof ts>) =>
        ts(...input).then(
          (r) => "processed " + r.processed,
          (error: unknown) =>
            error instanceof Error ? error.message.replace(/evt_[0-9A-Z]{26}/u, "the event") : "rejected",
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-measure-resolution-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        // The incumbent publishes straight on its event store, which leaves the
        // positions out of its ledger. The native row lists them, each on its
        // own item's publication.
        const streams = new Map(appended.map((e) => [e.global_position, e.stream_id] as const));
        const settled = async (db: PgQueryable) =>
          (await ledger(db)).map(({ output_global_positions: output, ...row }) => ({
            ...row,
            listed: output !== null,
          }));
        expect(await settled(native)).toEqual(await settled(inc));
        for (const row of await ledger(inc)) expect(row.output_global_positions ?? []).toEqual([]);
        for (const row of await ledger(native))
          for (const at of row.output_global_positions ?? [])
            expect(streams.get(at)).toBe(publication(row.stream_id.slice("catalog.item-".length)));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      type Measure = Readonly<{ productId: string; measureVersion?: string }>;
      // An item's publications: each event's type and the Products it holds.
      const published = async (id: string) =>
        (await events(native))
          .filter((event) => event.stream_id === publication(id))
          .map((event) => ({
            type: event.event_type.slice("catalog.catalog-item.product-measures-".length),
            products: (JSON.parse(event.payload) as { products?: readonly Measure[] }).products,
          }));
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const taken = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(taken.at(-1) ?? ""); i++)
          taken.push(await probe({ step: "recover" }));
        return taken.join(",");
      };
      const dropMarkers = () => onBoth("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      // The events still quarantined: a retry keeps the ones it settled.
      const quarantined = async () => (await quarantineDetail(native)).poison.filter((row) => row.state !== "resolved");
      const syncIncumbent = () =>
        leased(otherControl, "catalog-measure-resolution-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).then(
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
        // A card whose grade depends on its form and whose language is
        // optional, a box with no dimensions, and a plain item no profile
        // matches. The first of the profiles by precedence and key wins; an
        // inactive one is passed over, and so is one whose Field value the box
        // does not record. A second fact on an item and another type append
        // nothing.
        await blueprint(
          "bp_card",
          [
            {
              dimensionId: "grade",
              required: true,
              allowedOptionIds: ["9", "10"],
              appliesWhen: [{ dimensionId: "form", optionIds: ["slab"] }],
            },
            { dimensionId: "form", required: true, allowedOptions: [{ optionId: "raw" }, { optionId: "slab" }] },
            { dimensionId: "language", required: false, allowedOptionIds: ["en", "ja", "en"] },
          ],
          ["form", "grade", "language"],
        );
        await blueprint("bp_box", [], []);
        await profile("old", snapshot("mv_old"), { status: "inactive", precedence: 1 });
        await profile("slab", snapshot("mv_slab"), {
          categories: ["cat_card"],
          options: [{ dimensionId: "form", optionId: "slab" }],
          precedence: 20,
        });
        await profile("card_b", snapshot("mv_later"), { categories: ["cat_card"] });
        await profile("card_a", snapshot("mv_card"), { blueprint: "bp_card", categories: ["cat_card"] });
        const form = (value: unknown) => ({ fieldId: "fld_form", value });
        await profile("box", snapshot("mv_box"), { blueprint: "bp_box" });
        await profile("box_pack", snapshot("mv_pack"), {
          status: "active-by-field",
          blueprint: "bp_box",
          fields: [form("booster-pack")],
          precedence: 1,
        });
        await profile(
          "box_form",
          { ...snapshot("mv_form"), productId: "stored", note: "\u00e9\u2028", big: 1e21 },
          // An entry without two texts asks for nothing.
          { status: "active-by-field", blueprint: "bp_box", fields: [form("booster-box"), form(24)], precedence: 2 },
        );
        await item("card", { categories: ["cat_new", "cat_card"] });
        await item("box", {
          blueprint: "bp_box",
          categories: [],
          fields: [null, { fieldId: "fld_other", value: "booster-pack" }, form("booster-box")],
        });
        await item("plain", { categories: [] });
        await append("card");
        await append("card", "category-assigned");
        await append("card", "tags-set");
        await append("box", "published", {
          trace: {
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        });
        await append("plain");
        await append("plain", "category-removed");
        await itemsProjected();
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", await tsMessage());
        await parity();
        const versions = ((await published("card"))[0]?.products ?? []).map((p) => [p.productId, p.measureVersion]);
        const languages = ["en", "ja", "-"];
        expect(versions).toEqual([
          ...languages.map((language) => [`card::form:raw|grade:-|language:${language}`, "mv_card"]),
          ...["9", "10"].flatMap((grade) =>
            languages.map((language) => [`card::form:slab|grade:${grade}|language:${language}`, "mv_slab"]),
          ),
        ]);
        expect((await published("box"))[0]?.products).toMatchObject([{ productId: "box::", note: "\u00e9\u2028" }]);
        expect(await published("plain")).toEqual([{ type: "resolved", products: [] }]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toHaveLength(1);
        note("a-outputs", JSON.stringify((await ledger(native)).map((row) => row.output_global_positions?.length)));
        console.info("a: each allowed Product takes the first matching profile, once");

        // A Category that is assigned and removed changes what matches, and a
        // revised profile what it says.
        await item("plain");
        await happened("plain", "category-assigned");
        await both("c-assigned");
        await item("plain", { categories: [] });
        await profile("box_form", snapshot("mv_form2"));
        await happened("plain", "category-removed");
        await happened("box", "category-assigned");
        await both("c-removed");
        expect((await published("plain")).map(({ products }) => products?.length)).toEqual([0, 9, 0]);
        expect(await published("box")).toHaveLength(2);
        console.info("c: what the rows say now is published");

        // An item that was removed, is not active or names no Blueprint needs
        // no publication, even while its Blueprint is missing.
        await item("draft", { status: "draft", blueprint: "bp_gone" });
        await item("bare", { blueprint: null });
        for (const id of ["gone", "draft", "bare"]) await happened(id);
        await both("n");
        for (const id of ["gone", "draft", "bare"]) expect(await published(id)).toEqual([]);
        console.info("n: items that need no publication");

        // Each dependency wait holds the fact as transient on both sides and
        // appends nothing: the item projection behind the fact, a Blueprint
        // that is missing or still a draft, and no profile at all.
        const waits = async (label: string) => {
          const before = { events: await events(native), heads: await heads(native) };
          note(label, await probe());
          note(label + "-incumbent", await tsMessage());
          await parity();
          expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient", global_position: String(head) });
          expect({ events: await events(native), heads: await heads(native) }).toEqual(before);
        };
        await item("wait", { blueprint: "bp_late" });
        await append("wait");
        await waits("w-behind");
        await itemsProjected();
        await waits("w-missing");
        await blueprint("bp_late", [], [], "draft");
        await waits("w-draft");
        await blueprint("bp_late", [], []);
        const saved = (await native.query("SELECT * FROM catalog_product_measure_profiles")).rows;
        await onBoth("DELETE FROM catalog_product_measure_profiles");
        await waits("w-profiles");
        await onBoth(
          "INSERT INTO catalog_product_measure_profiles SELECT * FROM jsonb_populate_recordset(NULL::catalog_product_measure_profiles,$1::text::jsonb)",
          [JSON.stringify(saved)],
        );
        await both("w-resume");
        expect(await published("wait")).toHaveLength(1);
        expect(await quarantined()).toEqual([]);
        console.info("w: dependency waits hold the fact and then resolve it");

        // The measures of 400 Products are one event, and said again they append
        // nothing. Neither do they when an earlier release stored them in parts;
        // parts without their completion, or that the publication contract
        // refuses, are published again in one event.
        const options = Array.from({ length: 400 }, (_, i) => "opt_" + i);
        const large = snapshot("mv_" + "\u00e9".repeat(150));
        await blueprint("bp_many", [{ dimensionId: "n", required: true, allowedOptionIds: options }], ["n"]);
        await profile("many", large, { blueprint: "bp_many", precedence: 5 });
        await item("many", { blueprint: "bp_many" });
        await happened("many");
        await happened("many", "category-assigned");
        await both("m");
        const [whole, ...more] = await published("many");
        expect([whole!.type, whole!.products!.length, more]).toEqual(["resolved", 400, []]);
        const many = publication("many");
        const storeInParts = async (change: object = {}) => {
          const products = whole!.products!.map((product) => ({ ...product, ...change }));
          const { parts, completion } = await syntheticPublication(products as never, 1, "many");
          for (const pool of targets)
            await createPostgresEventStore({ pool }).appendToStream({
              streamId: many,
              expectedVersion: "any",
              context: context(),
              events: [...parts, completion].map(({ type, data }) => ({ eventType: type, payload: data as never })),
            });
        };
        await storeInParts();
        const stored = (await published("many")).length;
        await happened("many");
        await both("m-parts");
        expect(await published("many")).toHaveLength(stored);
        await onBoth("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=$2", [many, stored]);
        await onBoth("UPDATE event_store_streams SET current_version=$2 WHERE stream_id=$1", [many, stored - 1]);
        await happened("many");
        await both("m-unfinished");
        expect((await published("many")).at(-1)).toEqual(whole);
        await profile("many", { note: "small" });
        await happened("many");
        await both("m-small");
        expect((await published("many")).at(-1)).toMatchObject({ type: "resolved", products: { length: 400 } });
        await profile("many", { ...large, confidence: "estimated" });
        await storeInParts({ confidence: "estimated" });
        await happened("many", "category-removed");
        await both("m-refused");
        expect((await published("many")).slice(-2).map(({ type }) => type)).toEqual([
          "publication-completed",
          "resolved",
        ]);
        console.info("m: a large publication, and one stored in parts");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each publishes the next item and finds the other's.
        await item("e");
        await item("f");
        await happened("e");
        await happened("card");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-measure-resolution-incumbent" });
        await happened("f");
        await happened("e");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-measure-resolution-native" });
        await ts();
        await parity();
        expect([(await published("e")).length, (await published("f")).length]).toEqual([1, 1]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Catalog as a wake context notifies as the incumbent
        // does: once for each publication.
        await item("g");
        await item("h", { blueprint: "bp_box" });
        await profile("many", { ...snapshot("mv_many3"), note: "x".repeat(300) });
        await happened("g");
        await happened("h", "published", { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await happened("h");
        await happened("many");
        await drainWakes();
        note("o", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const wake = (correlationId: string, ...types: string[]) => ({
          correlationId,
          emitted: "string",
          payload: {
            sourceContextName: "catalog",
            eventTypes: types.map((type) => "catalog.catalog-item.product-measures-" + type),
          },
        });
        expect(nativeWakes).toMatchObject([
          wake("event", "resolved"),
          wake("0af7651916cd43dd8448eb211c80319c", "resolved"),
          wake("event", "resolved"),
        ]);
        await parity();
        console.info("o: commit wakes");

        // A lost recovery marker replays every fact over the rows as they are
        // now: only an item whose measures changed since is published again.
        await profile("card_a", snapshot("mv_card2"));
        const appendedBefore = (await events(native)).length;
        await dropMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await syncIncumbent());
        await parity();
        const kept = await events(native);
        const again = kept.slice(appendedBefore).map((event) => event.stream_id.slice(publication("").length));
        note("f-appended", again.join(","));
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay publishes only what changed");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The publication's stream moves between the read and the append. That
        // page rolls back and quarantines nothing, and the same pass applies
        // the fact again by itself, at the stream's new version.
        await profile("card_a", snapshot("mv_card3"));
        await happened("e");
        const move = (db: PgQueryable, eventId = "evt_01ARYZ6S410000000000000000") =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT $2,$1,moved.current_version,'tnt_other','catalog','catalog.product-measures','catalog.catalog-item.product-measures-noted','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [publication("e"), eventId],
          );
        const overtaken = async (eventId?: string): Promise<string> => {
          const held = await native.connect();
          let raced: Promise<string>;
          try {
            await held.query("BEGIN");
            await move(held, eventId);
            raced = probe();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
                [roles[1]],
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the native append never waited for the publication's stream");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query("COMMIT");
          } catch (error) {
            await held.query("ROLLBACK");
            throw error;
          } finally {
            held.release();
          }
          return raced;
        };
        note("i-raced", await overtaken());
        expect(await quarantined()).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect((await published("e")).slice(-2).map(({ type }) => type)).toEqual(["noted", "resolved"]);
        console.info("i: a stream that moved under the publication is decided again");

        // The ledger write after the append fails: the event, the head and the
        // checkpoint roll back with it.
        await item("j");
        await happened("j");
        const unapplied = { events: await events(native), heads: await heads(native), at: await checkpoint(native) };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent a position, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: the append commits only with its ledger row");

        // A dimension named by a list and a profile that stores text for its
        // snapshot: the native group stalls without writing, and the incumbent
        // applies each on handback.
        await blueprint("bp_list", [{ dimensionId: ["d"], allowedOptionIds: ["x"] }], ["d"]);
        await profile("text", "ab", { blueprint: "bp_text", precedence: 1 });
        await blueprint("bp_text", [], []);
        for (const id of ["list", "text"]) {
          await item(id, { blueprint: "bp_" + id });
          await happened(id);
          const stalled = { events: await events(native), quarantine: await quarantineDetail(native) };
          note("t-" + id, await probe());
          expect({ events: await events(native), quarantine: await quarantineDetail(native) }).toEqual(stalled);
          expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient" });
          note(`t-${id}-incumbent`, String((await ts(native, control)).processed));
          note(`t-${id}-resume`, await probe());
          await ts();
          await parity();
          expect(await published(id)).toHaveLength(1);
        }
        console.info("t: shapes this port does not evaluate stall it; the incumbent applies them on handback");

        // Generated Blueprints, items and profiles, odd shapes among them,
        // from one seed. A shape the incumbent throws on quarantines its item
        // on both sides.
        let seed = 20261222;
        const random = (n: number) => {
          seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
          return (seed >>> 8) % n;
        };
        const pick = <T>(...values: readonly T[]) => values[random(values.length)] as T;
        const some = <T>(most: number, make: () => T) => Array.from({ length: random(most + 1) }, make);
        const seldom = (value: unknown, make: () => unknown) => (random(25) === 0 ? value : make());
        const dimensionId = () => pick<unknown>("d1", "d2", "d3", "d1", "d2", 3, "", null);
        const optionId = () => pick<unknown>("x", "y", "z", "x", "", 7, 7.5, true, null, 1e21);
        const option = () => seldom(null, () => pick<unknown>({ optionId: optionId() }, {}, "o"));
        const clause = () => ({ dimensionId: dimensionId(), ...(random(6) ? { optionIds: some(3, optionId) } : {}) });
        const rule = () =>
          seldom(pick<unknown>(null, "rule", []), () => ({
            ...(random(10) ? { dimensionId: dimensionId() } : {}),
            ...(random(5) ? { required: pick<unknown>(true, true, false, 0, 1, "", "no", null, {}, []) } : {}),
            ...(random(3) ? { allowedOptionIds: seldom("ids", () => some(3, optionId)) } : {}),
            ...(random(3) ? { allowedOptions: some(2, option) } : {}),
            ...(random(3) ? {} : { appliesWhen: seldom([null], () => some(2, clause)) }),
          }));
        for (let i = 0; i < 120; i++) {
          const id = "r" + i;
          await blueprint(
            "bp_" + id,
            seldom({ d1: 1 }, () => some(4, rule)),
            seldom(null, () => some(3, dimensionId)),
          );
          await item(id, {
            blueprint: "bp_" + id,
            categories: seldom({}, () => some(3, () => pick<unknown>("cat_card", "cat_a", 5, null))),
          });
          for (const n of [0, 1])
            await profile(
              `${id}_${n}`,
              pick<unknown>(snapshot("mv_" + n), { n, selectedOptions: "stored" }, {}, null),
              {
                blueprint: "bp_" + id,
                status: pick("active", "active", "active", "inactive"),
                categories: seldom({}, () => some(1, () => pick<unknown>("cat_a", 5, null, "cat_card"))),
                options: seldom("none", () =>
                  some(2, () =>
                    pick<unknown>({ dimensionId: "d1", optionId: pick("x", "7") }, { dimensionId: "d2" }, null, "s"),
                  ),
                ),
                precedence: random(3),
              },
            );
          await append(id, pick("published", "category-assigned", "category-removed"));
        }
        await itemsProjected();
        const generatedFrom = (await events(native)).length;
        await both("r");
        await both("r-rest");
        const generated = (await events(native)).slice(generatedFrom);
        const sizes = generated.map((e) => (JSON.parse(e.payload) as { products: readonly unknown[] }).products.length);
        note(
          "r-cases",
          JSON.stringify([generated.length, sizes.reduce((sum, n) => sum + n, 0), (await quarantined()).length]),
        );
        console.info("r: generated Blueprints, items and profiles");

        // What the incumbent throws on: a rule it cannot read (deferring a
        // later fact), a Product no event can hold, and a fact on another
        // stream family. k keeps moving.
        await blueprint("bp_bad", [{ dimensionId: "d", allowedOptions: "raw" }], ["d"]);
        await blueprint("bp_huge", [], []);
        await profile("huge", { note: "x".repeat(1_000_000) }, { blueprint: "bp_huge", precedence: 1 });
        await item("q1", { blueprint: "bp_bad" });
        await item("q2", { blueprint: "bp_huge" });
        await item("k");
        await append("q1");
        await append("q1", "category-assigned");
        await append("q2");
        await append("q3", "published", undefined, "catalog.items-q3");
        await append("k");
        await itemsProjected();
        await both("d");
        expect(await published("k")).toHaveLength(1);
        const blockedNow = async () =>
          JSON.stringify(
            (await quarantineDetail(native)).blocked
              .filter((b) => /-q\d$/u.test(String(b.stream_id)))
              .map((b) => [b.stream_id, b.deferred_event_count, b.state]),
          );
        note("d-blocked", await blockedNow());
        const retry = async (label: string, streamId: string) => {
          note(label + "-retry", await probe({ retry: streamId }));
          const retried = await leased(otherControl, "catalog-measure-resolution-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(streamId, ctx),
          );
          note(label + "-retry-incumbent", String(retried.state));
          await parity();
        };
        await retry("q2", itemStream("q2"));
        await retry("q3", "catalog.items-q3");
        note("d-retry-none", await probe({ retry: itemStream("none_blocked") }));
        await blueprint("bp_bad", [{ dimensionId: "d", allowedOptionIds: ["x"] }], ["d"]);
        await retry("q1", itemStream("q1"));
        expect((await published("q1")).map(({ products }) => products?.length)).toEqual([2]);
        note("d-left", await blockedNow());
        console.info("d: throws quarantine the same facts; a retry publishes");

        // A Field value that is changed or cleared changes which profile the
        // box matches; another fact on the same values publishes nothing.
        await item("box", { blueprint: "bp_box", categories: [], fields: [form("booster-pack")] });
        await happened("box", "field-value-set");
        await both("v-set");
        await item("box", { blueprint: "bp_box", categories: [] });
        await happened("box", "field-value-cleared");
        await happened("box", "field-value-set");
        await both("v-cleared");
        expect((await published("box")).slice(-3).map(({ products }) => products?.[0]?.measureVersion)).toEqual([
          "mv_form2",
          "mv_pack",
          "mv_box",
        ]);
        console.info("v: a Field value that is set or cleared publishes the profile it now matches");

        // An Option that applies only with certain others names a Product only
        // beside one of those, wherever its Dimension stands in the order.
        const cards = async () =>
          (await published("card")).at(-1)?.products?.map(({ productId }) => productId.replace("card::form:", ""));
        const every = await cards();
        expect(every).toHaveLength(9);
        await appliesWhen("grade", "10", [{ dimensionId: "language", optionIds: ["ja", "de"] }]);
        await appliesWhen("grade", "9", []);
        await appliesWhen("language", "en", [{ dimensionId: "form", optionIds: ["raw"] }]);
        await happened("card");
        await happened("card", "category-assigned");
        await both("p-restricted");
        expect(await cards()).toEqual([
          "raw|grade:-|language:en",
          "raw|grade:-|language:ja",
          "raw|grade:-|language:-",
          "slab|grade:9|language:ja",
          "slab|grade:9|language:-",
          "slab|grade:10|language:ja",
        ]);
        await appliesWhen("grade", "10", []);
        await appliesWhen("language", "en", []);
        await happened("card");
        await both("p-lifted");
        expect(await cards()).toEqual(every);
        // The same over generated Blueprints, with and without clauses. The
        // incumbent throws on the one that is no clause.
        const dimensions = ["d1", "d2", "d3"];
        const restrictions: readonly [string, string, readonly object[]][] = [
          ["d1", "x", [{ dimensionId: "d2", optionIds: ["x", "y"] }]],
          ["d1", "z", [{ dimensionId: "d1", optionIds: ["z"] }]],
          [
            "d2",
            "x",
            [
              { dimensionId: "d1", optionIds: ["x", "y"] },
              { dimensionId: "d3", optionIds: ["y", "z"] },
            ],
          ],
          ["d2", "z", [{ dimensionId: "d3" }]],
          ["d3", "z", [{ dimensionId: "d1", optionIds: ["x", "z", "z"] }]],
        ];
        for (const restriction of restrictions) await appliesWhen(...restriction);
        await appliesWhen("odd", "x", [null]);
        await blueprint("bp_odd", [{ dimensionId: "odd", allowedOptionIds: ["y"] }], ["odd"]);
        await item("odd", { blueprint: "bp_odd" });
        await append("odd");
        for (let i = 0; i < 60; i++) {
          const rules = dimensions.map((dimensionId) => ({
            dimensionId,
            required: random(2) === 0,
            allowedOptionIds: ["x", "y", "z"].filter(() => random(4) > 0),
            ...(random(4) ? {} : { appliesWhen: [{ dimensionId: pick(...dimensions), optionIds: ["x", "z"] }] }),
          }));
          await blueprint("bp_p" + i, rules, pick(dimensions, [...dimensions].reverse(), ["d2", "d3", "d1"]));
          await item("p" + i, { blueprint: "bp_p" + i });
          await append("p" + i);
        }
        await itemsProjected();
        const publishedSince = async (from: number) => {
          const since = (await events(native)).slice(from);
          const sizes = since.map((e) => (JSON.parse(e.payload) as { products: readonly unknown[] }).products.length);
          return JSON.stringify([since.length, sizes.reduce((sum, n) => sum + n, 0)]);
        };
        const restrictedFrom = (await events(native)).length;
        await both("p-generated");
        note("p-generated-cases", await publishedSince(restrictedFrom));
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(itemStream("odd"));
        for (const [dimension, option] of restrictions) await appliesWhen(dimension, option, []);
        for (let i = 0; i < 60; i++) await append("p" + i, "category-assigned");
        await itemsProjected();
        const liftedFrom = (await events(native)).length;
        await both("p-generated-lifted");
        note("p-generated-lifted-cases", await publishedSince(liftedFrom));
        console.info("p: Options that apply only with certain others");

        // A wait for the item projection changes hands, in both directions. The
        // side that takes over waits for the same fact without writing, and
        // publishes it once when the item is there.
        const sides = { native: () => probe(), incumbent: () => tsMessage(native, control) };
        for (const [id, first, second] of [
          ["s1", "native", "incumbent"],
          ["s2", "incumbent", "native"],
        ] as const) {
          await item(id);
          await append(id);
          const stored = async () => ({
            events: await events(native),
            heads: await heads(native),
            position: (await checkpoint(native))?.pos,
          });
          const before = await stored();
          for (const side of [first, second]) {
            note(`${id}-${side}`, await sides[side]());
            expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient", global_position: String(head) });
            expect(await stored()).toEqual(before);
          }
          await itemsProjected();
          note(`${id}-${second}-resume`, await sides[second]());
          await ts();
          await parity();
          expect((await published(id)).map(({ type }) => type)).toEqual(["resolved"]);
        }
        console.info("s: a wait for the item projection changes hands and publishes once");

        // Facts that publish nothing share a transaction, which ends with the first
        // that publishes something.
        const quiet = async (id: string, facts: number) => {
          await item(id, { status: "draft" });
          for (let i = 0; i < facts; i++) await append(id, "field-value-set");
        };
        const transactionsSince = async (position: number) =>
          (
            await native.query<{ transactions: number }>(
              "SELECT count(DISTINCT xmin::text)::int AS transactions FROM event_subscription_applications WHERE global_position>$1",
              [position],
            )
          ).rows[0]!.transactions;
        let since = head;
        const blockedBefore = await quarantined();
        await quiet("ya", 40);
        await item("y1");
        await append("y1");
        await quiet("yb", 30);
        await itemsProjected();
        await both("y");
        note("y-transactions", String(await transactionsSince(since)));
        expect(await published("y1")).toHaveLength(1);

        // One that ends early leaves nothing of its facts behind, and what the one
        // before it published stands. The incumbent goes on from there.
        since = head;
        await quiet("yc", 20);
        await item("y2");
        await append("y2");
        const middle = head;
        await quiet("yd", 10);
        await itemsProjected();
        const refusing = async (position: number) => {
          await native.query(`CREATE OR REPLACE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN IF NEW.global_position=${position} THEN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END IF; RETURN NEW; END $$;
            CREATE OR REPLACE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        };
        const reached = async () => Number((await checkpoint(native))?.pos);
        await refusing(since + 5);
        note("y-first", await probe());
        expect([await reached(), await transactionsSince(since)]).toEqual([since, 0]);
        await refusing(middle + 3);
        note("y-second", await probe());
        expect([await reached(), await transactionsSince(since)]).toEqual([middle, 1]);
        expect(await published("y2")).toHaveLength(1);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        note("y-handover", await tsMessage(native, control));
        await ts();
        await parity();

        // A wait among them: the facts before it are applied without it, and either side
        // goes on with it.
        for (const [id, first, second] of [
          ["y3", "native", "incumbent"],
          ["y4", "incumbent", "native"],
        ] as const) {
          since = head;
          await quiet(id + "a", 20);
          await item(id, { blueprint: "bp_" + id });
          await append(id);
          await quiet(id + "b", 5);
          await itemsProjected();
          note(`${id}-${first}`, await sides[first]());
          expect(await reached()).toBe(since + 20);
          note(`${id}-transactions`, String(await transactionsSince(since)));
          note(`${id}-${second}`, await sides[second]());
          await tsMessage();
          await parity();
          await blueprint("bp_" + id, [], []);
          note(`${id}-${second}-resume`, await sides[second]());
          await ts();
          await parity();
          expect(await published(id)).toHaveLength(1);
        }

        // Another writer publishes first: the facts before it are applied again without it.
        since = head;
        await quiet("y5a", 20);
        await profile("card_a", snapshot("mv_card4"));
        await append("e");
        await quiet("y5b", 5);
        await itemsProjected();
        const other = "evt_01ARYZ6S410000000000000001";
        note("y5-overtaken", await overtaken(other));
        expect(await quarantined()).toEqual(blockedBefore);
        note("y5-transactions", String(await transactionsSince(since)));
        note("y5-again", await probe());
        await move(inc, other);
        await ts();
        await parity();
        expect((await published("e")).slice(-2).map(({ type }) => type)).toEqual(["noted", "resolved"]);
        console.info("y: facts that publish nothing share a transaction");

        // The reaction, without a sweep, follows the item's new Blueprint. A draft item needs
        // nothing, but an active one must wait for its Blueprint to be published and projected.
        const promo = [{ dimensionId: "form", required: true, allowedOptionIds: ["raw", "wrapped"] }];
        await blueprint("bp_promo", promo, ["form"], "draft");
        await profile("promo", snapshot("mv_promo"), { blueprint: "bp_promo", precedence: 1 });
        await item("draft_promo", { status: "draft", blueprint: "bp_promo" });
        await happened("draft_promo", "blueprint-assigned");
        await both("move-draft");
        expect(await published("draft_promo")).toEqual([]);
        await item("promo", { blueprint: "bp_promo" });
        await happened("promo", "blueprint-assigned");
        await waits("move-wait");
        await blueprint("bp_promo", promo, ["form"]);
        await both("move-active");
        expect((await published("promo"))[0]?.products?.map((p) => [p.productId, p.measureVersion])).toEqual([
          ["promo::form:raw", "mv_promo"],
          ["promo::form:wrapped", "mv_promo"],
        ]);

        // With a blocked stream neither side completes a rebuild.
        await profile("text", snapshot("mv_text"));
        await blueprint("bp_list", [], []);
        await dropMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: neither side completes a rebuild over a blocked stream");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS: string[] = [
  "empty=applied 0 0",
  "a=applied 6 5",
  "a-incumbent=processed 5",
  "a-outputs=[1,0,1,1,0]",
  "c-assigned=applied 7 1",
  "c-assigned-incumbent=processed 1",
  "c-removed=applied 9 2",
  "c-removed-incumbent=processed 2",
  "n=applied 12 3",
  "n-incumbent=processed 3",
  "w-behind=waiting",
  "w-behind-incumbent=catalog-item-projection has not applied catalog.catalog-item.published the event yet.",
  "w-missing=waiting",
  "w-missing-incumbent=Blueprint bp_late of Catalog Item wait is not projected as published yet.",
  "w-draft=waiting",
  "w-draft-incumbent=Blueprint bp_late of Catalog Item wait is not projected as published yet.",
  "w-profiles=waiting",
  "w-profiles-incumbent=No Product Measure Profile exists yet to resolve Catalog Item wait.",
  "w-resume=applied 13 1",
  "w-resume-incumbent=processed 1",
  "m=applied 15 2",
  "m-incumbent=processed 2",
  "m-parts=applied 16 1",
  "m-parts-incumbent=processed 1",
  "m-unfinished=applied 17 1",
  "m-unfinished-incumbent=processed 1",
  "m-small=applied 18 1",
  "m-small-incumbent=processed 1",
  "m-refused=applied 19 1",
  "m-refused-incumbent=processed 1",
  "b-incumbent=2",
  "b-native=applied 23 2",
  "o=applied 27 4",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  "f-appended=card,e,f,g",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 27 0",
  "g-steps=reset,completed",
  "g-after=applied 27 0",
  "i-raced=applied 28 1",
  "i-again=applied 28 0",
  "j-refused=page refused",
  "j-again=applied 29 1",
  "t-list=page refused",
  "t-list-incumbent=1",
  "t-list-resume=applied 30 0",
  "t-text=page refused",
  "t-text-incumbent=1",
  "t-text-resume=applied 31 0",
  "r=applied 131 100",
  "r-incumbent=processed 100",
  "r-rest=applied 151 20",
  "r-rest-incumbent=processed 20",
  "r-cases=[105,83,15]",
  "d=applied 156 5",
  "d-incumbent=processed 5",
  'd-blocked=[["catalog.item-q1",1,"blocked"],["catalog.item-q2",0,"blocked"],["catalog.items-q3",0,"blocked"]]',
  "q2-retry=still blocked",
  "q2-retry-incumbent=still-blocked",
  "q3-retry=still blocked",
  "q3-retry-incumbent=still-blocked",
  "d-retry-none=already resolved",
  "q1-retry=resolved",
  "q1-retry-incumbent=resolved",
  'd-left=[["catalog.item-q1",1,"resolved"],["catalog.item-q2",0,"blocked"],["catalog.items-q3",0,"blocked"]]',
  "v-set=applied 157 1",
  "v-set-incumbent=processed 1",
  "v-cleared=applied 159 2",
  "v-cleared-incumbent=processed 2",
  "p-restricted=applied 161 2",
  "p-restricted-incumbent=processed 2",
  "p-lifted=applied 162 1",
  "p-lifted-incumbent=processed 1",
  "p-generated=applied 223 61",
  "p-generated-incumbent=processed 61",
  "p-generated-cases=[60,363]",
  "p-generated-lifted=applied 283 60",
  "p-generated-lifted-incumbent=processed 60",
  "p-generated-lifted-cases=[56,790]",
  "s1-native=waiting",
  "s1-incumbent=catalog-item-projection has not applied catalog.catalog-item.published the event yet.",
  "s1-incumbent-resume=processed 1",
  "s2-incumbent=catalog-item-projection has not applied catalog.catalog-item.published the event yet.",
  "s2-native=waiting",
  "s2-native-resume=applied 285 1",
  "y=applied 356 71",
  "y-incumbent=processed 71",
  "y-transactions=2",
  "y-first=page refused",
  "y-second=page refused",
  "y-handover=processed 10",
  "y3-native=waiting",
  "y3-transactions=2",
  "y3-incumbent=Blueprint bp_y3 of Catalog Item y3 is not projected as published yet.",
  "y3-incumbent-resume=processed 6",
  "y4-incumbent=Blueprint bp_y4 of Catalog Item y4 is not projected as published yet.",
  "y4-transactions=21",
  "y4-native=waiting",
  "y4-native-resume=applied 439 6",
  "y5-overtaken=applied 465 26",
  "y5-transactions=26",
  "y5-again=applied 465 0",
  "move-draft=applied 466 1",
  "move-draft-incumbent=processed 1",
  "move-wait=waiting",
  "move-wait-incumbent=Blueprint bp_promo of Catalog Item promo is not projected as published yet.",
  "move-active=applied 467 1",
  "move-active-incumbent=processed 1",
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'catalog.catalog-product-measure-resolution' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
];
