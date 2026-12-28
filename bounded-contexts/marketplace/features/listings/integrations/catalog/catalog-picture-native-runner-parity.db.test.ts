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
import { module as marketplace } from "../../../../index";

const name = "marketplace_picture_runner_parity";
const identity = "marketplace-catalog-picture-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "catalog.catalog-item.image-fallback-cleared",
  "catalog.catalog-item.image-fallback-set",
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.product-asset-sets-set",
];
const roles = [
  "marketplace_picture_source_reader",
  "marketplace_picture_target_writer",
  "marketplace_picture_lease_writer",
] as const;
const schemas = [
  "marketplace_picture_events",
  "marketplace_picture_native",
  "marketplace_picture_control",
  "marketplace_picture_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_CATALOG_PICTURE_RUNNER_URL,
    marker = process.env.MARKETPLACE_CATALOG_PICTURE_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_CATALOG_PICTURE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_CATALOG_PICTURE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_picture_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_picture_runner_parity$/u.test(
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
    throw new Error("invalid marketplace catalog picture runner fixture");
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
          [name, "marketplace-picture-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_picture_source_reader",
  );
  // A pass upserts pictures; the reset truncates.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_catalog_item_pictures TO marketplace_picture_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_picture_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_picture_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_picture_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_picture_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's Catalog subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const matches = marketplace.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(eventTypes);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("marketplace", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplace,
          eventSubscriptions: marketplace.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the catalog picture lease");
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
async function pictures(db: PgQueryable) {
  return (
    await db.query<Record<string, unknown>>(
      // The text of each row shows how a number was written, which its parsed value does not.
      "SELECT p.*, p::text AS stored FROM marketplace_catalog_item_pictures p ORDER BY catalog_item_id",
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-picture-runner-"));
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
        if (!(await done)) throw new Error("catalog picture runner exited without receipt");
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
  "replays stored Catalog picture facts natively with the incumbent's pictures, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing marketplace catalog picture fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_marketplace_picture_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: object) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog.catalog-item." + type, payload: payload as JsonObject }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const item = (id: string) => "catalog.item-" + id;
      const images = (id: string, imageUrls: unknown) => appendTo(item(id), "image-urls-set", { imageUrls });
      const assets = (id: string, productAssetSets: unknown) =>
        appendTo(item(id), "product-asset-sets-set", { productAssetSets });
      const fallback = (id: string, imageFallback: unknown) =>
        appendTo(item(id), "image-fallback-set", { imageFallback });
      const cleared = (id: string) => appendTo(item(id), "image-fallback-cleared", {});
      const card = (publicUrl: string, width?: unknown, density?: unknown, height?: unknown) => ({
        role: "search-card",
        publicUrl,
        width,
        height,
        density,
      });
      const sized = (url: string, srcset: string | null = null, width: number | null = null, height = width) => ({
        url,
        srcset,
        width,
        height,
      });
      const permanent = { url: "back", alt: " Card back ", usage: "permanent" };
      const ts = (db = inc, c = otherControl, owner = "marketplace-picture-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-picture-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pictures(native)).toEqual(await pictures(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      /** An item's own columns, and the picture the table picks from them, or the first few. */
      const picture = async (id: string, count = 4) => {
        const row = (await pictures(native)).find((found) => found.catalog_item_id === id);
        return row && Object.values(row).slice(1, 1 + count);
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
        await leased(otherControl, "marketplace-picture-incumbent", (ctx) =>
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
            await leased(otherControl, "marketplace-picture-incumbent", (ctx) =>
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
        // Each fact writes its own column, and the table shows the card asset,
        // then the first picture, then the fallback.
        await assets("whole", [
          { variants: [{ role: "thumbnail", publicUrl: "small", width: 96, density: 1 }] },
          { variants: [card("two", 448, 2, 628), card(" one ", 224, 1, 314)] },
          { variants: [card("later", 1, 1)] },
        ]);
        await images("whole", ["first", "second"]);
        await fallback("whole", { ...permanent, variants: { card: { oneX: "back-1", twoX: " back-2 " } } });
        await fallback("image", permanent);
        await images("image", [null, " first ", "second"]);
        await images("back", []);
        await fallback("back", permanent);
        await fallback("loading", { ...permanent, usage: "loading-only" });
        await fallback("cleared", permanent);
        await cleared("cleared");
        await assets("emptied", [{ variants: [card("one", 1, 1)] }]);
        await assets("emptied", []);
        await images("emptied", ["first"]);
        await images("emptied", ["", "second"]);
        await appendTo(item("whole"), "published", {});
        note("a", await probe());
        await ts();
        await parity();
        const asset = sized("one", "one 224w, two 448w", 224, 314);
        const back = sized("back");
        expect(await picture("whole")).toEqual([asset, sized("first"), sized("back", "back-1 1x, back-2 2x"), asset]);
        expect(await picture("image")).toEqual([null, sized("first"), back, sized("first")]);
        expect(await picture("back")).toEqual([null, null, back, back]);
        for (const id of ["loading", "cleared", "emptied"]) expect(await picture(id)).toEqual([null, null, null, null]);
        console.info("a: each fact's own column, and which picture is shown");

        // Shapes Catalog does not write. Only a whole number above zero is a size;
        // a card without a width comes before the others and is not offered.
        await assets("sizes", [
          {
            variants: [
              card("exact", 1e21, 2),
              card("small", 5e-7, 2, 9_007_199_254_740_991),
              card("half", 160.5, 2),
              card("yes", true, 2),
              card("none", undefined, 2),
              card("null", null, 2),
              card("zero", 0, 2),
              card("below", -3, "1"),
              card("text", "160", 2),
              card("list", [320], 2),
              card("object", {}, 2),
              card("whole", 160, 2),
            ],
          },
        ]);
        await assets("tall", [{ variants: [card("tall", 1e21, 1, "314")] }]);
        await assets("unread", [
          { variants: [{ role: "thumbnail", publicUrl: "small", width: 1 }, card(" ", 1, 1), { role: "search-card" }] },
          { variants: [card("read", 9_007_199_254_740_991, 1, 0.5)] },
        ]);
        for (const sets of [
          null,
          "odd",
          { variants: [] },
          [null, 1, "x", [], { variants: "x" }, { variants: [null, 1] }],
        ])
          await assets("odd", sets);
        for (const urls of [null, "first", { 0: "first" }, [1, ["first"]], ["\ufeff\u00a0 "]])
          await images("odd", urls);
        for (const picked of [null, "back", ["back"], { alt: "back", usage: "permanent" }, { ...permanent, url: 1 }])
          await fallback("odd", picked);
        await fallback("half", { ...permanent, url: "\u3000back", variants: { card: { oneX: 1, twoX: "back-2" } } });
        await images("quoted", ['a "b" \\ \u2028 \ud83d\ude00']);
        await appendTo(item("bare"), "image-urls-set", {});
        await appendTo(item("bare"), "product-asset-sets-set", {});
        await appendTo(item("bare"), "image-fallback-set", {});
        note("o", await probe());
        await ts();
        await parity();
        expect(await picture("sizes", 1)).toEqual([
          sized("small", "whole 160w, exact 1e+21w", null, 9_007_199_254_740_991),
        ]);
        expect(await picture("tall", 1)).toEqual([{ ...sized("tall", "tall 1e+21w", 1e21), height: null }]);
        expect(await picture("unread", 1)).toEqual([
          { ...sized("read", "read 9007199254740991w", 9_007_199_254_740_991), height: null },
        ]);
        expect(await picture("half")).toEqual([null, null, sized("back", "back-2 2x"), sized("back", "back-2 2x")]);
        expect(await picture("quoted", 2)).toEqual([null, sized('a "b" \\ \u2028 \ud83d\ude00')]);
        for (const id of ["odd", "bare"]) expect(await picture(id)).toEqual([null, null, null, null]);
        console.info("o: odd sizes, lists and members");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await images("image", ["incumbent"]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-picture-incumbent" });
        await images("image", ["native"]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-picture-native" });
        await ts();
        await parity();
        expect(await picture("image", 2)).toEqual([null, sized("native")]);
        // A worker that holds the lease keeps the runner out.
        note("b-contended", await leased(control, "another-worker", () => probe()));
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A server crash empties the unlogged table and its marker. The native
        // step truncates and replays to the incumbent's rows, then settles
        // revision 1, as the incumbent's own sync does on its target. A stray row
        // on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("TRUNCATE marketplace_catalog_item_pictures");
          await db.query("INSERT INTO marketplace_catalog_item_pictures (catalog_item_id) VALUES ('stray')");
        }
        await loseMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await settleIncumbent());
        await parity();
        expect(await picture("stray")).toBeUndefined();
        expect(await picture("back")).toBeDefined();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await pictures(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pictures(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE marketplace_picture_dependent (item text REFERENCES marketplace_catalog_item_pictures (catalog_item_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pictures(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE marketplace_picture_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // PostgreSQL refuses one item's row for now, which holds both groups
        // before it, and another's for good, which quarantines that item and
        // defers its later facts while others keep moving.
        const refuse = async (id: string, code: string) => {
          for (const db of [native, inc])
            await db.query(`CREATE OR REPLACE FUNCTION refuse_picture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              IF NEW.catalog_item_id='${id}' THEN RAISE EXCEPTION '${id}' USING ERRCODE='${code}'; END IF;
              RETURN NEW; END $$`);
        };
        await refuse("busy", "40001");
        for (const db of [native, inc])
          await db.query(`CREATE TRIGGER refuse_picture BEFORE INSERT OR UPDATE ON marketplace_catalog_item_pictures
            FOR EACH ROW EXECUTE FUNCTION refuse_picture()`);
        const good = head;
        const busy = await images("busy", ["first"]);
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
        await images("refused", ["first"]);
        await fallback("refused", permanent);
        await images("back", ["moved"]);
        note("d", await probe());
        await ts();
        await parity();
        note("d-blocked", await blocked());
        expect(await picture("refused")).toBeUndefined();
        expect(await picture("back", 2)).toEqual([null, sized("moved")]);
        note("d-retry", await probe({ retry: item("refused") }));
        note("d-retry-incumbent", await retryIncumbent(item("refused")));
        await parity();
        console.info("t, d: a refusal for now holds the group; one for good quarantines the item");

        // A replay with a blocked stream completes no rebuild on either side.
        // Once the refusal is gone an operator's retry applies the item's facts
        // in order, and both rebuilds complete.
        await loseMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await settleIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        for (const db of [native, inc])
          await db.query(
            "DROP TRIGGER refuse_picture ON marketplace_catalog_item_pictures; DROP FUNCTION refuse_picture()",
          );
        note("e-retry", await probe({ retry: item("refused") }));
        note("e-retry-incumbent", await retryIncumbent(item("refused")));
        note("e-again", await recoverUntilSettled(probe));
        note("e-again-incumbent", await settleIncumbent());
        await parity();
        expect(await picture("refused")).toEqual([null, sized("first"), back, sized("first")]);
        expect(await generation(native)).toEqual(await generation(inc));
        console.info("e: a blocked stream holds the rebuild open until it is retried");

        // A payload that is no object stalls both groups before the fact until
        // the source is mended.
        const odd = await images("whole", ["mended"]);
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
        await payload('{"imageUrls": ["mended"]}');
        note("s-mended", await probe());
        await ts();
        await parity();
        console.info("s: a payload that is no object stalls");

        // A number too large for a double stalls the native group before the fact,
        // wherever it is in the payload. The incumbent reads it as infinite, which
        // is no size, and on handback applies it.
        const applied = await ledger(native);
        const quarantined = await quarantineDetail(native);
        const first = await assets("large", []);
        await source.query(
          `UPDATE event_store_events SET payload='{"productAssetSets": [{"variants": [{"role": "search-card", "publicUrl": "large", "width": 1e400, "height": 2}]}]}'
            WHERE global_position=$1::text::bigint`,
          [String(first)],
        );
        note("w-native", await probe());
        expect(await ledger(native)).toEqual(applied);
        expect(await quarantineDetail(native)).toEqual(quarantined);
        expect(await picture("large")).toBeUndefined();
        note("w-incumbent", String((await ts(native, control)).processed));
        note("w-resume", await probe());
        await ts();
        await parity();
        expect(await picture("large", 1)).toEqual([sized("large", null, null, 2)]);
        console.info(
          "w: a number too large for a double stalls the native group; the incumbent applies it on handback",
        );

        // A picture fact on a stream that is not an item's quarantines it on
        // both sides, whatever its payload.
        const stray = "catalog.brand-b1";
        await appendTo(stray, "product-asset-sets-set", { productAssetSets: [{ variants: [card("one", 1, 1)] }] });
        await appendTo(stray, "image-fallback-cleared", {});
        await images("back", ["last"]);
        note("q", await probe());
        await ts();
        await parity();
        note("q-blocked", await blocked());
        note("q-retry", await probe({ retry: stray }));
        note("q-retry-incumbent", await retryIncumbent(stray));
        note("q-retry-none", await probe({ retry: item("none-blocked") }));
        await parity();
        console.info("q: a stream that is not an item's is quarantined");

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
        "a=applied 15 14",
        "o=applied 37 22",
        "b-incumbent=1",
        "b-native=applied 39 1",
        "b-contended=contended",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 39 0",
        "g-steps=reset,completed",
        "g-after=applied 39 0",
        "h-rebuild=recovery stalled",
        "t-native=page refused",
        "t-again=applied 40 1",
        "d=applied 43 3",
        'd-blocked=[["catalog.item-refused",1]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-catalog-picture-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "e-retry=resolved",
        "e-retry-incumbent=resolved",
        "e-again=completed",
        "e-again-incumbent=completed",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 44 1",
        "w-native=source refused",
        "w-incumbent=1",
        "w-resume=applied 45 0",
        "q=applied 48 3",
        'q-blocked=[["catalog.brand-b1",1]]',
        "q-retry=still blocked",
        "q-retry-incumbent=still-blocked",
        "q-retry-none=already resolved",
        "z-steps=reset,recovery refused",
        "z-incumbent=Projection group 'marketplace.marketplace-catalog-picture-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
