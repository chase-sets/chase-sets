import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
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
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as ordering } from "../../../index";
import { createOrderingServices } from "../../../support/runtime-support/services";
import { createOrderingInterruptedOrderRunners } from "../../../support/runtime-support/worker-jobs";
import type { InterruptedOrderReleaseResult } from "./interrupted-order-release";
import { shipFromAddress, shippingAddress, taxSnapshot } from "./runtime-test-harness";

const name = "ordering_interrupted_order_runner_parity";
const job = "ordering.interrupted-order-release";
const roles = ["interrupted_order_target_writer", "interrupted_order_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "interrupted_order_native",
  "interrupted_order_control",
  "interrupted_order_incumbent",
  "incumbent_control",
] as const;
const buyer = "acc_buyer" as AccountId;
/** Whoever wrote the facts before the job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: buyer },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.INTERRUPTED_ORDER_RUNNER_URL;
  const marker = process.env.INTERRUPTED_ORDER_RUNNER_MARKER;
  const binary = process.env.INTERRUPTED_ORDER_RUNNER_BINARY;
  const major = process.env.INTERRUPTED_ORDER_RUNNER_PG_MAJOR ?? "16";
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  const parsed =
    url &&
    /^postgresql:\/\/ordering_interrupted_order_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_interrupted_order_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid interrupted order runner fixture");
  return { url: parsed, marker, binary, major: Number(major) };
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
    const { rows } = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [name, "interrupted-order-runner-parity:" + marker, roles, major],
    );
    expect(rows).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [native, control, incumbent, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, incumbent]) await bootstrapContextDatabase(ordering, target);
  for (const target of [control, otherControl]) await target.query(platformControlPlaneSchemaSql);
  const [target, lease] = roles;
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO ${target};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ${target};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${target};
        GRANT SELECT,UPDATE,DELETE ON ordering_order_source_claims,ordering_seller_open_order_claims TO ${target};
        GRANT SELECT,DELETE ON ordering_listing_purchase_limit_claims,ordering_listing_quantity_claims TO ${target};
        GRANT SELECT,UPDATE ON ordering_listing_purchase_limit_usage TO ${target};
        GRANT SELECT,INSERT,UPDATE ON ordering_seller_order_capacity_inputs TO ${target}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${lease}`);
  return { native, control, incumbent, otherControl, passwords };
}

/** What a pass said, in one form for both runtimes. */
type Told = Omit<InterruptedOrderReleaseResult, "kept">;
type Pass = Told | "not due";

/** Passes of one worker's own scheduled runner. Several of them keep their place, as the native ones do. */
async function incumbentPasses(db: PgTransactionalPool, control: PgTransactionalPool, passes = 1) {
  const log: InterruptedOrderReleaseResult[] = [];
  const runners = createOrderingInterruptedOrderRunners({
    services: { ordering: createOrderingServices(db, { inventoryCleanupAuthority: { kind: "not-mounted" } }) },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: (_: string, { result }: { result: InterruptedOrderReleaseResult }) => void log.push(result) },
  } as never);
  expect(runners.map((runner) => runner.name)).toEqual([job]);
  const told: Pass[] = [];
  for (let pass = 0; pass < passes; pass += 1) {
    if (pass > 0) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
    const ran = await runners[0]!.runOnce({} as never).then(
      () => true,
      () => false,
    );
    const result = log.pop();
    if (!result) told.push("not due");
    else {
      expect(ran).toBe(result.failed === 0);
      const { checked, released, failed } = result;
      told.push({ checked, released, failed });
    }
  }
  return told;
}

/** The native job names each claim that failed, where the incumbent counts them. */
function inOneForm(said: string): Pass | string {
  const [, checked, , released, failed] = /^ran (\d+) (\d+) (\d+)((?: [\w.-]{1,128}=[a-z-]+)*)$/u.exec(said) ?? [];
  if (checked === undefined) return said;
  return { checked: Number(checked), released: Number(released), failed: failed!.split("=").length - 1 };
}

/** Every row the job may change, without what a runtime makes by itself. */
async function rows(db: PgQueryable) {
  const read = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
  return {
    sources: await read(
      "SELECT source_type,source_reference_id,buyer_account_id,order_ids,status FROM ordering_order_source_claims ORDER BY 1,2",
    ),
    places: await read(
      "SELECT order_id,seller_account_id,status,released_at IS NULL AS held FROM ordering_seller_open_order_claims ORDER BY 1",
    ),
    // Each database has times of its own.
    limits: await read(
      `SELECT to_jsonb(row)-'claimed_at'-'released_at' AS row,released_at IS NULL AS held
        FROM ordering_listing_purchase_limit_claims row ORDER BY claim_id`,
    ),
    usage: await read(
      "SELECT buyer_account_id,listing_id,marketplace_day::text,day_quantity,customer_account_quantity FROM ordering_listing_purchase_limit_usage ORDER BY 1,2",
    ),
    units: await read("SELECT claim_id,listing_id,units FROM ordering_listing_quantity_claims ORDER BY 1,2"),
    caps: await read(
      "SELECT seller_account_id,max_open_orders FROM ordering_seller_order_capacity_inputs ORDER BY seller_account_id",
    ),
    events: await read(
      `SELECT stream_id,stream_version,event_type,payload,tenant_id,performed_by_user_id,for_account_id
        FROM event_store_events ORDER BY stream_id,stream_version`,
    ),
  };
}

const schedules = async (db: PgQueryable) =>
  (
    await db.query(
      "SELECT runner_name,interval_ms,last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners",
    )
  ).rows;

const caPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");
type Start = (input?: Readonly<{ interval?: number; passes?: number; owner?: string }>) => Promise<string[]>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "interrupted-order-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
        const url = new URL(config.url);
        url.username = role;
        url.password = passwords[i]!;
        url.hostname = "localhost";
        url.port = String(proxy.port);
        url.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: caPath(dir),
        }).toString();
        return url.href;
      });
      const start: Start = async ({ interval = 60_000, passes = 1, owner = "worker-a" } = {}) => {
        const probe = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        let said = "";
        probe.stdout.setEncoding("utf8");
        probe.stdout.on("data", (chunk: string) => {
          said += chunk;
          if (said.length > 8192) probe.kill();
        });
        const ended = new Promise<boolean>((resolve) => {
          probe.once("error", () => resolve(false));
          probe.once("close", (code) => resolve(code === 0));
        });
        probe.stdin.on("error", () => probe.kill());
        probe.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval, owner, passes }));
        if (!(await ended)) return ["no receipt"];
        return JSON.parse(said) as string[];
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, caPath(dir));
      expect(await start()).toEqual(["pass refused"]);
      await copyFile(cert.caA, caPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tables = [
  "ordering_order_source_claims",
  "ordering_seller_open_order_claims",
  "ordering_listing_purchase_limit_claims",
  "ordering_listing_purchase_limit_usage",
  "ordering_listing_quantity_claims",
  "ordering_seller_order_capacity_inputs",
] as const;

type Stopped = Readonly<{
  status?: "pending" | "compensating" | "created";
  minutes?: number;
  kind?: string;
  sellers?: readonly string[];
  orders?: readonly unknown[];
  from?: string;
}>;

/** What a confirm has claimed when its process stops: a place of each seller, a limit and units of each listing. */
async function stopped(
  db: PgQueryable,
  of: string,
  { status = "pending", minutes = 31, kind = "cart-checkout", sellers = ["a"], orders, from = buyer }: Stopped = {},
) {
  const own = sellers.map((seller) => ({
    order: `ord_${of}_${seller}`,
    seller: `acc_${seller}`,
    listing: `lst_${seller}`,
  }));
  await db.query(
    `INSERT INTO ordering_order_source_claims (source_type,source_reference_id,buyer_account_id,order_ids,status,updated_at)
      VALUES ($1,$2,$3,$4::jsonb,$5,clock_timestamp()-$6::int*interval '1 minute')`,
    [kind, "chk_" + of, from, JSON.stringify(orders ?? own.map(({ order }) => order)), status, minutes],
  );
  const is = status === "compensating" ? "released" : "claimed";
  for (const { order, seller, listing } of own) {
    await db.query(
      `INSERT INTO ordering_seller_open_order_claims (order_id,seller_account_id,status,claimed_at,released_at)
        VALUES ($1,$2,$3,'2026-12-01T00:00:00Z',CASE WHEN $3='released' THEN '2026-12-01T00:10:00Z'::timestamptz END)`,
      [order, seller, is],
    );
    if (status === "compensating") continue;
    await db.query(
      `INSERT INTO ordering_listing_purchase_limit_claims
        (claim_id,source_type,source_reference_id,buyer_account_id,listing_id,quantity,status,claimed_at)
        VALUES ($1,$2,$3,$4,$5,2,'claimed',now())`,
      [`opl_${of}_${listing}`, kind, "chk_" + of, from, listing],
    );
    await db.query(
      `INSERT INTO ordering_listing_purchase_limit_usage (buyer_account_id,listing_id,marketplace_day,day_quantity,customer_account_quantity)
        VALUES ($1,$2,current_date,2,2) ON CONFLICT (buyer_account_id,listing_id) DO UPDATE
        SET day_quantity=ordering_listing_purchase_limit_usage.day_quantity+2,
          customer_account_quantity=ordering_listing_purchase_limit_usage.customer_account_quantity+2`,
      [from, listing],
    );
    await db.query(
      `INSERT INTO ordering_listing_quantity_claims (attempt_id,claim_id,listing_id,source_id,seller_account_id,units,expires_at)
        VALUES ($1,$2,$3,$4,$5,2,now()+interval '10 minutes')`,
      [`att_${of}`, order, listing, "chk_" + of, seller],
    );
  }
}

const config = configuration();
it.skipIf(!config)(
  "gives back natively what stopped confirms had claimed, with the incumbent's rows and facts",
  async () => {
    if (!config) throw new Error("missing interrupted order fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, incumbent, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const sides = [native, incumbent];
      const onBoth = async (work: (db: PgTransactionalPool) => Promise<unknown>) => {
        for (const db of sides) await work(db);
      };
      const comeDue = async () => {
        for (const db of [control, otherControl])
          await db.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      const forget = () => onBoth((db) => db.query("TRUNCATE " + tables.join(",")));
      const caps = (seller: string, most: number | null) =>
        onBoth((db) =>
          db.query(
            "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id,max_open_orders) VALUES ($1,$2)",
            ["acc_" + seller, most],
          ),
        );
      /** Ordering has said that the seller has as many open orders as they want. */
      const isFull = (seller: string) =>
        onBoth(async (db) => {
          const store = createPostgresEventStore({ pool: db });
          const streamId = "ordering.seller-capacity-acc_" + seller;
          const history = await store.readStream({ streamId });
          await store.appendToStream({
            streamId,
            expectedVersion: history.length === 0 ? "no_stream" : history.length,
            context,
            events: [
              { eventType: "ordering.seller-capacity.reached", payload: { accountId: "acc_" + seller } },
            ] as never,
          });
        });
      /** The order was made after all. */
      const made = (order: string, checkout: string) =>
        onBoth((db) =>
          createOrderingServices(db, {
            inventoryCleanupAuthority: { kind: "not-mounted" },
          }).orders.commandHandler({
            streamId: "ordering.order-" + order,
            context,
            command: {
              type: "CreateOrder",
              orderId: order,
              sourceType: "cart-checkout",
              sourceReferenceId: checkout,
              buyerAccountId: buyer,
              sellerAccountId: "acc_a",
              shippingOption: "standard",
              itemSubtotalAmount: "20.00",
              shippingBaseAmount: "5.00",
              shippingDiscountAmount: "0.00",
              shippingChargeAmount: "5.00",
              shippingPlanSnapshot: {},
              salesTaxAmount: "0.00",
              taxSnapshot,
              totalAmount: "25.00",
              shippingDestinationSnapshot: shippingAddress,
              shippingOriginSnapshot: shipFromAddress,
              commercialTermsSnapshot: {
                marketplaceSalesFeeAmount: "1.00",
                sellerNetAmount: "19.00",
                termsScheduleId: "cts_default",
                termsAgreementId: null,
                termsResolvedAt: "2026-06-12T10:30:00.000Z",
              },
              lines: [
                {
                  lineId: "oli_1",
                  listingId: "lst_a",
                  inventoryItemId: "inv_1",
                  catalogItemId: "cat_1",
                  productId: "cat_1::",
                  itemTitle: "Charizard",
                  itemSubtitle: null,
                  selectedOptions: [],
                  productSummary: null,
                  gradedCard: null,
                  unitPriceAmount: "20.00",
                  quantity: 1,
                  lineTotalAmount: "20.00",
                  marketplaceSalesFeeUnitAmount: "1.00",
                  marketplaceSalesFeeTotalAmount: "1.00",
                  sellerNetUnitAmount: "19.00",
                  sellerNetTotalAmount: "19.00",
                },
              ],
              reservationRequests: [
                {
                  reservationRequestId: "rsv_" + order,
                  inventoryItemId: "inv_1",
                  sellerAccountId: "acc_a",
                  quantity: 1,
                },
              ],
            } as never,
          }),
        );

      await withProbe(config, passwords, async (start) => {
        /** One pass of each, which say the same and leave the same. What the native one named is told back. */
        const same = async (what: string, expected: Pass) => {
          await comeDue();
          const [said] = await start();
          expect(inOneForm(said!), what).toEqual(expected);
          expect(await incumbentPasses(incumbent, otherControl), what).toEqual([expected]);
          const left = await rows(native);
          expect(left, what).toEqual(await rows(incumbent));
          expect(await schedules(control), what).toEqual(await schedules(otherControl));
          return { said: said!, left };
        };
        const none = { checked: 0, released: 0, failed: 0 };
        await same("nothing stopped", none);
        expect(await start(), "a second pass within the minute").toEqual(["not due"]);

        // Two sellers, one of whom is full by this claim alone, and a buy-now of somebody else.
        await caps("a", 1);
        await caps("b", null);
        await isFull("a");
        await onBoth(async (db) => {
          await stopped(db, "two", { sellers: ["a", "b"] });
          await stopped(db, "young", { minutes: 29, sellers: ["c"] });
          await stopped(db, "done", { status: "created", sellers: ["d"] });
        });
        const before = await rows(native);
        const first = await same("two sellers", { checked: 1, released: 1, failed: 0 });
        expect(first.said).toBe("ran 1 1 1");
        expect(first.left.sources.map((row) => row.source_reference_id)).toEqual(["chk_done", "chk_young"]);
        expect(first.left.places).toHaveLength(before.places.length - 2);
        expect(first.left.units).toHaveLength(before.units.length - 2);
        expect(first.left.limits).toHaveLength(before.limits.length - 2);
        expect(first.left.usage.map((row) => row.day_quantity)).toEqual([0, 0, 2, 2]);
        expect(first.left.events.at(-1)).toMatchObject({
          stream_id: "ordering.seller-capacity-acc_a",
          event_type: "ordering.seller-capacity.cleared",
          tenant_id: "tnt_identity",
          performed_by_user_id: "usr_identity_system",
          for_account_id: "acc_identity_system",
        });

        // One that was given back before its sellers were told, and one whose seller stays full.
        await forget();
        await caps("a", 1);
        await isFull("a");
        await onBoth(async (db) => {
          await stopped(db, "half", { status: "compensating" });
          await stopped(db, "other", { sellers: ["a"], minutes: 5 });
          await stopped(db, "bought", { kind: "buy-now", sellers: ["e"], from: "acc_other" });
        });
        const half = await same("one half given back", { checked: 2, released: 2, failed: 0 });
        expect(half.left.events.at(-1)?.event_type).toBe("ordering.seller-capacity.reached");

        // Its orders are there, or one of them is: nothing of it is given back.
        await forget();
        await made("ord_made_a", "chk_made");
        await onBoth(async (db) => {
          await stopped(db, "made");
          await stopped(db, "partly", { sellers: ["f"], orders: ["ord_made_a", "ord_partly_f"] });
        });
        const kept = await same("orders that were made", { checked: 2, released: 0, failed: 0 });
        expect(kept.said).toBe("ran 2 0 0");
        expect(kept.left.places.every((row) => row.status === "claimed")).toBe(true);

        // A claim that names no order cannot be read, and the one after it has its turn.
        await forget();
        await onBoth(async (db) => {
          await stopped(db, "blank", { orders: [] });
          await stopped(db, "fine", { sellers: ["g"] });
        });
        const unread = await same("one that names no order", { checked: 2, released: 1, failed: 1 });
        expect(unread.said).toBe("ran 2 1 1 chk_blank=claim-unreadable");
        expect((await schedules(control))[0]).toMatchObject({ completed: false });

        // Its confirm is writing behind the lock of its claim, and was only slow.
        await forget();
        await onBoth((db) => stopped(db, "slow"));
        const locks = await Promise.all(
          sides.map(async (db) => {
            const client = await db.connect();
            await client.query("BEGIN");
            await client.query("SELECT FROM ordering_order_source_claims FOR UPDATE");
            return client;
          }),
        );
        try {
          await same("one whose confirm still writes", { checked: 1, released: 0, failed: 0 });
        } finally {
          for (const client of locks) {
            await client.query("ROLLBACK");
            client.release();
          }
        }

        // The seller cannot be told: the claim stays half given back, and the next pass ends it.
        await forget();
        await caps("a", 1);
        await isFull("a");
        await onBoth(async (db) => {
          await stopped(db, "untold");
          await db.query(`CREATE FUNCTION refuses() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END';
            CREATE TRIGGER refuses BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION refuses()`);
        });
        const untold = await same("a seller who cannot be told", { checked: 1, released: 0, failed: 1 });
        expect(untold.said).toMatch(/^ran 1 0 0 chk_untold=[a-z-]+$/u);
        expect(untold.left.sources[0]).toMatchObject({ status: "compensating" });
        expect(untold.left.units).toEqual([]);
        await onBoth(async (db) => {
          await db.query("DROP TRIGGER refuses ON event_store_events; DROP FUNCTION refuses()");
          await db.query("UPDATE ordering_order_source_claims SET updated_at=clock_timestamp()-interval '1 hour'");
        });
        await same("the seller told later", { checked: 1, released: 1, failed: 0 });

        // A hundred whose orders were made do not keep the one after them from its turn.
        await forget();
        await onBoth(async (db) => {
          for (let n = 0; n < 100; n += 1) {
            const of = "kept" + String(n).padStart(3, "0");
            await stopped(db, of, { sellers: [], orders: ["ord_made_a"] });
          }
          await stopped(db, "last", { sellers: ["h"] });
        });
        await comeDue();
        const full = { checked: 100, released: 0, failed: 0 };
        const rest = { checked: 1, released: 1, failed: 0 };
        const long = await start({ interval: 1, passes: 2 });
        expect(long.map(inOneForm)).toEqual([full, rest]);
        expect(await incumbentPasses(incumbent, otherControl, 2)).toEqual([full, rest]);
        expect(await rows(native)).toEqual(await rows(incumbent));

        // Two workers and a claim: one of them has the lease.
        await forget();
        await onBoth((db) => stopped(db, "once"));
        await comeDue();
        const both = (await Promise.all([start(), start({ owner: "worker-b" })])).flat();
        expect(both.filter((said) => said === "ran 1 1 1")).toHaveLength(1);
        expect(both.filter((said) => said === "contended" || said === "not due")).toHaveLength(1);
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  240_000,
);
