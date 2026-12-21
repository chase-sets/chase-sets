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

const name = "catalog_scope_registry_runner_parity";
const identity = "catalog-scope-registry-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.reference-record.archived",
  "catalog.reference-record.created",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.published",
  "catalog.reference-record.revised",
];
const mergeCandidateKey = "catalog_merge_candidates_scope_record_fk";
const roles = ["scope_source_reader", "scope_target_writer", "scope_lease_writer"] as const;
const schemas = ["scope_events", "scope_native", "scope_control", "scope_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CATALOG_SCOPE_REGISTRY_RUNNER_URL,
    marker = process.env.CATALOG_SCOPE_REGISTRY_RUNNER_MARKER,
    binary = process.env.CATALOG_SCOPE_REGISTRY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_SCOPE_REGISTRY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_scope_registry_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_scope_registry_runner_parity$/u.test(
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
    throw new Error("invalid catalog scope registry runner fixture");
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
          [name, "catalog-scope-registry-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO scope_source_reader",
  );
  // Catalog's merge candidates hold a foreign key to the scope records, as
  // in every deployed Catalog; the test drops it on both targets for the
  // replay phases and restores it where the native truncate must refuse.
  for (const target of [native, inc])
    expect(
      (
        await target.query(
          "SELECT conrelid::regclass::text AS dependent FROM pg_constraint WHERE conname=$1 AND connamespace=current_schema()::regnamespace",
          [mergeCandidateKey],
        )
      ).rows,
    ).toEqual([{ dependent: "catalog_merge_candidates" }]);
  // A pass reads the parent scope records and Catalog's reference records
  // and upserts and updates the scope records; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON catalog_scope_records TO scope_target_writer;
        GRANT SELECT ON catalog_reference_records TO scope_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO scope_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO scope_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO scope_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO scope_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own scope registry subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set is a plain object with no types of its own: the runner
  // filters on its sorted handler names, as the worker graph records, and the
  // group's prefix is the context's own.
  expect(set.eventTypes).toBeUndefined();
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
  // Catalog declares the group in context.json.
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
  expect(group).toMatchObject({
    resetStrategy: "truncate-owned-tables",
    projectionRevision: 2,
    ownedTables: ["catalog_scope_records"],
  });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the scope registry lease");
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
// Timestamps and dates as the server renders them; jsonb as its normalized text.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,
        name_i18n::text AS name_i18n,name,parent_scope_record_id,product_line_scope_record_id,series_scope_record_id,
        release_date::text AS release_date,official_set_code,language_editions::text AS language_editions,
        attributes::text AS attributes,relationships::text AS relationships,lifecycle_status,updated_at::text AS updated_at
        FROM catalog_scope_records ORDER BY scope_record_id`,
    )
  ).rows;
}
// The incumbent records no realtime invalidation for this projection.
async function outboxCount(db: PgQueryable) {
  return (await db.query<{ n: string }>("SELECT count(*)::text AS n FROM realtime_projection_outbox")).rows[0]!.n;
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-scope-registry-runner-"));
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
        if (!(await done)) throw new Error("catalog scope registry runner exited without receipt");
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
  "replays stored reference record facts natively with the incumbent's scope records, dependent refreshes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog scope registry fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_scope_registry_fixture",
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
      const stream = (id: string) => "catalog.reference-record-" + id;
      const record = (id: string, payload: Record<string, unknown>) =>
        ({
          referenceRecordId: id,
          typeKey: "set",
          key: "key_" + id,
          name: "Name " + id,
          attributes: {},
          relationships: [],
          ...payload,
        }) as JsonObject;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.reference-record.created", record(id, payload));
      const revise = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.reference-record.revised", record(id, payload));
      const change = (id: string, type: string, streamId = stream(id)) =>
        appendTo(streamId, "catalog.reference-record." + type, {} as JsonObject);
      const partOf = (referenceId: string) => ({ relationshipType: "part-of", referenceId });
      // Catalog's reference records, which the reference data projection
      // writes and this one reads to refresh dependents: the same rows on
      // both targets.
      type Reference = {
        id: string;
        typeKey: string;
        key: string;
        name?: string;
        attributes?: unknown;
        relationships?: unknown;
        status?: string;
        updatedAt: string;
      };
      const references = async (entries: Reference[]) => {
        for (const db of [native, inc])
          for (const e of entries)
            await db.query(
              `INSERT INTO catalog_reference_records (reference_record_id,type_key,key,name,attributes,relationships,status,updated_at)
               VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::timestamptz)
               ON CONFLICT (reference_record_id) DO UPDATE SET type_key=EXCLUDED.type_key,key=EXCLUDED.key,name=EXCLUDED.name,
               attributes=EXCLUDED.attributes,relationships=EXCLUDED.relationships,status=EXCLUDED.status,updated_at=EXCLUDED.updated_at`,
              [
                e.id,
                e.typeKey,
                e.key,
                e.name ?? "Name " + e.id,
                JSON.stringify(e.attributes ?? {}),
                JSON.stringify(e.relationships ?? []),
                e.status ?? "draft",
                e.updatedAt,
              ],
            );
      };
      const foreignKey = async (db: PgQueryable, present: boolean) =>
        db.query(
          present
            ? `ALTER TABLE catalog_merge_candidates ADD CONSTRAINT ${mergeCandidateKey} FOREIGN KEY (scope_record_id) REFERENCES catalog_scope_records (scope_record_id) NOT VALID`
            : `ALTER TABLE catalog_merge_candidates DROP CONSTRAINT ${mergeCandidateKey}`,
        );
      const ts = (db = inc, c = otherControl, owner = "catalog-scope-registry-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      // The incumbent's truncate reset resolves the merge candidates' foreign
      // key to the source observation group, which this fixture does not
      // mount; without the key both resets truncate this group's table alone.
      for (const db of [native, inc]) await foreignKey(db, false);
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-scope-registry-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect([await outboxCount(native), await outboxCount(inc)]).toEqual(["0", "0"]);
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
      const scope = async (id: string) => (await rows(native)).find((r) => r.scope_record_id === id);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A Pokemon product line, series and two expansions, a game with a
        // Magic set under it, and a Pokemon set (a leaf outside its domain).
        // The expansions name each other, so a refresh meets a cycle. Times
        // carry microseconds, which the incumbent's Date drops.
        await references([
          {
            id: "pl_pokemon",
            typeKey: "product-line",
            key: "pokemon-trading-card-game",
            status: "active",
            updatedAt: "2026-07-01 10:00:00.123456+00",
          },
          {
            id: "series_sv",
            typeKey: "series",
            key: "scarlet-violet",
            name: " Scarlet & Violet ",
            attributes: { "language-editions": ["ja", "en"] },
            relationships: [partOf("pl_pokemon")],
            status: "active",
            updatedAt: "2026-07-01 10:00:01.999999+00",
          },
          {
            id: "exp_paf",
            typeKey: "expansion",
            key: "paldean-fates",
            attributes: {
              "release-date": "2024-01-26",
              "official-set-code": "PAF",
              "language-editions": ["pt-BR", "en", "EN", "ja", " fr ", "fr", 3],
            },
            relationships: [
              partOf("series_sv"),
              partOf("pl_pokemon"),
              { relationshipType: "related", referenceId: "exp_obf" },
            ],
            updatedAt: "2026-07-01 10:00:02.000500+00",
          },
          {
            id: "exp_obf",
            typeKey: "expansion",
            key: "obsidian-flames",
            attributes: { "set-code": "OBF", abbreviation: "X" },
            relationships: [partOf("series_sv"), { relationshipType: "related", referenceId: "exp_paf" }],
            status: "deprecated",
            updatedAt: "1999-12-31 23:59:59.9995+00",
          },
          {
            id: "set_wrong",
            typeKey: "set",
            key: "wrong-leaf",
            relationships: [partOf("series_sv")],
            updatedAt: "2026-07-01 10:00:03+00",
          },
          {
            id: "game_x",
            typeKey: "game",
            key: "x",
            relationships: [partOf("pl_pokemon")],
            updatedAt: "2026-07-01 10:00:04+00",
          },
          {
            id: "set_under_game",
            typeKey: "set",
            key: "under-game",
            attributes: { "product-domain": " mtg ", abbreviation: " UG " },
            relationships: [{ relationshipType: " part-of ", referenceId: "game_x" }],
            status: "archived",
            updatedAt: "infinity",
          },
        ]);
        // Creating the product line refreshes every record naming it, depth
        // first in type and key order: the expansion first, while its series
        // has no scope record yet.
        await create("pl_pokemon", {
          typeKey: "product-line",
          key: "pokemon-trading-card-game",
          name: { defaultLocale: "en", values: { en: " Pokemon ", "fr-ca": "Pokémon" } },
        });
        // Creating the series refreshes both expansions under it.
        await create("series_sv", { typeKey: "series", key: "scarlet-violet", relationships: [partOf("pl_pokemon")] });
        // A revision keeps the status, takes its id from the stream and
        // refreshes the record that names it.
        await revise("exp_paf", {
          referenceRecordId: "ignored",
          typeKey: " Expansion ",
          key: "paldean-fates",
          attributes: { "release-date": " 2024-01-26 ", "language-editions": ["zh-Hant", "zh-hant", "en-GB", "en-gb"] },
          relationships: [
            partOf("series_sv"),
            partOf("missing"),
            { relationshipType: "related", referenceId: "exp_obf" },
          ],
        });
        await change("exp_paf", "published");
        await change("missing", "deprecated");
        // A product line by its key, through U+212A KELVIN SIGN; a Magic set
        // by its explicit domain, later archived; a revision of a record
        // never created; a record of no scope kind; and facts outside the
        // prefix or of another type.
        await create("pl_kelvin", { typeKey: " Product-Line ", key: "po\u212Aemon-trading-card-game" });
        await create("set_tsp", {
          typeKey: "SET",
          key: "time-spiral",
          attributes: { "product-domain": "MTG", "release-date": "2006-10-06", "language-editions": ["en"] },
        });
        await change("set_tsp", "archived");
        await revise("never_created", { typeKey: "series", attributes: { "product-domain": "lorcana" } });
        await create("game_y", { typeKey: "game" });
        await create("z", {}, "catalogs.reference-record-z");
        await change("set_tsp", "viewed");
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.scope_record_id,
            r.product_domain,
            r.scope_kind,
            r.parent_scope_record_id,
            r.product_line_scope_record_id,
            r.series_scope_record_id,
            r.lifecycle_status,
          ]),
        ).toEqual([
          ["exp_obf", "pokemon", "expansion", "series_sv", "pl_pokemon", "series_sv", "deprecated"],
          ["exp_paf", "pokemon", "expansion", "series_sv", "pl_pokemon", "series_sv", "active"],
          ["never_created", "lorcana", "series", null, null, "never_created", "draft"],
          ["pl_kelvin", "pokemon", "product-line", null, "pl_kelvin", null, "draft"],
          ["pl_pokemon", "pokemon", "product-line", null, "pl_pokemon", null, "draft"],
          ["series_sv", "pokemon", "series", "pl_pokemon", "pl_pokemon", "series_sv", "draft"],
          ["set_tsp", "magic", "set", null, null, null, "archived"],
          ["set_under_game", "magic", "set", null, null, null, "archived"],
        ]);
        // A dependent takes its stored record's time as the incumbent's Date
        // holds it, to the millisecond.
        expect((await scope("exp_obf"))?.updated_at).toBe("1999-12-31 23:59:59.999+00");
        expect((await scope("set_under_game"))?.updated_at).toBe("infinity");
        expect((await scope("exp_paf"))?.language_editions).toBe('["en-gb", "en-GB", "zh-hant", "zh-Hant"]');
        expect((await scope("pl_pokemon"))?.name).toBe("Pokemon");
        console.info("a: lineage, depth-first dependent refreshes with a cycle, domains, statuses and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await revise("exp_obf", { typeKey: "expansion", key: "obsidian-flames", relationships: [partOf("series_sv")] });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-scope-registry-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-scope-registry-incumbent" });
        await change("exp_obf", "published");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-scope-registry-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker truncates the scope records and replays
        // every fact over the same reference records, restoring rows changed
        // out of band, as the incumbent's own sync does on its target.
        const kept = await rows(native);
        const tamper = async () => {
          for (const db of [native, inc]) {
            await db.query(
              "UPDATE catalog_scope_records SET name='tampered', language_editions='[\"x\"]', lifecycle_status='draft' WHERE scope_record_id='exp_paf'",
            );
            await db.query(
              "INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name) VALUES ('stray','magic','set','set','stray','stray','Stray')",
            );
          }
          expect(await rows(native)).not.toEqual(kept);
        };
        await tamper();
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-scope-registry-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 2");

        // An operator's rebuild replays even a current group.
        await tamper();
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await leased(otherControl, "catalog-scope-registry-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        expect(await rows(native)).toEqual(kept);

        // Every deployed Catalog keeps the merge candidates' foreign key to
        // the scope records. The native truncate refuses it, leaving the rows
        // and generation untouched, so a native recovery stalls until a
        // handback to the incumbent, whose reset truncates both groups.
        await foreignKey(native, true);
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        note("h-after", await probe());
        await foreignKey(native, false);
        console.info("g, h: operator rebuild, and the merge candidates' foreign key refuses the truncate");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: a revision outside the prefix, a localized name key that
        // cannot be normalized (deferring a later fact), a key another
        // series of the domain holds, a release date PostgreSQL refuses, and
        // a status change outside the prefix. Each quarantines its stream
        // while another keeps moving.
        await revise(
          "q1",
          { typeKey: "series", attributes: { "product-domain": "magic" } },
          "catalog.reference-recordx-q1",
        );
        await create("q2", {
          typeKey: "series",
          name: { values: { english: "x" } },
          attributes: { "product-domain": "lorcana" },
        });
        await revise("q2", { typeKey: "series", attributes: { "product-domain": "lorcana" } });
        await create("q3", {
          typeKey: "series",
          key: "key_never_created",
          attributes: { "product-domain": "lorcana" },
        });
        await create("q4", { typeKey: "set", attributes: { "product-domain": "magic", "release-date": "2024-02-30" } });
        await change("q5", "published", "catalog.reference-records-q5");
        await change("set_tsp", "published");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "catalog-scope-registry-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q4"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // Language editions ordered with a character outside ASCII letters,
        // digits and hyphens, and a localized name key outside ASCII that
        // JavaScript case-maps to a valid tag ("en-ſt" to "en-ST"): the
        // incumbent writes each; the native runner stalls the group without
        // writing, and the incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, id, extra, stored] of [
          [
            "c",
            "k_c",
            { attributes: { "product-domain": "magic", "language-editions": ["ja", "zh_TW", "en"] } },
            { language_editions: '["en", "ja", "zh_TW"]' },
          ],
          [
            "u",
            "k_u",
            { attributes: { "product-domain": "magic" }, name: { values: { en: "U", "en-ſt": "x" } } },
            { name: "U" },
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
          expect(await scope(id)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "catalog-scope-registry-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await scope(id)).toMatchObject(stored);
        }
        // A dependent whose stored time is past the Date range: the incumbent
        // binds an invalid Date, which PostgreSQL refuses, quarantining the
        // stream; the native runner stalls rather than bind another time.
        await references([
          {
            id: "series_far",
            typeKey: "series",
            key: "far",
            relationships: [partOf("pl_lorcana")],
            updatedAt: "280000-01-01 00:00:00+00",
          },
        ]);
        const far = await create("pl_lorcana", { typeKey: "product-line", key: "disney-lorcana" });
        stalledAt.t = far;
        note("t-native", await probe());
        expect((await checkpoint(native)).pos).toBe(String(far - 1));
        expect(await scope("pl_lorcana")).toBeUndefined();
        note("t-incumbent", String((await ts(native, control, "catalog-scope-registry-incumbent")).processed));
        note("t-resume", await probe());
        await ts();
        await parity();
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(stream("pl_lorcana"));
        console.info(
          "c, u, t: collation, foreign-locale and out-of-range time stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-scope-registry-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt.c! - 1));
        expect((await ledger(native)).filter((row) => row.global_position === String(stalledAt.c))).toMatchObject([
          { status: "transient" },
        ]);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // Rows are not compared here: the native replay stops before the
        // stalled fact while the incumbent's replay re-applies the later
        // facts, so records those touch legitimately differ. The reset
        // resolves every blocked stream on both sides; each replay blocks
        // again the streams it reaches, so the two agree on those before the
        // native stall, and only the incumbent blocks the later one again.
        const earlier = async (db: PgQueryable) => {
          const { blocked, poison } = await quarantineDetail(db);
          const early = (position: unknown) => Number(position) < stalledAt.c!;
          return {
            blocked: blocked.filter((b) => early(b.first_blocked_global_position)),
            poison: poison.filter((p) => early(p.global_position)),
          };
        };
        expect(await earlier(native)).toEqual(await earlier(inc));
        const later = async (db: PgQueryable) =>
          (await quarantineDetail(db)).blocked.filter((b) => b.stream_id === stream("pl_lorcana")).map((b) => b.state);
        expect([await later(native), await later(inc)]).toEqual([["resolved"], ["blocked"]]);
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
  "a=applied 12 10",
  "b-incumbent=1",
  "b-native=applied 14 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 14 0",
  "g-steps=reset,completed",
  "g-after=applied 14 0",
  "h-rebuild=recovery stalled",
  "h-after=applied 14 0",
  "d=applied 21 7",
  'd-blocked=[["catalog.reference-record-q2",1],["catalog.reference-record-q3",0],["catalog.reference-record-q4",0],["catalog.reference-records-q5",0],["catalog.reference-recordx-q1",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 22 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 23 0",
  "t-native=page refused",
  "t-incumbent=1",
  "t-resume=applied 24 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-scope-registry-projection' cannot complete rebuild with blocked streams.",
];
