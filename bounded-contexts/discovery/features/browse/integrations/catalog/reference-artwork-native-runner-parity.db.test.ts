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
import { module as discovery } from "../../../../index";
import { discoveryReferenceArtworkSchemaSql } from "./reference-artwork";

const name = "discovery_artwork_runner_parity";
const identity = "discovery-reference-artwork-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:discovery." + identity;
const eventTypes = ["catalog.reference-artwork.set"];
const roles = [
  "discovery_artwork_source_reader",
  "discovery_artwork_target_writer",
  "discovery_artwork_lease_writer",
] as const;
const schemas = [
  "discovery_artwork_events",
  "discovery_artwork_native",
  "discovery_artwork_control",
  "discovery_artwork_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.DISCOVERY_REFERENCE_ARTWORK_RUNNER_URL,
    marker = process.env.DISCOVERY_REFERENCE_ARTWORK_RUNNER_MARKER,
    binary = process.env.DISCOVERY_REFERENCE_ARTWORK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_REFERENCE_ARTWORK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/discovery_artwork_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/discovery_artwork_runner_parity$/u.test(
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
    throw new Error("invalid discovery reference artwork runner fixture");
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
          [name, "discovery-artwork-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: discoveryReferenceArtworkSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO discovery_artwork_source_reader",
  );
  // A pass upserts rows; the reset truncates.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON discovery_reference_artwork TO discovery_artwork_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO discovery_artwork_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO discovery_artwork_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO discovery_artwork_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO discovery_artwork_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Discovery's Catalog subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(eventTypes);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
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
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the reference artwork lease");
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
async function artwork(db: PgQueryable) {
  return (
    await db.query<Record<string, unknown>>(
      // The text of each row shows how a number was written, which its parsed value does not.
      "SELECT p.*, p::text AS stored FROM discovery_reference_artwork p ORDER BY reference_record_id",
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
  const dir = await mkdtemp(join(tmpdir(), "discovery-artwork-runner-"));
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
        if (!(await done)) throw new Error("reference artwork runner exited without receipt");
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
  "replays stored Catalog artwork facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing discovery reference artwork fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_discovery_artwork_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, payload: object, eventType = eventTypes[0]!) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const stream = (id: string) => "catalog.reference-artwork-" + id;
      /** A Reference Record's artwork as Catalog writes it, which is always both pictures. */
      const set = (id: string, logo: unknown, symbol: unknown = null) =>
        appendTo(stream(id), { referenceRecordId: id, logo, symbol });
      const shown = (name: string) => ({ url: `/assets/${name}.webp`, width: 300, height: 120 });
      const picture = (name: string) => ({
        ...shown(name),
        sourceUrl: `https://images.scrydex.com/pokemon/${name}-logo/logo`,
        sourceHash: "sha256:" + name,
      });
      const ts = (db = inc, c = otherControl, owner = "discovery-artwork-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "discovery-artwork-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await artwork(native)).toEqual(await artwork(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      /** What a Reference Record's row keeps: its logo and its symbol. */
      const row = async (id: string) => {
        const found = (await artwork(native)).find((candidate) => candidate.reference_record_id === id);
        return found && [found.logo, found.symbol];
      };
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
      const settleIncumbent = async () => {
        let settled = "completed";
        await leased(otherControl, "discovery-artwork-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const loseMarkers = async () => {
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      const retryIncumbent = async (streamId: string) =>
        String(
          (
            await leased(otherControl, "discovery-artwork-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(streamId, ctx),
            )
          ).state,
        );
      /** The streams still blocked. A retried one keeps its row, as resolved. */
      const blocked = async () =>
        JSON.stringify(
          (await quarantineDetail(native)).blocked.flatMap((row) => {
            const { stream_id, deferred_event_count, state } = row as Record<string, unknown>;
            return state === "resolved" ? [] : [[stream_id, deferred_event_count]];
          }),
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Every fact carries both pictures, and only what a page shows is kept.
        await set("whole", picture("one"), picture("two"));
        await set("logo", picture("one"));
        await set("symbol", null, picture("two"));
        await set("changed", picture("one"), picture("two"));
        await set("changed", picture("three"));
        await set("cleared", picture("one"), picture("two"));
        await set("cleared", null);
        await appendTo("catalog.reference-data-record-whole", {}, "catalog.reference-data-record.published");
        note("a", await probe());
        await ts();
        await parity();
        expect(await row("whole")).toEqual([shown("one"), shown("two")]);
        expect(await row("logo")).toEqual([shown("one"), null]);
        expect(await row("symbol")).toEqual([null, shown("two")]);
        expect(await row("changed")).toEqual([shown("three"), null]);
        expect(await row("cleared")).toEqual([null, null]);
        console.info("a: both pictures of a record, and only what a page shows");

        // Shapes Catalog does not write. What JavaScript counts as false is no picture,
        // and any other value is one without the members it lacks.
        for (const [index, value] of [null, "", 0, false, undefined].entries())
          await set("none-" + index, value, value);
        for (const [index, value] of ["url", 1, true, [], ["url"], {}, { alt: "x" }].entries())
          await set("bare-" + index, value, value);
        await set("sizes", { url: "n", width: 5e-7, height: 1e21 }, { url: null, width: "9", height: [1.5] });
        await set("nested", {
          url: { bb: [true, null], c: 'a "b" \\ \u2028 \ud83d\ude00' },
          width: 9_007_199_254_740_991,
        });
        await appendTo(stream("empty"), { referenceRecordId: "empty" });
        // The id is the payload's, whatever it is and whatever its stream.
        for (const id of [7, true, ["a", null], { bb: 1, c: 2 }])
          await appendTo(stream("odd"), { referenceRecordId: id, logo: picture("one") });
        await appendTo("catalog.brand-b1", { referenceRecordId: "whole", logo: picture("three") });
        note("o", await probe());
        await ts();
        await parity();
        for (let index = 0; index < 5; index++) expect(await row("none-" + index)).toEqual([null, null]);
        for (let index = 0; index < 7; index++) expect(await row("bare-" + index)).toEqual([{}, {}]);
        expect(await row("sizes")).toEqual([
          { url: "n", width: 5e-7, height: 1e21 },
          { url: null, width: "9", height: [1.5] },
        ]);
        expect(await row("empty")).toEqual([null, null]);
        for (const id of ["7", "true", '{"a",NULL}', '{"c":2,"bb":1}'])
          expect(await row(id), id).toEqual([shown("one"), null]);
        expect(await row("whole")).toEqual([shown("three"), null]);
        console.info("o: odd pictures and ids");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await set("whole", picture("incumbent"));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "discovery-artwork-incumbent" });
        await set("whole", picture("native"));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "discovery-artwork-native" });
        await ts();
        await parity();
        expect(await row("whole")).toEqual([shown("native"), null]);
        // A worker that holds the lease keeps the runner out.
        note("b-contended", await leased(control, "another-worker", () => probe()));
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A table that lost its rows, and its marker with them. The native step truncates and
        // replays to the incumbent's rows, then settles revision 1, as the incumbent's own sync
        // does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("TRUNCATE discovery_reference_artwork");
          await db.query("INSERT INTO discovery_reference_artwork (reference_record_id) VALUES ('stray')");
        }
        await loseMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await settleIncumbent());
        await parity();
        expect(await row("stray")).toBeUndefined();
        expect(await row("logo")).toEqual([shown("one"), null]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await artwork(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await artwork(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE discovery_artwork_dependent (record text REFERENCES discovery_reference_artwork (reference_record_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await artwork(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE discovery_artwork_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // PostgreSQL refuses one record's row for now, which holds both groups before it,
        // and another's for good, which quarantines that record and defers its later facts
        // while others keep moving.
        const refuse = async (id: string, code: string) => {
          for (const db of [native, inc])
            await db.query(`CREATE OR REPLACE FUNCTION refuse_artwork() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              IF NEW.reference_record_id='${id}' THEN RAISE EXCEPTION '${id}' USING ERRCODE='${code}'; END IF;
              RETURN NEW; END $$`);
        };
        await refuse("busy", "40001");
        for (const db of [native, inc])
          await db.query(`CREATE TRIGGER refuse_artwork BEFORE INSERT OR UPDATE ON discovery_reference_artwork
            FOR EACH ROW EXECUTE FUNCTION refuse_artwork()`);
        const good = head;
        const busy = await set("busy", picture("one"));
        note("t-native", await probe());
        await expect(ts()).rejects.toThrow();
        for (const db of [native, inc]) {
          expect(await checkpoint(db)).toMatchObject({ pos: String(good) });
          expect((await ledger(db)).at(-1)).toMatchObject({ global_position: String(busy), status: "transient" });
          expect((await quarantineDetail(db)).blocked).toEqual([]);
        }
        await refuse("refused", "23514");
        note("t-again", await probe());
        await ts();
        await parity();
        await set("refused", picture("one"));
        await set("refused", picture("two"));
        await set("logo", picture("moved"));
        note("d", await probe());
        await ts();
        await parity();
        note("d-blocked", await blocked());
        expect(await row("refused")).toBeUndefined();
        expect(await row("logo")).toEqual([shown("moved"), null]);
        note("d-retry", await probe({ retry: stream("refused") }));
        note("d-retry-incumbent", await retryIncumbent(stream("refused")));
        await parity();
        console.info("t, d: a refusal for now holds the group; one for good quarantines the record");

        // A replay with a blocked stream completes no rebuild on either side. Once the refusal
        // is gone an operator's retry applies the record's facts in order, and both complete.
        await loseMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await settleIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        for (const db of [native, inc])
          await db.query("DROP TRIGGER refuse_artwork ON discovery_reference_artwork; DROP FUNCTION refuse_artwork()");
        note("e-retry", await probe({ retry: stream("refused") }));
        note("e-retry-incumbent", await retryIncumbent(stream("refused")));
        note("e-again", await recoverUntilSettled(probe));
        note("e-again-incumbent", await settleIncumbent());
        await parity();
        expect(await row("refused")).toEqual([shown("two"), null]);
        expect(await generation(native)).toEqual(await generation(inc));
        console.info("e: a blocked stream holds the rebuild open until it is retried");

        // A payload that is no object stalls both groups before the fact until
        // the source is mended.
        const odd = await set("whole", picture("mended"));
        const payload = (value: string) =>
          source.query("UPDATE event_store_events SET payload=$2::text::jsonb WHERE global_position=$1::text::bigint", [
            String(odd),
            value,
          ]);
        await payload("[]");
        note("s-data", await probe());
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await payload(JSON.stringify({ referenceRecordId: "whole", logo: picture("mended") }));
        note("s-mended", await probe());
        await ts();
        await parity();
        console.info("s: a payload that is no object stalls");

        // A number too large for a double stalls the native group before the fact, wherever it
        // is in the payload. The incumbent reads it as infinite, which JSON writes as null, and
        // on handback applies it.
        const applied = await ledger(native);
        const quarantined = await quarantineDetail(native);
        const first = await set("large", null);
        await source.query(
          `UPDATE event_store_events SET payload='{"referenceRecordId": "large", "logo": {"url": "large", "width": 1e400, "height": 2}}'
            WHERE global_position=$1::text::bigint`,
          [String(first)],
        );
        note("w-native", await probe());
        expect(await ledger(native)).toEqual(applied);
        expect(await quarantineDetail(native)).toEqual(quarantined);
        expect(await row("large")).toBeUndefined();
        note("w-incumbent", String((await ts(native, control)).processed));
        note("w-resume", await probe());
        await ts();
        await parity();
        expect(await row("large")).toEqual([{ url: "large", width: null, height: 2 }, null]);
        console.info(
          "w: a number too large for a double stalls the native group; the incumbent applies it on handback",
        );

        // A fact without an id has no row to write, which quarantines its stream on both sides.
        const unnamed = stream("unnamed");
        await appendTo(unnamed, { logo: picture("one") });
        await appendTo(unnamed, { referenceRecordId: null, logo: picture("one") });
        await set("logo", picture("last"));
        note("q", await probe());
        await ts();
        await parity();
        note("q-blocked", await blocked());
        note("q-retry", await probe({ retry: unnamed }));
        note("q-retry-incumbent", await retryIncumbent(unnamed));
        note("q-retry-none", await probe({ retry: stream("none-blocked") }));
        await parity();
        console.info("q: a fact without an id is quarantined");

        // With that number in the history the native replay stalls at it,
        // so its rebuild needs a handback; the blocked stream refuses the
        // incumbent's as well.
        await loseMarkers();
        note("z-steps", await recoverUntilSettled(probe));
        note("z-incumbent", await settleIncumbent());
        const open = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(open);
        expect(await generation(inc)).toEqual(open);
        console.info("z: a replay over that number stalls the native rebuild");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 8 7",
        "o=applied 28 20",
        "b-incumbent=1",
        "b-native=applied 30 1",
        "b-contended=contended",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 30 0",
        "g-steps=reset,completed",
        "g-after=applied 30 0",
        "h-rebuild=recovery stalled",
        "t-native=page refused",
        "t-again=applied 31 1",
        "d=applied 34 3",
        'd-blocked=[["catalog.reference-artwork-refused",1]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'discovery.discovery-reference-artwork-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "e-retry=resolved",
        "e-retry-incumbent=resolved",
        "e-again=completed",
        "e-again-incumbent=completed",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 35 1",
        "w-native=source refused",
        "w-incumbent=1",
        "w-resume=applied 36 0",
        "q=applied 39 3",
        'q-blocked=[["catalog.reference-artwork-unnamed",1]]',
        "q-retry=still blocked",
        "q-retry-incumbent=still-blocked",
        "q-retry-none=already resolved",
        "z-steps=reset,recovery refused",
        "z-incumbent=Projection group 'discovery.discovery-reference-artwork-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
