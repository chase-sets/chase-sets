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
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplace } from "../../../index";

const name = "marketplace_offer_runner_parity";
const identity = "marketplace-offer-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.offer.accepted",
  "marketplace.offer.buyer-muted",
  "marketplace.offer.buyer-policy-bound",
  "marketplace.offer.buyer-unmuted",
  "marketplace.offer.managed-evaluated",
  "marketplace.offer.match-declined",
  "marketplace.offer.paused",
  "marketplace.offer.price-updated",
  "marketplace.offer.resumed",
  "marketplace.offer.submitted",
  "marketplace.offer.withdrawn",
];
const roles = ["offer_source_reader", "offer_target_writer", "offer_lease_writer"] as const;
const schemas = ["offer_events", "offer_native", "offer_control", "offer_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.MARKETPLACE_OFFER_RUNNER_URL,
    marker = process.env.MARKETPLACE_OFFER_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_OFFER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_OFFER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_offer_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_offer_runner_parity$/u.test(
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
    throw new Error("invalid marketplace offer runner fixture");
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
          [name, "marketplace-offer-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql(marketplace));
    await target.query(realtimeOutboxSchemaSql);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO offer_source_reader",
  );
  // A pass writes the three offer pages and the realtime outbox, and reads the
  // other pages, streams and facts its patches come from; the reset truncates
  // the three and clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_offer_pages,marketplace_offer_seller_controls,marketplace_offer_seller_declines TO offer_target_writer;
        GRANT SELECT ON marketplace_account_pages,marketplace_listing_pages,marketplace_supply_items,marketplace_supply_holds,marketplace_seller_listing_availability_pages,
          marketplace_buyer_offer_policy_pages,marketplace_buyer_offer_policy_memberships,marketplace_managed_offer_audit,event_store_events,event_store_streams TO offer_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO offer_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO offer_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO offer_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO offer_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO offer_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO offer_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO offer_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own offer subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const sets = marketplace.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("marketplace", target, source, {
    subscriptionName: "marketplace." + identity,
    handlerKind: "projection",
    sourceContextName: "marketplace",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["marketplace."],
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
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...marketplace, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 4 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the offer lease");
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
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  const tables = [
    ["marketplace_offer_pages", "p.offer_id"],
    ["marketplace_offer_seller_controls", "concat_ws('/',p.seller_account_id,p.buyer_account_id,p.listing_id)"],
    ["marketplace_offer_seller_declines", "concat_ws('/',p.seller_account_id,p.listing_id,p.offer_id)"],
  ] as const;
  const rows: string[] = [];
  for (const [table, id] of tables)
    rows.push(
      ...(await db.query(`SELECT ${id} || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY 1`)).rows.map(
        (row) => String(row.page),
      ),
    );
  return rows;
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
  const dir = await mkdtemp(join(tmpdir(), "offer-runner-"));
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
        if (!(await done)) throw new Error("offer runner exited without receipt");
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

// Managed offers whose Match standing comes from each branch of the policy,
// the evaluation and the consent.
const managedOffers = [
  "ofr_m_inactive",
  "ofr_m_behind",
  "ofr_m_dropped",
  "ofr_m_held",
  "ofr_m_applied",
  "ofr_m_consent_held",
  "ofr_m_target",
  "ofr_m_bound",
];

/** The pages, streams and facts other projections own, which the patches read. */
async function seedMarket(
  db: PgQueryable,
  product: string,
  append: (streamId: string, type: string, payload: JsonObject) => Promise<unknown>,
) {
  await db.query(`INSERT INTO marketplace_account_pages (account_id,display_name,status,average_rating_as_buyer,rating_count_as_buyer)
    VALUES ('acc_buyer','Buyer \u00e9','active',4.5,3),('acc_away','Away','active',NULL,0),('acc_suspended','Held','suspended',NULL,0),('acc bad','Bad','active',NULL,0)`);
  await db.query(`INSERT INTO marketplace_seller_listing_availability_pages (account_id,status,offers_status)
    VALUES ('acc_away','available','unavailable'),('acc_buyer','available','available'),('acc_seller_d','unavailable','available')`);
  // One seller for each way an offer can match: the closest of two Listings
  // with held stock, too little stock, stock with no Listing, a paused shop,
  // a Listing in another currency, the buyer's own, and nothing left.
  await db.query(
    `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
    SELECT v.item,v.account,'cat_1',$1,'loc_fixture',v.quantity FROM (VALUES
      ('inv_a','acc_seller_a',10),('inv_a2','acc_seller_a',10),('inv_b','acc_seller_b',1),('inv_c','acc_seller_c',5),('inv_c2','acc_seller_c',2),
      ('inv_d','acc_seller_d',9),('inv_e','acc_seller_e',4),('inv_own','acc_buyer',9),('inv_gone','acc_seller_gone',2)) AS v(item,account,quantity)`,
    [product],
  );
  await db.query(`INSERT INTO marketplace_supply_holds (hold_id,account_id,item_id,quantity,status) VALUES
    ('hold_a','acc_seller_a','inv_a',3,'active'),('hold_a_old','acc_seller_a','inv_a',5,'released'),
    ('hold_c','acc_seller_c','inv_c',2,'active'),('hold_gone','acc_seller_gone','inv_gone',2,'active')`);
  await db.query(
    `INSERT INTO marketplace_listing_pages (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,
      listing_stream_version,marketplace_sales_fee_unit_amount,seller_net_unit_amount,fee_quote_fingerprint,quantity_cap,status,updated_at)
    SELECT v.listing,v.account,v.item,'cat_1',$1,v.price,v.currency,2,0,v.price,'fixture',10,v.status,timestamptz '2026-11-01 00:00:00+00' FROM (VALUES
      ('lst_a','acc_seller_a','inv_a',10.00,'USD','active'),('lst_a2','acc_seller_a','inv_a2',12.00,'USD','active'),
      ('lst_b','acc_seller_b','inv_b',14.00,'USD','active'),('lst_d','acc_seller_d','inv_d',20.00,'USD','active'),
      ('lst_e','acc_seller_e','inv_e',9.00,'EUR','active'),('lst_own','acc_buyer','inv_own',9.00,'USD','active'),
      ('lst_gone','acc_seller_gone','inv_gone',9.00,'USD','paused')) AS v(listing,account,item,price,currency,status)`,
    [product],
  );
  const fresh = "2099-01-01T00:00:00.000Z";
  const policies: [string, string, string[], JsonObject[], number][] = [
    ["pol_inactive", "revoked", ["ofr_m_inactive"], [], 1],
    // The page is one fact behind the policy's stream.
    ["pol_behind", "active", ["ofr_m_behind"], [], 0],
    [
      "pol_active",
      "active",
      ["ofr_m_held", "ofr_m_applied", "ofr_m_consent_held", "ofr_m_target", "ofr_m_bound"],
      [
        { offerId: "ofr_m_consent_held", result: { status: "held" } },
        {
          offerId: "ofr_m_target",
          result: { status: "target", unitItemAmount: "4.00", evidence: { marketPrice: { freshUntil: fresh } } },
        },
      ],
      1,
    ],
  ];
  for (const [policyId, status, offers, outcomes, version] of policies) {
    await append("marketplace.offer-policy-" + policyId, "marketplace.offer-policy.authorized", {
      revision: 1,
      outcomes,
    });
    const state = { status, revision: 1, authority: { offers: offers.map((offerId) => ({ offerId })) } };
    await db.query(
      "INSERT INTO marketplace_buyer_offer_policy_pages (policy_id,buyer_account_id,state,last_stream_version) VALUES ($1,'acc_buyer',$2,$3)",
      [policyId, JSON.stringify(state), version],
    );
  }
  for (const [offerId, policyId] of [
    ["ofr_m_inactive", "pol_inactive"],
    ["ofr_m_behind", "pol_behind"],
    ["ofr_m_dropped", "pol_active"],
    ["ofr_m_held", "pol_active"],
    ["ofr_m_applied", "pol_active"],
    ["ofr_m_consent_held", "pol_active"],
    ["ofr_m_target", "pol_active"],
  ])
    await db.query(
      "INSERT INTO marketplace_buyer_offer_policy_memberships (offer_id,policy_id,buyer_account_id) VALUES ($1,$2,'acc_buyer')",
      [offerId, policyId],
    );
  // Bound by its own stream before the membership page catches up.
  await append("marketplace.offer-ofr_m_bound", "marketplace.offer.buyer-policy-bound", { policyId: "pol_active" });
  for (const [offerId, status, reason] of [
    ["ofr_m_held", "held", "reference-unavailable"],
    ["ofr_m_applied", "applied", "market-price-target"],
  ])
    await db.query(
      "INSERT INTO marketplace_managed_offer_audit (offer_id,policy_id,status,reason,evidence,last_stream_version) VALUES ($1,'pol_active',$2,$3,$4,1)",
      [offerId, status, reason, JSON.stringify({ policyRevision: 1, marketPrice: { freshUntil: fresh } })],
    );
}
const config = configuration();
it.skipIf(!config)(
  "replays stored offer facts natively with the incumbent's pages, buyer and seller patches, wake hints, ledger, quarantine and handback",
  async () => {
    if (!config) throw new Error("missing offer fixture");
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
        tenantId: "tnt_offer_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, to = store) {
        const [fact] = await to.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      const product = "cat_1::d1:o1";
      const stream = (id: string) => "marketplace.offer-" + id;
      const offer = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "marketplace.offer." + type, { offerId: id, ...data } as JsonObject);
      const submitted = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        offer(
          "submitted",
          id,
          {
            buyerAccountId: "acc_buyer",
            catalogItemId: "cat_1",
            productId: product,
            itemTitle: "Item \u2603",
            itemSubtitle: null,
            selectedOptions: [{ dimensionId: "d1", optionId: "o1", label: "Near Mint" }],
            productSummary: "Near Mint",
            shippingDestinationSnapshot: { name: "Private", line1: "1 Hidden St", country: "US" },
            priceAmount: "4.00",
            priceCurrencyCode: "USD",
            quantityRequested: 2,
            ...data,
          },
          streamId,
        );
      const accepted = (id: string, data: Record<string, unknown> = {}) =>
        offer("accepted", id, {
          sellerAccountId: "acc_seller_a",
          listingId: "lst_a",
          inventoryItemId: "inv_a",
          listingEvidencePolicyHash: "policy",
          listingEvidenceSnapshot: { snapshotHash: "snapshot" },
          priceAmount: "4.00",
          priceCurrencyCode: "USD",
          acceptedAt: day(4),
          ...data,
        });
      const declined = (id: string, data: Record<string, unknown> = {}) =>
        offer("match-declined", id, {
          sellerAccountId: "acc_seller_a",
          buyerAccountId: "acc_buyer",
          listingId: "lst_a",
          productId: product,
          offerPriceAmount: "4.00",
          offerPriceCurrencyCode: "USD",
          listingPriceAmount: "10.00",
          listingPriceCurrencyCode: "USD",
          declinedAt: day(2),
          lowballDeclineCount: 0,
          lowballCooldownUntil: null,
          ...data,
        });
      const muted = (offerId: unknown, data: Record<string, unknown> = {}) =>
        appendTo("marketplace.offer-controls-fixture", "marketplace.offer.buyer-muted", {
          sellerAccountId: "acc_seller_b",
          buyerAccountId: "acc_buyer",
          listingId: "lst_b",
          productId: product,
          offerId,
          mutedAt: day(3),
          ...data,
        } as JsonObject);

      // The other projections' pages the patches are read from, the same on both targets.
      for (const db of [native, inc]) {
        const own = createPostgresEventStore({ pool: db });
        await seedMarket(db, product, (streamId, type, payload) => appendTo(streamId, type, payload, own));
      }
      const ts = (db = inc, c = otherControl, owner = "offer-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "offer-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        const patches = await outbox(native);
        expect(patches).toEqual(await outbox(inc));
        for (const row of patches) expect(row.payload_bytes).toBe(row.stored_bytes);
        expect(await heads(native)).toEqual(await heads(inc));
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
      const page = async (id: string) => {
        const row = (await pages(native)).find((p) => p.startsWith(id + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(id.length + 1)) as Record<string, unknown>);
      };
      // The one change the native pass recorded for a patch key at a position.
      const change = async (position: number, patchKey: string) => {
        const row = (await outbox(native)).find((p) => p.position === String(position) && p.patch_key === patchKey);
        return (row?.payload as { changes: { op: string; value?: Record<string, unknown> }[] } | undefined)?.changes[0];
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await drainWakes();

        // One offer through every fact, with a Match, an inventory Match, a
        // quantity it cannot fill, an unavailable seller and the buyer's own
        // Listing among the sellers.
        const first = await submitted("ofr_a");
        const priced = await offer("price-updated", "ofr_a", { priceAmount: "5.5", priceCurrencyCode: "USD" });
        const paused = await offer("paused", "ofr_a");
        await offer("resumed", "ofr_a");
        await offer("managed-evaluated", "ofr_a", { policyId: "pol_1" });
        await offer("buyer-policy-bound", "ofr_a", { policyId: "pol_1" });
        const declinedAt = await declined("ofr_a");
        await declined("ofr_a", {
          sellerAccountId: "acc_seller_b",
          listingId: "lst_b",
          lowballDeclineCount: 2,
          lowballCooldownUntil: day(9),
        });
        // Counted again, keeping the last lowball amount and cooldown.
        await declined("ofr_a", { sellerAccountId: "acc_seller_b", listingId: "lst_b", lowballDeclineCount: 3 });
        // A mute patches the offer it names; a missing, null, empty or zero one patches nothing.
        const mutedAt = await muted("ofr_a");
        for (const none of [undefined, null, "", 0]) await muted(none, { mutedAt: day(5) });
        await appendTo("marketplace.offer-controls-fixture", "marketplace.offer.buyer-unmuted", {
          sellerAccountId: "acc_seller_b",
          buyerAccountId: "acc_buyer",
          listingId: "lst_b",
          unmutedAt: day(6),
        } as JsonObject);
        // Accepted by a seller with no Listing or stock: their Match is removed too.
        const acceptedAt = await accepted("ofr_a", { sellerAccountId: "acc_accepting" });
        // A resubmission on a lower version of another stream writes no page
        // but still patches the offer as it stands.
        const stale = await submitted("ofr_a", { itemTitle: "stale" }, stream("ofr_other"));
        // An offer withdrawn, one with no page, and one nobody can fill.
        await submitted("ofr_b", { quantityRequested: 1, priceAmount: 12, itemSubtitle: "Sub" });
        await offer("withdrawn", "ofr_b");
        await offer("price-updated", "ofr_ghost", { priceAmount: "1.00", priceCurrencyCode: "USD" });
        const alone = await submitted("ofr_alone", { productId: "cat_9::" });
        // Buyers away, suspended or unknown, and an offer without a currency: no Matches.
        const away = await submitted("ofr_away", { buyerAccountId: "acc_away" });
        await submitted("ofr_held", { buyerAccountId: "acc_suspended" });
        await submitted("ofr_unknown", { buyerAccountId: "acc_unknown" });
        // So far above the Listing's price that the ratio passes the column's largest integer.
        const dear = await submitted("ofr_dear", { priceAmount: "9999999999.99" });
        await submitted("ofr_plain", { priceCurrencyCode: undefined, shippingDestinationSnapshot: null });
        // Options that are not an array, and ones whose ids are not strings.
        await submitted("ofr_no_options", { selectedOptions: { d1: "o1" } });
        const odd = await submitted("ofr_odd", {
          selectedOptions: [
            { dimensionId: 0.1 + 0.2, optionId: 1e21 },
            { optionId: { b: 1, a: [null, true] } },
            "text",
            7,
          ],
          productSummary: true,
        });
        // Managed offers in each standing, from the policy, the evaluation and the consent.
        const managed: Record<string, number> = {};
        for (const id of managedOffers) managed[id] = await submitted(id);
        // A fact outside the prefix and another type are passed over.
        await submitted("ofr_z", {}, "marketplaces.offer-ofr_z");
        await offer("work-requested", "ofr_b", { at });
        note("a", await probe());
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        note("a-wakes", String(nativeWakes.length));
        await parity();
        note("a-patches", String((await outbox(native)).length));
        const match = (seller: string, id = "ofr_a") => `offer-match:${id}:${seller}`;
        const own = await change(first, "offer:ofr_a");
        expect(own).toMatchObject({
          op: "upsert",
          value: {
            price_amount: "4.00",
            offers_away: false,
            selected_options: [{ dimensionId: "d1", optionId: "o1" }],
          },
        });
        // No subscriber sees where the buyer lives.
        expect(own?.value).not.toHaveProperty("shipping_destination_snapshot");
        expect(JSON.stringify(await outbox(native))).not.toContain("Hidden");
        expect(await change(first, match("acc_seller_a"))).toMatchObject({
          op: "upsert",
          value: {
            fill_source: "listing",
            listing_id: "lst_a",
            listing_visible_quantity: 7,
            offer_price_gap_amount: "6.00",
            offer_to_listing_price_bps: 4000,
            buyer_display_name: "Buyer \u00e9",
            buyer_average_rating: "4.50",
            buyer_review_count: 3,
            can_fulfill: true,
          },
        });
        expect(await change(first, match("acc_seller_b"))).toMatchObject({
          value: { listing_visible_quantity: 1, can_fulfill: false },
        });
        const stock = await change(first, match("acc_seller_c"));
        expect(stock).toMatchObject({
          op: "upsert",
          value: {
            fill_source: "inventory",
            inventory_item_id: "inv_c",
            inventory_available_quantity: 3,
            can_fulfill: false,
          },
        });
        expect(stock?.value).not.toHaveProperty("listing_id");
        expect(await change(first, match("acc_seller_d"))).toMatchObject({
          value: { seller_listing_availability_status: "unavailable", can_fulfill: false },
        });
        // A Listing in another currency falls back to its item's stock.
        expect(await change(first, match("acc_seller_e"))).toMatchObject({ value: { fill_source: "inventory" } });
        expect(await change(first, match("acc_seller_gone"))).toBeUndefined();
        expect(await change(first, match("acc_buyer"))).toMatchObject({ op: "remove" });
        expect(await change(priced, match("acc_seller_a"))).toMatchObject({
          value: { offer_price_gap_amount: "4.50" },
        });
        expect(await change(paused, match("acc_seller_a"))).toMatchObject({ op: "remove" });
        expect(await change(declinedAt, match("acc_seller_a"))).toMatchObject({ op: "remove" });
        expect(await change(declinedAt, match("acc_seller_b"))).toMatchObject({ op: "upsert" });
        expect(await change(mutedAt, "offer:ofr_a")).toMatchObject({ op: "upsert" });
        for (let i = 1; i <= 5; i++) expect(await change(mutedAt + i, "offer:ofr_a")).toBeUndefined();
        expect(await change(acceptedAt, "offer:ofr_a")).toMatchObject({
          value: { status: "accepted", accepted_seller_account_id: "acc_accepting" },
        });
        expect(await change(acceptedAt, match("acc_accepting"))).toMatchObject({ op: "remove" });
        expect(await change(stale, "offer:ofr_a")).toMatchObject({ value: { item_title: "Item \u2603" } });
        expect((await outbox(native)).filter((p) => p.position === String(alone)).map((p) => p.patch_key)).toEqual([
          "offer:ofr_alone",
        ]);
        expect(await change(away, "offer:ofr_away")).toMatchObject({ value: { offers_away: true } });
        expect(await change(away, match("acc_seller_a", "ofr_away"))).toMatchObject({ op: "remove" });
        expect(await change(dear, match("acc_seller_a", "ofr_dear"))).toMatchObject({
          op: "upsert",
          value: { offer_to_listing_price_bps: 2147483647 },
        });
        expect(await change(odd, "offer:ofr_odd")).toMatchObject({
          value: {
            product_summary: "true",
            selected_options: [
              { dimensionId: 0.30000000000000004, optionId: 1e21 },
              { optionId: { a: [null, true], b: 1 } },
              {},
              {},
            ],
          },
        });
        const standing: Record<string, unknown> = {};
        for (const id of managedOffers) {
          const value = (await change(managed[id]!, match("acc_seller_a", id)))?.value;
          standing[id] = [value?.managed_status, value?.can_fulfill];
        }
        expect(standing).toEqual({
          ofr_m_inactive: ["unavailable", false],
          ofr_m_behind: ["refresh_required", false],
          ofr_m_dropped: ["unavailable", false],
          ofr_m_held: ["held", false],
          ofr_m_applied: [null, true],
          ofr_m_consent_held: ["held", false],
          ofr_m_target: [null, true],
          ofr_m_bound: ["refresh_required", false],
        });
        expect(await page("acc_seller_b/acc_buyer/lst_b")).toMatchObject({
          declined_offer_count: 2,
          lowball_decline_count: 3,
          last_lowball_declined_amount: 4,
          muted_at: null,
        });
        expect(await page("ofr_z")).toBeUndefined();
        expect(await page("ofr_ghost")).toBeUndefined();
        console.info("a: every fact, buyer patches, Matches and removals, managed standings, guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await submitted("ofr_c");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "offer-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "offer-incumbent" });
        await offer("price-updated", "ofr_c", { priceAmount: "6.00", priceCurrencyCode: "USD" });
        const handedBack = await token(control);
        // Drop the incumbent's hints so the next set holds only the native pass's.
        await drainWakes();
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "offer-native" });
        const bNative = await drainWakes();
        expect(bNative.length).toBeGreaterThan(0);
        await ts();
        // The incumbent target takes both facts in one pass, so its hints include the native pass's.
        expect(await drainWakes()).toEqual(expect.arrayContaining(bNative));
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 4, as the incumbent's own
        // sync does on its target. The replay rewrites the same outbox rows
        // (keyed by position and patch key) and sends their wake hints again,
        // on both. Stray rows on each side show the truncate reached every table.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(`INSERT INTO marketplace_offer_pages (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,price_amount,quantity_requested)
            VALUES ('stray','acc_buyer','cat_1','cat_1','Stray',1,1)`);
          await db.query(`INSERT INTO marketplace_offer_seller_controls (seller_account_id,buyer_account_id,listing_id,product_id)
            VALUES ('stray','stray','stray','cat_1')`);
          await db.query(`INSERT INTO marketplace_offer_seller_declines (seller_account_id,buyer_account_id,listing_id,product_id,offer_id,offer_price_amount,listing_price_amount,declined_at)
            VALUES ('stray','stray','stray','cat_1','stray',1,1,now())`);
        }
        const outboxBefore = (await outbox(native)).length;
        await drainWakes();
        note("f-steps", await recoverUntilSettled(probe));
        const fNative = await drainWakes();
        let settled = "completed";
        await leased(otherControl, "offer-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        expect(await drainWakes()).toEqual(fNative);
        await parity();
        note("f-replayed-patches", String((await outbox(native)).length - outboxBefore));
        expect((await pages(native)).filter((p) => p.startsWith("stray"))).toEqual([]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        expect(await drainWakes()).toEqual([]);
        console.info("f: truncate and replay settles revision 4 with the incumbent's rows and patches");
        // An operator's rebuild truncates even a current group and replays it,
        // without counting a decline twice.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows, patches and generation untouched.
        await native.query("CREATE TABLE offer_dependent (id text REFERENCES marketplace_offer_pages (offer_id))");
        const serving = await generation(native);
        const patchesKept = await outbox(native);
        await drainWakes();
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await outbox(native)).toEqual(patchesKept);
        expect(await generation(native)).toEqual(serving);
        expect(await drainWakes()).toEqual([]);
        await native.query("DROP TABLE offer_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The incumbent throws over an acceptance without its evidence and over
        // a null option; PostgreSQL rejects the rest, except the last, whose
        // account id the realtime topic policy refuses. Each quarantines its stream on both
        // sides with nothing written or patched, and later facts on it are
        // deferred while another stream moves.
        await accepted("ofr_q01", { listingEvidenceSnapshot: undefined });
        await accepted("ofr_q02", { listingEvidenceSnapshot: null });
        await submitted("ofr_q03", { selectedOptions: [{ dimensionId: "d1", optionId: "o1" }, null] });
        await offer("paused", "ofr_q03");
        await submitted("ofr_q04", { buyerAccountId: undefined });
        await submitted("ofr_q05", { quantityRequested: 0 });
        await submitted("ofr_q06", { priceAmount: "four" });
        await submitted("ofr_q07", { shippingDestinationSnapshot: undefined });
        await declined("ofr_q08", { declinedAt: "soon" });
        await declined("ofr_q09", { lowballCooldownUntil: "" });
        await submitted("ofr_q10", { buyerAccountId: "acc bad" });
        await submitted("ofr_d");
        note("d", await probe());
        const dNative = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual(dNative);
        await parity();
        expect(await page("ofr_q03")).toBeUndefined();
        expect((await outbox(native)).filter((p) => String(p.patch_key).includes("ofr_q"))).toEqual([]);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("ofr_q03") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "offer-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("ofr_q03"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: thrown and rejected facts quarantine the same streams; retries match");

        // Shapes this port does not build stall the native group without
        // writing: an array and an object where the incumbent binds text, and
        // an offer id that is not a string. The incumbent applies the first two on
        // handback and quarantines the third, whose removal of the buyer's own
        // Match has no string id.
        const stalls: [string, () => Promise<number>, string][] = [
          ["c", () => submitted("ofr_s1", { itemTitle: ["a", "b,c"] }), "ofr_s1"],
          ["o", () => submitted("ofr_s2", { itemSubtitle: { code: "r" } }), "ofr_s2"],
          ["r", () => submitted("ofr_s3", { offerId: 5 }), "5"],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, append, id] of stalls) {
          const ledgerBefore = await ledger(native);
          const patchesBefore = await outbox(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await append();
          stalledAt[label] = position;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the page and outbox unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(id)).toBeUndefined();
          expect(await outbox(native)).toEqual(patchesBefore);
          note(label + "-incumbent", String((await ts(native, control, "offer-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("ofr_s1")).toMatchObject({ item_title: '{"a","b,c"}' });
        expect(await page("ofr_s2")).toMatchObject({ item_subtitle: '{"code":"r"}' });
        expect(await page("5")).toBeUndefined();
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(stream("ofr_s3"));
        console.info("c, o, r: unported shapes stall the native group; the incumbent settles them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "offer-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        const unported = ["ofr_s1", "ofr_s2"];
        const without = (rows: string[]) => rows.filter((row) => !unported.some((id) => row.startsWith(id + " ")));
        expect(await pages(native)).toEqual(without(await pages(inc)));
        // The reset keeps the outbox, so the stalled facts' earlier patches stand.
        expect(await outbox(native)).toEqual(await outbox(inc));
        // Each side took one operator retry above, so retry counts match too. The
        // reset resolved every block, and the native replay stopped before the
        // fact that blocks the last stream again on the incumbent.
        const last = (detail: Awaited<ReturnType<typeof quarantineDetail>>, state: string) =>
          [...detail.blocked, ...detail.poison].map((row) => ({
            ...row,
            state: row.stream_id === stream("ofr_s3") ? row.state === state : row.state,
          }));
        expect(last(await quarantineDetail(native), "resolved")).toEqual(last(await quarantineDetail(inc), "blocked"));
        console.info("e: truncate and replay with blocked streams and unported facts");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 37 35",
  "a-wakes=11",
  "a-patches=185",
  "b-incumbent=1",
  "b-native=applied 39 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  "f-replayed-patches=0",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":4}',
  "f-current=current",
  "f-after=applied 39 0",
  "g-steps=reset,completed",
  "g-after=applied 39 0",
  "h-rebuild=recovery stalled",
  "d=applied 51 12",
  'd-blocked=[["marketplace.offer-ofr_q01",0],["marketplace.offer-ofr_q02",0],["marketplace.offer-ofr_q03",1],["marketplace.offer-ofr_q04",0],["marketplace.offer-ofr_q05",0],["marketplace.offer-ofr_q06",0],["marketplace.offer-ofr_q07",0],["marketplace.offer-ofr_q08",0],["marketplace.offer-ofr_q09",0],["marketplace.offer-ofr_q10",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 52 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 53 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 54 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'marketplace.marketplace-offer-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":4},{"state":"rebuilding","rebuilding":true,"projection_revision":4}]',
];
