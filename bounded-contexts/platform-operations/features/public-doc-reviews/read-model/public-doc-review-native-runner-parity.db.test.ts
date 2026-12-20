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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { publicHelpArticlePolicyCitations } from "@chase-sets/public-docs";
import { module as platformOperations } from "../../../index";
import { publicDocReviewSchemaSql } from "./schema";

const name = "public_doc_review_runner_parity";
const projection = "public-doc-review-queue-projection";
const keys = [projection + ":commercial-terms:v1", projection + ":platform-operations:v1"] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "doc_review_policy_reader",
  "doc_review_target_writer",
  "doc_review_lease_writer",
  "doc_review_review_reader",
] as const;
const schemas = [
  "doc_review_policy_events",
  "doc_review_native",
  "doc_review_control",
  "doc_review_review_events",
  "doc_review_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.PUBLIC_DOC_REVIEW_RUNNER_URL,
    marker = process.env.PUBLIC_DOC_REVIEW_RUNNER_MARKER,
    binary = process.env.PUBLIC_DOC_REVIEW_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PUBLIC_DOC_REVIEW_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/public_doc_review_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/public_doc_review_runner_parity$/u.test(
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
    throw new Error("invalid public doc review runner fixture");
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
          [name, "public-doc-review-runner-parity:" + marker, roles, major],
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
  const [policies, native, control, reviews, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [policies, reviews]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await reviews.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // The review queue table.
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: publicDocReviewSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [policies, "doc_review_policy_reader"],
    [reviews, "doc_review_review_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass inserts and updates review pages; replay-only recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_operations_public_doc_review_queue_pages TO doc_review_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO doc_review_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO doc_review_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO doc_review_lease_writer",
  );
  return { policies, reviews, native, control, inc, otherControl, passwords };
}

type Sources = { "commercial-terms": PgTransactionalPool; "platform-operations": PgTransactionalPool };
// The worker builds both subscriptions from Platform Operations' manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["commercial-terms", "platform-operations"]);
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
  if (!result.acquired) throw new Error("incumbent could not acquire the public doc review lease");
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
// Every column, times as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT locale,article_slug,article_title,article_href,policy_key,policy_document_id,policy_revision_event_id,status,
        flagged_at::text AS flagged_at,reviewed_at::text AS reviewed_at,reviewed_by_user_id,updated_at::text AS updated_at
        FROM platform_operations_public_doc_review_queue_pages ORDER BY locale,article_slug,policy_key`,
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
  const dir = await mkdtemp(join(tmpdir(), "public-doc-review-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [policies, target, control, reviews] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ policies, reviews, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("public doc review runner exited without receipt");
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
  "replays both stored subscriptions of the public doc review group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing public doc review fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sources = { "commercial-terms": fixture.policies, "platform-operations": fixture.reviews };
      const stores = {
        policies: createPostgresEventStore({ pool: fixture.policies }),
        reviews: createPostgresEventStore({ pool: fixture.reviews }),
      };
      const context = {
        tenantId: "tnt_doc_review_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const revise = (id: string, payload: JsonObject, eventType = "platform-policy.document.revised") =>
        append("policies", "platform-policy.document-" + id, eventType, payload);
      const confirm = (id: string, payload: JsonObject) =>
        append(
          "reviews",
          "platform-operations.public-doc-review-" + id,
          "platform-operations.public-doc-article-review.confirmed",
          payload,
        );
      // The incumbent's revision handler flags pages in the citation list's order.
      const cited = [...new Set(publicHelpArticlePolicyCitations.flatMap((a) => a.citedPolicies))];
      expect(cited.length).toBeGreaterThan(1);
      const article = publicHelpArticlePolicyCitations[0]!;
      const policy = article.citedPolicies[0]!;
      const eventIds = async (db: PgQueryable) =>
        (
          await db.query<{ id: string }>(
            "SELECT DISTINCT policy_revision_event_id AS id FROM platform_operations_public_doc_review_queue_pages",
          )
        ).rows.length;
      const ts = (db = inc, c = otherControl, owner = "doc-review-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "doc-review-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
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
        await leased(otherControl, "doc-review-incumbent", (ctx) =>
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

        // A revision of every policy the compiled list cites (including a
        // repeat that re-flags), an uncited key, keys that are not strings,
        // documents bound as a number, an array and an object, a creation the
        // type filter drops, and confirmations of the current revision, an
        // older one and an unknown page.
        for (const [i, key] of cited.entries()) await revise("pol_" + i, { documentId: "pol_" + i, policyKey: key });
        await revise("pol_x", { documentId: "pol_x", policyKey: "commercial-terms.unknown" });
        await revise("pol_y", { documentId: "pol_y", policyKey: [policy] });
        await revise("pol_z", { documentId: "pol_z", policyKey: null });
        await revise("pol_n", { documentId: 12.5, policyKey: policy });
        await revise("pol_a", { documentId: ['a"b', null], policyKey: cited[1]! });
        await revise(
          "pol_o",
          { documentId: { b: 1, "10": 2 }, policyKey: cited[2] ?? policy },
          "platform-policy.document.created",
        );
        await revise("pol_o", { documentId: { b: 1, "10": 2 }, policyKey: cited[2] ?? policy });
        await confirm("c1", {
          locale: article.locale,
          articleSlug: article.slug,
          policyKey: policy,
          policyRevisionEventId: "evt_older",
          operatorUserId: "usr_1",
          confirmedAt: "2026-12-03T00:00:00.000Z",
        });
        await confirm("c2", {
          locale: "en",
          articleSlug: "no-such-article",
          policyKey: policy,
          policyRevisionEventId: "evt_unknown",
          operatorUserId: "usr_1",
          confirmedAt: "2026-12-03T00:00:00.000Z",
        });
        note("a", await probe());
        await ts();
        await parity();
        // Confirm the newest revision of the first cited article on both sides.
        const page = (
          await native.query<{ id: string }>(
            "SELECT policy_revision_event_id AS id FROM platform_operations_public_doc_review_queue_pages WHERE locale=$1 AND article_slug=$2 AND policy_key=$3",
            [article.locale, article.slug, policy],
          )
        ).rows[0]!;
        await confirm("c3", {
          locale: article.locale,
          articleSlug: article.slug,
          policyKey: policy,
          policyRevisionEventId: page.id,
          operatorUserId: "usr_2",
          confirmedAt: "2026-12-04T05:06:07.000Z",
        });
        note("a2", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.length).toBeGreaterThanOrEqual(publicHelpArticlePolicyCitations.length);
        expect(a.filter((r) => r.status === "confirmed")).toHaveLength(1);
        note("a-pages", String(a.length) + ":" + String(await eventIds(native)));
        console.info("a: revisions of every cited policy and confirmations");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await revise("pol_h", { documentId: "pol_h", policyKey: policy });
        await confirm("c4", { locale: "en", articleSlug: "x", policyKey: "y", policyRevisionEventId: "z" });
        note("b-incumbent", String((await ts(native, control, "doc-review-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "doc-review-incumbent",
          "doc-review-incumbent",
        ]);
        await revise("pol_h", { documentId: "pol_h", policyKey: cited[1]! });
        await confirm("c5", { locale: "en", articleSlug: "x", policyKey: "y", policyRevisionEventId: "z" });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["doc-review-native", "doc-review-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay both subscriptions to the incumbent's rows,
        // then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "doc-review-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // Platform Operations, the later member: a confirmation time that is
        // not a time on a page it matches is rejected by PostgreSQL on both,
        // and a later fact on that stream is deferred.
        await confirm("c6", {
          locale: article.locale,
          articleSlug: article.slug,
          policyKey: policy,
          policyRevisionEventId: page.id,
          operatorUserId: "usr_3",
          confirmedAt: "not a time",
        });
        await confirm("c6", { locale: "en", articleSlug: "x", policyKey: "y", policyRevisionEventId: "z" });
        await revise("pol_c", { documentId: "pol_c", policyKey: policy });
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Platform Operations' rejection quarantines the same stream");

        // Commercial Terms, the earlier member: a revision without a document
        // id is rejected by PostgreSQL; the blocked stream halts the later
        // member on both.
        await revise("pol_e", { policyKey: policy });
        await revise("pol_e", { documentId: "pol_e", policyKey: policy });
        await revise("pol_e2", { documentId: "pol_e2", policyKey: policy });
        await confirm("c7", { locale: "en", articleSlug: "x", policyKey: "y", policyRevisionEventId: "z" });
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("e: Commercial Terms' rejection quarantines its stream and halts Platform Operations");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["platform-policy.document-pol_e", keys[0]],
          ["platform-operations.public-doc-review-c6", keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "platform-policy.document-pol_h", checkpoint: keys[0] }));
        note(
          "r-retry-foreign",
          await probe({ retry: "platform-policy.document-pol_e", checkpoint: "other:commercial-terms:v1" }),
        );
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "doc-review-incumbent", (ctx) =>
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

// Each member's receipt is checkpoint:processed:blocked, Commercial Terms then Platform Operations; their positions
// start at 1 and 1001, so each checkpoint shows the source its member read.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  // Every cited policy's revision, the uncited and non-string keys and the odd documents, then two confirmations
  // that match no page; the creation is filtered out.
  "a=applied 15:14:0 1002:2:0",
  "a2=applied 15:0:0 1003:1:0",
  // Pages flagged and the distinct revisions they name.
  "a-pages=18:8",
  "b-incumbent=2",
  "b-native=applied 17:1:0 1005:1:0",
  // A lost marker resets and replays both members in one step and settles, as the incumbent's sync does; an
  // operator rebuild does the same.
  "f-steps=reset,completed 17:16:0 1005:5:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 17:0:0 1005:0:0",
  "g-steps=reset,completed 17:16:0 1005:5:0",
  "g-after=applied 17:0:0 1005:0:0",
  // The confirmation time that is not a time blocks its stream and defers its later fact.
  "c=applied 18:1:0 1007:2:1",
  // The revision without a document blocks its stream and halts Platform Operations before c7.
  "e=applied 21:3:1",
  'e-blocked=[["platform-policy.document-pol_e",1],["platform-operations.public-doc-review-c6",1]]',
  // Retrying a blocked stream on each member re-applies its fact, which still fails.
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  // The native replay stops at the blocked revision; the incumbent at its blocked streams.
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'platform-operations.public-doc-review-queue-projection' cannot complete rebuild with blocked streams.",
];
