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
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_account_page_runner_parity";
const projection = "marketplace-identity-account-projection";
const keys = [projection + ":identity:v1", projection + ":marketplace:v3"] as const;
const leaseName = "projection-group:marketplace." + projection;
// Identity and Marketplace facts live in separate source schemas, each with its own reader.
const roles = [
  "accounts_source_reader",
  "accounts_target_writer",
  "accounts_lease_writer",
  "accounts_market_reader",
] as const;
const schemas = [
  "accounts_events",
  "accounts_native",
  "accounts_control",
  "accounts_market_events",
  "accounts_incumbent",
  "incumbent_control",
] as const;
const owned = ["marketplace_account_pages", "marketplace_account_reviews"] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const policy = "resolution-aware-v1";

function configuration() {
  const url = process.env.MARKETPLACE_ACCOUNT_PAGE_RUNNER_URL,
    marker = process.env.MARKETPLACE_ACCOUNT_PAGE_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_ACCOUNT_PAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_ACCOUNT_PAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_account_page_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_account_page_runner_parity$/u.test(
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
    throw new Error("invalid marketplace account page runner fixture");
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
          [name, "marketplace-account-page-runner-parity:" + marker, roles, major],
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
  const [source, native, control, marketSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, marketSource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Marketplace positions start past any Identity position, so each checkpoint names the source its member read.
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    await target.query(realtimeOutboxSchemaSql);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO accounts_source_reader",
  );
  await marketSource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO accounts_market_reader",
  );
  // A pass upserts and updates the group's own tables, reads the offers and the
  // pages, streams and facts their patches come from, and records the patches.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${owned.join(",")} TO accounts_target_writer;
        GRANT SELECT ON marketplace_offer_pages,marketplace_offer_seller_declines,marketplace_listing_pages,marketplace_supply_items,marketplace_supply_holds,marketplace_seller_listing_availability_pages,
          marketplace_buyer_offer_policy_pages,marketplace_buyer_offer_policy_memberships,marketplace_managed_offer_audit,event_store_events,event_store_streams TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO accounts_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO accounts_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO accounts_lease_writer",
  );
  return { source, marketSource, native, control, inc, otherControl, passwords };
}

type Sources = { identity: PgTransactionalPool; marketplace: PgTransactionalPool };
// The worker builds the group's two subscriptions from Marketplace's manifest; the runner
// reads each source from a separate schema here so the native side can hold
// read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["identity", "marketplace"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("marketplace", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: marketplaceModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  // Identity's order comes first.
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the account page lease");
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
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function rows(db: PgQueryable) {
  const pages: string[] = [];
  for (const [table, id] of [
    ["marketplace_account_pages", "account_id"],
    ["marketplace_account_reviews", "review_id"],
  ] as const)
    pages.push(
      ...(
        await db.query(`SELECT p.${id} || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY p.${id}`)
      ).rows.map((row) => String(row.page)),
    );
  return pages;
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-account-page-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [identity, target, control, marketplace] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ identity, marketplace, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("account page runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 72) throw new Error("invalid runner receipt");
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

const product = "cat_1::d1:o1";
/**
 * The offers other groups own, whose patches a status change records: one
 * buyer's submitted, paused, withdrawn and accepted offers with two sellers
 * who can fill them, a buyer with more than one page of offers, and a buyer
 * whose stored options hold a null.
 */
async function seedOffers(db: PgQueryable) {
  const at = "timestamptz '2026-11-01 00:00:00+00'";
  await db.query(`INSERT INTO marketplace_seller_listing_availability_pages (account_id,status,offers_status)
    VALUES ('acc_away','available','unavailable'),('acc_buyer','available','available')`);
  await db.query(
    `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
    VALUES ('inv_a','acc_seller_a','cat_1',$1,'loc_fixture',10),('inv_b','acc_seller_b','cat_1',$1,'loc_fixture',3)`,
    [product],
  );
  await db.query(
    `INSERT INTO marketplace_listing_pages (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,
      listing_stream_version,marketplace_sales_fee_unit_amount,seller_net_unit_amount,fee_quote_fingerprint,quantity_cap,status,updated_at)
    VALUES ('lst_a','acc_seller_a','inv_a','cat_1',$1,10.00,'USD',2,0,10.00,'fixture',10,'active',${at})`,
    [product],
  );
  const offers = `INSERT INTO marketplace_offer_pages (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,selected_options,
      shipping_destination_snapshot,price_amount,price_currency_code,last_stream_version,quantity_requested,status,created_at,updated_at)`;
  const options = `'[{"dimensionId":"d1","optionId":"o1"}]'::jsonb,'{"line1":"1 Hidden St"}'::jsonb`;
  await db.query(
    `${offers} SELECT v.offer,v.buyer,'cat_1',v.product,'Item',${options},4.00,'USD',1,1,v.status,${at},${at} FROM (VALUES
      ('ofr_a','acc_buyer',$1,'submitted'),('ofr_alone','acc_buyer','cat_9::','submitted'),('ofr_paused','acc_buyer',$1,'paused'),
      ('ofr_withdrawn','acc_buyer',$1,'withdrawn'),('ofr_accepted','acc_buyer',$1,'accepted'),('ofr_away','acc_away',$1,'submitted'),
      ('ofr_other','acc_other',$1,'submitted')) AS v(offer,buyer,product,status)`,
    [product],
  );
  await db.query(
    `${offers} SELECT 'ofr_many_' || lpad(n::text,3,'0'),'acc_many','cat_9','cat_9::','Item',${options},4.00,'USD',1,1,'submitted',${at},${at}
      FROM generate_series(1,101) AS n`,
  );
  await db.query(
    `${offers} VALUES ('ofr_null','acc_null','cat_1',$1,'Item','[null]'::jsonb,'{}'::jsonb,4.00,'USD',1,1,'submitted',${at},${at})`,
    [product],
  );
}

const config = configuration();
it.skipIf(!config)(
  "replays both stored subscriptions of the Marketplace account page group natively with the incumbent's rows, offer patches, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing account page fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, marketSource, native, control, inc, otherControl } = fixture;
      const sources = { identity: source, marketplace: marketSource };
      const identityStore = createPostgresEventStore({ pool: source });
      const marketStore = createPostgresEventStore({ pool: marketSource });
      const context = {
        tenantId: "tnt_accounts_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function identity(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await identityStore.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      async function market(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await marketStore.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const account = (id: string) => "identity.account-" + id;
      const review = (id: string) => "marketplace.review-" + id;
      const order = (id: string) => "marketplace.review-order-" + id;
      const submitted = (id: string, extra: JsonObject = {}): JsonObject => ({
        reviewId: id,
        orderId: "ord_" + id,
        subjectAccountId: "acc_s",
        authorRole: "buyer",
        rating: 5,
        submittedAt: "2026-12-02T00:00:00Z",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "accounts-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const db of [native, inc]) await seedOffers(db);
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "accounts-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        const patches = await outbox(native);
        expect(patches).toEqual(await outbox(inc));
        for (const row of patches) expect(row.payload_bytes).toBe(row.stored_bytes);
        expect(await heads(native)).toEqual(await heads(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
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
        await leased(otherControl, "accounts-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const page = async (id: string) => {
        const row = (await rows(native)).find((p) => p.startsWith(id + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(id.length + 1)) as Record<string, unknown>);
      };
      const patchKeys = async (position: number) =>
        (await outbox(native)).filter((p) => p.position === String(position)).map((p) => String(p.patch_key));
      // The one change the native pass recorded for a patch key at a position.
      const change = async (position: number, patchKey: string) => {
        const row = (await outbox(native)).find((p) => p.position === String(position) && p.patch_key === patchKey);
        return (row?.payload as { changes: { op: string; value?: Record<string, unknown> }[] } | undefined)?.changes[0];
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Accounts created and renamed, a badge before its account exists and
        // the creation that follows, badges repeated, sorted and removed, and
        // an account known only by its rename.
        await identity(account("acc_s"), "identity.account.created", { accountId: "acc_s", displayName: "Caf\u00e9" });
        await identity(account("acc_buyer"), "identity.account.created", {
          accountId: "acc_buyer",
          displayName: "Buyer",
        });
        await identity(account("acc_s"), "identity.account.profile-updated", { displayName: "Seller Two" });
        await identity(account("acc_x"), "identity.account.badge-assigned", { badgeKey: "trusted-seller" });
        await identity(account("acc_x"), "identity.account.created", { accountId: "acc_x", displayName: "Late" });
        for (const badgeKey of ["trusted-seller", "founding-account", "trusted-seller"])
          await identity(account("acc_s"), "identity.account.badge-assigned", { badgeKey });
        await identity(account("acc_x"), "identity.account.badge-removed", { badgeKey: "trusted-seller" });
        await identity(account("acc_gone"), "identity.account.badge-removed", { badgeKey: "none" });
        await identity(account("acc_renamed"), "identity.account.profile-updated", { displayName: "Only renamed" });
        // Each status, and the patches of the buyer's submitted offers: Matches
        // go when the buyer is suspended and return with them. A buyer with
        // Offers away, one with two pages of offers, one with none, and one
        // known only by a status.
        const suspended = await identity(account("acc_buyer"), "identity.account.suspended", {});
        const reactivated = await identity(account("acc_buyer"), "identity.account.reactivated", {});
        const away = await identity(account("acc_away"), "identity.account.reactivated", {});
        const many = await identity(account("acc_many"), "identity.account.closed", {});
        const none = await identity(account("acc_s"), "identity.account.closed", {});
        await identity(account("acc_s"), "identity.account.reactivated", {});
        // A creation behind the page's status version writes nothing.
        await identity(account("acc_other_stream"), "identity.account.created", {
          accountId: "acc_s",
          displayName: "stale",
        });
        // Reviews submitted with each scoring shape, revealed, updated,
        // rescored, held and released, withdrawn, as seller and as buyer; an
        // update of an unknown review, a second reveal, and a subject with no
        // page yet.
        await market(review("r1"), "marketplace.review.submitted", submitted("r1"));
        await market(
          review("r2"),
          "marketplace.review.submitted",
          submitted("r2", {
            rating: 3,
            scoringPolicyVersion: policy,
            scoringDisposition: "context-only",
            scoringReasonCode: "subject-responsible",
            scoringSourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 2, status: "open", extra: 1 }],
            scoringOperationalSignal: "responsibility-missing",
          }),
        );
        await market(
          review("r3"),
          "marketplace.review.submitted",
          submitted("r3", { subjectAccountId: "acc_buyer", authorRole: "seller", rating: 1, resolutionContext: {} }),
        );
        await market(review("r4"), "marketplace.review.submitted", submitted("r4", { subjectAccountId: "acc_new" }));
        // One order's two reviews: each side about the other.
        await market(review("r7"), "marketplace.review.submitted", submitted("r7", { rating: "2" }));
        await market(
          review("r8"),
          "marketplace.review.submitted",
          submitted("r8", { orderId: "ord_r7", subjectAccountId: "acc_buyer", authorRole: "seller", rating: 4 }),
        );
        for (const id of ["r1", "r2", "r3", "r4", "r7", "r8", "r1"])
          await market(review(id), "marketplace.review.revealed", {
            reviewId: id,
            revealedAt: "2026-12-04T00:00:00Z",
          });
        await market(review("r1"), "marketplace.review.updated", {
          reviewId: "r1",
          rating: 4,
          updatedAt: "2026-12-05T00:00:00Z",
        });
        const scored = (orderId: string, extra: JsonObject = {}): JsonObject => ({
          orderId,
          projectedAt: "2026-12-06T00:00:00Z",
          factSchemaVersion: 1,
          policyVersion: policy,
          sourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 3, status: "resolved" }],
          buyerToSeller: { scoringDisposition: "included", reasonCode: "normal-completion" },
          sellerToBuyer: { scoringDisposition: "context-only", reasonCode: "reviewer-responsible" },
          ...extra,
        });
        for (const id of ["ord_r2", "ord_r7"])
          await market(order(id), "marketplace.review-scoring.disposition-projected.v1", scored(id));
        await market(
          order("ord_r4"),
          "marketplace.review-scoring.disposition-projected.v1",
          scored("ord_r4", { policyVersion: "later", projectedAt: "2026-12-01T00:00:00Z" }),
        );
        for (const [type, orderId, heldDirections] of [
          ["placed", "ord_r1", ["buyer-to-seller"]],
          ["placed", "ord_r7", ["seller-to-buyer", 'quote"d', "back\\slash"]],
          ["extended", "ord_r7", ["seller-to-buyer", "buyer-to-seller"]],
          ["reduced", "ord_r7", ["buyer-to-seller"]],
          ["released", "ord_r1", []],
          ["terminal-recorded", "ord_r2", []],
        ] as const)
          await market(order(orderId), "marketplace.review-hold." + type, {
            orderId,
            heldDirections: [...heldDirections],
            lifecycleAt: "2026-12-07T00:00:00Z",
          });
        await market(review("r3"), "marketplace.review.withdrawn", {
          reviewId: "r3",
          withdrawnAt: "2026-12-09T00:00:00Z",
        });
        await market(review("r_none"), "marketplace.review.updated", {
          reviewId: "r_none",
          rating: 2,
          updatedAt: "2026-12-09T00:00:00Z",
        });
        // A fact outside the subscription's prefix is passed over.
        await market("marketplace.listing-r1", "marketplace.review.updated", {
          reviewId: "r1",
          rating: 1,
          updatedAt: "2026-12-09T00:00:00Z",
        });
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("acc_s")).toMatchObject({
          display_name: "Seller Two",
          status: "active",
          badges: ["founding-account", "trusted-seller"],
          average_rating_as_seller: 3.5,
          review_count_as_seller: 2,
          rating_count_as_seller: 2,
          rating_3_count_as_seller: 1,
          rating_4_count_as_seller: 1,
        });
        expect(await page("acc_buyer")).toMatchObject({ review_count_as_buyer: 1, rating_count_as_buyer: 0 });
        expect(await page("acc_x")).toMatchObject({ display_name: "Late", status: "active", badges: [] });
        expect(await page("acc_new")).toMatchObject({ display_name: "acc_new", review_count_as_seller: 1 });
        expect(await page("acc_many")).toMatchObject({ display_name: "acc_many", status: "closed" });
        expect(await page("r7")).toMatchObject({ held: true, scoring_disposition: "included" });
        expect(await page("r8")).toMatchObject({ held: false, scoring_disposition: "context-only" });
        const matches = ["offer-match:ofr_a:acc_seller_a", "offer-match:ofr_a:acc_seller_b"];
        expect(await patchKeys(suspended)).toEqual([...matches, "offer:ofr_a", "offer:ofr_alone"]);
        for (const key of matches) {
          expect(await change(suspended, key)).toMatchObject({ op: "remove" });
          expect(await change(reactivated, key)).toMatchObject({ op: "upsert" });
        }
        expect(await change(away, "offer:ofr_away")).toMatchObject({ op: "upsert", value: { offers_away: true } });
        expect(await patchKeys(many)).toEqual(
          Array.from({ length: 101 }, (_, i) => "offer:ofr_many_" + String(i + 1).padStart(3, "0")),
        );
        expect(await patchKeys(none)).toEqual([]);
        // No subscriber sees where the buyer lives.
        expect(JSON.stringify(await outbox(native))).not.toContain("Hidden");
        note("a-patches", String((await outbox(native)).length));
        console.info("a: accounts, badges, statuses, offer patches and reviews in both subscriptions");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await identity(account("acc_buyer"), "identity.account.suspended", {});
        await market(review("r5"), "marketplace.review.submitted", submitted("r5", { rating: 2 }));
        note("b-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["accounts-incumbent", "accounts-incumbent"]);
        await identity(account("acc_buyer"), "identity.account.reactivated", {});
        await market(review("r5"), "marketplace.review.revealed", {
          reviewId: "r5",
          revealedAt: "2026-12-10T00:00:00Z",
        });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["accounts-native", "accounts-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay both subscriptions over the rows it kept, then
        // settle revision 2, as the incumbent's own sync does. The replayed
        // statuses are behind each page, so no offer is patched again.
        const patched = await outbox(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await outbox(native)).toEqual(patched);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "accounts-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // An array bound into a badge and an object bound into a key: the
        // incumbent writes or compares their node-postgres text; the native
        // group stalls without writing until a handback applies them.
        await identity(account("acc_x"), "identity.account.badge-assigned", { badgeKey: ["trusted-seller"] });
        note("c-identity", await probe());
        note("c-identity-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        await market(review("r1"), "marketplace.review.updated", {
          reviewId: { b: 1, ab: 2 },
          rating: 1,
          updatedAt: "2026-12-11T00:00:00Z",
        });
        note("c-market", await probe());
        note("c-market-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        note("c-resume", await probe());
        await ts();
        await parity();
        console.info("c: unported binds stall the native group; the incumbent applies them on handback");

        // Throws in the incumbent and PostgreSQL rejections quarantine the same
        // streams on both sides. Marketplace's come first, while no Identity
        // stream is blocked: a blocked one holds the later member back.
        await market(review("r6"), "marketplace.review.submitted", submitted("r6", { rating: "many" }));
        await market(order("ord_bad"), "marketplace.review-scoring.disposition-projected.v1", { orderId: 5 });
        await market(order("ord_r2"), "marketplace.review-hold.placed", {
          orderId: "ord_r2",
          heldDirections: "buyer-to-seller",
          lifecycleAt: "2026-12-12T00:00:00Z",
        });
        await market(review("r2"), "marketplace.review.withdrawn", {
          reviewId: "r2",
          withdrawnAt: "2026-12-12T00:00:00Z",
        });
        const blockedStreams = async () =>
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [
              String(b.projection_key).split(":")[1],
              b.stream_id,
              b.deferred_event_count,
            ]),
          );
        note("d-market", await probe());
        await ts();
        await parity();
        note("d-market-blocked", await blockedStreams());
        const marketPosition = async (db: PgQueryable) =>
          Number((await checkpoints(db)).find((c) => c.checkpoint_key === keys[1])!.pos);
        const held = await marketPosition(native);

        // Identity's failures defer a stream's later facts. A status whose
        // offer patch throws rolls its page back with it.
        await identity(account("acc_p"), "identity.account.created", { accountId: "acc_p" });
        await identity(account("acc_p"), "identity.account.profile-updated", { displayName: "Later" });
        await identity("identity.user-u1", "identity.account.closed", {});
        const nulled = await identity(account("acc_null"), "identity.account.suspended", {});
        await identity(account("acc_x"), "identity.account.profile-updated", { displayName: "Still moving" });
        await market(review("r5"), "marketplace.review.withdrawn", {
          reviewId: "r5",
          withdrawnAt: "2026-12-13T00:00:00Z",
        });
        note("d", await probe());
        await ts();
        await parity();
        expect(await page("acc_null")).toBeUndefined();
        expect(await patchKeys(nulled)).toEqual([]);
        note("d-blocked", await blockedStreams());
        // Marketplace stays at its earlier checkpoint while Identity is blocked.
        expect(held).toBeGreaterThan(0);
        expect(await marketPosition(native)).toBe(held);
        expect(await marketPosition(inc)).toBe(held);
        console.info(
          "d: throws and rejections quarantine the same streams; a blocked Identity stream holds Marketplace",
        );

        // An operator's retry of a blocked stream on each side re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        note("e-retry", await probe({ retry: account("acc_null"), checkpoint: keys[0] }));
        note("e-retry-market", await probe({ retry: review("r6"), checkpoint: keys[1] }));
        note("e-retry-none", await probe({ retry: account("acc_s"), checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: account("acc_p"), checkpoint: "other:identity:v1" }));
        for (const [stream, key] of [
          [account("acc_null"), keys[0]],
          [review("r6"), keys[1]],
        ] as const)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "accounts-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        // Once the offer's options are readable, each side's retry writes the
        // status and its patches.
        for (const db of [native, inc])
          await db.query("UPDATE marketplace_offer_pages SET selected_options='[]'::jsonb WHERE offer_id='ofr_null'");
        note("e-resolved", await probe({ retry: account("acc_null"), checkpoint: keys[0] }));
        note(
          "e-resolved-incumbent",
          (
            await leased(otherControl, "accounts-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === keys[0])!
                .retryBlockedStream(account("acc_null"), ctx),
            )
          ).state,
        );
        await parity();
        expect(await page("acc_null")).toMatchObject({ status: "suspended" });
        expect(await patchKeys(nulled)).toContain("offer:ofr_null");
        console.info("e: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Identity then Marketplace.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  "a=applied 18:18:0 1026:25:0",
  "a-patches=112",
  "b-incumbent=2",
  "b-native=applied 20:1:0 1028:1:0",
  "f-steps=reset,completed 20:20:0 1028:27:0",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 20:0:0 1028:0:0",
  "g-steps=reset,completed 20:20:0 1028:27:0",
  "g-after=applied 20:0:0 1028:0:0",
  "c-identity=page refused",
  "c-identity-incumbent=1",
  "c-market=page refused",
  "c-market-incumbent=1",
  "c-resume=applied 21:0:0 1029:0:0",
  "d-market=applied 21:0:0 1033:4:3",
  'd-market-blocked=[["marketplace","marketplace.review-order-ord_bad",0],["marketplace","marketplace.review-order-ord_r2",0],["marketplace","marketplace.review-r6",0]]',
  "d=applied 26:5:3",
  'd-blocked=[["identity","identity.account-acc_null",0],["identity","identity.account-acc_p",1],["identity","identity.user-u1",0],["marketplace","marketplace.review-order-ord_bad",0],["marketplace","marketplace.review-order-ord_r2",0],["marketplace","marketplace.review-r6",0]]',
  "e-retry=still blocked",
  "e-retry-market=still blocked",
  "e-retry-none=already resolved",
  "e-retry-foreign=retry refused",
  "e-retry-incumbent=still-blocked",
  "e-retry-incumbent=still-blocked",
  "e-resolved=resolved",
  "e-resolved-incumbent=resolved",
  "h-steps=reset,recovery database error",
  "h-incumbent=Projection group 'marketplace.marketplace-identity-account-projection' cannot complete rebuild with blocked streams.",
];
