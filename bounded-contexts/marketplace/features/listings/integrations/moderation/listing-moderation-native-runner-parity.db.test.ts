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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_listing_moderation_runner_parity";
const projectionName = "marketplace-listing-moderation-reaction";
const key = projectionName + ":platform-operations:v1";
const leaseName = "projection-group:marketplace." + projectionName;
const eventTypes = ["platform-operations.reported-content.listing-removal-directed"];
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_listing_moderation_source_reader",
  "marketplace_listing_moderation_target_writer",
  "marketplace_listing_moderation_lease_writer",
] as const;
/** The time of every id the fixture makes: the first ten characters of its ULID. */
const ulidTime = "01ARZ3NDEK";
/** A canonical id for a short label in Crockford's digits. */
const typed = (prefix: string, label: string) => prefix + "_" + ulidTime + "TSV4RRFFQ69G" + label.padStart(4, "0");
const schemas = [
  "marketplace_listing_moderation_events",
  "marketplace_listing_moderation_native",
  "marketplace_listing_moderation_control",
  "marketplace_listing_moderation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_LISTING_MODERATION_RUNNER_URL,
    marker = process.env.MARKETPLACE_LISTING_MODERATION_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_LISTING_MODERATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_LISTING_MODERATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_listing_moderation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_listing_moderation_runner_parity$/u.test(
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
    throw new Error("invalid marketplace listing moderation runner fixture");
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
          [name, "marketplace-listing-moderation-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema, its event store among it: the commands read and
  // append to listing streams there. Migrations, not that schema, create the
  // owner predicates' tables and the store's identity.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await target.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_listing_moderation_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. Closing a listing's owner predicate settles the reservations on it
  // and the requests that hold them. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_listing_moderation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_listing_moderation_target_writer;
        GRANT SELECT ON event_configuration_store_identity TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_listing_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_listing_moderation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_listing_moderation_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Marketplace's manifest and its listing
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "marketplace.listing-moderation-reaction",
    handlerKind: "reaction",
    sourceContextName: "platform-operations",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("marketplace", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: [],
          eventReactions: marketplaceModule.eventReactions?.filter((r) => r.reactionName === projectionName),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the marketplace listing moderation lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. A
// removal's own id is made by the command too, so it is masked where it is one.
// The fixture's own ids all share one earlier time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN made THEN jsonb_set(payload,'{listingEnforcement,listingEnforcementActionId}','"made"') ELSE payload END::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
          CROSS JOIN LATERAL (SELECT COALESCE(event_type='marketplace.listing.operator-unlisted' AND id ~ '^lea_[0-7][0-9A-HJKMNP-TV-Z]{25}$' AND id NOT LIKE $1,false) AS made
            FROM (SELECT payload#>>'{listingEnforcement,listingEnforcementActionId}' AS id) i) m
        ORDER BY global_position`,
      ["lea_" + ulidTime + "%"],
    )
  ).rows;
}
async function removalIds(db: PgQueryable) {
  const { rows } = await db.query<{ id: string }>(
    "SELECT payload#>>'{listingEnforcement,listingEnforcementActionId}' AS id FROM event_store_events WHERE event_type='marketplace.listing.operator-unlisted'",
  );
  return rows.map(({ id }) => id);
}
// What closing an owner predicate leaves, with each time as whether it was set
// by the write under test.
async function predicates(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    reservations: await all(
      "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
    ),
    invalidations: await all(
      "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
    ),
    terminals: await all(
      "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY request_id",
    ),
  };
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
      [projectionName],
    )
  ).rows[0];
}

/** A channel-only listing's creation, whole and valid. */
const channelOnly = (listingId: string) => ({
  schemaVersion: 2,
  publicationScope: "channel-only",
  nativeVisibility: "disabled",
  nativeFeeState: "not-enrolled",
  listingId,
  accountId: "acc_seller",
  inventoryItemId: "inv_1",
  catalogItemId: "item_1",
  productId: "item_1::",
  itemLanguageCode: "en",
  itemTitle: "Card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  productMeasureSnapshot: null,
  gradedCard: null,
  storageLocationName: null,
  shipFromCode: null,
  shipFromAddress: {
    name: "Shop",
    company: null,
    line1: "1 Main St",
    line2: null,
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
    phone: null,
    email: null,
  },
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: 0,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  feeLocks: [],
  quantityCap: 1,
  purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
  evidenceRequirements: null,
  evidence: [],
});

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-listing-moderation-runner-"));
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
        if (!(await done)) throw new Error("marketplace listing moderation runner exited without receipt");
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
  "removes a listing from sale for an operator's directive natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace listing moderation fixture");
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

      const operations = createPostgresEventStore({ pool: source });
      const listings = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_listing_moderation_fixture",
          audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
          ...extra,
        }) as EventStoreContext;
      // Most listings have a minted id. H is one the Create Listing page named, and J one a Sell List named.
      const named: Record<string, string> = {
        H: "lst_f46cffe263134fbdaa36159b52f24c09",
        J: "lst_slc_chk_01_sll-2",
      };
      const lst = (label: string) => named[label] ?? typed("lst", label);
      const content = (label: string) => "platform-operations.reported-content-listing-" + lst(label);
      const listing = (label: string) => "marketplace.listing-" + lst(label);
      let actions = 0;
      // An operator's directive to remove a listing, with members replaced.
      const directed = async (label: string, data: Record<string, unknown> = {}, extra?: object) => {
        const payload = {
          actionId: typed("rca", String(++actions)),
          listingId: lst(label),
          operatorUserId: typed("usr", "1"),
          directedAt: "2026-12-02T10:00:00.000Z",
          ...data,
        };
        await operations.appendToStream({
          streamId: content(label),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: eventTypes[0]!, payload: payload as JsonObject }],
        });
        return payload.actionId;
      };
      type StoredFact = readonly [string, Record<string, unknown>];
      // More of a listing's history, the same on both targets.
      const wrote = async (label: string, ...facts: StoredFact[]) => {
        for (const store of listings)
          await store.appendToStream({
            streamId: listing(label),
            expectedVersion: "any",
            context: context(),
            events: facts.map(([type, payload]) => ({
              eventType: "marketplace.listing." + type,
              payload: payload as JsonObject,
            })),
          });
      };
      const published: StoredFact = ["published", {}];
      // A listing on sale, unless its later facts say otherwise.
      const listed = (label: string, data: object = {}, ...facts: StoredFact[]) =>
        wrote(
          label,
          ["created", { listingId: lst(label), accountId: "acc_seller", quantityCap: 2, evidence: [], ...data }],
          published,
          ...facts,
        );
      const enforcement = (label: string, data: object = {}) => ({
        version: 1,
        listingEnforcementActionId: typed("lea", label),
        accountId: "acc_seller",
        occurredAt: "2026-12-01T03:00:00.000Z",
        source: "operator-unlist",
        sourceActionId: typed("rca", label),
        ...data,
      });
      const predicate = (label: string) => "predicate:" + JSON.stringify(["repricing-listing", lst(label)]);
      // An exact repricing request's hold on a listing, and that request's
      // terminal unless it has none yet.
      const reserved = async (label: string, request: string, status?: "OPEN" | "COMMITTED" | "ABORTED") => {
        const input = {
          reservationId: "res_" + request,
          operationId: "op_" + request,
          ownerStreamId: predicate(label),
          purpose: "repricing-listing",
          resourceKey: predicate(label),
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
          seal: { version: 2, storeIncarnation: "fixture" },
          target: { listingId: lst(label), priceAmount: "4.50" },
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
          for (const db of [native, inc])
            await db.query(
              "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
              [request, outcome, JSON.stringify(binding)],
            );
        };
        if (status) await settledAs(status);
        return settledAs;
      };
      for (const db of [native, inc])
        await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
      const ts = (db = inc, c = otherControl, owner = "marketplace-listing-moderation-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-listing-moderation-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        for (const db of [native, inc]) {
          const ids = await removalIds(db);
          expect(new Set(ids).size).toBe(ids.length);
        }
        expect(await predicates(native)).toEqual(await predicates(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The removals the commands appended so far: listing, action and time.
      const removed = async () =>
        (await events(native)).flatMap((event) => {
          const data = JSON.parse(event.payload) as { listingEnforcement?: Record<string, unknown> };
          const removal = data.listingEnforcement;
          return removal?.listingEnforcementActionId === "made"
            ? [[event.stream_id.slice(-1), removal.sourceActionId, removal.occurredAt]]
            : [];
        });
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A is removed once for one action, then stays off sale for another. B
        // is sold on a channel only. C was never published, D is withdrawn. E
        // has a long history: photos stored before they had a revision, a
        // removal recorded before removals had an identity and two that have
        // one, each followed by a new publication; its directive is traced. F
        // was stored without its id.
        await listed("A");
        await wrote("B", ["created", channelOnly(lst("B"))], ["channel-activated", { connectionId: "con_1" }]);
        await wrote("C", ["created", { listingId: lst("C"), accountId: "acc_seller" }]);
        await listed("D", {}, ["paused", { reason: "seller" }], ["withdrawn", {}]);
        const photo = (id: string) => ({ photoId: id, sortOrder: 0, assetSet: { sourceHash: " " + id + " " } });
        await listed(
          "E",
          { evidence: [photo("one")] },
          ["photos-added", { evidence: [photo("one"), { photoId: "two", assetRevision: "rev-two" }] }],
          ["photo-replaced", { replacedPhotoId: "one", photo: photo("three") }],
          ["photo-classified", { photoId: "two", slotId: "front" }],
          ["photos-reordered", { orderedPhotoIds: ["two", "three"] }],
          ["photo-removed", { photoId: "two" }],
          ["target-price-accepted", { acceptedTargetPrice: { target: { kind: "native-marketplace" } } }],
          ["price-updated", { priceAmount: "4.00" }],
          ["purchase-limits-updated", { purchaseLimits: { maxUnitsPerOrder: 1 } }],
          ["certification-number-set", { certificationNumber: "1" }],
          ["evidence-requirements-refreshed", { evidenceRequirements: null }],
          ["quantity-cap-updated", { quantityCap: 1 }],
          ["offer-commitment-recorded", { offerId: "off_1" }],
          ["auto-unlisted", { reportId: "rpt_1", reportCount: 3, threshold: 3 }],
          published,
          [
            "auto-unlisted",
            {
              reportId: typed("rpt", "E1"),
              reportCount: 4,
              threshold: 3,
              autoUnlistedAt: "2026-12-01T03:00:00+01:00",
              listingEnforcement: enforcement("E1", {
                source: "automatic-report-threshold",
                sourceActionId: typed("rpt", "E1"),
                occurredAt: "2026-12-01T03:00:00+01:00",
              }),
            },
          ],
          published,
          ["operator-unlisted", { listingEnforcement: enforcement("E2") }],
          published,
        );
        await listed("F", { listingId: undefined });
        const first = await directed("A");
        await directed("A", { actionId: first });
        await directed("A", { operatorUserId: null });
        const second = await directed("B", { operatorUserId: null });
        await directed("C");
        await directed("D");
        const traced = await directed(
          "E",
          { directedAt: "2026-12-02T12:00:00.5+02:00" },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        const unnamed = await directed("F");
        // Another type, which the reaction does not take.
        await operations.appendToStream({
          streamId: content("A"),
          expectedVersion: "any",
          context: context(),
          events: [
            { eventType: "platform-operations.reported-content.action-recorded", payload: { action: "unlist" } },
          ],
        });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await removed()).toEqual([
          ["A", first, "2026-12-02T10:00:00.000Z"],
          ["B", second, "2026-12-02T10:00:00.000Z"],
          ["E", traced, "2026-12-02T12:00:00.5+02:00"],
          ["F", unnamed, "2026-12-02T10:00:00.000Z"],
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: listing("E"), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        note(
          "a-outputs",
          JSON.stringify((await ledger(native)).map((row) => (row.output_global_positions as string[] | null)?.length)),
        );
        console.info("a: a listing on sale, one that is not, a repeated action and stored shapes");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back. The incumbent's removal is found natively after the seller
        // publishes again, and a new action removes the listing again.
        await listed("G");
        const followed = await directed("G");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-listing-moderation-incumbent" });
        await ts();
        await parity();
        await wrote("G", published);
        await directed("G", { actionId: followed });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-listing-moderation-native" });
        await directed("G");
        note("b-again", await probe());
        await ts();
        await parity();
        expect((await removed()).filter(([label]) => label === "G")).toHaveLength(2);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await listed("H");
        await listed("J");
        await directed("H", { operatorUserId: "usr_platform_admin" });
        await directed("J", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await directed("J");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["marketplace.listing.operator-unlisted"] },
          },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "marketplace" } },
        ]);
        expect(nativeWakes).toHaveLength(2);
        await parity();
        console.info("w: commit wakes");

        // Listings an exact repricing request still holds. The write closes the
        // listing to new requests, gives each open request a final outcome and
        // releases what it held. M's request is open and is aborted, N's had
        // committed, and P was closed once before and is held by two.
        await listed("M");
        await listed("N");
        await listed("P");
        await reserved("M", "m", "OPEN");
        await reserved("N", "n", "COMMITTED");
        await reserved("P", "p1", "ABORTED");
        await reserved("P", "p2", "OPEN");
        for (const db of [native, inc])
          await db.query(
            "INSERT INTO event_owner_stream_invalidations VALUES ($1,4,'APPLIED','{}',now()-interval '1 day',now()-interval '1 day')",
            [predicate("P")],
          );
        for (const label of ["M", "N", "P"]) await directed(label);
        note("r", await probe());
        note("r-again", await probe());
        for (let i = 0; i < 4; i++) await ts();
        await parity();
        expect((await predicates(native)).reservations.map((row) => Object.values(row as object).slice(2, 4))).toEqual([
          ["RELEASED", "ABORTED"],
          ["RELEASED", "COMMITTED"],
          ["RELEASED", "ABORTED"],
          ["RELEASED", "ABORTED"],
        ]);
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        // R's request has no terminal, so nobody can say how it ends. The group
        // waits without a quarantine, and goes on once the request has one.
        await listed("R");
        const settledAs = await reserved("R", "r");
        await directed("R");
        const waiting = await events(native);
        note("r-pending", await probe());
        expect(await events(native)).toEqual(waiting);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        const ofR = (row: unknown) => (row as { owner_stream_id: string }).owner_stream_id === predicate("R");
        expect((await predicates(native)).invalidations.find(ofR)).toMatchObject({
          status: "ABORT-REQUESTED",
          affected_reservation_ids: ["res_r"],
        });
        await settledAs("COMMITTED");
        note("r-settled", await probe());
        note("r-settled-again", await probe());
        for (let i = 0; i < 2; i++) await ts();
        await parity();
        expect((await removed()).slice(-4).map(([label]) => label)).toEqual(["M", "N", "P", "R"]);
        console.info("r: a reserved listing is settled before it is removed");

        // A lost recovery marker replays every directive. Each listing names
        // the actions it followed, so neither side appends anything again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "marketplace-listing-moderation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A time this port does not evaluate stops the native group and
        // quarantines nothing. Once the fact holds one it does, it goes on.
        await listed("T");
        await directed("T", { directedAt: "0999-12-31T00:00:00Z" });
        const unread = await events(native);
        note("t-stalled", await probe());
        expect((await quarantineDetail(native)).poison).toEqual([]);
        expect(await events(native)).toEqual(unread);
        const correct = (label: string, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            content(label),
          ]);
        await correct("T", `payload||'{"directedAt":"2026-12-02T10:00:00Z"}'`);
        note("t-corrected", await probe());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls without a quarantine");

        // What the reader and the command throw on, each on its own listing: no
        // listing (deferring a later directive), a record with another member,
        // an event the aggregate does not know, a stored list, which the store
        // refuses to read, an owner that is not text, a removal for another
        // owner, a channel-only record that is not whole, and a photo without a
        // source hash. KK keeps moving.
        await listed("2Q");
        await listed("3Q", {}, ["archived", {}]);
        await listed("4Q", {}, ["paused", {}]);
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1 AND stream_version=3", [
            listing("4Q"),
          ]);
        await listed("5Q", { accountId: null });
        await listed("6Q", {}, [
          "operator-unlisted",
          { listingEnforcement: enforcement("6Q", { accountId: "acc_other" }) },
        ]);
        await listed("7Q", { schemaVersion: 2 });
        await listed("8Q", { evidence: [{ photoId: "one", assetSet: {} }] });
        await listed("9Q");
        await listed("KK");
        await directed("1Q");
        await directed("1Q");
        await directed("2Q", { severity: "high" });
        for (const label of ["3Q", "4Q", "5Q", "6Q", "7Q", "8Q"]) await directed(label);
        await directed("9Q", { listingId: "lst_not valid" });
        await directed("KK");
        note("d", await probe());
        await ts();
        await parity();
        expect((await removed()).at(-1)?.[0]).toBe("K");
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              (b.stream_id as string).slice(-2),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (label: string) =>
          String(
            (
              await leased(otherControl, "marketplace-listing-moderation-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(content(label), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: content("3Q") }));
        note("d-retry-incumbent", await retryIncumbent("3Q"));
        note("d-retry-none", await probe({ retry: content("Z") }));
        await parity();
        // The listing arrives, and a record loses its extra member: a retry
        // removes each, and settles the directive the first had deferred.
        await listed("1Q");
        await correct("2Q", "payload-'severity'");
        for (const label of ["1Q", "2Q"]) {
          note("d-late-" + label, await probe({ retry: content(label) }));
          note("d-late-incumbent-" + label, await retryIncumbent(label));
        }
        await parity();
        expect((await events(native)).slice(-2).map((event) => event.stream_id)).toEqual([
          listing("1Q"),
          listing("2Q"),
        ]);
        console.info("d: the throws quarantine the same streams; a retry appends");

        // A lost recovery marker with blocked streams: both replay and complete
        // no rebuild, and neither appends anything again.
        const appended = await events(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "marketplace-listing-moderation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await events(native)).toEqual(appended);
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 9 8",
        "a-outputs=[1,0,0,1,0,0,1,1]",
        "b-incumbent=1",
        "b-native=applied 11 1",
        "b-again=applied 12 1",
        "w=applied 15 3",
        "r=applied 18 3",
        "r-again=applied 18 0",
        "r-pending=page refused",
        "r-settled=applied 19 1",
        "r-settled-again=applied 19 0",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 19 0",
        "g-steps=reset,completed",
        "g-after=applied 19 0",
        "t-stalled=page refused",
        "t-corrected=applied 20 1",
        "d=applied 31 11",
        'd-blocked=[["1Q",1],["2Q",0],["3Q",0],["4Q",0],["5Q",0],["6Q",0],["7Q",0],["8Q",0],["9Q",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-1Q=resolved",
        "d-late-incumbent-1Q=resolved",
        "d-late-2Q=resolved",
        "d-late-incumbent-2Q=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-listing-moderation-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
