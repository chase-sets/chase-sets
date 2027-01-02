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
  runInProjectionDbContext,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent, type StoredEvent } from "@chase-sets/event-core";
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
import { module as checkout } from "../../../index";

const name = "checkout_cart_runner_parity";
const identity = "checkout.cart-projection";
const key = identity + ":checkout:v1";
const leaseName = "projection-group:checkout." + identity;
const eventTypes = [
  "checkout.cart.checked-out",
  "checkout.cart.claimed-by-account",
  "checkout.cart.line-added",
  "checkout.cart.line-fulfillment-set",
  "checkout.cart.line-quantity-set",
  "checkout.cart.line-removed",
];
const roles = ["checkout_cart_source_reader", "checkout_cart_target_writer", "checkout_cart_lease_writer"] as const;
const schemas = [
  "checkout_cart_events",
  "checkout_cart_native",
  "checkout_cart_control",
  "checkout_cart_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHECKOUT_CART_RUNNER_URL,
    marker = process.env.CHECKOUT_CART_RUNNER_MARKER,
    binary = process.env.CHECKOUT_CART_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_CART_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/checkout_cart_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/checkout_cart_runner_parity$/u.test(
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
    throw new Error("invalid checkout cart runner fixture");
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
          [name, "checkout-cart-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO checkout_cart_source_reader",
  );
  // A pass writes line pages and claim aliases; the reset truncates both.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON checkout_cart_line_pages,checkout_cart_claims TO checkout_cart_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO checkout_cart_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO checkout_cart_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO checkout_cart_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO checkout_cart_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Checkout's own cart subscription from its handler set. The
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const sets = checkout.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).toBe(true);
  const runner = createSubscriptionRunner("checkout", target, source, {
    subscriptionName: "checkout." + identity,
    handlerKind: "projection",
    sourceContextName: "checkout",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: true,
    eventTypes: set.eventTypes ?? eventTypes,
    streamPrefixes: ["checkout."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("checkout", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...checkout, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the cart lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='checkout' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps, amounts and options as the server renders them.
async function cart(db: PgQueryable) {
  return {
    lines: (
      await db.query(
        `SELECT buyer_account_id,line_id,catalog_catalog_item_id,product_id,item_language_code,item_title,item_subtitle,item_image_url,
        item_image_srcset,item_image_loading_url,item_image_loading_alt,item_image_loading_srcset,selected_options::text AS selected_options,
        product_summary,quantity,fulfillment_mode,locked_listing_id,selected_listing_id,selected_listing_seller_account_id,
        selected_listing_seller_display_name,selected_listing_seller_slug,selected_listing_price_amount::text AS price_amount,
        selected_listing_price_currency_code,selected_listing_stream_version,selected_listing_snapshot_source,
        selected_listing_snapshot_captured_at::text AS captured_at,seller_preference_id,availability_state,
        created_at::text AS created_at,updated_at::text AS updated_at
        FROM checkout_cart_line_pages ORDER BY buyer_account_id,line_id`,
      )
    ).rows,
    claims: (await db.query("SELECT source_owner_key,account_id FROM checkout_cart_claims ORDER BY source_owner_key"))
      .rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "checkout-cart-runner-"));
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
        if (!(await done)) throw new Error("cart runner exited without receipt");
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
  "replays stored cart facts natively with the incumbent's line pages, claims, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing checkout cart fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_checkout_cart_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendFact(streamId: string, type: string, payload: JsonObject): Promise<StoredEvent> {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return fact!;
      }
      const appendTo = async (streamId: string, type: string, payload: JsonObject) => {
        await appendFact(streamId, type, payload);
        return head;
      };
      const stream = (owner: string) => "checkout.cart-" + owner;
      const line = (owner: string, lineId: unknown, extra: Record<string, unknown> = {}, streamId = stream(owner)) =>
        appendTo(streamId, "checkout.cart.line-added", {
          buyerAccountId: owner,
          lineId,
          catalogItemId: "cat_1",
          productId: "prd_1",
          itemTitle: "Pikachu",
          itemSubtitle: null,
          productSummary: null,
          quantity: 1,
          ...extra,
        } as JsonObject);
      const quantity = (owner: string, lineId: string, value: unknown, streamId = stream(owner)) =>
        appendTo(streamId, "checkout.cart.line-quantity-set", { lineId, quantity: value } as JsonObject);
      const fulfillment = (owner: string, lineId: string, extra: Record<string, unknown>) =>
        appendTo(stream(owner), "checkout.cart.line-fulfillment-set", {
          lineId,
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_1",
          sellerPreferenceId: null,
          selectedListingSnapshot: null,
          availabilityState: "available",
          ...extra,
        } as JsonObject);
      const claim = (owner: string, accountId: string, streamId = stream(owner)) =>
        appendTo(streamId, "checkout.cart.claimed-by-account", { sourceOwnerKey: owner, accountId });
      const snapshot = {
        listingId: "lst_1",
        sellerAccountId: "acc_seller",
        sellerDisplayName: "Seller",
        sellerSlug: "seller",
        priceAmount: "4.5",
        priceCurrencyCode: "USD",
        listingStreamVersion: 2,
        source: "buyer-selection",
      };
      const ts = (db = inc, c = otherControl, owner = "checkout-cart-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "checkout-cart-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await cart(native)).toEqual(await cart(inc));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A full line with options and a selected listing; a minimal line with
        // the defaults; quantity, fulfillment with a truthy non-object snapshot,
        // a string quantity and number title, a falsy snapshot, a removal, a
        // quantity for a missing line; a claim and its repeat; a checked-out
        // cart; a cart fact outside the prefix and another type.
        await line("anon_a", "line_1", {
          itemLanguageCode: "en",
          itemImageUrl: "https://img.example/1.png",
          selectedOptions: [{ name: "Finish", value: "Holo", weight: 1.0, ratio: 0.1 }],
          productSummary: "Holo rare",
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_1",
          selectedListingSnapshot: snapshot,
          sellerPreferenceId: "pref_1",
          availabilityState: "limited",
        });
        await line("anon_a", "line_2", { fulfillmentMode: "OPTIMIZE", selectedOptions: { a: 1 } });
        await quantity("anon_a", "line_1", 3);
        await fulfillment("anon_a", "line_2", { selectedListingSnapshot: "x", availabilityState: "unavailable" });
        await line("anon_a", "line_3", { quantity: "2", itemTitle: 42, selectedListingSnapshot: false });
        await appendTo(stream("anon_a"), "checkout.cart.line-removed", { lineId: "line_3" });
        await quantity("anon_a", "line_missing", 5);
        await claim("anon_a", "acc_a");
        await claim("anon_a", "acc_a");
        await line("acc_b", "line_1");
        await appendTo(stream("acc_b"), "checkout.cart.checked-out", { buyerAccountId: "acc_b" });
        await line("acc_z", "line_1", {}, "other.cart-acc_z");
        await appendTo(stream("anon_a"), "checkout.cart.created", { buyerAccountId: "anon_a" });
        note("a", await probe());
        await ts();
        await parity();
        const { lines, claims } = await cart(native);
        expect(lines.map((l) => [l.buyer_account_id, l.line_id, l.quantity, l.fulfillment_mode])).toEqual([
          ["anon_a", "line_1", 3, "locked-listing"],
          ["anon_a", "line_2", 1, "locked-listing"],
        ]);
        expect(lines[0]).toMatchObject({ price_amount: "4.50", availability_state: "limited" });
        expect(lines[1]).toMatchObject({ selected_options: "[]", selected_listing_id: null });
        expect(lines[1]!.captured_at).not.toBeNull();
        expect(claims).toEqual([{ source_owner_key: "anon_a", account_id: "acc_a" }]);
        console.info("a: lines, defaults, snapshots, removal, claims, checkout and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await quantity("anon_a", "line_2", 4);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "checkout-cart-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "checkout-cart-incumbent" });
        await quantity("anon_a", "line_2", 5);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "checkout-cart-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A run that stops between applying a fact and moving its checkpoint leaves
        // the fact in the ledger; the next run on each side then passes over it.
        const applied = await appendFact(stream("acc_i"), "checkout.cart.line-added", {
          buyerAccountId: "acc_i",
          lineId: "line_1",
          catalogItemId: "cat_1",
          productId: "prd_1",
          itemTitle: "Applied",
          itemSubtitle: null,
          productSummary: null,
          quantity: 1,
        });
        for (const db of [native, inc])
          await withPgTransaction(db, async (client) => {
            const event = toTransportEvent(applied);
            await runInProjectionDbContext(client, async () =>
              incumbent(db, source).runner.handlers![event.type]!(event, { db: client }),
            );
            await client.query(
              `INSERT INTO event_subscription_applications
                 (projection_key,event_id,stream_id,stream_version,global_position,event_type,status,started_at,updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,'applied',now(),now())`,
              [key, event.id, event.streamId, event.streamVersion, event.globalPosition, event.type],
            );
          });
        note("i-native", await probe());
        await ts();
        await parity();
        expect((await cart(native)).lines.map((l) => l.buyer_account_id)).toContain("acc_i");
        console.info("i: a fact the ledger holds as applied is passed over by both runners");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO checkout_cart_line_pages (buyer_account_id,line_id,catalog_catalog_item_id,product_id,item_title,quantity) VALUES ('anon_stray','line_1','cat_1','prd_1','Stray',1)",
          );
          await db.query("INSERT INTO checkout_cart_claims VALUES ('anon_stray','acc_stray')");
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "checkout-cart-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await cart(native)).lines.map((l) => l.buyer_account_id)).not.toContain("anon_stray");
        expect((await cart(native)).claims.map((c) => c.source_owner_key)).not.toContain("anon_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await cart(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await cart(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE checkout_cart_dependent (owner text REFERENCES checkout_cart_claims (source_owner_key))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await cart(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE checkout_cart_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The incumbent's throws: a line handler on a stream outside
        // `checkout.cart-`, a claim another account already holds, and a claim
        // with a padded account. PostgreSQL's rejections: a missing title, a
        // zero or fractional quantity, a fulfillment without availability and
        // an amount that is not a number. Each quarantines its stream and
        // defers later facts, while another stream keeps moving.
        await quantity("anon_d", "line_1", 2, "checkout.carts-anon_d");
        await claim("anon_e", "acc_e");
        await claim("anon_e", "acc_f");
        await quantity("anon_e", "line_1", 1);
        await claim("anon_g", "acc_ g");
        await line("anon_h", "line_1", { itemTitle: undefined });
        await line("anon_k", "line_1");
        await quantity("anon_k", "line_1", 0);
        await line("anon_m", "line_1");
        await quantity("anon_m", "line_1", 1.5);
        await line("anon_n", "line_1");
        await fulfillment("anon_n", "line_1", { availabilityState: null });
        await line("anon_p", "line_1", { selectedListingSnapshot: { ...snapshot, priceAmount: "abc" } });
        await quantity("anon_a", "line_1", 6);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        expect((await cart(native)).claims).not.toContainEqual({ source_owner_key: "anon_e", account_id: "acc_f" });
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("anon_e") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "checkout-cart-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("anon_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, owner, extra, stored] of [
          ["c", "anon_c2", { lineId: ["x"] }, { line_id: '{"x"}' }],
          ["o", "anon_o", { productSummary: { en: "x" } }, { product_summary: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await line(owner, "line_1", extra);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the line unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await cart(native)).lines.map((l) => l.buyer_account_id)).not.toContain(owner);
          note(label + "-incumbent", String((await ts(native, control, "checkout-cart-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await cart(native)).lines.find((l) => l.buyer_account_id === owner)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild. The
        // native replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "checkout-cart-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const without = (c: Awaited<ReturnType<typeof cart>>) => ({
          lines: c.lines.filter((r) => !["anon_c2", "anon_o"].includes(String(r.buyer_account_id))),
          claims: c.claims,
        });
        expect(await cart(native)).toEqual(without(await cart(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 13 11",
        "b-incumbent=1",
        "b-native=applied 15 1",
        "i-native=applied 16 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 16 0",
        "g-steps=reset,completed",
        "g-after=applied 16 0",
        "h-rebuild=recovery stalled",
        "d=applied 30 14",
        'd-blocked=[["checkout.cart-anon_e",1],["checkout.cart-anon_g",0],["checkout.cart-anon_h",0],["checkout.cart-anon_k",0],["checkout.cart-anon_m",0],["checkout.cart-anon_n",0],["checkout.cart-anon_p",0],["checkout.carts-anon_d",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        'd-retry-incumbent={"projectionKey":"checkout.cart-projection:checkout:v1","streamId":"checkout.cart-anon_e","state":"still-blocked","inspectedEvents":1,"appliedEvents":0,"errorMessage":"Cart claim alias is held by a different account."}',
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 31 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 32 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'checkout.checkout.cart-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
