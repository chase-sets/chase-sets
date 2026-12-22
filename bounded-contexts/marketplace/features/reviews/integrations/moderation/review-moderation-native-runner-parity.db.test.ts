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

const name = "marketplace_review_moderation_runner_parity";
const projectionName = "marketplace-review-moderation-reaction";
const key = projectionName + ":platform-operations:v1";
const leaseName = "projection-group:marketplace." + projectionName;
const eventTypes = ["platform-operations.reported-content.action-recorded"];
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_review_moderation_source_reader",
  "marketplace_review_moderation_target_writer",
  "marketplace_review_moderation_lease_writer",
] as const;
const schemas = [
  "marketplace_review_moderation_events",
  "marketplace_review_moderation_native",
  "marketplace_review_moderation_control",
  "marketplace_review_moderation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_MODERATION_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_MODERATION_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_MODERATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_MODERATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_moderation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_moderation_runner_parity$/u.test(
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
    throw new Error("invalid marketplace review moderation runner fixture");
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
          [name, "marketplace-review-moderation-runner-parity:" + marker, roles, major],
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
  // append to review streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_review_moderation_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_review_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_review_moderation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_review_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_review_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_review_moderation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_review_moderation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_review_moderation_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Marketplace's manifest and its review
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "marketplace.review-moderation-reaction",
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
  if (!result.acquired) throw new Error("incumbent could not acquire the marketplace review moderation lease");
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
// command stamps its event with its clock, so that time is masked where it is
// one: in the store's form and just before the event was recorded.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN payload->>stamp ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' THEN
          CASE WHEN (payload->>stamp)::timestamptz BETWEEN recorded_at-interval '30 seconds' AND recorded_at
            THEN jsonb_set(payload,ARRAY[stamp],'"now"') ELSE payload END
          ELSE payload END::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
          CROSS JOIN LATERAL (SELECT CASE event_type WHEN 'marketplace.review.feedback-redacted' THEN 'redactedAt' ELSE 'withdrawnAt' END AS stamp) s
        ORDER BY global_position`,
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-review-moderation-runner-"));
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
        if (!(await done)) throw new Error("marketplace review moderation runner exited without receipt");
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
  "moderates a review for an operator's action natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace review moderation fixture");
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
      const reviews = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_review_moderation_fixture",
          audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
          ...extra,
        }) as EventStoreContext;
      const content = (id: string, type = "review") => `platform-operations.reported-content-${type}-${id}`;
      const review = (id: string) => "marketplace.review-" + id;
      let actions = 0;
      // An operator's recorded action on a review, with members replaced.
      const acted = async (id: string, action: string, data: Record<string, unknown> = {}, extra?: object) => {
        const payload = {
          actionId: "rca_01ARZ3NDEKTSV4RRFFQ69G" + String(++actions).padStart(4, "0"),
          targetType: "review",
          targetId: id,
          action,
          note: "Reported as spam",
          operatorUserId: "usr_operator",
          recordedAt: "2026-12-02T10:00:00.000Z",
          ...data,
        };
        await operations.appendToStream({
          streamId: content(payload.targetId, payload.targetType),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: eventTypes[0]!, payload: payload as JsonObject }],
        });
      };
      // One review's history, the same on both targets.
      const written = async (id: string, facts: [string, Record<string, unknown>][] = [], data: object = {}) => {
        const submitted = {
          reviewId: id,
          orderId: "ord_1",
          authorAccountId: "acc_buyer",
          subjectAccountId: "acc_seller",
          authorRole: "buyer",
          rating: 4,
          feedback: "Quick and careful.",
          submittedAt: "2026-12-01T00:00:00.000Z",
          reviewWindowExpiresAt: "2027-01-30T00:00:00.000Z",
          ...data,
        };
        for (const store of reviews)
          await store.appendToStream({
            streamId: review(id),
            expectedVersion: "any",
            context: context(),
            events: [["review.submitted", submitted] as const, ...facts].map(([type, payload]) => ({
              eventType: "marketplace." + type,
              payload: payload as JsonObject,
            })),
          });
      };
      const revealed = (id: string): [string, Record<string, unknown>] => [
        "review.revealed",
        { reviewId: id, revealedAt: "2026-12-01T01:00:00.000Z", reason: "counterpart-submitted" },
      ];
      const replied = (id: string): [string, Record<string, unknown>] => [
        "review.reply-submitted",
        {
          reviewId: id,
          replyId: "rpl_" + id,
          subjectAccountId: "acc_seller",
          feedback: "Thank you",
          submittedAt: "2026-12-01T02:00:00.000Z",
        },
      ];
      const ts = (db = inc, c = otherControl, owner = "marketplace-review-moderation-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-review-moderation-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The events the commands appended so far: review, type and payload.
      const moderated = async () =>
        (await events(native)).flatMap((event) => {
          const data = JSON.parse(event.payload) as Record<string, unknown>;
          return data.redactedAt === "now" || data.withdrawnAt === "now"
            ? [[event.stream_id.slice(review("").length), event.event_type.slice("marketplace.review.".length), data]]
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
        // rvw_a loses its reply and then itself. rvw_b loses its feedback once
        // for two actions, the second without an operator. rvw_c has none to
        // lose, and its author had withdrawn rvw_d. rvw_e predates the reveal
        // window, was edited, and holds a published CSAT fact; its action is
        // traced and its note padded. rvw_n was stored without its id.
        await written("rvw_a", [revealed("rvw_a"), replied("rvw_a")]);
        await written("rvw_b", [], { authorRole: " seller ", rating: 5 });
        await written("rvw_c", [], { feedback: " \ufeff" });
        await written("rvw_d", [["review.withdrawn", { reviewId: "rvw_d", withdrawnAt: "2026-12-01T03:00:00.000Z" }]]);
        await written(
          "rvw_e",
          [
            ["review.updated", { reviewId: "rvw_e", rating: 1, feedback: "Edited", updatedAt: "2026-12-01T03:00:00Z" }],
            ["csat-outcome-fact.v1", {}],
          ],
          { reviewWindowExpiresAt: undefined, feedback: null },
        );
        await written("rvw_n", [], { reviewId: undefined });
        await acted("rvw_a", "withdraw-review-reply");
        await acted("rvw_a", "withdraw-review");
        await acted("rvw_b", "redact-review-feedback", { operatorUserId: null });
        await acted("rvw_b", "redact-review-feedback");
        await acted("rvw_c", "redact-review-feedback");
        await acted("rvw_d", "withdraw-review");
        await acted(
          "rvw_e",
          "redact-review-feedback",
          { note: "\u00a0Names a person \u2028\u00e9\n", recordedAt: "2026-12-02T12:00:00+02:00" },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        await acted("rvw_n", "withdraw-review");
        // Actions that need no review command, and another type.
        await acted("rvw_b", "dismiss", { note: null });
        await acted("rvw_b", "contact-seller", { note: "  " });
        await acted("rvw_b", "escalate-account-suspension");
        await acted("lst_1", "unlist", { targetType: "listing" });
        await acted("acc_01ARZ3NDEKTSV4RRFFQ69G5FAV", "redact-profile-display-name", {
          targetType: "account-profile",
        });
        await operations.appendToStream({
          streamId: content("rvw_b"),
          expectedVersion: "any",
          context: context(),
          events: [{ eventType: "platform-operations.reported-content.reported", payload: { targetId: "rvw_b" } }],
        });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        const by = { operatorUserId: "usr_operator", reason: "Reported as spam" };
        expect(await moderated()).toEqual([
          ["rvw_a", "reply-withdrawn", { reviewId: "rvw_a", withdrawnAt: "now", ...by }],
          ["rvw_a", "withdrawn", { reviewId: "rvw_a", withdrawnAt: "now", actorType: "operator", ...by }],
          [
            "rvw_b",
            "feedback-redacted",
            { reviewId: "rvw_b", redactedAt: "now", ...by, operatorUserId: "unknown-operator" },
          ],
          [
            "rvw_e",
            "feedback-redacted",
            { reviewId: "rvw_e", redactedAt: "now", ...by, reason: "Names a person \u2028\u00e9" },
          ],
          ["rvw_n", "withdrawn", { withdrawnAt: "now", actorType: "operator", ...by }],
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: review("rvw_e"), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        note(
          "a-outputs",
          JSON.stringify((await ledger(native)).map((row) => (row.output_global_positions as string[] | null)?.length)),
        );
        console.info("a: each action, what is already done, stored shapes and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each moderates the review the other had.
        await written("rvw_f", [revealed("rvw_f"), replied("rvw_f")]);
        await acted("rvw_f", "redact-review-feedback");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-review-moderation-incumbent" });
        // The incumbent's redaction, asked for again, is found natively.
        await acted("rvw_f", "redact-review-feedback");
        await acted("rvw_f", "withdraw-review-reply");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-review-moderation-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await written("rvw_g");
        await written("rvw_h");
        await acted("rvw_g", "redact-review-feedback");
        await acted("rvw_h", "withdraw-review", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await acted("rvw_h", "withdraw-review");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["marketplace.review.feedback-redacted"] },
          },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "marketplace" } },
        ]);
        expect(nativeWakes).toHaveLength(2);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every action. What each did is done,
        // so neither side appends anything again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "marketplace-review-moderation-incumbent", (ctx) =>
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
        await written("rvw_t");
        await acted("rvw_t", "withdraw-review", { recordedAt: "0999-12-31T00:00:00Z" });
        const unread = await events(native);
        note("t-stalled", await probe());
        expect((await quarantineDetail(native)).poison).toEqual([]);
        expect(await events(native)).toEqual(unread);
        const correct = (id: string, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            content(id),
          ]);
        await correct("rvw_t", `payload||'{"recordedAt":"2026-12-02T10:00:00Z"}'`);
        note("t-corrected", await probe());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls without a quarantine");

        // What the reader and the commands throw on, each on its own review: no
        // review (deferring a later action), no reply, a withdrawn review's
        // feedback, a note over 1000 units, an event the aggregate does not
        // know, a stored list, which the store refuses to read, a rating and a
        // role the aggregate refuses, and a record with another member. rvw_k
        // keeps moving.
        await written("rvw_q2");
        await written("rvw_q3", [["review.withdrawn", { reviewId: "rvw_q3" }]]);
        await written("rvw_q4");
        await written("rvw_q5", [["review.archived", { reviewId: "rvw_q5" }]]);
        await written("rvw_q6", [["csat-outcome-fact.v1", {}]]);
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1 AND stream_version=2", [
            review("rvw_q6"),
          ]);
        await written("rvw_q7", [], { rating: 4.5 });
        await written("rvw_q8", [], { authorRole: "platform" });
        await written("rvw_q9");
        await written("rvw_k");
        await acted("rvw_q1", "redact-review-feedback");
        await acted("rvw_q1", "withdraw-review");
        await acted("rvw_q2", "withdraw-review-reply");
        await acted("rvw_q3", "redact-review-feedback");
        await acted("rvw_q4", "withdraw-review", { note: "x".repeat(1001) });
        for (const id of ["rvw_q5", "rvw_q6", "rvw_q7", "rvw_q8"]) await acted(id, "withdraw-review");
        await acted("rvw_q9", "withdraw-review", { severity: "high" });
        await acted("rvw_k", "withdraw-review");
        note("d", await probe());
        await ts();
        await parity();
        expect((await moderated()).at(-1)?.[0]).toBe("rvw_k");
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              (b.stream_id as string).slice(content("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "marketplace-review-moderation-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(content(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: content("rvw_q2") }));
        note("d-retry-incumbent", await retryIncumbent("rvw_q2"));
        note("d-retry-none", await probe({ retry: content("none_blocked") }));
        await parity();
        // The review arrives, and a record loses its extra member: a retry
        // moderates each, and settles the action the first had deferred.
        await written("rvw_q1");
        await correct("rvw_q9", "payload-'severity'");
        for (const id of ["rvw_q1", "rvw_q9"]) {
          note("d-late-" + id, await probe({ retry: content(id) }));
          note("d-late-incumbent-" + id, await retryIncumbent(id));
        }
        await parity();
        expect((await moderated()).slice(-3).map(([id, type]) => [id, type])).toEqual([
          ["rvw_q1", "feedback-redacted"],
          ["rvw_q1", "withdrawn"],
          ["rvw_q9", "withdrawn"],
        ]);
        console.info("d: the throws quarantine the same streams; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild. rvw_q1's redaction is refused this time, since
        // the review it redacted is now withdrawn.
        const appended = await events(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "marketplace-review-moderation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await events(native)).toEqual(appended);
        expect((await quarantineDetail(native)).blocked).toContainEqual(
          expect.objectContaining({ stream_id: content("rvw_q1"), state: "blocked" }),
        );
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 14 13",
        "a-outputs=[1,1,1,0,0,0,1,1,0,0,0,0,0]",
        "b-incumbent=1",
        "b-native=applied 17 2",
        "w=applied 20 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 20 0",
        "g-steps=reset,completed",
        "g-after=applied 20 0",
        "t-stalled=page refused",
        "t-corrected=applied 21 1",
        "d=applied 32 11",
        'd-blocked=[["rvw_q1",1],["rvw_q2",0],["rvw_q3",0],["rvw_q4",0],["rvw_q5",0],["rvw_q6",0],["rvw_q7",0],["rvw_q8",0],["rvw_q9",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-rvw_q1=resolved",
        "d-late-incumbent-rvw_q1=resolved",
        "d-late-rvw_q9=resolved",
        "d-late-incumbent-rvw_q9=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-review-moderation-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
