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
import { module as platformOperations } from "../../../index";
import { accountAppealSchemaSql } from "./schema";

const name = "account_appeal_interest_runner_parity";
const projection = "account-appeal-interest-projection";
const contexts = ["identity", "marketplace"] as const;
const keys = [projection + ":identity:v1", projection + ":marketplace:v1"] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "appeal_identity_reader",
  "appeal_marketplace_reader",
  "appeal_target_writer",
  "appeal_lease_writer",
] as const;
const schemas = [
  "appeal_identity_events",
  "appeal_marketplace_events",
  "appeal_native",
  "appeal_control",
  "appeal_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.ACCOUNT_APPEAL_INTEREST_RUNNER_URL,
    marker = process.env.ACCOUNT_APPEAL_INTEREST_RUNNER_MARKER,
    binary = process.env.ACCOUNT_APPEAL_INTEREST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ACCOUNT_APPEAL_INTEREST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/account_appeal_interest_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/account_appeal_interest_runner_parity$/u.test(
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
    throw new Error("invalid appeal interest runner fixture");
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
          [name, "account-appeal-interest-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql: accountAppealSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass inserts, reads and marks the registry's rows; replay-only recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_operations_account_appealable_actions TO appeal_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO appeal_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO appeal_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO appeal_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<(typeof contexts)[number], PgTransactionalPool>;
// The worker builds the two subscriptions from Platform Operations' manifest; each reads its source from its own schema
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
  if (!result.acquired) throw new Error("incumbent could not acquire the appeal interest lease");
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
// Every column of the registry.
async function registry(db: PgQueryable) {
  return (
    await db.query<{ appealable_action_id: string; source_stream_version: number; conflict_state: string }>(
      `SELECT appealable_action_id,owner_account_id,source,source_stream_id,source_stream_version,conflict_state
        FROM platform_operations_account_appealable_actions ORDER BY appealable_action_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "account-appeal-interest-runner-"));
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
      const [identity, marketplace, target, control] = urls;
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
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("appeal interest runner exited without receipt");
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
  "replays the two stored subscriptions of the appeal interest group natively with the incumbent's registry, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing appeal interest fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      const context = {
        tenantId: "tnt_appeal_fixture",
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
      const AT = "2026-12-05T12:00:00.000Z";
      // Canonical ULIDs that differ in their last two characters.
      const id = (prefix: string, n: number) => `${prefix}_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
      const owner = (n: number) => id("acc", n);
      const accountStream = (account: string) => "identity.account-" + account;
      const enforce = (
        kind: "suspended" | "reactivated" | "closed",
        account: string,
        action: number,
        more: JsonObject = {},
      ) =>
        append("identity", accountStream(account), "identity.account." + kind, {
          enforcement: {
            version: 1,
            enforcementActionId: id("enf", action),
            reason: kind === "reactivated" ? "appeal-upheld" : "policy-violation",
            reference: null,
            ...more,
          },
        });
      const listingStream = (n: number) => "marketplace.listing-" + id("lst", n);
      const record = (source: string, sourceActionId: string, action: number, more: JsonObject = {}): JsonObject => ({
        version: 1,
        listingEnforcementActionId: id("lea", action),
        accountId: owner(action),
        source,
        sourceActionId,
        occurredAt: AT,
        ...more,
      });
      const operatorUnlist = (
        listing: number,
        action: number,
        more: JsonObject = {},
        stream = listingStream(listing),
      ) =>
        append("marketplace", stream, "marketplace.listing.operator-unlisted", {
          listingEnforcement: record("operator-unlist", id("rca", action), action, more),
        });
      const autoUnlist = (listing: number, action: number | null, more: JsonObject = {}) =>
        append("marketplace", listingStream(listing), "marketplace.listing.auto-unlisted", {
          reportId: id("rpt", listing),
          reportCount: 3,
          threshold: 3,
          autoUnlistedAt: AT,
          ...(action === null
            ? {}
            : { listingEnforcement: record("automatic-report-threshold", id("rpt", listing), action) }),
          ...more,
        });
      const ts = (db = inc, c = otherControl, owner = "appeal-interest-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "appeal-interest-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await registry(native)).toEqual(await registry(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      // Each action's stream version and conflict state, or absent.
      const states = async (...actions: string[]) => {
        const rows = await registry(native);
        return actions
          .map((action) => {
            const row = rows.find((r) => r.appealable_action_id === action);
            return row ? `${String(row.source_stream_version)}:${row.conflict_state}` : "absent";
          })
          .join(" ");
      };
      // The conflicted actions whose marker and quarantine record one transaction wrote.
      const markedWithQuarantine = async () =>
        (
          await native.query<{ id: string }>(
            `SELECT a.appealable_action_id AS id FROM platform_operations_account_appealable_actions a
              WHERE a.conflict_state='conflicted'
                AND EXISTS (SELECT FROM event_projection_poison_events p WHERE p.xmin=a.xmin)
              ORDER BY 1`,
          )
        ).rows
          .map((r) => r.id)
          .join(" ");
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
        await leased(otherControl, "appeal-interest-incumbent", (ctx) =>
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

        // Each fact that names an action, historical ones that name none, and a seeded owner.
        await append("identity", accountStream(owner(1)), "identity.account.created", { name: "unread" });
        await enforce("suspended", owner(1), 1);
        await enforce("reactivated", owner(1), 2, {
          reference: { kind: "support-request", supportRequestId: "sup_seed_case_1" },
        });
        await enforce("closed", owner(1), 3, { reason: "seller-requested" });
        await append("identity", accountStream(owner(2)), "identity.account.suspended", {});
        await enforce("suspended", "acc_seed_dormant", 4);
        await operatorUnlist(1, 11);
        await autoUnlist(2, 12);
        await autoUnlist(3, null);
        await append("marketplace", listingStream(4), "marketplace.listing.auto-unlisted", { reportId: 7 });
        await operatorUnlist(5, 13, { accountId: "acc_seed_dormant" });
        note("a", await probe());
        await ts();
        await parity();
        const enf = (...actions: number[]) => actions.map((n) => id("enf", n));
        const lea = (...actions: number[]) => actions.map((n) => id("lea", n));
        note("a-states", await states(...enf(1, 2, 3, 4), ...lea(11, 12, 13)));
        note("a-rows", String((await registry(native)).length));
        console.info("a: every fact that names an action, and those that name none");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await enforce("closed", owner(3), 5);
        await autoUnlist(6, 14);
        note("b-incumbent", String((await ts(native, control, "appeal-interest-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "appeal-interest-incumbent"));
        await enforce("suspended", owner(4), 6);
        await operatorUnlist(7, 15);
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "appeal-interest-native"));
        await ts();
        await parity();
        note("b-states", await states(...enf(5, 6), ...lea(14, 15)));
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the whole group and replay its two
        // subscriptions over the rows it keeps, then settle revision 1, as the incumbent's own sync does. Every fact
        // then finds its own row.
        const settled = await registry(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "appeal-interest-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await registry(native)).toEqual(settled);
        note("g-after", await probe());
        console.info("f, g: a lost marker and an operator's rebuild replay the whole group and change no row");

        // Marketplace, the last member: records its reader refuses, and an owner or stream that attributes nothing,
        // block their streams; a later fact on one is deferred.
        await operatorUnlist(20, 20, { source: "automatic-report-threshold" });
        await operatorUnlist(20, 21);
        await operatorUnlist(21, 22, { accountId: "usr_1" });
        await autoUnlist(22, 23, { reportCount: 2 });
        await operatorUnlist(23, 24, {}, "marketplace.listing-");
        await operatorUnlist(24, 25, { occurredAt: "yesterday" });
        await autoUnlist(25, 26);
        note("p", await probe());
        await ts();
        await parity();
        note("p-states", await states(...lea(20, 21, 22, 23, 24, 25, 26)));
        console.info("p: Marketplace's refusals quarantine the same streams");

        // An action claimed again with another attribution: on its own stream in a later page, and from another
        // listing and owner in the same page. The first claim stays, marked conflicted, and only the second claim's
        // stream blocks; the marker commits with the quarantine record.
        await autoUnlist(1, 11);
        await operatorUnlist(30, 30);
        await operatorUnlist(31, 30, { accountId: owner(31) });
        await operatorUnlist(30, 31);
        note("c", await probe());
        note("c-together", await markedWithQuarantine());
        await ts();
        await parity();
        note("c-states", await states(...lea(11, 30, 31)));
        console.info("c: a changed attribution marks the first claim and blocks its own stream");

        // The same conflict as its page's only refusal: the runner finds it on the shared page, applies the first claim
        // alone and quarantines the second without asking its handler again.
        await operatorUnlist(32, 32);
        await operatorUnlist(33, 32, { accountId: owner(33) });
        note("d", await probe());
        note("d-together", await markedWithQuarantine());
        await ts();
        await parity();
        note("d-states", await states(...lea(32)));
        console.info("d: a conflict that is its page's only refusal still marks the first claim");

        // A removal timed before the year 1000 stalls the member without writing. The incumbent applies it on handback.
        const before = await registry(native);
        await operatorUnlist(40, 40, { occurredAt: "0999-12-05T12:00:00.000Z" });
        note("s", await probe());
        expect(await registry(native)).toEqual(before);
        note("s-handback", String((await ts(native, control, "appeal-interest-incumbent")).processed));
        await ts();
        await parity();
        await operatorUnlist(41, 41);
        note("s-after", await probe());
        await ts();
        await parity();
        console.info("s: a time this port does not evaluate stalls until the incumbent takes the group back");

        // Identity, the first member: a conflict as its page's only refusal, then its other refusals and conflicts. Its
        // blocked streams halt Marketplace on both sides.
        await enforce("suspended", owner(56), 56);
        await enforce("suspended", owner(57), 56);
        note("i", await probe());
        note("i-together", await markedWithQuarantine());
        await ts();
        await parity();
        note("i-states", await states(...enf(56)));
        console.info("i: Identity's lone conflict marks the first claim");
        await enforce("suspended", owner(50), 50, { reason: "appeal-upheld" });
        await enforce("closed", owner(50), 51);
        await enforce("closed", owner(51), 52, { reference: "sup_1" });
        await append("identity", accountStream(owner(52)), "identity.account.closed", { reason: "policy-violation" });
        await enforce("suspended", "usr_1", 53);
        await enforce("closed", owner(4), 6);
        await enforce("suspended", owner(54), 54);
        await enforce("suspended", owner(55), 54);
        await operatorUnlist(42, 42);
        note("o", await probe());
        note("o-together", await markedWithQuarantine());
        await ts();
        await parity();
        note("o-states", await states(...enf(6, 50, 51, 52, 53, 54), ...lea(42)));
        note(
          "o-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.deferred_event_count])),
        );
        console.info("o: Identity's refusals and conflicts quarantine the same streams");

        // An operator's retry of a blocked stream of each member re-applies the same fact, which still fails; retry
        // counts match. A stream with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          [accountStream(owner(55)), keys[0]],
          [listingStream(31), keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: listingStream(2), checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: listingStream(31), checkpoint: "other:marketplace:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "appeal-interest-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, keep every conflict marker, and neither completes
        // the rebuild.
        // Without the stalled removal, which would stop the native replay again.
        const kept = await registry(native);
        await sources.marketplace.query("DELETE FROM event_store_events WHERE stream_id=$1", [listingStream(40)]);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The rebuild also reads the Marketplace fact that Identity's blocked streams held back in `o`.
        const heldBack = id("lea", 42);
        expect((await registry(native)).filter((r) => r.appealable_action_id !== heldBack)).toEqual(kept);
        note("h-held-back", await states(heldBack));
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

// Each member's receipt is checkpoint:processed:blocked in member order; their positions start at 1 and 1001, so each
// checkpoint shows the source its member read. An action's state is its stream version and conflict state.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  "a=applied 6:5:0 1005:5:0",
  "a-states=2:clear 3:clear 4:clear 1:clear 1:clear 1:clear 1:clear",
  "a-rows=7",
  "b-incumbent=2",
  "b-native=applied 8:1:0 1007:1:0",
  "b-states=1:clear 1:clear 1:clear 1:clear",
  "f-steps=reset,completed 8:7:0 1007:7:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 8:0:0 1007:0:0",
  "g-steps=reset,completed 8:7:0 1007:7:0",
  "g-after=applied 8:0:0 1007:0:0",
  "p=applied 8:0:0 1014:7:5",
  "p-states=absent absent absent absent absent absent 1:clear",
  "c=applied 8:0:0 1018:4:7",
  "c-together=lea_01ARZ3NDEKTSV4RRFFQ69G5F11 lea_01ARZ3NDEKTSV4RRFFQ69G5F30",
  "c-states=1:conflicted 1:conflicted 2:clear",
  "d=applied 8:0:0 1020:2:8",
  "d-together=lea_01ARZ3NDEKTSV4RRFFQ69G5F11 lea_01ARZ3NDEKTSV4RRFFQ69G5F30 lea_01ARZ3NDEKTSV4RRFFQ69G5F32",
  "d-states=1:conflicted",
  "s=page refused",
  "s-handback=1",
  "s-after=applied 8:0:0 1022:1:8",
  "i=applied 10:2:1",
  "i-together=enf_01ARZ3NDEKTSV4RRFFQ69G5F56 lea_01ARZ3NDEKTSV4RRFFQ69G5F11 lea_01ARZ3NDEKTSV4RRFFQ69G5F30 lea_01ARZ3NDEKTSV4RRFFQ69G5F32",
  "i-states=1:conflicted",
  "o=applied 18:8:7",
  "o-together=enf_01ARZ3NDEKTSV4RRFFQ69G5F06 enf_01ARZ3NDEKTSV4RRFFQ69G5F54 enf_01ARZ3NDEKTSV4RRFFQ69G5F56 lea_01ARZ3NDEKTSV4RRFFQ69G5F11 lea_01ARZ3NDEKTSV4RRFFQ69G5F30 lea_01ARZ3NDEKTSV4RRFFQ69G5F32",
  "o-states=1:conflicted absent absent absent absent 1:conflicted absent",
  'o-blocked=[["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:identity:v1",1],["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:identity:v1",0],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",1],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",0],["account-appeal-interest-projection:marketplace:v1",0]]',
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'platform-operations.account-appeal-interest-projection' cannot complete rebuild with blocked streams.",
  "h-held-back=1:clear",
];
