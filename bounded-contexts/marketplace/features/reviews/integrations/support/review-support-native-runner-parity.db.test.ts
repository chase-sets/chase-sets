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
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_review_support_runner_parity";
type GroupName = "hold" | "scoring";
/** In the order each side runs them. */
const groupNames = ["hold", "scoring"] as const;
const reaction = (group: GroupName) => {
  const projectionName = `marketplace-review-${group}-reaction`;
  return {
    projectionName,
    subscriptionName: `marketplace.review-${group}-reaction`,
    key: projectionName + ":platform-operations:v1",
    leaseName: "projection-group:marketplace." + projectionName,
  };
};
const reactions = { hold: reaction("hold"), scoring: reaction("scoring") };
const eventTypes = [
  "support.support-request.opened",
  "support.support-request.resolved",
  "support.support-request.cancelled",
];
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_review_support_source_reader",
  "marketplace_review_support_target_writer",
  "marketplace_review_support_lease_writer",
] as const;
const schemas = [
  "marketplace_review_support_events",
  "marketplace_review_support_native",
  "marketplace_review_support_control",
  "marketplace_review_support_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_SUPPORT_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_SUPPORT_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_SUPPORT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_SUPPORT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_support_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_support_runner_parity$/u.test(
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
    throw new Error("invalid marketplace review support runner fixture");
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
          [name, "marketplace-review-support-runner-parity:" + marker, roles, major],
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
  // append to review hold and scoring streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_review_support_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_review_support_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_review_support_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_review_support_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_review_support_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_review_support_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_review_support_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_review_support_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each reaction from Marketplace's manifest and its review
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, key } = reactions[name];
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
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

async function leased<T>(
  control: PgQueryable,
  group: GroupName,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: reactions[group].leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the marketplace review support lease");
  return result.result;
}
async function token(db: PgQueryable, group: GroupName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [reactions[group].leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: GroupName) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [reactions[group].key, reactions[group].projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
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
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable, group: GroupName) {
  const { key } = reactions[group];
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

async function generation(db: PgQueryable, group: GroupName) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [reactions[group].projectionName],
    )
  ).rows[0];
}

type ProbeInput = { group: GroupName; step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-review-support-runner-"));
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
        if (!(await done)) throw new Error("marketplace review support runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "hold" })).toBe("pass refused");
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
  "holds and scores an order's reviews for its support requests natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace review support fixture");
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

      const support = createPostgresEventStore({ pool: source });
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_review_support_fixture",
          audit: { performedByUserId: "usr_agent", forAccountId: "acc_support" },
          ...extra,
        }) as EventStoreContext;
      const request = (id: string) => "support.support-request-" + id;
      const appendFact = async (id: string, type: string, payload: Record<string, unknown>, extra?: object) => {
        await support.appendToStream({
          streamId: request(id),
          expectedVersion: "any",
          context: context(extra),
          events: [
            {
              eventType: "support.support-request." + type,
              payload: { supportRequestId: id, ...payload } as JsonObject,
            },
          ],
        });
      };
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      const opened = (id: string, orderId: unknown, at: unknown, data: object = {}, extra?: object) =>
        appendFact(id, "opened", { orderId, openedAt: at, ...data }, extra);
      const resolved = (id: string, orderId: unknown, at: unknown, resolution: object = {}, extra?: object) =>
        appendFact(id, "resolved", { orderId, resolution: { resolvedAt: at, ...resolution } }, extra);
      const cancelled = (id: string, orderId: unknown, at: unknown) =>
        appendFact(id, "cancelled", { orderId, cancelledAt: at });
      // Each side runs the hold reaction and then the scoring reaction, so the
      // events both append to the one store take the same positions.
      const ts = async (db = inc, c = otherControl, owner = "marketplace-review-support-incumbent") => {
        const processed: number[] = [];
        for (const group of groupNames) {
          const result = await leased(c, group, owner, (ctx) =>
            incumbent(db, source, group).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          processed.push(result.processed);
        }
        return processed;
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const group of groupNames)
          await leased(c, group, "marketplace-review-support-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
          );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        for (const group of groupNames) {
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
        }
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The events of one order's hold or scoring stream: each one's type after
      // the aggregate's name, and its payload.
      const stream = async (group: GroupName, orderId: string) =>
        (await events(native))
          .filter((event) => event.stream_id === `marketplace.review-${group}-${orderId}`)
          .map((event) => ({
            type: event.event_type.slice(`marketplace.review-${group}.`.length),
            data: JSON.parse(event.payload) as Record<string, unknown>,
          }));
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass of each reaction, in the incumbent's order.
        const pass = async (input: Omit<ProbeInput, "group"> = {}) => {
          const seen: string[] = [];
          for (const group of groupNames) seen.push(await probe({ group, ...input }));
          return seen.join("; ");
        };
        // Recovery steps of each reaction until one settles or refuses.
        const recoverUntilSettled = async (step: "recover" | "rebuild") => {
          const seen: string[] = [];
          for (const group of groupNames) {
            const steps = [await probe({ group, step })];
            for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
              steps.push(await probe({ group, step: "recover" }));
            seen.push(steps.join(","));
          }
          return seen.join("; ");
        };
        const dropMarkers = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              groupNames.map((group) => reactions[group].key),
            ]);
        };
        const syncIncumbent = async () => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let settled = "completed";
            await leased(otherControl, group, "marketplace-review-support-incumbent", (ctx) =>
              syncProjectionGroup(incumbent(inc, source, group).group, ctx),
            ).catch((error: unknown) => {
              settled = error instanceof Error ? error.message : "rejected";
            });
            seen.push(settled);
          }
          return seen.join("; ");
        };
        const generations = async () => {
          for (const group of groupNames) expect(await generation(native, group)).toEqual(await generation(inc, group));
          return JSON.stringify(await Promise.all(groupNames.map((group) => generation(native, group))));
        };

        note("empty", await pass());
        // ord_a has three requests whose ids sort apart from their arrival, with
        // one direction, the other, and none the aggregate knows; they are
        // reduced and released by a resolution with a party, a cancellation and
        // a resolution whose responsibility is no text. A repeated opening and
        // one no later than a cancellation hold nothing again.
        await opened("sup_2", "ord_a", day(1), { reviewDirections: ["seller-to-buyer"] });
        await opened("sup_10", "ord_a", day(2), { reviewDirections: ["buyer-to-seller", 5] });
        await opened("sup_B", "ord_a", "2026-12-03T12:00:00+02:00", { reviewDirections: ["sideways"] });
        await opened("sup_2", "ord_a", day(4));
        await resolved("sup_10", "ord_a", day(5), { responsibility: "seller", resolutionType: "full-refund" });
        await cancelled("sup_2", "ord_a", day(5));
        await opened("sup_2", "ord_a", day(5));
        await resolved("sup_B", "ord_a", day(6), { responsibility: { a: 1 }, resolutionType: 1e21 });
        // ord_b's ids are padded, its directions are a text and its fact traced.
        await opened(
          "sup_p",
          "\u00a0ord_b\n",
          day(1),
          { supportRequestId: " sup_p ", reviewDirections: "only buyer-to-seller" },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        // ord_c's request ends before it is seen to open, then opens later.
        await resolved("sup_c", "ord_c", day(3), { responsibility: "buyer", resolutionType: "\u2028é" });
        await opened("sup_c", "ord_c", day(2));
        await opened("sup_c", "ord_c", day(4));
        await cancelled("sup_c", "ord_c", day(3));
        // Facts without their time, and a type neither reaction reads.
        await opened("sup_s", null, null);
        await opened("sup_s", "ord_s", 0);
        await cancelled("sup_s", "ord_s", "");
        await appendFact("sup_s", "resolved", { orderId: "ord_s", resolution: null });
        await appendFact("sup_s", "resolved", { orderId: "ord_s" });
        await appendFact("sup_s", "closed", { orderId: "ord_s" });
        await drainWakes();
        note("a", await pass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", String(await ts()));
        await parity();
        expect((await stream("hold", "ord_a")).map(({ type, data }) => [type, data.activeSupportRequestIds])).toEqual([
          ["placed", ["sup_2"]],
          ["extended", ["sup_10", "sup_2"]],
          ["extended", ["sup_10", "sup_2", "sup_B"]],
          ["reduced", ["sup_2", "sup_B"]],
          ["reduced", ["sup_B"]],
          ["released", []],
        ]);
        expect((await stream("hold", "ord_b"))[0]?.data).toMatchObject({
          orderId: "ord_b",
          supportRequestId: "sup_p",
          heldDirections: ["buyer-to-seller"],
        });
        expect((await stream("hold", "ord_c")).map(({ type }) => type)).toEqual(["terminal-recorded", "placed"]);
        const scored = await stream("scoring", "ord_a");
        expect(scored).toHaveLength(8);
        expect(scored.at(-1)?.data).toMatchObject({
          supportFacts: [
            { supportRequestId: "sup_10", responsibility: "seller" },
            { supportRequestId: "sup_2", status: "open" },
            { supportRequestId: "sup_B", responsibility: "unrecognized-non-text-responsibility" },
          ],
          buyerToSeller: { reasonCode: "support-request-open" },
          operationalSignal: "responsibility-unrecognized",
        });
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: "marketplace.review-hold-ord_b", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
          { stream_id: "marketplace.review-scoring-ord_b", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        console.info("a: holds placed, extended, reduced and released; scoring facts; facts that dispatch nothing");

        // Each recognized party and none, for both reviewers.
        for (const [i, responsibility] of [
          "buyer",
          "seller",
          "carrier",
          "platform",
          "shared",
          "undetermined",
          null,
          undefined,
          "Seller",
          "",
        ].entries())
          await resolved("sup_r" + i, "ord_r" + i, day(7), { responsibility });
        await resolved("sup_r1b", "ord_r1", day(8), { responsibility: "buyer" });
        await cancelled("sup_r10", "ord_r10", day(8));
        note("r", await pass());
        await ts();
        await parity();
        const both = (reason: string, signal: string | null = null) => [reason, reason, signal];
        expect(
          (await events(native))
            .filter((event) => event.stream_id.startsWith("marketplace.review-scoring-ord_r"))
            .map((event) => {
              const data = JSON.parse(event.payload) as Record<string, { reasonCode: string } | null>;
              return [data.buyerToSeller?.reasonCode, data.sellerToBuyer?.reasonCode, data.operationalSignal];
            }),
        ).toEqual([
          ["reviewer-responsible", "subject-responsible", null],
          ["subject-responsible", "reviewer-responsible", null],
          both("external-responsibility"),
          both("external-responsibility"),
          both("non-directional-responsibility"),
          both("responsibility-undetermined"),
          both("responsibility-undetermined", "responsibility-missing"),
          both("responsibility-undetermined", "responsibility-missing"),
          both("responsibility-unrecognized", "responsibility-unrecognized"),
          both("responsibility-unrecognized", "responsibility-unrecognized"),
          both("multiple-responsibilities"),
          both("normal-completion"),
        ]);
        console.info("r: each responsibility, for the buyer's and the seller's review");

        // Hand the leased checkpoints to the incumbent on the native target and
        // back; each decides over the events the other left.
        await opened("sup_e", "ord_e", day(9));
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "marketplace-review-support-incumbent" });
        }
        await opened("sup_f", "ord_e", day(10), { reviewDirections: ["buyer-to-seller"] });
        await resolved("sup_e", "ord_e", day(11), { responsibility: "platform" });
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-native", await pass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "marketplace-review-support-native" });
        }
        await ts();
        await parity();
        expect((await stream("hold", "ord_e")).map(({ type, data }) => [type, data.holdStartedAt])).toEqual([
          ["placed", day(9)],
          ["extended", day(9)],
          ["reduced", day(9)],
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await opened("sup_g", "ord_g", day(9));
        await cancelled("sup_g", "ord_g", day(10));
        await resolved("sup_h", "ord_h", day(9), {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await opened("sup_h", "ord_h", day(8));
        await drainWakes();
        note("w", await pass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toHaveLength(7);
        expect(nativeWakes).toMatchObject([
          { correlationId: "event", emitted: "string", payload: { eventTypes: ["marketplace.review-hold.placed"] } },
          { payload: { eventTypes: ["marketplace.review-hold.released"] } },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "marketplace" } },
          { payload: { eventTypes: ["marketplace.review-scoring.disposition-projected.v1"] } },
          {},
          {},
          {},
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. Each stream has already
        // reached them, so neither side appends anything again.
        await dropMarkers();
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", await generations());
        note("f-current", await pass({ step: "recover" }));
        note("f-after", await pass());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled("rebuild"));
        expect(await events(native)).toEqual(kept);
        note("g-after", await pass());
        console.info("g: operator rebuild");

        // A time this port does not evaluate stops the native groups and
        // quarantines nothing. Once the fact holds one it does, both go on.
        await opened("sup_t", "ord_t", "3 December 2026");
        note("t-stalled", await pass());
        for (const group of groupNames) expect((await quarantineDetail(native, group)).poison).toEqual([]);
        expect(await events(native)).toEqual(kept);
        const correct = (id: string, payload: object) =>
          source.query(
            "UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1 AND stream_version=1",
            [request(id), JSON.stringify(payload)],
          );
        await correct("sup_t", { openedAt: day(3) });
        note("t-corrected", await pass());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls without a quarantine");

        // What the commands throw on, each on its own request: no order
        // (deferring a later fact), a blank time, a blank request id and
        // directions without an `includes`, which only the hold reads, and an
        // order whose streams hold a list, which the store refuses to read.
        // sup_k keeps moving.
        await opened("sup_l", "ord_l", day(9));
        await pass();
        await ts();
        for (const db of [native, inc])
          await db.query(
            "UPDATE event_store_events SET payload='[]' WHERE stream_id IN ('marketplace.review-hold-ord_l','marketplace.review-scoring-ord_l')",
          );
        await opened("q1", null, day(9));
        await cancelled("q1", "ord_q1", day(10));
        await opened("q2", "ord_q2", "  ");
        await opened("q3", "ord_q3", day(9), { supportRequestId: "  " });
        await opened("q4", "ord_q4", day(9), { reviewDirections: 5 });
        await cancelled("sup_l", "ord_l", day(10));
        await opened("sup_k", "ord_k", day(9));
        note("d", await pass());
        await ts();
        await parity();
        for (const group of groupNames)
          note(
            "d-blocked-" + group,
            JSON.stringify(
              (await quarantineDetail(native, group)).blocked.map((b) => [b.stream_id, b.deferred_event_count]),
            ),
          );
        const retryIncumbent = async (id: string) => {
          const seen: string[] = [];
          for (const group of groupNames)
            seen.push(
              String(
                (
                  await leased(otherControl, group, "marketplace-review-support-incumbent", (ctx) =>
                    incumbent(inc, source, group).runner.retryBlockedStream(request(id), ctx),
                  )
                ).state,
              ),
            );
          return seen.join("; ");
        };
        note("d-retry", await pass({ retry: request("q2") }));
        note("d-retry-incumbent", await retryIncumbent("q2"));
        note("d-retry-none", await pass({ retry: request("none_blocked") }));
        await parity();
        // The fact gains its order: a retry appends for it and for the fact
        // it had deferred.
        await correct("q1", { orderId: "ord_q1" });
        note("d-late", await pass({ retry: request("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        expect((await stream("hold", "ord_q1")).map(({ type }) => type)).toEqual(["placed", "released"]);
        expect(await stream("scoring", "ord_q1")).toHaveLength(2);
        console.info("d: the commands' throws quarantine the same requests; a retry appends");

        // Lost recovery markers with blocked streams: both replay and complete
        // no rebuild.
        await dropMarkers();
        note("e-steps", await recoverUntilSettled("recover"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count, hold then scoring.
      expect(receipts).toEqual([
        "empty=applied 0 0; applied 0 0",
        "a=applied 19 18; applied 19 18",
        "a-incumbent=18,18",
        "r=applied 31 12; applied 31 12",
        "b-incumbent=1,1",
        "b-native=applied 34 2; applied 34 2",
        "w=applied 38 4; applied 38 4",
        "f-steps=reset,completed; reset,completed",
        "f-incumbent=completed; completed",
        'f-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
        "f-current=current; current",
        "f-after=applied 38 0; applied 38 0",
        "g-steps=reset,completed; reset,completed",
        "g-after=applied 38 0; applied 38 0",
        "t-stalled=page refused; page refused",
        "t-corrected=applied 39 1; applied 39 1",
        "d=applied 47 7; applied 47 7",
        'd-blocked-hold=[["support.support-request-q1",1],["support.support-request-q2",0],["support.support-request-q3",0],["support.support-request-q4",0],["support.support-request-sup_l",0]]',
        'd-blocked-scoring=[["support.support-request-q1",1],["support.support-request-q2",0],["support.support-request-sup_l",0]]',
        "d-retry=still blocked; still blocked",
        "d-retry-incumbent=still-blocked; still-blocked",
        "d-retry-none=already resolved; already resolved",
        "d-late=resolved; resolved",
        "d-late-incumbent=resolved; resolved",
        "e-steps=reset,recovery stalled; reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-review-hold-reaction' cannot complete rebuild with blocked streams.; Projection group 'marketplace.marketplace-review-scoring-reaction' cannot complete rebuild with blocked streams.",
        'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
