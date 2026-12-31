import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { module as discovery } from "../../../index";
import { discoveryMarketSchemaSql } from "../../../support/market-support/schema";
import { discoveryItemDetailSchemaSql } from "../../item-detail/read-model/schema";
import { fixtureCaPath } from "../../search/read-model/native-suggestion-probe.test-support";
import { discoveryGoogleShoppingSchemaSql } from "../api/schema";

const name = "feed_row_runner_parity";
const identity = "discovery-google-shopping-feed-row-projection";
const key = identity + ":catalog:v2";
const leaseName = "projection-group:discovery." + identity;
const roles = ["feed_source_reader", "feed_target_writer", "feed_lease_writer"] as const;
const schemas = ["feed_events", "feed_native", "feed_control", "feed_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.DISCOVERY_FEED_ROW_RUNNER_URL,
    marker = process.env.DISCOVERY_FEED_ROW_RUNNER_MARKER,
    binary = process.env.DISCOVERY_FEED_ROW_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_FEED_ROW_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/feed_row_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/feed_row_runner_parity$/u.test(url)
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
    throw new Error("invalid feed row runner fixture");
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

const runtimeTables =
  "event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress";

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
          [name, "feed-row-runner-parity:" + marker, roles, major],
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
  const schemaSql = [discoveryMarketSchemaSql, discoveryItemDetailSchemaSql, discoveryGoogleShoppingSchemaSql].join(
    "\n",
  );
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO feed_source_reader",
  );
  // The fact mirrors other groups own are read only; the group's own tables are upserted.
  await native.query(`GRANT SELECT ON discovery_market_listings,discovery_market_accounts,discovery_item_detail_pages TO feed_target_writer;
        GRANT SELECT,INSERT,UPDATE ON discovery_google_shopping_feed_rows,discovery_google_shopping_incremental_sync_requests TO feed_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON ${runtimeTables} TO feed_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO feed_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO feed_lease_writer",
  );
  for (const db of [native, inc]) await seed(db);
  return { source, native, control, inc, otherControl, passwords };
}

// The facts the projection reads: two sellers, an item with two listings, an
// item whose asset sets the incumbent's builder throws on, and a 501-listing item.
async function seed(db: PgQueryable) {
  await db.query(`INSERT INTO discovery_market_accounts(account_id,status,seller_listing_availability_status)
      VALUES ('acct_1','active','available'),('acct_2','suspended','away')`);
  await db.query(`INSERT INTO discovery_item_detail_pages(catalog_item_id,title,subtitle,description,status,image_urls,product_asset_sets,image_fallback,product_schema) VALUES
      ('item_a','Charizard','4/102','Fire-type Pok\u00e9mon','published','["https://images.chasesets.com/charizard.jpg"]','[]',NULL,
        '{"productForm":"single","dimensions":[{"dimensionId":"condition","dimensionName":"Condition"}]}'),
      ('item_bad','Broken','','','published','[]','[null]',NULL,NULL),
      ('item_big','Fan',NULL,'Fan item','published','["https://images.chasesets.com/fan.jpg"]','[]',NULL,NULL)`);
  await db.query(`INSERT INTO discovery_market_listings(listing_id,listing_slug,account_id,inventory_item_id,catalog_catalog_item_id,product_id,item_title,selected_options,price_amount,price_currency_code,listing_stream_version,quantity_cap,status,ship_from_code) VALUES
      ('lst_a1','charizard-nm','acct_1','inv_1','item_a','prod_1','Charizard',
        '[{"dimensionId":"condition","optionId":"near-mint","optionCode":"NM","optionLabel":"Near Mint"}]','51.25','USD',7,3,'active','78701'),
      ('lst_a2',' Caf\u00e9/\u00df ','acct_2','inv_2','item_a','prod_1',NULL,'[]','0.125',' usd ',2,0,'withdrawn',NULL),
      ('lst_bad','broken','acct_1','inv_3','item_bad','prod_2',NULL,'[]','5','USD',1,1,'active',NULL)`);
  await db.query(`INSERT INTO discovery_market_listings(listing_id,listing_slug,account_id,inventory_item_id,catalog_catalog_item_id,product_id,item_title,selected_options,price_amount,price_currency_code,listing_stream_version,quantity_cap,status,ship_from_code)
      SELECT 'big-'||lpad(n::text,3,'0'),'big-'||n,'acct_1','inv-big-'||n,'item_big','prod_big','Fan','[]',n||'.50','USD',1,1,'active','78701'
      FROM generate_series(501,1,-1) n`);
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  const runner = createSubscriptionRunner("discovery", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 2,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.projectionCascadeChunkSize).toBe(500);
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
  if (!result.acquired) throw new Error("incumbent could not acquire the feed row lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=2`,
    [key, identity],
  );
  return rows[0];
}
// Every column the projection writes except updated_at (now()); sync columns stay at their defaults.
async function feedRows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT row_id,listing_id,account_id,catalog_catalog_item_id,product_id,merchant_offer_id,external_seller_id,canonical_url,
        target_country,content_language,feed_label,source_price_amount,source_price_currency_code,listing_stream_version,payload,
        payload_hash,eligibility_status,exclusion_reasons,image_eligibility_status,image_exclusion_reasons,shipping_policy_url,
        return_policy_url,return_policy_label,tombstone_status,sync_status,last_submitted_payload_hash
       FROM discovery_google_shopping_feed_rows ORDER BY row_id COLLATE "C"`,
    )
  ).rows;
}
async function requests(db: PgQueryable) {
  // Timestamps as the server renders them, to the microsecond.
  return (
    await db.query(
      `SELECT listing_id,reasons,requested_at::text AS requested_at,not_before::text AS not_before,last_job_id
       FROM discovery_google_shopping_incremental_sync_requests ORDER BY listing_id COLLATE "C"`,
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
async function cursors(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,cascade_ordinal,cursor_id,completed FROM event_projection_cascade_progress ORDER BY event_id,cascade_ordinal",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent the thrown message.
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

type ProbeInput = Readonly<{
  checkpoint?: number;
  processed?: number;
  step?: "recover" | "rebuild";
  retry?: string;
  indexing?: boolean;
}>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "feed-row-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [catalog, discoveryUrl, control] = roles.map((role, i) => {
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
      const probe = async ({ indexing = true, ...input }: ProbeInput) => {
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
          JSON.stringify({ catalog, discovery: discoveryUrl, control, marker: config.marker, indexing, ...input }),
        );
        if (!(await done)) throw new Error("feed row runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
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
  "replays stored Catalog facts natively into the incumbent's feed rows, sync requests, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing feed row fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_feed_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(stream: string, type: string, payload: JsonObject = {}) {
        const [fact] = await store.appendToStream({
          streamId: stream,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return { eventId: String(fact!.eventId), position: head };
      }
      const item = (id: string, kind: string, payload: JsonObject = {}) =>
        append("catalog.item-" + id, "catalog.catalog-item." + kind, payload);
      const ts = (db = inc, c = otherControl, owner = "feed-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      // The incumbent also refreshes one 500-listing budget per pass, so a
      // cascade takes it several passes; run it until a pass applies nothing.
      const tsDrain = async (db = inc, c = otherControl, owner = "feed-incumbent") => {
        for (let pass = 0; pass < 8; pass++) if ((await ts(db, c, owner)).processed === 0) return;
        throw new Error("the incumbent did not drain");
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "feed-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await feedRows(native)).toEqual(await feedRows(inc));
        expect(await requests(native)).toEqual(await requests(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const bigRows = async (db: PgQueryable) =>
        Number(
          (
            await db.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_google_shopping_feed_rows WHERE catalog_catalog_item_id='item_big'",
            )
          ).rows[0]!.n,
        );
      // Every write sets updated_at to its transaction's now(), so the big
      // item's rows newer than a clock reading are the listings refreshed since.
      const clock = async (db: PgQueryable) =>
        (await db.query<{ t: string }>("SELECT clock_timestamp()::text AS t")).rows[0]!.t;
      const bigRefreshedSince = async (db: PgQueryable, since: string) =>
        Number(
          (
            await db.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM discovery_google_shopping_feed_rows WHERE catalog_catalog_item_id='item_big' AND updated_at > $1::timestamptz",
              [since],
            )
          ).rows[0]!.n,
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        expect(await probe({ checkpoint: 0, processed: 0 })).toBe("matched");
        // Every subscribed fact: created and display facts name their item in
        // the payload, the others by stream. An item with no listings writes nothing.
        await item("item_a", "created", { itemId: "item_a" });
        for (const kind of [
          "field-value-set",
          "field-value-cleared",
          "published",
          "metadata-revised",
          "image-urls-set",
          "product-asset-sets-set",
          "image-fallback-set",
          "image-fallback-cleared",
          "retired",
          "archived",
        ])
          await item("item_a", kind);
        await item("item_a", "display-identity-resolved", { catalogItemId: "item_a" });
        await item("item_empty", "created", { itemId: "item_empty" });
        // A fact outside the subscription advances the horizon only.
        await append("catalog.category-fixture", "catalog.category.created", { name: "Fixture" });
        const first = await probe({});
        // Thirteen Catalog item facts; the unrelated tail only advances the horizon.
        expect(first).toBe("applied " + head + " 13");
        await ts();
        await parity();
        const rows = await feedRows(native);
        expect(rows.map((r) => r.listing_id)).toEqual(["lst_a1", "lst_a2"]);
        expect(rows.map((r) => r.tombstone_status)).toEqual(["live", "withdrawn"]);
        expect((await requests(native)).map((r) => r.reasons)).toEqual([
          ["catalog", "eligibility", "image"],
          ["catalog", "eligibility", "image"],
        ]);
        expect(await checkpoint(native)).toEqual({
          pos: String(head),
          marker: String(head),
          owner: "feed-row-native",
          token: await token(control),
        });
        console.info("a: every subscribed fact, payload and stream identities, an empty item and an unrelated tail");

        // A 501-listing item: the native pass refreshes one 500-listing budget
        // with the claim started, the checkpoint pinned and the cursor saved;
        // the next pass refreshes the last listing. The incumbent, with the same
        // budget and cursor, does the same.
        const settledHead = head;
        const fan = await item("item_big", "metadata-revised");
        const partial = await probe({});
        expect(partial).toBe("applied " + settledHead + " 500");
        expect(await bigRows(native)).toBe(500);
        expect(await cursors(native)).toEqual([
          { projection_key: key, event_id: fan.eventId, cascade_ordinal: 0, cursor_id: "big-500", completed: false },
        ]);
        expect(
          (await native.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [fan.eventId]))
            .rows,
        ).toEqual([{ status: "started" }]);
        const rest = await probe({});
        expect(rest).toBe("applied " + fan.position + " 1");
        expect(await cursors(native)).toEqual([]);
        expect((await ts()).processed).toBe(500);
        expect((await ts()).processed).toBe(1);
        await parity();
        expect(await bigRows(native)).toBe(501);
        console.info("b: a 501-listing cascade in two native passes lands on the incumbent's rows");

        // A smaller cascade ahead of the big one in one pass leaves less than a
        // full budget, so the big event's first chunk stays whole and pending.
        const small = await item("item_a", "metadata-revised");
        const queued = await item("item_big", "metadata-revised");
        // A receipt's count is events applied, or listings refreshed once a pass cascades.
        expect(await probe({})).toBe("applied " + small.position + " 2");
        expect(await cursors(native)).toEqual([
          { projection_key: key, event_id: queued.eventId, cascade_ordinal: 0, cursor_id: null, completed: false },
        ]);
        expect(
          (await native.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [queued.eventId]))
            .rows,
        ).toEqual([{ status: "started" }]);
        expect(await probe({})).toBe("applied " + small.position + " 500");
        expect(await probe({})).toBe("applied " + queued.position + " 1");
        expect(await cursors(native)).toEqual([]);
        await tsDrain();
        await parity();
        console.info("b: a cascade that does not fit the rest of a pass waits whole for the next");

        // Hand the lease to the incumbent part-way through a native cascade on
        // the native target, with the handed event alone in its pass: it resumes
        // from the native cursor with the claim still started, refreshes only the
        // last listing and completes the claim. Batched and reverse handbacks follow.
        const handed = await item("item_big", "metadata-revised");
        const handedPartial = await probe({});
        expect(handedPartial).toBe("applied " + queued.position + " 500");
        expect(await cursors(native)).toEqual([
          { projection_key: key, event_id: handed.eventId, cascade_ordinal: 0, cursor_id: "big-500", completed: false },
        ]);
        const before = await token(control);
        const handback = await ts(native, control, "feed-incumbent");
        expect(handback.processed).toBe(1);
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ pos: String(handed.position), owner: "feed-incumbent" });
        // The incumbent's completion of the claim leaves no native cursor behind.
        expect(await cursors(native)).toEqual([]);
        await tsDrain();
        await parity();
        // And back: the native pass resumes at the incumbent's checkpoint.
        await item("item_a", "metadata-revised");
        expect(await probe({ checkpoint: head, processed: 1 })).toBe("matched");
        expect(await checkpoint(native)).toMatchObject({ pos: String(head), owner: "feed-row-native" });
        await ts();
        await parity();
        console.info("c: handback mid-cascade to the incumbent and back on one fenced target");

        // A handed event batched with a later fact: the incumbent declares its
        // checkpoint batch, so each event of the batch gets a cascade controller.
        // It resumes from the native cursor, refreshes only the last listing,
        // applies the later fact and clears the cursor.
        const beforeBatch = head;
        const batched = await item("item_big", "metadata-revised");
        expect(await probe({})).toBe("applied " + beforeBatch + " 500");
        expect(await cursors(native)).toEqual([
          {
            projection_key: key,
            event_id: batched.eventId,
            cascade_ordinal: 0,
            cursor_id: "big-500",
            completed: false,
          },
        ]);
        const follower = await item("item_a", "metadata-revised");
        const batchStart = await clock(native);
        await ts(native, control, "feed-incumbent");
        expect(await bigRefreshedSince(native, batchStart)).toBe(1);
        expect(await cursors(native)).toEqual([]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(follower.position), owner: "feed-incumbent" });
        await tsDrain();
        await parity();
        console.info("c: a handed event batched with a later fact resumes from the native cursor");

        // The reverse: the incumbent stops part-way through a cascade and the
        // native pass resumes from the incumbent's cursor and claim.
        const beforeIncumbent = head;
        const stopped = await item("item_big", "metadata-revised");
        expect((await ts(native, control, "feed-incumbent")).processed).toBe(500);
        expect(await cursors(native)).toEqual([
          {
            projection_key: key,
            event_id: stopped.eventId,
            cascade_ordinal: 0,
            cursor_id: "big-500",
            completed: false,
          },
        ]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(beforeIncumbent), owner: "feed-incumbent" });
        const resumeStart = await clock(native);
        expect(await probe({})).toBe("applied " + stopped.position + " 1");
        expect(await bigRefreshedSince(native, resumeStart)).toBe(1);
        expect(await cursors(native)).toEqual([]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(stopped.position), owner: "feed-row-native" });
        await tsDrain();
        await parity();
        console.info("c: a handback mid-cascade from the incumbent resumes natively from its cursor");

        // A lost recovery marker makes the native step reset and replay the
        // group into the incumbent's rows, then settle revision 1.
        const settled = { rows: await feedRows(native), requests: await requests(native) };
        // Remove rows and requests so that only a real replay can restore them.
        await native.query(
          "DELETE FROM discovery_google_shopping_feed_rows WHERE listing_id IN ('lst_a1','big-002','big-501')",
        );
        await native.query(
          "DELETE FROM discovery_google_shopping_incremental_sync_requests WHERE listing_id IN ('lst_a2','big-003')",
        );
        expect((await feedRows(native)).length).toBe(settled.rows.length - 3);
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 20 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        expect(steps[0]).toBe("reset");
        expect(steps.at(-1), steps.join(",")).toBe("completed");
        expect({ rows: await feedRows(native), requests: await requests(native) }).toEqual(settled);
        expect(await probe({ step: "recover" })).toBe("current");
        expect(await checkpoint(native)).toMatchObject({ pos: String(head), marker: String(head) });
        expect(await probe({ checkpoint: head, processed: 0 })).toBe("matched");
        // Reset, replay to the head, then settle revision 1. Every pass of a step has
        // its own cascade budget, so ten 501-listing events fit in a few steps.
        expect(steps.slice(1, -1).filter((step) => step !== "replayed")).toEqual([]);
        expect(steps.length, steps.join(",")).toBeLessThanOrEqual(4);

        // Marketplace indexing off, as the worker's setting decides for both.
        vi.stubEnv("CHASE_SETS_MARKETPLACE_INDEXING", " Off ");
        try {
          await item("item_a", "metadata-revised");
          expect(await probe({ checkpoint: head, processed: 1, indexing: false })).toBe("matched");
          await ts();
          await parity();
        } finally {
          vi.unstubAllEnvs();
        }
        console.info("e: indexing off");

        // A fact whose listing's asset sets the incumbent's builder throws on
        // quarantines that item's stream on both, deferring its later facts,
        // while another stream keeps moving.
        const poisoned = await item("item_bad", "metadata-revised");
        await item("item_bad", "published");
        await item("item_a", "metadata-revised");
        const blocked = await probe({});
        expect(blocked).toBe("applied " + head + " 3");
        await ts();
        await parity();
        expect((await quarantineDetail(native)).poison).toMatchObject([
          { stream_id: "catalog.item-item_bad", global_position: String(poisoned.position), failure_kind: "poison" },
        ]);
        expect((await quarantineDetail(native)).blocked).toMatchObject([
          { stream_id: "catalog.item-item_bad", deferred_event_count: 1, state: "blocked" },
        ]);
        expect(await probe({ retry: "catalog.item-item_bad" })).toBe("still blocked");
        expect(await probe({ retry: "catalog.item-none" })).toBe("already resolved");
        expect(await feedRows(native)).toEqual(await feedRows(inc));
        console.info("f: a builder throw quarantines the same stream with the same deferral");

        // A card that nobody sells writes nothing, also between the facts of one that has
        // listings, which keep every reason and time in the sync requests.
        const kinds = ["field-value-set", "field-value-set", "image-fallback-set", "published"];
        await item("item_new", "created", { itemId: "item_new" });
        for (const kind of kinds) await item("item_new", kind);
        for (const kind of kinds) await item("item_a", kind);
        for (const kind of kinds) await item("item_new", kind);
        expect(await probe({ checkpoint: head, processed: 13 })).toBe("matched");
        await ts();
        await parity();

        // A cascade that an earlier pass began is ended, also where the card has no
        // listing left and other facts of the card follow in the page.
        const begun = await item("item_new", "metadata-revised");
        await item("item_new", "field-value-set");
        for (const db of [native, inc])
          await db.query(
            "INSERT INTO event_projection_cascade_progress(projection_key,event_id,cascade_ordinal,cursor_id,completed,updated_at) VALUES ($1,$2,0,'gone',false,now())",
            [key, begun.eventId],
          );
        expect(await probe({ checkpoint: head, processed: 2 })).toBe("matched");
        await ts();
        await parity();
        expect(await cursors(native)).toEqual([]);
        expect(await cursors(inc)).toEqual([]);
        console.info("g: cards with and without listings in one page, and a cascade that an earlier pass began");
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
