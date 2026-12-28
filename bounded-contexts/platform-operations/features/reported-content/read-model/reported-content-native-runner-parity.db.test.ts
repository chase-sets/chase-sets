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
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import { reportedContentSchemaSql } from "./schema";

const name = "reported_content_runner_parity";
const projection = "reported-content-queue-projection";
const contexts = ["identity", "marketplace", "platform-operations"] as const;
const keys = [
  projection + ":identity:v1",
  projection + ":marketplace:v1",
  projection + ":platform-operations:v1",
] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "reported_identity_reader",
  "reported_marketplace_reader",
  "reported_operations_reader",
  "reported_target_writer",
  "reported_lease_writer",
] as const;
const schemas = [
  "reported_identity_events",
  "reported_marketplace_events",
  "reported_operations_events",
  "reported_native",
  "reported_control",
  "reported_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.REPORTED_CONTENT_RUNNER_URL,
    marker = process.env.REPORTED_CONTENT_RUNNER_MARKER,
    binary = process.env.REPORTED_CONTENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.REPORTED_CONTENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/reported_content_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/reported_content_runner_parity$/u.test(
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
    throw new Error("invalid reported content runner fixture");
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
          [name, "reported-content-runner-parity:" + marker, roles, major],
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
  const pools = schemas.map((schema) => schemaPool(raw, schema));
  const [native, control, inc, otherControl] = pools.slice(contexts.length) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const sources = Object.fromEntries(contexts.map((source, i) => [source, pools[i]!])) as Sources;
  for (const [i, source] of contexts.entries()) {
    await sources[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    // Positions do not overlap, so each checkpoint names the source its member read.
    if (i > 0)
      await sources[source].query(
        `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${String(i * 1000 + 1)}`,
      );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${roles[i]!}`,
    );
  }
  // The queue pages and the realtime outbox each fact's invalidation writes.
  for (const target of [native, inc])
    await target.query(
      composeModuleSchemaSql({ schemaSql: [reportedContentSchemaSql, realtimeOutboxSchemaSql].join("\n\n") }),
    );
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass inserts, reads and updates its pages and writes the realtime outbox; replay-only recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_operations_reported_content_queue_pages TO reported_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO reported_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO reported_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO reported_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO reported_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO reported_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO reported_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<(typeof contexts)[number], PgTransactionalPool>;
// The worker builds the three subscriptions from Platform Operations' manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(contexts);
  const runners = matches.map((s) =>
    createSubscriptionRunner("platform-operations", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the reported content lease");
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
// Every column of the pages but `response_version`, times as the server renders them. The incumbent's worker runs the
// three subscriptions together, so how often a page changed depends on which fact it applied first.
async function pages(db: PgQueryable) {
  return (
    await db.query<{ page: Record<string, unknown> }>(
      "SELECT to_jsonb(q) - 'response_version' AS page FROM platform_operations_reported_content_queue_pages q ORDER BY target_type,target_id",
    )
  ).rows.map((row) => row.page);
}
// Outbox rows by their identity, not their sequence-assigned id. The payload is compared as jsonb and by its byte
// count: its key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query<{ position: string; projection_name: string; patch_key: string; topics: string[] }>(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.projection_name,o.patch_key`,
    )
  ).rows;
}
// Each topic's head is its newest outbox row. Which fact that is depends on the order the incumbent applied them in.
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,h.outbox_id=(SELECT max(t.outbox_id) FROM realtime_projection_outbox_topics t WHERE t.topic=h.topic) AS newest
        FROM realtime_projection_topic_heads h ORDER BY h.topic`,
    )
  ).rows;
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "reported-content-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = roles.map((role, i) => {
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
      const [identity, marketplace, operations, target, control] = urls;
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
        proc.stdin.end(
          JSON.stringify({
            identity,
            marketplace,
            operations,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("reported content runner exited without receipt");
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
  "replays the three stored subscriptions of the reported content group natively with the incumbent's pages, realtime outbox, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing reported content fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      const context = {
        tenantId: "tnt_reported_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const append = async (source: keyof Sources, streamId: string, eventType: string, payload: JsonObject) => {
        await createPostgresEventStore({ pool: sources[source] }).appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return streamId;
      };
      const ulid = (prefix: string, n: number) => `${prefix}_01ARZ3NDEKTSV4RRFFQ69${String(n).padStart(5, "0")}`;
      let minted = 0;
      const mint = (prefix: string) => ulid(prefix, ++minted);
      // An account may have a name in place of a ULID.
      const seller = (n: number) => (n === 3 ? "acc_Seeded-seller_3" : ulid("acc", 90_000 + n));
      const MONDAY = "2026-11-16T15:00:00.000Z";
      const TUESDAY = "2026-11-17T15:00:00.000Z";
      const WEDNESDAY = "2026-11-18T15:00:00.000Z";
      const profile = (target: string, reason: string, submittedAt: string, more: JsonObject = {}) =>
        append("identity", "identity.account-profile-" + target, "identity.account-profile.report-submitted", {
          version: 1,
          reportId: mint("rpt"),
          targetType: "account-profile",
          targetId: target,
          reporterAccountId: "acc_system",
          reason,
          details: null,
          submittedAt,
          ...more,
        });
      // Returns the report's stream, so a case can withdraw it from the fixture.
      const report = (targetId: string, reason: string, submittedAt: string, more: JsonObject = {}) => {
        const reportId = mint("rpt");
        return append("marketplace", "marketplace.report-" + reportId, "marketplace.report.submitted", {
          reportId,
          targetType: "listing",
          targetId,
          targetOwnerAccountId: null,
          reporterKind: "visitor",
          reporterKey: "visitor:1",
          reporterAccountId: null,
          reporterUserId: null,
          reason,
          details: null,
          sourceRoutePath: "/items/" + targetId,
          submittedAt,
          ...more,
        });
      };
      const owned = (n: number) => ({ targetOwnerAccountId: seller(n) });
      const enforcement = (source: string, sourceActionId: string, occurredAt: string) => ({
        version: 1,
        listingEnforcementActionId: mint("lea"),
        accountId: "acc_1",
        source,
        sourceActionId,
        occurredAt,
      });
      const operatorUnlist = (listing: string, at: string, more: JsonObject = {}) =>
        append("marketplace", "marketplace.listing-" + listing, "marketplace.listing.operator-unlisted", {
          listingEnforcement: enforcement("operator-unlist", mint("rca"), at),
          ...more,
        });
      const autoUnlist = (listing: string, payload: JsonObject) =>
        append("marketplace", "marketplace.listing-" + listing, "marketplace.listing.auto-unlisted", payload);
      const enforced = (at: string) => {
        const reportId = mint("rpt");
        return {
          reportId,
          reportCount: 3,
          threshold: 3,
          autoUnlistedAt: at,
          listingEnforcement: enforcement("automatic-report-threshold", reportId, at),
        };
      };
      const operated = (targetType: string, targetId: string) =>
        `platform-operations.reported-content-${targetType}-${targetId}`;
      const act = (targetType: string, targetId: string, action: string, recordedAt: string, more: JsonObject = {}) =>
        append(
          "platform-operations",
          operated(targetType, targetId),
          "platform-operations.reported-content.action-recorded",
          {
            actionId: mint("rca"),
            targetType,
            targetId,
            action,
            note: "seen",
            operatorUserId: "usr_op",
            recordedAt,
            ...more,
          },
        );
      const acknowledge = (listing: string, startedAt: string, acknowledgedAt: string, more: JsonObject = {}) =>
        append(
          "platform-operations",
          operated("listing", listing),
          "platform-operations.reported-content.acknowledged",
          { targetType: "listing", targetId: listing, startedAt, acknowledgedAt, operatorUserId: "usr_op", ...more },
        );
      const ts = (db = inc, c = otherControl, owner = "reported-content-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "reported-content-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      // Each target's status, severity, policy code, whether it is open, and its report count.
      const states = async (...targets: string[]) => {
        const stored = await pages(native);
        return targets.map((id) => {
          const page = stored.find((p) => p.target_id === id);
          return page
            ? [page.status, page.severity, page.policy_code, page.response_open, page.report_count]
                .map(String)
                .join(":")
            : "absent";
        });
      };
      const times = async (id: string) => {
        const page = (await pages(native)).find((p) => p.target_id === id);
        return [page?.response_started_at, page?.acknowledged_at, page?.acknowledge_due_at, page?.disposition_due_at];
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "reported-content-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Every reason a profile report may state, and every listing reason the policy names, with two it does not.
        const profileReasons = [
          "impersonation-or-deception",
          "harassment-or-abuse",
          "hate-or-discrimination",
          "sexual-exploitation",
          "personal-information",
          "spam-or-manipulation",
          "other",
        ];
        for (const [i, reason] of profileReasons.entries())
          await profile(seller(i), reason, MONDAY, { details: i === 6 ? 'It "copies" us \u{1f600}' : null });
        const listingReasons = [
          "counterfeit-concern",
          "stolen-photos",
          "prohibited-item",
          "pricing-scam",
          "harassment-or-abuse",
          "personal-information",
          "other",
          "made-up",
          "__proto__",
        ];
        for (const [i, reason] of listingReasons.entries()) await report("lst_r" + String(i), reason, MONDAY);
        // Reports of one target in any order, one redelivered, one for the target's review and one naming its owner late.
        await report("lst_m", "other", "2026-11-16T15:00:00Z", { details: "first", reporterKind: "account" });
        await report("lst_m", "counterfeit-concern", "2026-11-13T09:00:00-06:00", owned(20));
        const again = { reportId: "legacy 1", ...owned(21) };
        await report("lst_m", "other", TUESDAY, again);
        await report("lst_m", "other", TUESDAY, again);
        await report("lst_m", "stolen-photos", WEDNESDAY, { ...again, reason: "personal-information" });
        await report("rev_m", "other", MONDAY, { targetType: "review", ...owned(20) });
        // Unlistings: automatic ones with an enforcement and as history stored them, an operator's, and one never reported.
        for (const id of ["lst_u1", "lst_u2", "lst_u3", "lst_u4"]) await report(id, "other", MONDAY);
        await autoUnlist("lst_u1", enforced(TUESDAY));
        await autoUnlist("lst_u2", { autoUnlistedAt: TUESDAY, reportId: 7, threshold: 3, extra: [] });
        await autoUnlist("lst_u3", { autoUnlistedAt: null });
        await operatorUnlist("lst_u4", TUESDAY);
        await operatorUnlist("lst_never", TUESDAY);
        // Starts on a holiday, a weekend, both daylight-saving changes, the year's end and before 1970.
        const starts = {
          lst_d1: "2026-11-26T15:00:00.000Z",
          lst_d2: "2026-11-21T18:30:00.5Z",
          lst_d3: "2026-10-31T06:30:00.250Z",
          lst_d4: "2026-03-07T08:30:00.000Z",
          lst_d5: "2027-12-31T15:00:00.000Z",
          lst_d6: "1969-12-31T23:59:59.999Z",
          lst_d7: "2028-02-29T23:59:59.999+13:45",
        };
        for (const [id, at] of Object.entries(starts)) await report(id, "harassment-or-abuse", at);
        note("a", await probe());
        await ts();
        await parity();
        note("a-profiles", (await states(...profileReasons.map((_, i) => seller(i)))).join(" "));
        note("a-listings", (await states(...listingReasons.map((_, i) => "lst_r" + String(i)))).join(" "));
        note("a-merged", (await states("lst_m", "rev_m")).join(" "));
        note("a-unlisted", (await states("lst_u1", "lst_u2", "lst_u3", "lst_u4", "lst_never")).join(" "));
        for (const id of Object.keys(starts)) note("a-" + id, JSON.stringify(await times(id)));
        // Every handled fact invalidates the attention queue under its member's name, the unlisting of a listing never
        // reported included.
        const patches = await outbox(native);
        expect(patches).toHaveLength(38);
        expect(new Set(patches.map((o) => o.projection_name))).toEqual(
          new Set([`identity.${projection}`, `marketplace.${projection}`]),
        );
        expect(new Set(patches.flatMap((o) => o.topics))).toEqual(
          new Set(["platform-operations:admin:operations-attention"]),
        );
        console.info("a: every reason, merged and redelivered reports, unlistings and calendar edges");

        // Every action of every target.
        for (const [i, action] of ["dismiss", "contact-seller", "unlist", "escalate-account-suspension"].entries())
          await act("listing", "lst_r" + String(i), action, TUESDAY);
        const reviewActions = [
          "dismiss",
          "contact-seller",
          "withdraw-review",
          "redact-review-feedback",
          "withdraw-review-reply",
          "escalate-account-suspension",
        ];
        for (const [i, action] of reviewActions.entries()) {
          await report("rev_" + String(i), "other", MONDAY, { targetType: "review" });
          await act("review", "rev_" + String(i), action, TUESDAY);
        }
        const profileActions = [
          "dismiss",
          "contact-account",
          "redact-profile-display-name",
          "escalate-account-suspension",
        ];
        for (const [i, action] of profileActions.entries())
          await act("account-profile", seller(i), action, TUESDAY, i === 0 ? { note: null, operatorUserId: null } : {});
        // An action, an acknowledgement and an earlier action on targets not reported yet.
        await act("listing", "lst_b1", "dismiss", TUESDAY);
        await act("listing", "lst_b2", "dismiss", TUESDAY);
        await act("listing", "lst_b2", "unlist", MONDAY);
        await acknowledge("lst_b3", MONDAY, "2026-11-16T15:30:00.000Z");
        // Acknowledgements of one start: the earliest counts, one of another start does not, and a repeat is one.
        await acknowledge("lst_r4", "2026-11-16T09:00:00-06:00", "2026-11-16T17:00:00.000Z");
        await acknowledge("lst_r4", MONDAY, "2026-11-16 16:00:00.25+00", { operatorUserId: null, extra: 1 });
        await acknowledge("lst_r4", MONDAY, "2026-11-16 16:00:00.25+00", { operatorUserId: null });
        await acknowledge("lst_r5", TUESDAY, "2026-11-17T16:00:00.000Z");
        // An action against an automatic unlisting older and newer than it.
        await act("listing", "lst_u1", "dismiss", MONDAY);
        await act("listing", "lst_u2", "dismiss", WEDNESDAY);
        await act("listing", "lst_u4", "dismiss", MONDAY);
        note("o", await probe());
        await ts();
        await parity();
        note(
          "o-listings",
          (await states("lst_r0", "lst_r1", "lst_r2", "lst_r3", "lst_u1", "lst_u2", "lst_u4")).join(" "),
        );
        note("o-reviews", (await states(...reviewActions.map((_, i) => "rev_" + String(i)))).join(" "));
        note("o-profiles", (await states(...profileActions.map((_, i) => seller(i)))).join(" "));
        note("o-early", (await states("lst_b1", "lst_b2", "lst_b3")).join(" "));
        note("o-acknowledged", JSON.stringify([await times("lst_r4"), await times("lst_r5")]));
        console.info("o: every action, facts before their report and acknowledgements");

        // Reports after the operators' facts: one no later than the dismissal stays closed, a later one reopens it, and an
        // unlisting is never reopened.
        await report("lst_b1", "other", TUESDAY);
        await report("lst_b2", "other", WEDNESDAY);
        await report("lst_b3", "other", MONDAY);
        for (const id of ["lst_r0", "lst_r1", "lst_r2", "lst_r3"]) await report(id, "other", WEDNESDAY);
        await operatorUnlist("lst_r3", MONDAY);
        await operatorUnlist("lst_r1", "2026-11-19T15:00:00.000Z");
        note("n", await probe());
        await ts();
        await parity();
        note(
          "n-states",
          (await states("lst_b1", "lst_b2", "lst_b3", "lst_r0", "lst_r1", "lst_r2", "lst_r3")).join(" "),
        );
        note("n-times", JSON.stringify([await times("lst_b3"), await times("lst_r0")]));
        console.info("n: late reports reopen or stay closed");

        // Two earlier dispositions raise an owner's next report, whichever fact comes last; dismissals, dispositions out
        // of the window and later ones do not.
        for (const n of [30, 31, 32, 33])
          for (const i of [1, 2]) await report(`lst_${String(n)}_${String(i)}`, "other", MONDAY, owned(n));
        for (const i of [1, 2]) {
          await act("listing", `lst_30_${String(i)}`, "contact-seller", TUESDAY);
          await act("listing", `lst_31_${String(i)}`, "dismiss", TUESDAY);
          await act("listing", `lst_32_${String(i)}`, "unlist", "2026-05-22T14:59:59.999Z");
        }
        note("w", await probe());
        await ts();
        await parity();
        for (const n of [30, 31, 32, 33]) await report(`lst_${String(n)}_3`, "other", WEDNESDAY, owned(n));
        for (const i of [1, 2]) await act("listing", `lst_33_${String(i)}`, "unlist", TUESDAY);
        note("w-late", await probe());
        await ts();
        await parity();
        note(
          "w-states",
          (await states("lst_30_1", "lst_30_3", "lst_31_3", "lst_32_3", "lst_33_1", "lst_33_3")).join(" "),
        );
        console.info("w: an owner's earlier dispositions");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await profile(seller(40), "other", MONDAY);
        await report("lst_h", "other", MONDAY, owned(40));
        await act("listing", "lst_h", "contact-seller", TUESDAY);
        note("b-incumbent", String((await ts(native, control, "reported-content-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "reported-content-incumbent"));
        await profile(seller(40), "impersonation-or-deception", WEDNESDAY);
        await report("lst_h", "other", WEDNESDAY, owned(40));
        await acknowledge("lst_h", WEDNESDAY, "2026-11-18T15:01:00.000Z");
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "reported-content-native"));
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // Values this port does not evaluate stall the member without writing, and the incumbent applies them on
        // handback: an array it binds as a PostgreSQL array literal, a start under Chicago's older daylight-saving rule
        // and an acknowledgement without seconds.
        const s2 = await report("lst_s2", "other", MONDAY);
        note("s-setup", await probe());
        await ts();
        const stalls: [string, () => Promise<string>][] = [
          ["array", () => autoUnlist("lst_s1", { autoUnlistedAt: MONDAY, reportId: ["x"], threshold: 3 })],
          ["start", () => report("lst_s3", "other", "1999-05-05T12:00:00.000Z")],
          ["time", () => acknowledge("lst_s2", MONDAY, "2026-11-16T16:00Z")],
        ];
        const withdrawn = [["marketplace", s2]] as [keyof Sources, string][];
        for (const [tag, stall] of stalls) {
          const before = [await pages(native), await outbox(native)];
          withdrawn.push([tag === "time" ? "platform-operations" : "marketplace", await stall()]);
          note("s-" + tag, await probe());
          expect([await pages(native), await outbox(native)]).toEqual(before);
          note("s-handback", String((await ts(native, control, "reported-content-incumbent")).processed));
          await ts();
          await parity();
          note("s-after", await probe());
        }
        note("s-times", JSON.stringify([await times("lst_s2"), await times("lst_s3")]));
        console.info("s: unevaluated values stall until the incumbent takes the group back");

        // A lost recovery marker on one member makes the native step reset the whole group and replay its three
        // subscriptions over the pages it keeps, then settle revision 1, as the incumbent's own sync does. The stalled
        // facts would stall that replay, so their streams are dropped from the fixture first.
        for (const [source, stream] of withdrawn)
          await sources[source].query("DELETE FROM event_store_events WHERE stream_id=$1", [stream]);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's pages");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "reported-content-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays the three subscriptions");

        // Platform Operations, the last member: an action its target has not and an acknowledgement whose time is not a
        // time block their streams, and a later fact on one is deferred.
        await act("listing", "lst_c1", "withdraw-review", TUESDAY);
        await act("listing", "lst_c1", "dismiss", TUESDAY);
        await acknowledge("lst_c2", MONDAY, "infinity");
        await act("listing", "lst_c3", "dismiss", TUESDAY);
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Platform Operations' refusals quarantine the same streams");

        // Marketplace, an earlier member: an unlisting whose enforcement names another source, a report with an unknown
        // member, and a historical threshold PostgreSQL rejects. Its blocked streams do not hold back the operators'
        // facts about other targets.
        await operatorUnlist("lst_e1", MONDAY, {
          listingEnforcement: enforcement("automatic-report-threshold", mint("rpt"), MONDAY),
        });
        await operatorUnlist("lst_e1", MONDAY);
        await report("lst_e2", "other", MONDAY, { extra: null });
        await autoUnlist("lst_e3", { autoUnlistedAt: MONDAY, threshold: 2.5 });
        await report("lst_e4", "other", MONDAY);
        await act("listing", "lst_e4", "dismiss", TUESDAY);
        await report("lst_e5", "other", MONDAY);
        await acknowledge("lst_e5", MONDAY, "2026-11-16T15:30:00.000Z");
        note("e", await probe());
        await ts();
        await parity();
        note("e-states", (await states("lst_e2", "lst_e4", "lst_e5")).join(" "));
        note("e-acknowledged", JSON.stringify(await times("lst_e5")));
        // Identity, the first: an account that reports itself.
        await profile(seller(50), "other", MONDAY, { reporterAccountId: seller(50) });
        await profile(seller(50), "other", MONDAY);
        await profile(seller(51), "other", MONDAY);
        await act("account-profile", seller(51), "dismiss", TUESDAY);
        await report("lst_i1", "other", MONDAY);
        await acknowledge("lst_i1", MONDAY, "2026-11-16T15:30:00.000Z");
        note("i", await probe());
        await ts();
        await parity();
        note("i-states", (await states(seller(50), seller(51), "lst_i1")).join(" "));
        note("i-acknowledged", JSON.stringify(await times("lst_i1")));
        note(
          "i-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.deferred_event_count])),
        );
        console.info(
          "e, i: Marketplace's and Identity's refusals quarantine their streams and hold back no other member",
        );

        // An operator's retry of a blocked stream of each member re-applies the same fact, which still fails; retry
        // counts match. A stream with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["identity.account-profile-" + seller(50), keys[0]],
          ["marketplace.listing-lst_e3", keys[1]],
          [operated("listing", "lst_c1"), keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "marketplace.listing-lst_u1", checkpoint: keys[1] }));
        note(
          "r-retry-foreign",
          await probe({ retry: "marketplace.listing-lst_e1", checkpoint: "other:marketplace:v1" }),
        );
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "reported-content-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        await parity();
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked in member order; their positions start at 1, 1001 and 2001, so
// each checkpoint shows the source its member read. A target's state is status:severity:policy code:open:reports, and
// its times are the response's start, acknowledgement, acknowledgement deadline and disposition deadline.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0 0:0:0",
  "a=applied 7:7:0 1031:31:0 0:0:0",
  "a-profiles=needs-review:high:null:true:1 needs-review:high:null:true:1 needs-review:high:null:true:1 needs-review:critical:null:true:1 needs-review:critical:null:true:1 needs-review:standard:null:true:1 needs-review:standard:null:true:1",
  "a-listings=needs-review:standard:null:true:1 needs-review:standard:null:true:1 needs-review:standard:null:true:1 needs-review:standard:null:true:1 needs-review:high:null:true:1 needs-review:critical:null:true:1 needs-review:standard:null:true:1 needs-review:critical:policy-incomplete:true:1 needs-review:critical:policy-incomplete:true:1",
  "a-merged=needs-review:standard:null:true:3 needs-review:standard:null:true:1",
  "a-unlisted=auto-unlisted:standard:null:true:1 auto-unlisted:standard:null:true:1 auto-unlisted:standard:null:true:1 manually-unlisted:standard:null:false:1 absent",
  'a-lst_d1=["2026-11-26T15:00:00+00:00",null,"2026-11-27T19:00:00+00:00","2026-11-27T15:00:00+00:00"]',
  'a-lst_d2=["2026-11-21T18:30:00.5+00:00",null,"2026-11-23T19:00:00+00:00","2026-11-22T18:30:00.5+00:00"]',
  'a-lst_d3=["2026-10-31T06:30:00.25+00:00",null,"2026-11-02T19:00:00+00:00","2026-11-01T06:30:00.25+00:00"]',
  'a-lst_d4=["2026-03-07T08:30:00+00:00",null,null,null]',
  'a-lst_d5=["2027-12-31T15:00:00+00:00",null,"2028-01-03T19:00:00+00:00","2028-01-01T15:00:00+00:00"]',
  'a-lst_d6=["1969-12-31T23:59:59.999+00:00",null,null,null]',
  'a-lst_d7=["2028-02-29T10:14:59.999+00:00",null,"2028-02-29T19:00:00+00:00","2028-03-01T10:14:59.999+00:00"]',
  "o=applied 7:0:0 1037:6:0 2025:25:0",
  "o-listings=dismissed:standard:null:false:1 seller-contact-requested:standard:null:false:1 manually-unlisted:standard:null:false:1 suspension-escalated:standard:null:false:1 auto-unlisted:standard:null:false:1 dismissed:standard:null:false:1 manually-unlisted:standard:null:false:1",
  "o-reviews=dismissed:standard:null:false:1 seller-contact-requested:standard:null:false:1 review-withdrawn:standard:null:false:1 review-feedback-redacted:standard:null:false:1 review-reply-withdrawn:standard:null:false:1 suspension-escalated:standard:null:false:1",
  "o-profiles=dismissed:high:null:false:1 account-contact-requested:high:null:false:1 profile-display-name-redacted:high:null:false:1 suspension-escalated:critical:null:false:1",
  "o-early=dismissed:null:null:true:0 dismissed:null:null:true:0 needs-review:null:null:true:0",
  'o-acknowledged=[["2026-11-16T15:00:00+00:00","2026-11-16T16:00:00.25+00:00",null,"2026-11-17T15:00:00+00:00"],["2026-11-16T15:00:00+00:00",null,"2026-11-16T16:00:00+00:00","2026-11-16T19:00:00+00:00"]]',
  "n=applied 7:0:0 1046:9:0 2025:0:0",
  "n-states=dismissed:standard:null:false:1 needs-review:standard:null:true:1 needs-review:standard:null:true:1 needs-review:standard:null:true:2 manually-unlisted:standard:null:false:2 manually-unlisted:standard:null:false:2 needs-review:standard:null:true:2",
  'n-times=[["2026-11-16T15:00:00+00:00","2026-11-16T15:30:00+00:00",null,"2026-11-18T23:00:00+00:00"],["2026-11-18T15:00:00+00:00",null,"2026-11-18T23:00:00+00:00","2026-11-20T23:00:00+00:00"]]',
  "w=applied 7:0:0 1054:8:0 2031:6:0",
  "w-late=applied 7:0:0 1058:4:0 2033:2:0",
  "w-states=seller-contact-requested:standard:null:false:1 needs-review:high:null:true:1 needs-review:standard:null:true:1 needs-review:standard:null:true:1 manually-unlisted:standard:null:false:1 needs-review:high:null:true:1",
  "b-incumbent=3",
  "b-native=applied 9:1:0 1060:1:0 2035:1:0",
  "s-setup=applied 9:0:0 1061:1:0 2035:0:0",
  "s-array=page refused",
  "s-handback=1",
  "s-after=applied 9:0:0 1062:0:0 2035:0:0",
  "s-start=page refused",
  "s-handback=1",
  "s-after=applied 9:0:0 1063:0:0 2035:0:0",
  "s-time=page refused",
  "s-handback=1",
  "s-after=applied 9:0:0 1063:0:0 2036:0:0",
  's-times=[["2026-11-16T15:00:00+00:00","2026-11-16T16:00:00+00:00",null,"2026-11-18T23:00:00+00:00"],["1999-05-05T12:00:00+00:00",null,"1999-05-05T22:00:00+00:00","1999-05-07T22:00:00+00:00"]]',
  "f-steps=reset,completed 9:9:0 1063:60:0 2036:35:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 9:0:0 1063:0:0 2036:0:0",
  "g-steps=reset,completed 9:9:0 1063:60:0 2036:35:0",
  "g-after=applied 9:0:0 1063:0:0 2036:0:0",
  "c=applied 9:0:0 1063:0:0 2040:4:2",
  "e=applied 9:0:0 1069:6:3 2042:2:2",
  "e-states=absent dismissed:standard:null:false:1 needs-review:standard:null:true:1",
  'e-acknowledged=["2026-11-16T15:00:00+00:00","2026-11-16T15:30:00+00:00",null,"2026-11-18T23:00:00+00:00"]',
  "i=applied 12:3:1 1070:1:3 2044:2:2",
  "i-states=absent dismissed:standard:null:false:1 needs-review:standard:null:true:1",
  'i-acknowledged=["2026-11-16T15:00:00+00:00","2026-11-16T15:30:00+00:00",null,"2026-11-18T23:00:00+00:00"]',
  'i-blocked=[["reported-content-queue-projection:identity:v1",1],["reported-content-queue-projection:marketplace:v1",1],["reported-content-queue-projection:marketplace:v1",0],["reported-content-queue-projection:marketplace:v1",0],["reported-content-queue-projection:platform-operations:v1",1],["reported-content-queue-projection:platform-operations:v1",0]]',
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'platform-operations.reported-content-queue-projection' cannot complete rebuild with blocked streams.",
];
