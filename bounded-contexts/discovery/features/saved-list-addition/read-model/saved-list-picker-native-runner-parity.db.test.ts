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
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { module as discovery } from "../../../index";
import { fixtureCaPath } from "../../search/read-model/native-suggestion-probe.test-support";
import { discoverySavedListPickerSchemaSql } from "./schema";

const name = "picker_runner_parity";
const identity = "discovery-saved-list-picker-projection";
const key = identity + ":collections:v1";
const leaseName = "projection-group:discovery." + identity;
const roles = ["picker_source_reader", "picker_target_writer", "picker_lease_writer"] as const;
const schemas = ["picker_events", "picker_native", "picker_control", "picker_incumbent", "incumbent_control"] as const;
const eventTypes = [
  "created",
  "details-changed",
  "visibility-changed",
  "cover-changed",
  "line-added",
  "line-changed",
  "line-removed",
  "line-reordered",
  "archived",
].map((type) => "collections.saved-list." + type);

function configuration() {
  const url = process.env.DISCOVERY_PICKER_RUNNER_URL,
    marker = process.env.DISCOVERY_PICKER_RUNNER_MARKER,
    binary = process.env.DISCOVERY_PICKER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_PICKER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/picker_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/picker_runner_parity$/u.test(url)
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
    throw new Error("invalid picker runner fixture");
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
          [name, "picker-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: discoverySavedListPickerSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO picker_source_reader",
  );
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON discovery_saved_list_picker,
        event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO picker_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO picker_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO picker_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "collections",
  );
  expect(matches).toHaveLength(1);
  const runner = createSubscriptionRunner("discovery", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...discovery,
          eventSubscriptions: discovery.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the picker lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='collections' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
async function rows(db: PgQueryable) {
  // Timestamps as the server renders them, to the microsecond.
  return (
    await db.query(
      "SELECT list_id,owner_account_id,title,lifecycle,line_count,tracked_unit_count,line_quantities,list_version,created_at::text AS created_at,changed_at::text AS changed_at FROM discovery_saved_list_picker ORDER BY list_id",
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
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT state,stream_id,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT state,failure_kind,stream_id,global_position FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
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

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (
    probe: (input: {
      checkpoint?: number;
      processed?: number;
      step?: "recover" | "rebuild";
      retry?: string;
    }) => Promise<string>,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "picker-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [collections, discoveryUrl, control] = roles.map((role, i) => {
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
      const probe = async (input: {
        checkpoint?: number;
        processed?: number;
        step?: "recover" | "rebuild";
        retry?: string;
      }) => {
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
          JSON.stringify({ collections, discovery: discoveryUrl, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("picker runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 32) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ checkpoint: 0, processed: 0 })).toBe("pass refused");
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
  "replays stored Collections Saved List facts natively with the incumbent's rows, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing picker fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_picker_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(list: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId: "collections.saved-list-" + list,
          expectedVersion: "any",
          context,
          events: [{ eventType: "collections.saved-list." + type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "picker-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuild = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "picker-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuild(inc, otherControl));
      if (!recorded.alone) await rebuild(native, control);
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
      }

      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone)
          for (let i = 0, step = ""; step !== "completed"; i++) {
            step = await probe({ step: "recover" });
            expect(i < 6 && ["reset", "completed"].includes(step), step).toBe(true);
          }
        expect(await probe({ checkpoint: 0, processed: 0 })).toBe("matched");
        // Every subscribed fact, with the timestamp spellings PostgreSQL accepts
        // from the incumbent's text bind: offsets, fractions and a space separator.
        await append("a", "created", {
          ownerAccountId: "acc_owner",
          title: "First",
          createdAt: "2026-01-01T00:00:00.123Z",
        });
        await append("a", "line-added", { lineId: "l1", trackedQuantity: 3, addedAt: "2026-01-01T01:00:00+05:30" });
        await append("a", "line-added", { lineId: "l2", trackedQuantity: 0, addedAt: "2026-01-01 02:00:00" });
        await append("a", "line-changed", {
          lineId: "l1",
          trackedQuantity: 7,
          changedAt: "2026-01-02T00:00:00.5-08:00",
        });
        await append("a", "line-changed", { lineId: "missing", trackedQuantity: 2, changedAt: "2026-01-02T01:00:00Z" });
        await append("a", "line-removed", { lineId: "l2", changedAt: "2026-01-03T00:00:00Z" });
        await append("a", "line-removed", { lineId: "never", changedAt: "2026-01-03T01:00:00Z" });
        await append("a", "details-changed", { title: "Renamed \u00e9", changedAt: "2026-01-04T00:00:00Z" });
        await append("a", "visibility-changed", { visibility: "public", changedAt: "2026-01-05T00:00:00Z" });
        // No changedAt: the incumbent binds the fact's recorded time.
        await append("a", "cover-changed", { coverImageUrl: null });
        await append("a", "line-reordered", { lineIds: ["l1"], changedAt: null });
        await append("b", "created", {
          ownerAccountId: "acc_owner",
          title: "Second",
          createdAt: "2026-02-01T00:00:00.123456Z",
        });
        await append("b", "archived", { archivedAt: "2026-02-02T00:00:00Z" });
        // Facts outside the subscription advance the horizon only.
        await store.appendToStream({
          streamId: "collections.other-fixture",
          expectedVersion: "any",
          context,
          events: [{ eventType: "collections.other.fact", payload: {} }],
        });
        expect(await probe({ checkpoint: head + 1, processed: 13 })).toBe("matched");
        head += 1;
        expect(await ts("a")).toBe(13);
        await parity();
        const [a, b] = await rows(native);
        expect(a).toMatchObject({
          list_id: "a",
          title: "Renamed \u00e9",
          lifecycle: "active",
          // Removing a line the list never had still decrements, as the incumbent does.
          line_count: 0,
          tracked_unit_count: 9,
          line_quantities: { l1: 7, missing: 2 },
          list_version: 11,
        });
        expect(b).toMatchObject({ list_id: "b", lifecycle: "archived", list_version: 2 });
        expect(await checkpoint(native)).toEqual({
          pos: String(head),
          marker: String(head),
          owner: "picker-native",
          token: await token(control),
        });
        expect(await probe({ checkpoint: head, processed: 0 })).toBe("matched");
        console.info("a: every subscribed fact, timestamp spellings, relative line mutations and an unrelated tail");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("b", "details-changed", { title: "Incumbent", changedAt: "2026-04-01T00:00:00Z" });
        const before = await token(control);
        // Without TypeScript nothing is handed to it.
        if (recorded.alone) expect(await probe({ checkpoint: head, processed: 1 })).toBe("matched");
        else {
          expect(await pass(native, control)).toBe(1);
          expect(await checkpoint(native)).toMatchObject({ pos: String(head), owner: "picker-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await append("b", "details-changed", { title: "Native", changedAt: "2026-04-02T00:00:00Z" });
        const handedBack = await token(control);
        expect(await probe({ checkpoint: head, processed: 1 })).toBe("matched");
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ pos: String(head), owner: "picker-native" });
        await ts("c");
        await parity();
        console.info("c: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        expect(await probe({ checkpoint: head, processed: 15 })).toBe("matched");
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker (as after a crash) makes the native step reset
        // and replay the group to the incumbent's rows, then settle revision 1.
        const settled = await rows(native);
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 6 && !["completed", "current"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        expect(steps[0]).toBe("reset");
        expect(steps.at(-1), steps.join(",")).toBe("completed");
        expect(await rows(native)).toEqual(settled);
        expect(await probe({ step: "recover" })).toBe("current");
        expect(
          (
            await native.query(
              "SELECT g.state,g.rebuilding_generation,r.projection_revision FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
              [identity],
            )
          ).rows,
        ).toEqual([{ state: "active", rebuilding_generation: null, projection_revision: 1 }]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(head), marker: String(head) });
        expect(await probe({ checkpoint: head, processed: 0 })).toBe("matched");
        expect(await rows(native)).toEqual(await rows(inc));
        console.info("d: lost marker reset and replay to identical rows, settled at revision 1");

        // An operator's rebuild resets even a current group and replays it to the same rows.
        const rebuilt: string[] = [await probe({ step: "rebuild" })];
        for (let i = 0; i < 6 && !["completed", "current"].includes(rebuilt.at(-1) ?? ""); i++)
          rebuilt.push(await probe({ step: "recover" }));
        expect(rebuilt[0]).toBe("reset");
        expect(rebuilt.at(-1), rebuilt.join(",")).toBe("completed");
        expect(await rows(native)).toEqual(settled);
        expect(await probe({ checkpoint: head, processed: 0 })).toBe("matched");
        console.info("d2: operator rebuild of a current group replays to identical rows");

        // A missing title (NOT NULL) and a fractional quantity (int4) fail the
        // incumbent's bind in PostgreSQL and the native plan before any SQL; an
        // impossible date passes the plan and fails in PostgreSQL on both (22008).
        // Each quarantines its stream on both, while another stream keeps moving.
        await append("c", "created", { ownerAccountId: "acc_owner", createdAt: "2026-03-01T00:00:00Z" });
        const poisoned = head;
        await append("c", "line-added", { lineId: "l", trackedQuantity: 1, addedAt: "2026-03-02T00:00:00Z" });
        await append("a", "line-added", { lineId: "l3", trackedQuantity: 2.5, addedAt: "2026-03-03T00:00:00Z" });
        const fractional = head;
        await append("d", "created", {
          ownerAccountId: "acc_owner",
          title: "Dated",
          createdAt: "2026-03-01T00:00:00Z",
        });
        await append("d", "line-added", { lineId: "l", trackedQuantity: 1, addedAt: "2026-02-30T00:00:00Z" });
        const impossible = head;
        await append("b", "details-changed", { title: "Still moving", changedAt: "2026-03-04T00:00:00Z" });
        expect(await probe({ checkpoint: head, processed: 6 })).toBe("matched");
        await ts("b");
        await parity();
        expect(await quarantine(native)).toEqual({
          blocked: [
            { state: "blocked", stream_id: "collections.saved-list-a", deferred_event_count: 0 },
            { state: "blocked", stream_id: "collections.saved-list-c", deferred_event_count: 1 },
            { state: "blocked", stream_id: "collections.saved-list-d", deferred_event_count: 0 },
          ],
          poison: [
            {
              state: "blocked",
              failure_kind: "poison",
              stream_id: "collections.saved-list-c",
              global_position: String(poisoned),
            },
            {
              state: "blocked",
              failure_kind: "poison",
              stream_id: "collections.saved-list-a",
              global_position: String(fractional),
            },
            {
              state: "blocked",
              failure_kind: "poison",
              stream_id: "collections.saved-list-d",
              global_position: String(impossible),
            },
          ],
        });
        expect((await rows(native)).find((r) => r.list_id === "b")).toMatchObject({ title: "Still moving" });
        console.info("b: NOT NULL, int4 and date rejections quarantine the same streams with the same deferrals");

        // An operator's retry re-applies the same fact, which still fails, so the stream stays blocked.
        const quarantined = await quarantine(native);
        expect(await probe({ retry: "collections.saved-list-c" })).toBe("still blocked");
        expect(await probe({ retry: "collections.saved-list-none" })).toBe("already resolved");
        expect((await quarantine(native)).blocked).toEqual(quarantined.blocked);
        expect(await rows(native)).toEqual(await rows(inc));

        // A lost marker while streams are blocked: both engines reset, replay
        // (quarantining the same facts again) and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const blockedSteps: string[] = [];
        for (let i = 0; i < 6 && !["completed", "current", "recovery refused"].includes(blockedSteps.at(-1) ?? ""); i++)
          blockedSteps.push(await probe({ step: "recover" }));
        let incumbentRebuild = "completed";
        await recorded
          .ran("e", () => rebuild(inc, otherControl))
          .catch((error: unknown) => {
            incumbentRebuild = error instanceof Error ? error.constructor.name : "rejected";
          });
        // The group stays rebuilding on both until an operator resolves the streams.
        const stalled = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(blockedSteps).toEqual(["reset", "recovery refused"]);
        expect(incumbentRebuild).toBe("Error");
        expect(await generation(native)).toEqual(stalled);
        expect(await generation(inc)).toEqual(stalled);
        // Only the native side took the operator retry above, which counts on its poison row.
        const withoutRetries = async (db: PgQueryable) => {
          const detail = await quarantineDetail(db);
          return { ...detail, poison: detail.poison.map(({ retry_count: _, ...row }) => row) };
        };
        expect(await withoutRetries(native)).toEqual(await withoutRetries(inc));
        expect((await quarantineDetail(native)).poison.map((row) => [row.stream_id, row.retry_count])).toEqual([
          ["collections.saved-list-c", 1],
          ["collections.saved-list-a", 0],
          ["collections.saved-list-d", 0],
        ]);
        expect(await rows(native)).toEqual(await rows(inc));
        console.info("e: " + blockedSteps.join(",") + " with blocked streams");
      });
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  240_000,
);
