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
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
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
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discovery } from "../../index";
import { fixtureCaPath } from "../../features/search/read-model/native-suggestion-probe.test-support";
import { discoveryMarketSchemaSql } from "./schema";

const name = "photo_runner_parity";
const identity = "discovery-listing-photo-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:discovery." + identity;
const roles = ["photo_source_reader", "photo_target_writer", "photo_lease_writer"] as const;
const schemas = ["photo_events", "photo_native", "photo_control", "photo_incumbent", "incumbent_control"] as const;
const eventTypes = ["photos-added", "photo-classified", "photo-replaced", "photo-removed", "photos-reordered"].map(
  (type) => "marketplace.listing." + type,
);

function configuration() {
  const url = process.env.DISCOVERY_PHOTO_RUNNER_URL,
    marker = process.env.DISCOVERY_PHOTO_RUNNER_MARKER,
    binary = process.env.DISCOVERY_PHOTO_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_PHOTO_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && /^postgresql:\/\/photo_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/photo_runner_parity$/u.test(url)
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
    throw new Error("invalid listing photo runner fixture");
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
          [name, "photo-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql: discoveryMarketSchemaSql }));
    await target.query(realtimeOutboxSchemaSql);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The reader also reads Marketplace's own projection state for the wait.
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq, event_subscription_checkpoints, event_projection_recovery_markers, event_subscription_applications, event_projection_blocked_streams TO photo_source_reader",
  );
  // The writer reads listings and accounts, writes its decisions and the realtime outbox.
  await native.query(`GRANT SELECT,INSERT ON discovery_listing_photo_notification_decisions TO photo_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO photo_target_writer;
        GRANT SELECT ON discovery_market_listings,discovery_market_accounts TO photo_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO photo_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO photo_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO photo_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO photo_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO photo_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "marketplace",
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
  if (!result.acquired) throw new Error("incumbent could not acquire the listing photo lease");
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
    `SELECT c.last_global_position AS pos,c.lease_owner_id AS owner
        FROM event_subscription_checkpoints c
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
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
async function decisions(db: PgQueryable) {
  return (
    await db.query(
      "SELECT event_id,listing_id,source_global_position::text AS position,notified,recorded_at::text AS recorded_at FROM discovery_listing_photo_notification_decisions ORDER BY source_global_position",
    )
  ).rows;
}
// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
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
// Every deterministic column. Only error_message differs by design.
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
type ProbeInput = { retry?: string; step?: "recover" | "rebuild" };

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
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "photo-runner-"));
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
        if (!(await done)) throw new Error("listing photo runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({})).toBe("pass refused");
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
  "replays stored Marketplace photo facts natively with the incumbent's decisions, wait, realtime outbox, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing listing photo fixture");
    // The source has its own pool, as Marketplace's store does in production:
    // the wait reads it while the target transaction is open.
    const pools = createMultiContextTestPools({ admin: config.url.href, marketplace: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, otherControl } = fixture;
      const source = schemaPool(pools.marketplace, "photo_events");
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      // Recorded far ahead of any clock, which both sides take for a recent fact, so that the times are the same
      // on every run.
      const identities = fixedEventIdentity();
      const store = createPostgresEventStore({
        pool: source,
        createEventId: identities.createEventId,
        now: () => identities.now().replace("2026", "2099") as IsoUtcTimestamp,
      });
      const context = {
        tenantId: "tnt_photo_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(streamId: string, eventType: string, payload: JsonObject = {}) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const photo = (listing: string, type = "photos-added") =>
        append("marketplace.listing-" + listing, "marketplace.listing." + type, { listingId: listing });
      // Marketplace's listing projection, which the wait reads in its own store.
      const marketplaceKey = "marketplace-listing-projection:marketplace:v2";
      async function marketplace(through: number, marker: number | null = through) {
        await source.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key=$1", [marketplaceKey]);
        await source.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [marketplaceKey]);
        await source.query(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,lease_owner_id,lease_fencing_token,updated_at)
            VALUES ($1,'marketplace-listing-projection','marketplace',2,$2::bigint,'marketplace-worker',1,now())`,
          [marketplaceKey, String(through)],
        );
        if (marker !== null)
          await source.query(
            "INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at) VALUES ('subscription',$1,$2::bigint,now())",
            [marketplaceKey, String(marker)],
          );
      }
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "photo-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      // The incumbent's pass over a waiting fact throws its dependency wait.
      const tsWaiting = (label: string) =>
        ts(label).then(
          (processed) => "processed " + processed,
          (e: unknown) => (e instanceof Error && /has not applied/u.test(e.message) ? "waits" : "threw " + String(e)),
        );
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "photo-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);

      // The same Discovery listings on both targets: one an item page shows,
      // one only its own page shows (its seller is Away), and hidden ones.
      for (const db of [native, inc]) {
        await db.query(`INSERT INTO discovery_market_accounts (account_id,seller_slug,status) VALUES
          ('acc_live','live','active'),('acc_away','away','active'),('acc_gone','gone','suspended')`);
        await db.query(
          "UPDATE discovery_market_accounts SET seller_listing_availability_status='away' WHERE account_id='acc_away'",
        );
        await db.query(`INSERT INTO discovery_market_listings (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,listing_stream_version,quantity_cap,supply_total_quantity,active_held_quantity,product_measure_snapshot,status)
          VALUES ('lst_vis','acc_live','inv_1','cat_1','prd_1','1.00','USD',1,2,NULL,NULL,'{}','active'),
                 ('lst_away','acc_away','inv_2','cat_2','prd_2','1.00','USD',1,2,NULL,NULL,'{}','active'),
                 ('lst_unpriced','acc_live','inv_3','cat_3','prd_3','1.00',NULL,0,1,NULL,NULL,'{}','active'),
                 ('lst_paused','acc_live','inv_4','cat_4','prd_4','1.00','USD',1,2,NULL,NULL,'{}','paused'),
                 ('lst_gone','acc_gone','inv_5','cat_5','prd_5','1.00','USD',1,2,NULL,NULL,'{}','active'),
                 ('lst_held','acc_live','inv_6','cat_6','prd_6','1.00','USD',1,2,3,3,'{}','active'),
                 ('lst_unmeasured','acc_live','inv_7','cat_7','prd_7','1.00','USD',1,2,NULL,NULL,NULL,'active'),
                 ('lst_bad','acc_live','inv_8','cat bad','prd_8','1.00','USD',1,2,NULL,NULL,'{}','active')`);
      }
      async function parity() {
        expect(await decisions(native)).toEqual(await decisions(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        for (const row of await outbox(native)) expect(row.payload_bytes).toBe(row.stored_bytes);
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone)
          for (let i = 0, step = ""; step !== "completed"; i++) {
            step = await probe({ step: "recover" });
            expect(i < 8 && ["reset", "completed"].includes(step), step).toBe(true);
          }
        note("empty", await probe({}));
        // Every photo type, every visibility, a Listing Discovery never saw and
        // an unread type, all applied by Marketplace.
        await photo("lst_vis");
        await photo("lst_vis", "photo-classified");
        await photo("lst_away", "photo-replaced");
        await photo("lst_unpriced", "photos-reordered");
        await photo("lst_paused", "photo-removed");
        await photo("lst_gone");
        await photo("lst_held");
        await photo("lst_unmeasured");
        await photo("lst_ghost");
        await append("marketplace.listing-lst_vis", "marketplace.listing.renamed");
        await marketplace(head);
        note("a", await probe({}));
        await ts("a");
        await parity();
        note("a-patches", (await outbox(native)).map((r) => r.patch_key + "@" + r.topics).join(" "));
        note("a-notified", (await decisions(native)).map((d) => d.listing_id + ":" + d.notified).join(" "));
        console.info("a: every type and visibility, hidden and unknown listings, an unread type");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await photo("lst_vis", "photo-replaced");
        await marketplace(head);
        const before = await token(control);
        if (recorded.alone) await probe({});
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "photo-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await photo("lst_away");
        await marketplace(head);
        note("b-native", await probe({}));
        expect(await checkpoint(native)).toMatchObject({ owner: "photo-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = [await decisions(native), await outbox(native)];
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe({}));
        await ts("r");
        await parity();
        expect([await decisions(native), await outbox(native)]).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // Marketplace has not applied the fact: behind, its stream blocked, or
        // its recovery marker lost. Both wait without deciding, then apply.
        async function waits(label: string, hold: (at: number) => Promise<void>) {
          const at = await photo("lst_vis");
          await hold(at);
          note(label + "-native", await probe({}));
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          expect((await ledger(native)).at(-1)).toMatchObject({ global_position: String(at), status: "transient" });
          note(label + "-incumbent", await tsWaiting(label));
          expect(await decisions(native)).toEqual(await decisions(inc));
          await source.query("DELETE FROM event_projection_blocked_streams WHERE projection_key=$1", [marketplaceKey]);
          await marketplace(head);
          note(label + "-resume", await probe({}));
          await ts(label + "-resume");
          await parity();
        }
        await waits("c-behind", async (at) => marketplace(at - 1));
        await waits("c-blocked", async (at) => {
          await marketplace(at);
          await source.query(
            `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state,updated_at)
              VALUES ($1,'marketplace.listing-lst_vis',$2::bigint,1,$2::bigint,0,'blocked',now())`,
            [marketplaceKey, String(at)],
          );
        });
        await waits("c-marker", async (at) => marketplace(at, null));
        console.info("c: the wait on Marketplace holds both until it has applied the fact");

        // A fact past the window is dropped before it is read or decided.
        const old = await photo("lst_vis", "photos-reordered");
        await source.query(
          "UPDATE event_store_events SET recorded_at='2026-07-01T00:00:00Z' WHERE global_position=$1",
          [String(old)],
        );
        await marketplace(head);
        note("d", await probe({}));
        await ts("d");
        await parity();
        expect((await decisions(native)).map((d) => d.position)).not.toContain(String(old));
        console.info("d: an old fact is dropped without a decision or patch");

        // A replay records and sends nothing again: decisions survive the reset.
        const settled = { decisions: await decisions(native), outbox: await outbox(native) };
        const steps: string[] = [];
        for (let i = 0; i < 8 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "rebuild" }));
        note("e-steps", steps.join(","));
        expect({ decisions: await decisions(native), outbox: await outbox(native) }).toEqual(settled);
        note("e-after", await probe({}));
        console.info("e: a rebuild replays without deciding or sending twice");

        // An item topic the outbox refuses and a photo fact on a stream outside
        // the listing prefix quarantine their streams on both; another moves on.
        await photo("lst_bad");
        await photo("lst_bad", "photo-removed");
        await append("marketplace.offer-off_1", "marketplace.listing.photos-added", {});
        await photo("lst_away", "photos-reordered");
        await marketplace(head);
        note("f", await probe({}));
        await ts("f");
        note(
          "f-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("f-retry", await probe({ retry: "marketplace.listing-lst_bad" }));
        note("f-retry-none", await probe({ retry: "marketplace.listing-none" }));
        const retried = await recorded.ran("f-retry", () =>
          leased(otherControl, "photo-incumbent", async (ctx) =>
            String((await incumbent(inc, source).runner.retryBlockedStream("marketplace.listing-lst_bad", ctx)).state),
          ),
        );
        note("f-retry-incumbent", retried);
        // The rebuild re-recorded the native ledger; compare what both still hold.
        expect(await decisions(native)).toEqual(await decisions(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("f: rejections quarantine the same streams; retries match");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 10 9",
        "a-patches=listing-photos:lst_vis@item:cat_1,listing:lst_vis listing-photos:lst_vis@item:cat_1,listing:lst_vis listing-photos:lst_away@listing:lst_away listing-photos:lst_unpriced@listing:lst_unpriced",
        "a-notified=lst_vis:true lst_vis:true lst_away:true lst_unpriced:true lst_paused:false lst_gone:false lst_held:false lst_unmeasured:false lst_ghost:false",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 12 1",
        "r=applied 12 11",
        "c-behind-native=page refused",
        "c-behind-incumbent=waits",
        "c-behind-resume=applied 13 1",
        "c-blocked-native=page refused",
        "c-blocked-incumbent=waits",
        "c-blocked-resume=applied 14 1",
        "c-marker-native=page refused",
        "c-marker-incumbent=waits",
        "c-marker-resume=applied 15 1",
        "d=applied 16 1",
        "e-steps=reset,completed",
        "e-after=applied 16 0",
        "f=applied 20 4",
        'f-blocked=[["marketplace.listing-lst_bad",1],["marketplace.offer-off_1",0]]',
        "f-retry=still blocked",
        "f-retry-none=already resolved",
        "f-retry-incumbent=still-blocked",
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
