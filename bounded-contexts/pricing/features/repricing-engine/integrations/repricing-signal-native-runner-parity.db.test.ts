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
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../index";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../domain/policy";

const name = "pricing_repricing_signal_runner_parity";
const projection = "pricing-repricing-evaluation-reaction";
const keys = [projection + ":marketplace:v1", projection + ":pricing:v1"] as const;
const leaseName = "projection-group:pricing." + projection;
const channel = "durable_job_events";
const sweep = "pricing.repricing-drift-sweep";
const sweepIntervalMs = 300_000;
const roles = [
  "signal_marketplace_settler",
  "signal_pricing_reader",
  "signal_target_writer",
  "signal_lease_writer",
] as const;
// Each side settles requests in a Marketplace of its own; the facts there are
// one side's, copied to the other.
const schemas = [
  "signal_marketplace_native",
  "signal_pricing_events",
  "signal_native",
  "signal_control",
  "signal_marketplace_incumbent",
  "signal_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.PRICING_REPRICING_SIGNAL_RUNNER_URL,
    marker = process.env.PRICING_REPRICING_SIGNAL_RUNNER_MARKER,
    binary = process.env.PRICING_REPRICING_SIGNAL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_REPRICING_SIGNAL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_repricing_signal_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_repricing_signal_runner_parity$/u.test(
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
    throw new Error("invalid repricing signal runner fixture");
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
          [name, "pricing-repricing-signal-runner-parity:" + marker, roles, major],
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
  const [marketplace, pricing, native, control, otherMarketplace, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [marketplace, otherMarketplace, pricing])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await pricing.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Pricing's full schema: the jobs, the rounds and the policy documents are among its tables.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  // Migrations, not those schemas, create the owner predicates' tables and the store's identity.
  for (const db of [marketplace, otherMarketplace, native, inc])
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
  for (const db of [marketplace, otherMarketplace])
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await marketplace.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO signal_marketplace_settler",
  );
  await pricing.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO signal_pricing_reader",
  );
  // The requests that reserve a product's freeze have their terminals in Marketplace.
  await marketplace.query(`GRANT SELECT ON event_configuration_store_identity TO signal_marketplace_settler;
        GRANT SELECT,UPDATE ON event_request_terminals TO signal_marketplace_settler`);
  await native.query(`GRANT SELECT ON pricing_market_listing_inputs,platform_policy_documents,pricing_repricing_policies,pricing_repricing_policy_assignments TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_repricing_daily_sweep_cursor TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_repricing_product_round_cooldowns TO signal_target_writer;
        GRANT SELECT,INSERT ON pricing_repricing_evaluation_jobs,pricing_repricing_evaluation_job_events TO signal_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO signal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO signal_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO signal_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO signal_lease_writer`);
  return { marketplace, otherMarketplace, pricing, native, control, inc, otherControl, passwords };
}

type Sources = { marketplace: PgTransactionalPool; pricing: PgTransactionalPool };
// Each call has services of its own, as the engine keeps a policy for up to a second.
const engine = (target: PgTransactionalPool, sources: Sources) =>
  pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
    pricingPredicateConsumerPool: sources.marketplace,
  });
/** The worker's own scheduled runner of the daily sweep, over this target and control plane. */
function incumbentSweep(target: PgTransactionalPool, control: PgTransactionalPool, sources: Sources) {
  const runners = pricingModule.workerJobFactories
    .createPricingMaintenanceRunners({
      services: { pricing: engine(target, sources) },
      config: { marketRollupsCloserIntervalMs: sweepIntervalMs },
      controlPlane: createPostgresPlatformControlPlane(control),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never)
    .filter((runner) => runner.name === sweep);
  expect(runners.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return runners[0]!;
}
// The worker builds both reactions from Pricing's manifest and its engine.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = engine(target, sources);
  const matches = pricingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => [s.sourceContextName, s.handlerKind])).toEqual([
    ["marketplace", "reaction"],
    ["pricing", "reaction"],
  ]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("pricing", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(runners.map((r) => r.checkpointBatchSize)).toEqual([1, 1]);
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventSubscriptions: [],
          eventReactions: pricingModule.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1, handlerKind: "reaction" });
  return group!;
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
  if (!result.acquired) throw new Error("incumbent could not acquire the repricing signal lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
const all = async (db: PgQueryable, sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
// Every column of the queued jobs and what their stores told of them. The times
// are the writer's own: a job has one, its event the same, and both are recent.
// A daily job carries the time its pass began, which is a little before it.
const passTime = "payload#>>'{trigger,occurredAt}'";
const timeless = `CASE WHEN payload#>>'{trigger,kind}'='daily-drift-sweep' THEN jsonb_set(payload,'{trigger,occurredAt}',
        to_jsonb(${passTime}~'^[0-9-]{10}T[0-9:]{8}[.][0-9]{3}Z$'
          AND (${passTime})::timestamptz BETWEEN created_at-interval '1 minute' AND created_at+interval '1 millisecond')) ELSE payload END`;
async function jobs(db: PgQueryable) {
  return {
    jobs: await all(
      db,
      `SELECT (to_jsonb(j)-'created_at'-'updated_at'-'next_eligible_at'-'payload')::text AS job,(${timeless})::text AS payload,created_at=updated_at AS one_time,
        next_eligible_at=created_at AS eligible,created_at BETWEEN now()-interval '10 minutes' AND now() AS recent
        FROM pricing_repricing_evaluation_jobs j ORDER BY job_id`,
    ),
    events: await all(
      db,
      `SELECT e.job_id,sequence,event_name,(snapshot-'createdAt'-'updatedAt')::text AS snapshot,e.created_at=j.created_at AS one_time,
        snapshot->>'createdAt'=to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
        snapshot->>'updatedAt'=snapshot->>'createdAt' AS updated
        FROM pricing_repricing_evaluation_job_events e LEFT JOIN pricing_repricing_evaluation_jobs j USING(job_id) ORDER BY e.job_id,sequence`,
    ),
  };
}
// A round's cooldown is counted from the writer's own time, so only its length is compared.
const rounds = (db: PgQueryable) =>
  all(
    db,
    `SELECT catalog_catalog_item_id AS item,product_id AS product,last_trigger_event_id AS trigger,same_direction_rounds,last_direction,
        frozen_until::text,tripped_at::text,round(extract(epoch FROM next_eligible_at-updated_at)/60)::int AS minutes
        FROM pricing_repricing_product_round_cooldowns ORDER BY 1,2`,
  );
// What closing a freeze leaves in Pricing, and in Marketplace of the requests that held it.
const predicates = async (db: PgQueryable, marketplace: PgQueryable) => ({
  reservations: await all(
    db,
    "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
  ),
  invalidations: await all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
  ),
  terminals: await all(
    marketplace,
    "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY request_id",
  ),
  strays: await all(db, "SELECT request_id FROM event_request_terminals"),
});
// The row count of every table: a signal that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string; sweep?: number };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pricing-repricing-signal-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [marketplace, pricing, target, control] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ marketplace, pricing, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("repricing signal runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "queues one evaluation for each changed ask, moved price and daily sweep natively with the incumbent's jobs, rounds, notifications, ledger, quarantine, replay, place and handback",
  async () => {
    if (!config) throw new Error("missing repricing signal fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const ours: Sources = { marketplace: fixture.marketplace, pricing: fixture.pricing };
      const theirs: Sources = { marketplace: fixture.otherMarketplace, pricing: fixture.pricing };

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every one committed before it.
      const told: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        const iso = new Date(String(emittedAt)).toISOString() === emittedAt;
        told.push({ ...rest, emittedAt: iso ? "iso" : emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drain = async () => {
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
              timer = setTimeout(() => reject(new Error("notification drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return told.splice(0);
      };

      const stores = {
        marketplace: createPostgresEventStore({ pool: fixture.marketplace }),
        pricing: createPostgresEventStore({ pool: fixture.pricing }),
      };
      const append = async (source: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) => {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_signal_fixture",
            audit: { performedByUserId: "usr_" + source, forAccountId: "acc_" + source },
          } as EventStoreContext,
          events: [{ eventType, payload }],
        });
        return { id: String(fact!.eventId), position: Number(fact!.globalPosition) };
      };
      // The other Marketplace holds the same facts at the same positions.
      const mirror = async () => {
        const [from, to] = ["signal_marketplace_native", "signal_marketplace_incumbent"];
        await pools.admin.query(
          `INSERT INTO ${to}.event_store_streams SELECT * FROM ${from}.event_store_streams
            ON CONFLICT (stream_id) DO UPDATE SET current_version=EXCLUDED.current_version,updated_at=EXCLUDED.updated_at`,
        );
        await pools.admin.query(
          `INSERT INTO ${to}.event_store_events SELECT * FROM ${from}.event_store_events
            WHERE global_position>(SELECT COALESCE(max(global_position),0) FROM ${to}.event_store_events)`,
        );
        await pools.admin.query(
          `SELECT setval('${to}.event_store_events_global_position_seq',last_value,is_called) FROM ${from}.event_store_events_global_position_seq`,
        );
      };
      const asked = async (
        label: string,
        change: string,
        payload: JsonObject = {},
        prefix = "marketplace.listing-",
      ) => {
        const fact = await append("marketplace", prefix + "lst_" + label, "marketplace.listing." + change, payload);
        await mirror();
        return fact;
      };
      const estimated = (label: string, payload: JsonObject = {}) =>
        append("pricing", "pricing.market-price-" + label, "pricing.market-price.estimated", {
          catalogItemId: "cat_" + label,
          productId: "prod_" + label,
          previousAmount: "4.00",
          amount: "5.00",
          estimateVersion: "v1",
          ...payload,
        });
      // The products' listings as Pricing's own projection stores them.
      const listed = async (label: string, ...listings: string[]) => {
        for (const db of [native, inc])
          for (const listing of listings)
            await db.query(
              `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,quantity_cap,status,updated_at)
                VALUES ($1,'acc_seller',$2,$3,10,1,'active','2026-12-01Z')`,
              ["lst_" + listing, "cat_" + label, "prod_" + label],
            );
      };
      const policy = async (id: string, status: string, value: unknown, from: string, until: string | null = null) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ($1,'pricing.repricing-engine','pricing','fixture',$2,$3::text::jsonb,$4,$5,'2026-12-01Z','2026-12-01Z')
              ON CONFLICT (document_id) DO UPDATE SET status=EXCLUDED.status,value=EXCLUDED.value,effective_from=EXCLUDED.effective_from,effective_until=EXCLUDED.effective_until`,
            [id, status, JSON.stringify(value), from, until],
          );
      };
      const cooldown = (minutes: unknown) => ({
        ...REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
        productRoundCooldownMinutes: minutes,
      });
      // A round as earlier signals left it.
      const round = async (label: string, next: string, frozen: string | null = null) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO pricing_repricing_product_round_cooldowns (catalog_catalog_item_id,product_id,next_eligible_at,last_trigger_event_id,same_direction_rounds,last_direction,frozen_until,updated_at)
              VALUES ($1,$2,$3,'evt_before',2,'down',$4,'2026-12-01Z')
              ON CONFLICT (catalog_catalog_item_id,product_id) DO UPDATE SET next_eligible_at=EXCLUDED.next_eligible_at,frozen_until=EXCLUDED.frozen_until,updated_at=EXCLUDED.updated_at`,
            ["cat_" + label, "prod_" + label, next, frozen],
          );
      };
      const predicate = (label: string) =>
        "predicate:" + JSON.stringify(["repricing-product-freeze", "cat_" + label, "prod_" + label]);
      // An exact repricing request's hold on a product's freeze, and that
      // request's terminal in Marketplace unless it has none yet.
      const reserved = async (label: string, request: string, status?: "OPEN" | "COMMITTED" | "ABORTED") => {
        const input = {
          reservationId: "res_" + request,
          operationId: "op_" + request,
          ownerStreamId: predicate(label),
          purpose: "repricing-product-freeze",
          resourceKey: predicate(label),
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
          seal: { version: 2, storeIncarnation: "pricing-fixture" },
          target: { catalogItemId: "cat_" + label, productId: "prod_" + label },
          commandFingerprint: "print_" + request,
        };
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::text::jsonb,$12,'OPEN',now()-interval '1 day')`,
            [
              input.reservationId,
              input.operationId,
              input.ownerStreamId,
              input.purpose,
              input.resourceKey,
              input.consumer.storeId,
              input.consumer.incarnation,
              request,
              input.seal.version,
              input.seal.storeIncarnation,
              JSON.stringify(input.target),
              input.commandFingerprint,
            ],
          );
        const settledAs = async (outcome: string) => {
          const binding = {
            consumerStoreId: "marketplace",
            consumerIncarnation: "fixture",
            requestId: request,
            commandFingerprint: input.commandFingerprint,
            target: input.target,
            reservations: [input],
            preparationDeadline: "2026-12-02T10:01:00.000Z",
          };
          for (const { marketplace } of [ours, theirs])
            await marketplace.query(
              "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
              [request, outcome, JSON.stringify(binding)],
            );
        };
        if (status) await settledAs(status);
        return settledAs;
      };

      const ts = (db = inc, c = otherControl, sources = theirs) =>
        leased(c, "signal-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c, sources] of [
        [inc, otherControl, theirs],
        [native, control, ours],
      ] as const)
        await leased(c, "signal-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        const queued = await jobs(native);
        expect(queued).toEqual(await jobs(inc));
        for (const event of queued.events)
          if (event.one_time !== null) expect(event).toMatchObject({ one_time: true, created: true, updated: true });
        expect(await rounds(native)).toEqual(await rounds(inc));
        expect(await predicates(native, ours.marketplace)).toEqual(await predicates(inc, theirs.marketplace));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass, then the incumbent's passes over the same facts: the
        // same jobs, told the same way.
        const both = async (tag: string, passes = 1) => {
          await drain();
          note(tag, await probe());
          const nativeTold = await drain();
          for (let i = 0; i < passes; i++) await ts();
          expect(nativeTold).toEqual(await drain());
          await parity();
          return nativeTold;
        };
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step: string) =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = async () => {
          let settled = "completed";
          await leased(otherControl, "signal-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, theirs), ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const queuedFor = async (label: string) =>
          (
            await native.query<{ id: string }>(
              "SELECT job_id AS id FROM pricing_repricing_evaluation_jobs WHERE payload->>'productId'=$1 ORDER BY 1",
              ["prod_" + label],
            )
          ).rows.map(({ id }) => id.replace("repricing-evaluation:", ""));

        await both("empty");

        // A's second listing changes while A cools down. B's creation names
        // another listing than its stream does. One listing is not known, C's
        // price is the engine's own and then its seller's, and each other
        // change signals. A moved price signals even a product that cools down;
        // one that did not move does not.
        await listed("A", "A1", "A2");
        await listed("B", "B1");
        await listed("C", "C1");
        for (const label of ["D", "E", "F", "G", "N", "Q"]) await listed(label, label);
        const first = await asked("A1", "created", { listingId: "lst_A1" });
        await asked("A2", "price-updated", { priceAmount: "9.00" });
        await asked("B2", "created", { listingId: "lst_B1" });
        await asked("Z", "published");
        await asked("C1", "price-updated", { changeSource: "repricing-engine" });
        await asked("C1", "price-updated", { changeSource: "seller" });
        await asked("D", "quantity-cap-updated", { quantityCap: 2 });
        await asked("E", "published");
        await asked("F", "paused");
        await asked("N", "auto-unlisted");
        await asked("Q", "operator-unlisted", { reason: "counterfeit" });
        await asked("G", "withdrawn");
        await asked("G", "photos-added", { evidence: [] });
        const moved = await estimated("A");
        await estimated("H", { previousAmount: null, estimateVersion: undefined as never });
        await estimated("H", { previousAmount: 4, amount: 5, estimateVersion: null });
        await estimated("H", { previousAmount: "5.00" });
        const heard = await both("a");
        expect(heard).toHaveLength(12);
        expect(heard[0]).toEqual({
          schemaVersion: 1,
          payloadVersion: 1,
          kind: "durable-job.event",
          source: "durable-job-store",
          emittedAt: "iso",
          payload: { jobId: "repricing-evaluation:" + first.id, sequence: 1 },
        });
        expect((await queuedFor("A")).sort()).toEqual([first.id, moved.id].sort());
        expect((await jobs(native)).jobs).toHaveLength(12);
        note("a-rounds", JSON.stringify((await rounds(native)).map((r) => [String(r.item).slice(4), r.minutes])));
        note(
          "a-outputs",
          JSON.stringify([...new Set((await ledger(native)).map((r) => JSON.stringify(r.output_global_positions)))]),
        );
        console.info("a: each change of an ask and each moved price");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await listed("I", "I1");
        await asked("I1", "published");
        await estimated("I");
        note("b-incumbent", String((await ts(native, control, ours)).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["signal-incumbent", "signal-incumbent"]);
        await asked("I1", "paused");
        await estimated("I", { estimateVersion: "v2" });
        await both("b-native");
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "repricing-signals-native",
          "repricing-signals-native",
        ]);
        expect(await queuedFor("I")).toHaveLength(3);
        console.info("b: handback to the incumbent and back on one fenced target");

        // Rounds earlier signals left: J's cooldown has passed, K still cools
        // down, L is frozen, and M's freeze has ended.
        for (const label of ["J", "K", "L", "M"]) await listed(label, label);
        await round("J", "2026-12-02Z");
        await round("K", "2099-01-01Z");
        await round("L", "2026-12-02Z", "2099-01-01Z");
        await round("M", "2026-12-02Z", "2026-12-03Z");
        for (const label of ["J", "K", "L", "M"]) await asked(label, "published");
        for (const label of ["K", "L", "M"]) await estimated(label);
        await both("k");
        const queued: number[] = [];
        for (const label of ["J", "K", "L", "M"]) queued.push((await queuedFor(label)).length);
        expect(queued).toEqual([1, 1, 0, 2]);
        console.info("k: cooldowns and freezes hold the same signals back");

        // A job of the fact is stored already. The signal keeps it, tells
        // nobody, and still takes the product's round.
        await listed("O", "O1");
        const stored = [await asked("O1", "published"), await estimated("O")];
        for (const db of [native, inc])
          for (const { id } of stored)
            await db.query(
              "INSERT INTO pricing_repricing_evaluation_jobs (job_id,job_kind,status,payload,created_at,updated_at) VALUES ($1,'repricing-evaluation','completed','{\"kept\":true}','2026-12-01Z','2026-12-01Z')",
              ["repricing-evaluation:" + id],
            );
        expect(await both("j")).toEqual([]);
        expect((await rounds(native)).filter((r) => r.item === "cat_O")).toMatchObject([
          { trigger: stored[0]!.id, minutes: 30 },
        ]);
        console.info("j: a job that is stored already is kept");

        // The cooldown is the policy's in force: not one that has ended, not
        // one to come, nor a draft.
        for (const label of ["P1", "P2", "P3", "P4"]) await listed(label, label);
        await policy("ended", "active", cooldown(15), "2026-12-01Z", "2026-12-02Z");
        await policy("coming", "active", cooldown(20), "2099-01-01Z");
        await policy("draft", "draft", cooldown(25), "2026-12-05Z");
        await asked("P1", "published");
        await both("p-launch");
        await policy("now", "active", cooldown(45), "2026-12-03Z");
        await asked("P2", "published");
        await both("p-now");
        expect((await rounds(native)).flatMap((r) => (/P\d$/u.test(String(r.item)) ? [r.minutes] : []))).toEqual([
          30, 45,
        ]);
        // A value the policy refuses quarantines the stream until it is
        // corrected, and the price signals behind it wait.
        await policy("now", "active", cooldown(61), "2026-12-03Z");
        await asked("P3", "published");
        await estimated("P3");
        await both("p-refused");
        const retryIncumbent = async (label: string, key: string = keys[0]) =>
          (
            await leased(otherControl, "signal-incumbent", (ctx) =>
              incumbent(inc, theirs)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream("marketplace.listing-lst_" + label, ctx),
            )
          ).state;
        const retry = (label: string) => probe({ retry: "marketplace.listing-lst_" + label, checkpoint: keys[0] });
        note("p-retry", await retry("P3"));
        note("p-retry-incumbent", await retryIncumbent("P3"));
        await parity();
        await policy("now", "active", cooldown(15), "2026-12-03Z");
        note("p-corrected", await retry("P3"));
        note("p-corrected-incumbent", await retryIncumbent("P3"));
        await both("p-after");
        expect(await queuedFor("P3")).toHaveLength(2);
        // Text the incumbent would read as a number stops the native group,
        // which quarantines nothing and goes on once it is a number.
        await policy("now", "active", cooldown("20"), "2026-12-03Z");
        await asked("P4", "published");
        note("p-text", await probe());
        expect((await quarantine(native)).blocked.filter((b) => b.state !== "resolved")).toEqual([]);
        await policy("now", "active", cooldown(20), "2026-12-03Z");
        await both("p-number");
        console.info("p: the policy in force sets the cooldown");

        // Freezes an exact repricing request still holds. A product's first
        // round closes the freeze to new requests, gives each open request a
        // final outcome in Marketplace and releases what it held. R1's request
        // is open and is aborted, R2's had committed, R3 was closed once before
        // and is held by two, and R4's round is not its first, so its request
        // goes on.
        for (const label of ["R1", "R2", "R3", "R4", "R5"]) await listed(label, label);
        await reserved("R1", "r1", "OPEN");
        await reserved("R2", "r2", "COMMITTED");
        await reserved("R3", "r3a", "ABORTED");
        await reserved("R3", "r3b", "OPEN");
        await reserved("R4", "r4", "OPEN");
        await round("R4", "2026-12-02Z");
        for (const db of [native, inc])
          await db.query(
            "INSERT INTO event_owner_stream_invalidations VALUES ($1,4,'APPLIED','{}',now()-interval '1 day',now()-interval '1 day')",
            [predicate("R3")],
          );
        for (const label of ["R1", "R2", "R3", "R4"]) await asked(label, "published");
        await both("r", 4);
        const held = await predicates(native, ours.marketplace);
        expect(held.reservations.map((r) => [r.reservation_id, r.status, r.release_status])).toEqual([
          ["res_r1", "RELEASED", "ABORTED"],
          ["res_r2", "RELEASED", "COMMITTED"],
          ["res_r3a", "RELEASED", "ABORTED"],
          ["res_r3b", "RELEASED", "ABORTED"],
          ["res_r4", "OPEN", null],
        ]);
        expect(held.terminals.map((t) => [t.request_id, t.status])).toEqual([
          ["r1", "ABORTED"],
          ["r2", "COMMITTED"],
          ["r3a", "ABORTED"],
          ["r3b", "ABORTED"],
          ["r4", "OPEN"],
        ]);
        // R5's request has no terminal, so nobody can say how it ends. The
        // group tries again for a minute before it quarantines the stream, and
        // goes on if the request has one by then.
        const settledAs = await reserved("R5", "r5");
        await asked("R5", "published");
        note("r-pending", await probe());
        expect(await queuedFor("R5")).toEqual([]);
        expect((await quarantine(native)).poison.filter((p) => p.state !== "resolved")).toEqual([]);
        expect((await predicates(native, ours.marketplace)).invalidations.at(-1)).toMatchObject({
          owner_stream_id: predicate("R5"),
          status: "ABORT-REQUESTED",
          affected_reservation_ids: ["res_r5"],
        });
        await settledAs("COMMITTED");
        await both("r-settled", 2);
        expect(await queuedFor("R5")).toHaveLength(1);
        console.info("r: a request that holds a product's freeze is settled in Marketplace before its first round");

        // An estimate without a product stops the native group; the incumbent
        // queues it, on handback too.
        await estimated("S", { productId: null });
        note("s-stall", await probe());
        note("s-incumbent", String((await ts(native, control, ours)).processed));
        await ts();
        await parity();
        for (const db of [native, inc])
          await db.query("DELETE FROM pricing_repricing_evaluation_jobs WHERE payload->'productId'='null'");
        for (const db of [native, inc])
          await db.query(
            "DELETE FROM pricing_repricing_evaluation_job_events e WHERE NOT EXISTS (SELECT FROM pricing_repricing_evaluation_jobs j WHERE j.job_id=e.job_id)",
          );
        await fixture.pricing.query(
          "UPDATE event_store_events SET payload=payload||'{\"productId\":\"prod_S\"}' WHERE stream_id='pricing.market-price-S'",
        );
        console.info("s: an estimate without a product stalls and hands back");

        // A lost marker on one member replays both. A stored job is kept; the
        // swept jobs of moved prices are queued again, and an ask only where
        // its product's cooldown has passed, as the incumbent does.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
          await db.query("DELETE FROM pricing_repricing_evaluation_job_events WHERE job_id<>ALL($1::text[])", [
            stored.map(({ id }) => "repricing-evaluation:" + id),
          ]);
          await db.query("DELETE FROM pricing_repricing_evaluation_jobs WHERE status='queued'");
        }
        await round("J", "2026-12-02Z");
        await drain();
        note("f-steps", await recoverUntilSettled());
        const replayed = await drain();
        note("f-incumbent", await incumbentSync());
        expect(replayed).toEqual(await drain());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-queued", String((await jobs(native)).jobs.length));
        expect(await queuedFor("J")).toHaveLength(1);
        expect(await queuedFor("E")).toEqual([]);
        note("f-current", await probe({ step: "recover" }));
        console.info("f: a replay queues again what the incumbent's does");

        // An operator's rebuild replays even a current group; every job is still stored.
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await drain()).toEqual([]);
        await leased(otherControl, "signal-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, theirs), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        await both("g-after");
        console.info("g: an operator rebuild queues nothing again");

        // A change on a stream that names no listing quarantines it and defers
        // what follows; a creation that stores its id does not need the
        // stream's. The blocked stream holds the price signals back.
        await listed("T", "T1", "T2");
        await asked("T1", "published", {}, "marketplace.listings-");
        await asked("T1", "created", { listingId: "lst_T1" }, "marketplace.listings-");
        await asked("T2", "created", { listingId: "lst_T2" }, "marketplace.listings-");
        await estimated("T");
        await both("d");
        expect(await queuedFor("T")).toHaveLength(1);
        note(
          "d-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.state, b.deferred_event_count])),
        );
        const unnamed = "marketplace.listings-lst_T1";
        note("d-retry", await probe({ retry: unnamed, checkpoint: keys[0] }));
        note(
          "d-retry-incumbent",
          (
            await leased(otherControl, "signal-incumbent", (ctx) =>
              incumbent(inc, theirs).subscriptionRunners[0]!.retryBlockedStream(unnamed, ctx),
            )
          ).state,
        );
        note("d-retry-none", await probe({ retry: "pricing.market-price-A", checkpoint: keys[1] }));
        note("d-retry-foreign", await probe({ retry: unnamed, checkpoint: "other:marketplace:v1" }));
        await parity();
        console.info("d: a stream that names no listing is quarantined and holds the prices back");

        // A lost marker with a blocked stream: both reset and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled());
        note("h-incumbent", await incumbentSync());
        const unfinished = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(unfinished);
        expect(await generation(inc)).toEqual(unfinished);
        await parity();
        console.info("h: a reset with a blocked stream leaves both rebuilds unfinished");

        // The daily drift sweep: a job on a schedule, over the same tables.
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of [native, inc]) await db.query(sql, values);
        };
        const swept = async (db = inc, c = otherControl, sources = theirs) => {
          const run = () => incumbentSweep(db, c, sources).runOnce({} as never);
          return `processed ${(await leased(c, "sweep-incumbent", run, "job:" + sweep)).processed}`;
        };
        const place = async (db: PgQueryable) =>
          JSON.stringify(
            await all(
              db,
              `SELECT sweep_name,(now() AT TIME ZONE 'UTC')::date-sweep_day AS ago,after_catalog_item_id AS item,after_product_id AS product,completed
                FROM pricing_repricing_daily_sweep_cursor`,
            ),
          );
        const schedules = (db: PgQueryable) =>
          all(
            db,
            `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
              last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners ORDER BY 1`,
          );
        const sweepParity = async () => {
          await parity();
          expect(await place(native)).toBe(await place(inc));
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const comeDue = async () => {
          for (const c of [control, otherControl])
            await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        };
        const sweeps = async (tag: string) => {
          await comeDue();
          await drain();
          const receipt = [await probe({ sweep: sweepIntervalMs })];
          const nativeTold = await drain();
          receipt.push(await swept());
          expect(nativeTold).toEqual(await drain());
          note(tag, [...receipt, await place(native)].join(" | "));
          await sweepParity();
        };
        // As if the last sweep ran the day before and its jobs were cleared since.
        const newDay = async () => {
          await onBoth("UPDATE pricing_repricing_daily_sweep_cursor SET sweep_day=sweep_day-1");
          for (const table of ["pricing_repricing_evaluation_job_events", "pricing_repricing_evaluation_jobs"])
            await onBoth(`DELETE FROM ${table} WHERE job_id LIKE 'repricing-evaluation:daily-%'`);
        };
        const drifting = (
          label: string,
          { listing = label, seller = "acc_drift", status = "active", pause = null as string | null } = {},
        ) =>
          onBoth(
            `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,quantity_cap,status,pause_reason,updated_at)
              VALUES ($1,$2,$3,$4,10,1,$5,$6,'2026-12-01Z')`,
            ["lst_" + listing, seller, "cat_" + label, "prod_" + label, status, pause],
          );
        const assigns = (seller: string, status: string) =>
          onBoth(
            `INSERT INTO pricing_repricing_policies (policy_id,seller_account_id,name,status,scope_kind,rules,max_changes_per_day,created_at,updated_at)
              VALUES ('rpp_'||$1::text,$1,'fixture',$2,'all-listings','{}',5,'2026-12-01Z','2026-12-01Z')`,
            [seller, status],
          );

        const contended = async () => note("w-contended", await probe({ sweep: sweepIntervalMs }));
        await leased(control, "another-worker", contended, "job:" + sweep);
        await drifting("w1");
        await sweeps("w-unassigned");
        note("w-waits", [await probe({ sweep: sweepIntervalMs }), await swept()].join(" | "));
        await assigns("acc_drift", "active");
        await assigns("acc_quiet", "paused");
        await sweeps("w-day-done");

        // Each product once, whatever its number of listings; a round that
        // waits and a job stored already queue nothing.
        await drifting("w1", { listing: "w1b" });
        await drifting("w2", { status: "paused", pause: "policy-input-missing" });
        await drifting("w3", { status: "paused", pause: "seller-paused" });
        await drifting("w4", { status: "withdrawn" });
        await drifting("w5", { seller: "acc_quiet" });
        for (const label of ["w6", "w7", "w8", "w9"]) await drifting(label);
        await round("w6", "2999-01-01Z");
        await round("w7", "2026-12-01Z", "2999-01-01Z");
        await round("w8", "2026-12-01Z", "2026-12-01Z");
        await newDay();
        await onBoth(
          `INSERT INTO pricing_repricing_evaluation_jobs (job_id,job_kind,status,payload,progress,event_context,created_at,updated_at)
            SELECT 'repricing-evaluation:daily-drift-sweep:'||(now() AT TIME ZONE 'UTC')::date||':cat_w9:prod_w9','repricing-evaluation','queued','{}','{}','{}',now(),now()`,
        );
        await sweeps("w-new-day");
        await sweeps("w-same-day");

        // Behind a stored place of this day, and from the start when it names
        // no product or is another day's.
        const left = (ago: number, item: string | null, product: string | null) =>
          onBoth(
            `UPDATE pricing_repricing_daily_sweep_cursor SET sweep_day=(now() AT TIME ZONE 'UTC')::date-$1::int,after_catalog_item_id=$2,after_product_id=$3,completed=false`,
            [ago, item, product],
          );
        await newDay();
        await left(0, "cat_w7", "prod_w7");
        await sweeps("w-behind");
        await newDay();
        await left(0, "cat_w7", null);
        await sweeps("w-half-named");
        await newDay();
        await left(1, "cat_w7", "prod_w7");
        await sweeps("w-another-day");

        // A pass that uses up its time keeps its place, and the next serves the
        // rest of the day. The incumbent has no such limit.
        const cutShort = async () => {
          await newDay();
          await native.query(`CREATE FUNCTION slow_job() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NEW; END';
          CREATE TRIGGER slow_job BEFORE INSERT ON pricing_repricing_evaluation_jobs FOR EACH ROW EXECUTE FUNCTION slow_job()`);
          await comeDue();
          const receipt = [await probe({ sweep: sweepIntervalMs }), await place(native)].join(" | ");
          await native.query("DROP TRIGGER slow_job ON pricing_repricing_evaluation_jobs; DROP FUNCTION slow_job()");
          await comeDue();
          return receipt;
        };
        note("w-cut-short", await cutShort());
        note("w-the-rest", [await probe({ sweep: sweepIntervalMs }), await swept(), await place(native)].join(" | "));
        await sweepParity();

        // The incumbent goes on from the place a native pass kept.
        note("w-cut-again", await cutShort());
        note("w-incumbent-goes-on", [await swept(native, control, ours), await swept()].join(" | "));
        await sweepParity();

        // Both workers know the job during a handover, and one runs each interval.
        await newDay();
        await comeDue();
        note("w-native", await probe({ sweep: sweepIntervalMs }));
        note("w-incumbent-waits", await swept(native, control, ours));
        await newDay();
        await comeDue();
        note("w-incumbent", await swept(native, control, ours));
        note("w-native-waits", await probe({ sweep: sweepIntervalMs }));
        await swept();
        await sweepParity();
        console.info("w: the daily drift sweep");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked, Marketplace then Pricing, whose positions start at 1001.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  "a=applied 13:12:0 1004:4:0",
  'a-rounds=[["A",30],["B",30],["C",30],["D",30],["E",30],["F",30],["G",30],["N",30],["Q",30]]',
  'a-outputs=["[]"]',
  "b-incumbent=2",
  "b-native=applied 15:1:0 1006:1:0",
  "k=applied 19:4:0 1009:3:0",
  "j=applied 20:1:0 1010:1:0",
  "p-launch=applied 21:1:0 1010:0:0",
  "p-now=applied 22:1:0 1010:0:0",
  "p-refused=applied 23:1:1",
  "p-retry=still blocked",
  "p-retry-incumbent=still-blocked",
  "p-corrected=resolved",
  "p-corrected-incumbent=resolved",
  "p-after=applied 23:0:0 1011:1:0",
  "p-text=page refused",
  "p-number=applied 24:1:0 1011:0:0",
  "r=applied 28:4:0 1011:0:0",
  "r-pending=page refused",
  "r-settled=applied 29:1:0 1011:0:0",
  "s-stall=page refused",
  "s-incumbent=1",
  "f-steps=reset,completed 29:28:0 1012:12:0",
  "f-incumbent=completed",
  "f-queued=12",
  "f-current=current",
  "g-steps=reset,completed 29:28:0 1012:12:0",
  "g-after=applied 29:0:0 1012:0:0",
  "d=applied 32:3:1",
  'd-blocked=[["marketplace.listing-lst_P3","resolved",0],["marketplace.listings-lst_T1","blocked",1]]',
  "d-retry=still blocked",
  "d-retry-incumbent=still-blocked",
  "d-retry-none=already resolved",
  "d-retry-foreign=retry refused",
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'pricing.pricing-repricing-evaluation-reaction' cannot complete rebuild with blocked streams.",
  // The sweep's receipts are due, ran and acted, then what the incumbent queued, then the place both left.
  "w-contended=contended",
  'w-unassigned=ran 0 0 0 | processed 0 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  "w-waits=not due | processed 0",
  'w-day-done=ran 0 0 0 | processed 0 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-new-day=ran 6 6 3 | processed 3 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-same-day=ran 0 0 0 | processed 0 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-behind=ran 2 2 2 | processed 2 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-half-named=ran 6 6 4 | processed 4 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-another-day=ran 6 6 4 | processed 4 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-cut-short=ran 6 5 3 | [{"sweep_name":"assigned-products","ago":0,"item":"cat_w8","product":"prod_w8","completed":false}]',
  'w-the-rest=ran 1 1 1 | processed 4 | [{"sweep_name":"assigned-products","ago":0,"item":null,"product":null,"completed":true}]',
  'w-cut-again=ran 6 5 3 | [{"sweep_name":"assigned-products","ago":0,"item":"cat_w8","product":"prod_w8","completed":false}]',
  "w-incumbent-goes-on=processed 1 | processed 4",
  "w-native=ran 6 6 4",
  "w-incumbent-waits=processed 0",
  "w-incumbent=processed 4",
  "w-native-waits=not due",
];
