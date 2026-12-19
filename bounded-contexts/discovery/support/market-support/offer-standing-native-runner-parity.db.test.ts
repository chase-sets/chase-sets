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
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discovery } from "../../index";
import { fixtureCaPath } from "../../features/search/read-model/native-suggestion-probe.test-support";
import { discoveryMarketSchemaSql } from "./schema";

const name = "standing_runner_parity";
const identity = "discovery.offer-standing-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:discovery." + identity;
const roles = ["standing_source_reader", "standing_target_writer", "standing_lease_writer"] as const;
const schemas = [
  "standing_events",
  "standing_native",
  "standing_control",
  "standing_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.DISCOVERY_STANDING_RUNNER_URL,
    marker = process.env.DISCOVERY_STANDING_RUNNER_MARKER,
    binary = process.env.DISCOVERY_STANDING_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_STANDING_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/standing_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/standing_runner_parity$/u.test(url)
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
    throw new Error("invalid offer standing runner fixture");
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
          [name, "standing-runner-parity:" + marker, roles, major],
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
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO standing_source_reader",
  );
  // The writer reads offers and accounts, writes standing and the realtime
  // outbox; the reset truncates standing and clears the ledger and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON discovery_buyer_offer_standing TO standing_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO standing_target_writer;
        GRANT SELECT ON discovery_offer_demand_matches,discovery_market_accounts TO standing_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO standing_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO standing_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO standing_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO standing_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO standing_lease_writer",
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
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the standing lease");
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
async function standing(db: PgQueryable) {
  return (
    await db.query(
      "SELECT account_id,offers_away,away_stream_version FROM discovery_buyer_offer_standing ORDER BY account_id",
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
async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}
type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "standing-runner-"));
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
        if (!(await done)) throw new Error("standing runner exited without receipt");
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
  "replays stored Marketplace availability facts natively with the incumbent's standing, realtime outbox, wake hints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing offer standing fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    const wakes: string[] = [];
    // A drain commits its own sentinel after the work it drains; PostgreSQL
    // delivers notifications in commit order, so every earlier hint has
    // arrived once the sentinel does.
    let drained = 0;
    let pending: { id: string; resolve: () => void } | undefined;
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      listener.on("notification", (message) => {
        // emittedAt is the emitting clock; identical payloads in one transaction
        // are delivered once, so only the distinct hints are comparable.
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as { emittedAt: unknown };
        if ("drainSentinel" in rest) {
          if (pending && rest.drainSentinel === pending.id) pending.resolve();
          return;
        }
        wakes.push(typeof emittedAt === "string" ? JSON.stringify({ channel: message.channel, ...rest }) : "invalid");
      });
      await listener.query("LISTEN realtime_projection_patch");
      const drainWakes = async () => {
        const id = `drain-${++drained}`;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify('realtime_projection_patch', $1)", [
          JSON.stringify({ drainSentinel: id }),
        ]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`wake drain ${id} timed out`)), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        pending = undefined;
        return [...new Set(wakes.splice(0))].sort();
      };
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_standing_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(
        account: string,
        state: "enabled" | "disabled",
        payload: JsonObject = { accountId: account },
      ) {
        const [fact] = await store.appendToStream({
          streamId: "marketplace.seller-listing-availability_" + account,
          expectedVersion: "any",
          context,
          events: [{ eventType: "marketplace.seller-listing-availability.offers-" + state, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const ts = (db = inc, c = otherControl, owner = "standing-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "standing-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));

      // The same Discovery read model on both targets: accounts, a page and a
      // half of submitted offers for one buyer in every shape the patch reads.
      for (const db of [native, inc]) {
        await db.query(`INSERT INTO discovery_market_accounts (account_id,seller_slug,seller_display_name,status,average_rating_as_buyer,review_count_as_buyer)
          VALUES ('acc_buyer','buyer','Buyer \u00e9',DEFAULT,4.5,3),('acc_quiet','quiet',NULL,DEFAULT,NULL,0),
                 ('acc_suspended','held','Held','suspended',NULL,0),('acc_bad','bad','Bad',DEFAULT,NULL,0)`);
        await db.query(
          `INSERT INTO discovery_buyer_offer_standing (account_id,offers_away,away_stream_version) VALUES ('acc_quiet',false,99)`,
        );
        await db.query(`INSERT INTO discovery_offer_demand_matches
          (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,item_subtitle,selected_options,product_summary,
           price_amount,price_currency_code,offer_stream_version,quantity_requested,status,accepted_seller_account_id,accepted_at,created_at,updated_at)
          SELECT 'off_' || lpad(i::text,3,'0'),'acc_buyer','cat_' || (i % 7),'prd_' || i,'Item ' || i,
            CASE WHEN i % 5 = 0 THEN 'Sub \u2603 ' || i END,
            CASE WHEN i = 1 THEN '{"not":"an array"}'::jsonb WHEN i = 2 THEN '[0.9259338926496359,12345678901234567890,{"b":1,"a":[null,true]}]'::jsonb ELSE '[]'::jsonb END,
            NULL,(i * 1.25)::text,CASE WHEN i = 3 THEN NULL ELSE 'USD' END,CASE WHEN i = 4 THEN 0 ELSE i END,i,
            CASE WHEN i = 6 THEN 'paused' ELSE 'submitted' END,NULL,
            CASE WHEN i = 7 THEN timestamptz '2026-03-01 00:00:00.570999+00' END,
            timestamptz '2026-01-01 00:00:00.123456+00' + i * interval '1 second',timestamptz '2026-02-01 12:00:00+05:30'
          FROM generate_series(0,150) AS i`);
        await db.query(`INSERT INTO discovery_offer_demand_matches (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,price_amount,price_currency_code,offer_stream_version)
          VALUES ('off_held','acc_suspended','cat_held','prd_held','Held','1.00','USD',1),
                 ('off_ghost','acc_ghost','cat_ghost','prd_ghost','Ghost','1.00','USD',1),
                 ('off_bad','acc_bad','cat bad','prd_bad','Bad topic','1.00','USD',1)`);
      }
      async function parity() {
        expect(await standing(native)).toEqual(await standing(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        for (const row of await outbox(native)) expect(row.payload_bytes).toBe(row.stored_bytes);
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({}));
        await drainWakes();
        // Away, again (no transition), back, a stale fact on a newer row, a
        // suspended buyer, a buyer whose offers have no account row, and a
        // buyer with no offers.
        await append("acc_buyer", "disabled");
        await append("acc_buyer", "disabled");
        await append("acc_buyer", "enabled");
        await append("acc_quiet", "disabled");
        await append("acc_suspended", "disabled");
        await append("acc_ghost", "disabled");
        await append("acc_new", "enabled");
        note("a", await probe({}));
        const nativeWakes = await drainWakes();
        await ts();
        const incumbentWakes = await drainWakes();
        expect(nativeWakes).toEqual(incumbentWakes);
        note("a-wakes", String(nativeWakes.length));
        await parity();
        const patches = await outbox(native);
        note("a-patches", String(patches.length));
        const first = patches.find((p) => p.patch_key === "offer-away:off_002");
        expect(first?.payload).toMatchObject({ changes: [{ op: "remove", id: "off_002" }] });
        const back = patches.filter((p) => p.patch_key === "offer-away:off_002").at(-1);
        expect(back?.payload).toMatchObject({
          changes: [
            {
              op: "upsert",
              value: { selected_options: [0.9259338926496359, 12345678901234567000, { a: [null, true], b: 1 }] },
            },
          ],
        });
        console.info("a: transitions, paging past 100 offers, every row shape, stale and empty buyers");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("acc_buyer", "disabled");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "standing-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "standing-incumbent" });
        await append("acc_buyer", "enabled");
        // Drop the incumbent's hints so the next set holds only the native pass's.
        await drainWakes();
        note("b-native", await probe({}));
        expect(await checkpoint(native)).toMatchObject({ owner: "standing-native" });
        const bNative = await drainWakes();
        expect(bNative.length).toBeGreaterThan(0);
        await ts();
        expect(await drainWakes()).toEqual(bNative);
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. The replay rewrites the same outbox rows
        // (keyed by position and patch key) and sends their wake hints again,
        // on both. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO discovery_buyer_offer_standing (account_id,offers_away,away_stream_version) VALUES ('acc_stray',true,1)",
          );
        }
        const outboxBefore = (await outbox(native)).length;
        note("f-steps", await recoverUntilSettled(probe));
        const fNative = await drainWakes();
        let settled = "completed";
        await leased(otherControl, "standing-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        expect(await drainWakes()).toEqual(fNative);
        note("f-wakes", String(fNative.length));
        await parity();
        note("f-replayed-patches", String((await outbox(native)).length - outboxBefore));
        expect((await standing(native)).map((s) => s.account_id)).not.toContain("acc_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe({}));
        expect(await drainWakes()).toEqual([]);
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows and patches");

        // An operator's rebuild truncates even a current group and replays it,
        // as the incumbent's rebuild does.
        const kept = await standing(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        const gNative = await drainWakes();
        await leased(otherControl, "standing-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        expect(await drainWakes()).toEqual(gNative);
        expect(await standing(native)).toEqual(kept);
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe({}));

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows, patches and generation untouched.
        await native.query(
          "CREATE TABLE discovery_standing_dependent (account text REFERENCES discovery_buyer_offer_standing (account_id))",
        );
        const serving = await generation(native);
        const patchesKept = await outbox(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await standing(native)).toEqual(kept);
        expect(await outbox(native)).toEqual(patchesKept);
        expect(await generation(native)).toEqual(serving);
        expect(await drainWakes()).toEqual([]);
        await native.query("DROP TABLE discovery_standing_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // A fact without an account: the incumbent projects the account
        // "undefined"; the native runner stalls without writing until it does.
        const at = await append("acc_missing", "disabled", {});
        note("c-native", await probe({}));
        expect((await checkpoint(native)).pos).toBe(String(at - 1));
        expect((await ledger(native)).at(-1)).toMatchObject({ global_position: String(at), status: "transient" });
        note("c-incumbent", String((await ts(native, control, "standing-incumbent")).processed));
        note("c-resume", await probe({}));
        // The native resume applies nothing here, so these hints are the incumbent's.
        const cNative = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual(cNative);
        await parity();
        expect((await standing(native)).map((r) => r.account_id)).toContain("undefined");
        console.info("c: a fact the port does not decode stalls; the incumbent applies it on handback");

        // An offer whose catalog item is not a valid topic id fails the outbox
        // check on both and quarantines the stream, while another moves on.
        await append("acc_bad", "disabled");
        await append("acc_bad", "enabled");
        await append("acc_quiet", "enabled");
        note("d", await probe({}));
        // The bad stream quarantines and acc_quiet has no submitted offers: no hints.
        const dNative = await drainWakes();
        expect(dNative).toEqual([]);
        await ts();
        expect(await drainWakes()).toEqual(dNative);
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("d-retry", await probe({ retry: "marketplace.seller-listing-availability_acc_bad" }));
        note("d-retry-none", await probe({ retry: "marketplace.seller-listing-availability_acc_none" }));
        const retried = await leased(otherControl, "standing-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream("marketplace.seller-listing-availability_acc_bad", ctx),
        );
        note("d-retry-incumbent", retried.state);
        await drainWakes();
        await parity();
        console.info("d: an invalid topic quarantines the same stream on both; retries match");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 7 7",
        "a-wakes=8",
        "a-patches=301",
        "b-incumbent=1",
        "b-native=applied 9 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        "f-wakes=8",
        "f-replayed-patches=0",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 9 0",
        "g-steps=reset,completed",
        "g-after=applied 9 0",
        "h-rebuild=recovery stalled",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 10 0",
        "d=applied 13 3",
        'd-blocked=[["marketplace.seller-listing-availability_acc_bad",1]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
