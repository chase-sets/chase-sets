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
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_review_notice_runner_parity";
const identity = "marketplace-review-notification-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = ["marketplace.review.revealed"];

const roles = ["review_notice_source_reader", "review_notice_target_writer", "review_notice_lease_writer"] as const;
const schemas = [
  "review_notice_events",
  "review_notice_native",
  "review_notice_control",
  "review_notice_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_NOTICE_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_NOTICE_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_NOTICE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_NOTICE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_notice_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_notice_runner_parity$/u.test(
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
    throw new Error("invalid review notice runner fixture");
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
          [name, "marketplace-review-notice-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO review_notice_source_reader",
  );
  // A pass reads the review pages and sources Marketplace's review projections
  // write and upserts notices into the outbox Marketplace's other writers
  // share; recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON marketplace_review_pages,marketplace_review_account_sources,marketplace_review_order_sources TO review_notice_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO review_notice_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO review_notice_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO review_notice_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO review_notice_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO review_notice_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_notice_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own review notice subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const sets = marketplaceModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect(set.streamPrefixes).toEqual(["marketplace.review-"]);
  const runner = createSubscriptionRunner("marketplace", target, source, {
    subscriptionName: "marketplace." + identity,
    handlerKind: "projection",
    sourceContextName: "marketplace",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("marketplace", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...marketplaceModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1, ownedTables: [] });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the review notice lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every outbox column in insertion order. The outbox stamps its own clock, so
// those three timestamps are checked for agreement, not equality across runs:
// a first insert stamps one time, and a replay's upsert keeps the earlier
// schedule and only moves updated_at.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        (next_attempt_at=created_at AND created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY outbox_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "review-notice-runner-"));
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
        if (!(await done)) throw new Error("review notice runner exited without receipt");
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
  "replays stored review reveals natively into the Marketplace outbox with the incumbent's notices, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing review notice fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_review_notice_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, traceId?: string) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (reviewId: string) => "marketplace.review-" + reviewId;
      const revealed = "marketplace.review.revealed";
      const ulid = "01JZ8Q4V6X3K9M2N5P7R8S9T0W";
      const reveal = (id: string, reviewId: unknown = id, traceId?: string) =>
        appendTo(
          stream(id),
          revealed,
          { reviewId, revealedAt: "2026-12-01T00:00:00.000Z", reason: "window-expired" } as JsonObject,
          traceId,
        );
      // The rows Marketplace's review and review source projections keep, on both
      // targets: the review's page, its author's name and its order's email. A
      // name or email left out is a row that has not been stored.
      async function reviewed(
        reviewId: string,
        authorRole: string,
        stored: { order?: string; name?: string; email?: string | null; held?: boolean } = {},
      ) {
        const order = stored.order ?? "ord_" + reviewId;
        for (const db of [native, inc]) {
          await db.query(
            `INSERT INTO marketplace_review_pages (review_id,order_id,author_account_id,subject_account_id,author_role,rating,status,submitted_at,updated_at,held)
              VALUES ($1,$2,$3,$4,$5,5,'active',now(),now(),$6)`,
            [reviewId, order, "acc_by_" + reviewId, 'acc_"of" ' + reviewId, authorRole, stored.held ?? false],
          );
          if (stored.name !== undefined)
            await db.query(
              "INSERT INTO marketplace_review_account_sources (account_id,display_name,status,updated_at) VALUES ($1,$2,'active',now())",
              ["acc_by_" + reviewId, stored.name],
            );
          if (stored.email !== undefined)
            await db.query(
              `INSERT INTO marketplace_review_order_sources (order_id,buyer_account_id,seller_account_id,status,created_at,updated_at,buyer_email)
                VALUES ($1,'acc_b','acc_s','placed',now(),now(),$2)`,
              [order, stored.email],
            );
        }
      }
      const ts = (db = inc, c = otherControl, owner = "review-notice-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "review-notice-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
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
      // The incumbent's own recovery on one target: what it settles as.
      const sync = (c: PgQueryable, db: PgTransactionalPool) =>
        leased(c, "review-notice-incumbent", (ctx) => syncProjectionGroup(incumbent(db, source).group, ctx)).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());

        // A buyer with a padded email, an escaped author name, a ULID order and
        // a trace is told by email and web; a seller by web only, its author
        // unnamed; a buyer with a null, a blank and no stored email by web only,
        // one of them under an id the link and the delivery id encode. A held
        // review, an unknown one and an absent, null, numeric or boolean id that
        // names none write nothing, a repeated reveal upserts the same rows, and
        // another type and a fact outside the prefix are passed over.
        await reviewed("rev_1", "seller", {
          order: "ord_" + ulid,
          name: 'Shop "S" \\é',
          email: "  buyer@example.test\n",
        });
        await reviewed("rev_2", "buyer", { email: "unread@x.test" });
        await reviewed("rev_3", "seller", { name: "", email: null });
        await reviewed("rev_é1", " seller ", { email: " \t " });
        await reviewed("rev_4", "seller");
        await reviewed("rev_5", "seller", { email: "held@x.test", held: true });
        await reveal("rev_1", "rev_1", "trc_1");
        await reveal("rev_2");
        await reveal("rev_3", "rev_3", "trc é");
        await reveal("rev_é1");
        await reveal("rev_4");
        await reveal("rev_5");
        await reveal("rev_missing");
        await appendTo(stream("rev_b1"), revealed, { revealedAt: "2026-12-01T00:00:00.000Z" });
        await reveal("rev_b2", null);
        await reveal("rev_b3", 41.5);
        await reveal("rev_b4", true);
        await reveal("rev_1");
        await appendTo(stream("rev_1"), "marketplace.review.submitted", { reviewId: "rev_1" });
        await appendTo("marketplace.listing-rev_2", revealed, { reviewId: "rev_2" });
        note("a", await probe());
        await ts();
        await parity();
        note(
          "a-rows",
          JSON.stringify(
            (await rows(native)).map((r) => [r.delivery_id, r.source_global_position, r.correlation_id === "trc é"]),
          ),
        );
        expect(
          (await rows(native)).map((r) => {
            const message = JSON.parse(String(r.message_json)) as { title: string; body: string; actionHref: string };
            return [
              message.title,
              message.body.replace(" left you a review. You can now view it and respond.", ""),
              message.actionHref,
            ];
          }),
        ).toEqual([
          ...Array(2).fill(["A review on order ORD-7R8S9T0W is now visible", 'Shop "S" \\é', "/account/reviews/rev_1"]),
          ["A review on order ord_rev_2 is now visible", "the buyer", "/account/reviews/rev_2"],
          ["A review on order ord_rev_3 is now visible", "", "/account/reviews/rev_3"],
          ["A review on order ord_rev_é1 is now visible", "the seller", "/account/reviews/rev_%C3%A91"],
          ["A review on order ord_rev_4 is now visible", "the seller", "/account/reviews/rev_4"],
        ]);
        console.info("a: email and web notices, fallback names, encoded links, skips and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await reviewed("rev_6", "seller", { email: "six@x.test" });
        await reviewed("rev_7", "seller", { email: "seven@x.test" });
        await reveal("rev_6");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "review-notice-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-notice-incumbent" });
        await reveal("rev_7");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-notice-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (the group owns no table, so the reset clears none) and settle
        // revision 1, as the incumbent's own sync does on its target. A notice
        // already sent keeps its message and schedule, and another writer's
        // row survives.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',sent_at='2026-12-01T00:00:00Z'
              WHERE outbox_id=(SELECT min(outbox_id) FROM notification_outbox)`,
          );
          await db.query(
            `INSERT INTO notification_outbox (delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
              source_global_position,source_occurred_at,projection_name,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at)
              VALUES ('stray','stray','email','other','operational','c','{}','{}','evt_s',1,'2026-12-01T00:00:00Z','other-projection','pending',0,5,now(),now(),now())`,
          );
        }
        const kept = (await rows(native)).map(({ stamped, ...r }) => r);
        // A pending notice another writer altered is rewritten by the replay:
        // its message and correlation return and its attempt limit is raised
        // back, while its earlier schedule is kept.
        const tamper = async (targets: readonly PgQueryable[]) => {
          for (const db of targets)
            await db.query(
              `UPDATE notification_outbox SET message_json='{"tampered":true}',correlation_id='tampered',max_attempts=3
                WHERE outbox_id=(SELECT min(outbox_id) FROM notification_outbox WHERE status='pending' AND projection_name=$1)`,
              [identity],
            );
          expect((await rows(native)).map(({ stamped, ...r }) => r)).not.toEqual(kept);
        };
        await tamper([native, inc]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await sync(otherControl, inc));
        await parity();
        expect((await rows(native)).map(({ stamped, ...r }) => r)).toEqual(kept);
        expect((await rows(native))[0]).toMatchObject({ status: "sent", message_json: '{"sent":true}' });
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        await tamper([native]);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect((await rows(native)).map(({ stamped, ...r }) => r)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // An unknown author role (a later fact on its stream is deferred) and
        // the review ids the link builder refuses (one with a space, one that
        // names the received page and a number) each quarantine their stream
        // before anything is written, while another stream keeps moving. A held
        // review with an unknown role is skipped first.
        await reviewed("rev_q1", "operator", { email: "q@x.test" });
        await reviewed("rev q2", "seller", { email: "q@x.test" });
        await reviewed("Received", "buyer");
        await reviewed("7", "buyer");
        await reviewed("rev_q5", "operator", { held: true });
        await reviewed("rev_8", "buyer");
        await reveal("rev_q1");
        await reveal("rev_q1");
        await reveal("rev_q2", "rev q2");
        await reveal("rev_q3", "Received");
        await reveal("rev_q4", 7);
        await reveal("rev_q5");
        await reveal("rev_8");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; once the stored role is known it applies and the
        // deferred reveal follows.
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "review-notice-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(stream(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: stream("rev_q1") }));
        note("d-retry-incumbent", await retryIncumbent("rev_q1"));
        await parity();
        for (const db of [native, inc])
          await db.query("UPDATE marketplace_review_pages SET author_role='seller' WHERE review_id='rev_q1'");
        note("d-repaired", await probe({ retry: stream("rev_q1") }));
        note("d-repaired-incumbent", await retryIncumbent("rev_q1"));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        await parity();
        expect((await rows(native)).filter((r) => String(r.idempotency_key).endsWith(":rev_q1"))).toHaveLength(2);
        console.info("d: throws quarantine the same streams; retries match before and after a repair");

        // An object or an array as the review id stalls the native group. The
        // incumbent binds its text on handback: an object that names no review
        // writes nothing, and an array whose text does name one reaches the link
        // builder, which refuses it.
        await reviewed('{"rev_c"}', "buyer");
        for (const [label, id, value] of [
          ["o", "rev_o", { b: 1, a: 2 }],
          ["c", "rev_c", ["rev_c"]],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
          const at = await reveal(id, value);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no notice.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "review-notice-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await rows(native)).toEqual(rowsBefore);
        }
        note("c-blocked", JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.state])));
        console.info("o, c: rendered ids stall the native group; the incumbent passes or quarantines them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: neither rebuild completes, the native replay stopping at
        // the first stall. The incumbent's sync then takes the native target
        // the rest of the way, and both settle alike.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await sync(otherControl, inc));
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect((await rows(native)).every((r) => r.stamped)).toBe(true);
        expect(await rows(native)).toEqual(await rows(inc));
        const [nl, il] = [await ledger(native), await ledger(inc)];
        expect(nl.slice(0, -1)).toEqual(il.slice(0, nl.length - 1));
        note("e-ledger", JSON.stringify([nl.length, il.length, nl.at(-1)?.stream_id, nl.at(-1)?.status]));
        const handback = await sync(control, native);
        note("e-handback", handback);
        expect(await sync(otherControl, inc)).toBe(handback);
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info(
          "e: a refused rebuild stays rebuilding on the next incumbent sync, which also passes the native stall",
        );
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
  // Fourteen facts, twelve of them reveals on review streams.
  "a=applied 14 12",
  // Delivery id, latest source position (rev_1 was revealed twice) and whether the traced correlation was kept.
  'a-rows=[["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_1:email:1","12",false],["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_1:web:2","12",false],["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_2:web:1","2",false],["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_3:web:1","3",true],["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_%C3%A91:web:1","4",false],["notification-delivery:v1:notifications%3Amarketplace%3Areview_revealed%3Arev_4:web:1","5",false]]',
  // One reveal each way.
  "b-incumbent=1",
  "b-native=applied 16 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 16 0",
  "g-steps=reset,completed",
  "g-after=applied 16 0",
  // Seven more reveals; four streams quarantine, one with a deferred reveal.
  "d=applied 23 7",
  'd-blocked=[["marketplace.review-rev_q1",1],["marketplace.review-rev_q2",0],["marketplace.review-rev_q3",0],["marketplace.review-rev_q4",0]]',
  "d-retry=still blocked",
  "d-retry-incumbent=still-blocked",
  "d-repaired=resolved",
  "d-repaired-incumbent=resolved",
  "d-retry-none=already resolved",
  // Position 24 stalls natively; 25 is the array the incumbent quarantines.
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 24 0",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 25 0",
  'c-blocked=[["marketplace.review-rev_c","blocked"],["marketplace.review-rev_q1","resolved"],["marketplace.review-rev_q2","blocked"],["marketplace.review-rev_q3","blocked"],["marketplace.review-rev_q4","blocked"]]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'marketplace.marketplace-review-notification-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  // The native replay stops at the first stall, one ledger row before the incumbent's.
  'e-ledger=[22,23,"marketplace.review-rev_o","transient"]',
  "e-handback=Projection group 'marketplace.marketplace-review-notification-projection' cannot complete rebuild with blocked streams.",
];
