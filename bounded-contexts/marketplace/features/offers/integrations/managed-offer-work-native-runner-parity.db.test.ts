import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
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
import type { EventId } from "@chase-sets/primitives/typed-ids";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import { createBuyerOfferPricing } from "@chase-sets/pricing/server";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceManagedOfferWorkRunners } from "../../../support/runtime-support/worker-jobs";
import { buildManagedOfferProjectionHandlers } from "../read-model/managed-projection";

const name = "marketplace_managed_offer_work_runner_parity";
const jobs = {
  work: { name: "marketplace.managed-offer-work", intervalMs: 1_000 },
  recovery: { name: "marketplace.managed-offer-recovery", intervalMs: 60_000 },
} as const;
type Job = keyof typeof jobs;
const channel = "platform_event_store_commits";
const roles = [
  "managed_offer_work_target_writer",
  "managed_offer_work_lease_writer",
  "managed_offer_work_pricing_reader",
] as const;
/** Each role's own schema, then the incumbent's two. Both runtimes read the same Pricing. */
const schemas = [
  "managed_offer_work_native",
  "managed_offer_work_control",
  "managed_offer_work_pricing",
  "managed_offer_work_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_MANAGED_OFFER_WORK_RUNNER_URL,
    marker = process.env.MARKETPLACE_MANAGED_OFFER_WORK_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_MANAGED_OFFER_WORK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_MANAGED_OFFER_WORK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_managed_offer_work_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_managed_offer_work_runner_parity$/u.test(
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
    throw new Error("invalid marketplace managed offer work runner fixture");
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
          [name, "marketplace-managed-offer-work-runner-parity:" + marker, roles, major],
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
  const [native, control, pricing, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  await bootstrapContextDatabase(pricingModule, pricing);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // Both jobs read the managed offers and append to work streams; the work locks
  // the policy it applied, and the recovery keeps its own cursor.
  await native.query(`GRANT SELECT ON marketplace_managed_offer_work,marketplace_offer_pages,marketplace_buyer_offer_policy_memberships,marketplace_buyer_offer_policy_pages TO managed_offer_work_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_managed_offer_recovery TO managed_offer_work_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO managed_offer_work_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO managed_offer_work_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO managed_offer_work_target_writer`);
  await pricing.query("GRANT SELECT ON pricing_market_price_estimates TO managed_offer_work_pricing_reader");
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO managed_offer_work_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO managed_offer_work_lease_writer`);
  return { native, control, pricing, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of a job, over this target and control plane. */
function incumbent(job: Job, target: PgTransactionalPool, control: PgTransactionalPool, pricing: PgTransactionalPool) {
  const runners = createMarketplaceManagedOfferWorkRunners({
    services: {
      marketplace: marketplaceModule.createServices(createProjectionAwarePool(target), {
        managedOfferPricing: createBuyerOfferPricing(pricing),
      }),
    },
    controlPlane: createPostgresPlatformControlPlane(control),
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual(
    Object.values(jobs).map(({ name }) => ({ name, kind: "job", leaseName: undefined })),
  );
  return runners.find((runner) => runner.name === jobs[job].name)!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, job: Job, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + jobs[job].name, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the job's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and times. Work is available
// from when its fact was written, or a minute after a claim, and an evaluation
// names the time it was made at.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_id LIKE 'evt_seed_%' THEN payload ELSE (payload-'availableAt')#-'{evidence,evaluatedAt}' END)::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        event_id LIKE 'evt_seed_%' OR event_type='marketplace.offer.price-updated' OR (
          coalesce(payload->>'availableAt',payload#>>'{evidence,evaluatedAt}') ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND coalesce(payload->>'availableAt',payload#>>'{evidence,evaluatedAt}')::timestamptz
            -(CASE WHEN payload->>'status'='claimed' THEN interval '1 minute' ELSE interval '0' END)
            BETWEEN recorded_at-interval '30 seconds' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
// The recovery's cursor and the work each side has projected.
const places = async (db: PgQueryable) => [
  ...(await all(db, "SELECT to_jsonb(t)::text AS row FROM marketplace_managed_offer_recovery t")),
  ...(await all(
    db,
    "SELECT (to_jsonb(t)-'available_at')::text AS row FROM marketplace_managed_offer_work t ORDER BY 1",
  )),
];
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a job that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; wakes?: true };
type Row = Readonly<Record<string, unknown>>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (job: Job, input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "managed-offer-work-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, pricing] = roles.map((role, i) => {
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
      const probe = async (job: Job, input: ProbeInput = {}) => {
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
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            pricing,
            marker: config.marker,
            job,
            interval: jobs[job].intervalMs,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("marketplace managed offer work runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("work")).toBe("pass refused");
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
  "works through and recovers managed offers natively with the incumbent's claims, pages, prices, holds, guards, failures, wakes, cursor and handback",
  async () => {
    if (!config) throw new Error("missing marketplace managed offer work fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, pricing, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ ...rest, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_managed_offer_fixture",
        audit: { performedByUserId: "usr_party", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      // The same stored fact, id included, on a stream of both targets.
      let seeds = 0;
      const stored = async (streamId: string, eventType: string, payload: JsonObject) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: [{ eventId, eventType, payload }],
          });
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const hour = 3_600_000;
      const from = (ms: number) => new Date(Date.now() + ms).toISOString();

      /** An offer to buy two of a Product at 10.00, bound to a policy, and its page. */
      type Offer = Readonly<{ id: string; policy: string; submitted?: JsonObject; page?: string; streamless?: true }>;
      const offer = async (product: string, { id, policy, submitted = {}, page = "submitted", streamless }: Offer) => {
        const of = { offerId: id, buyerAccountId: "acc_buyer" };
        if (!streamless) {
          await stored("marketplace.offer-" + id, "marketplace.offer.submitted", {
            ...of,
            catalogItemId: product,
            productId: product + "::",
            itemTitle: "Item",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            shippingDestinationSnapshot: {
              name: "Buyer",
              line1: "1 Main",
              line2: null,
              city: "Chicago",
              state: "IL",
              postalCode: "60601",
              country: "US",
            },
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
            quantityRequested: 2,
            ...submitted,
          });
          await stored("marketplace.offer-" + id, "marketplace.offer.buyer-policy-bound", { ...of, policyId: policy });
        }
        await onBoth(
          `INSERT INTO marketplace_offer_pages (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,price_amount,price_currency_code,quantity_requested,status)
            VALUES ($1,'acc_buyer',$2,$3,'Item',10,'USD',2,$4)`,
          [id, product, product + "::", page],
        );
        await onBoth(
          "INSERT INTO marketplace_buyer_offer_policy_memberships (offer_id,policy_id,buyer_account_id) VALUES ($1,$2,'acc_buyer')",
          [id, policy],
        );
      };
      const changed = (id: string, change: string, payload: JsonObject = { at: from(0) }) =>
        stored("marketplace.offer-" + id, "marketplace.offer." + change, {
          offerId: id,
          buyerAccountId: "acc_buyer",
          ...payload,
        });

      const policyFact = (id: string, change: string, payload: JsonObject = {}) =>
        stored("marketplace.offer-policy-" + id, "marketplace.offer-policy." + change, {
          schemaVersion: 1,
          policyId: id,
          buyerAccountId: "acc_buyer",
          actorUserId: "usr_buyer",
          operationId: `op_${seeds}`,
          requestHash: "a".repeat(64),
          recordedAt: from(0),
          ...payload,
        });
      type Terms = Readonly<{
        product: string;
        offers: Readonly<Record<string, JsonObject>>;
        bps?: number;
        /** What each offer came to when the buyer agreed, and until when that counts. */
        agreed?: Readonly<Record<string, readonly [amount: string, until: string]>>;
      }>;
      const consent = ({ product, offers, bps = 0, agreed }: Terms, revision: number): JsonObject => ({
        previewId: "b".repeat(64),
        policyVersion: 1,
        terms: {
          currency: "USD",
          adjustmentBps: bps,
          offers: Object.entries(offers).map(([offerId, selection]) => ({
            offerId,
            offerVersion: 1,
            catalogItemId: product,
            productId: product + "::",
            selectedOptions: [],
            quantity: 2,
            maximumUnitItemAmount: "20.00",
            ...selection,
          })),
        },
        ...(agreed && {
          outcomes: Object.entries(agreed).map(([offerId, [unitItemAmount, freshUntil]]) => ({
            offerId,
            currentUnitItemAmount: "10.00",
            result: { status: "target", unitItemAmount, evidence: { marketPrice: { freshUntil } } },
          })),
        }),
        revision,
        consentedAt: from(0),
      });
      /** A policy the buyer consented to, and its page. */
      const policy = async (id: string, terms: Terms, page = "active") => {
        await policyFact(id, "created");
        await policyFact(id, "authorized", consent(terms, 1));
        await onBoth(
          "INSERT INTO marketplace_buyer_offer_policy_pages (policy_id,buyer_account_id,state,last_stream_version) VALUES ($1,'acc_buyer',$2,2)",
          [id, JSON.stringify({ status: page })],
        );
      };
      /** The one Market Price of a Product, for both runtimes. */
      let version = 0;
      const price = (product: string, amount: string, row: Row = {}) => {
        const values: Row = {
          estimate_version: ++version,
          amount,
          currency_code: "USD",
          estimated_at: from(-hour),
          fresh_until: from(hour),
          ...row,
        };
        const names = Object.keys(values);
        return pricing.query(
          `INSERT INTO pricing_market_price_estimates (catalog_catalog_item_id,product_id,window_started_at,window_ended_at,confidence,disclosure,updated_at,${names.join(",")})
            VALUES ($1,$2,now(),now(),'high','public',now(),${names.map((_, i) => "$" + (i + 3)).join(",")})
            ON CONFLICT (catalog_catalog_item_id,product_id) DO UPDATE SET ${names.map((name) => `${name}=EXCLUDED.${name}`).join(",")}`,
          [product, product + "::", ...Object.values(values)],
        );
      };
      /** Work asked for on a Product, available for a minute. */
      const work = (id: string, product: string, change = "requested", state: JsonObject = {}) =>
        stored("marketplace.offer-work-" + id, "marketplace.offer.work-" + change, {
          catalogItemId: product,
          productId: product + "::",
          kind: "reaction",
          workId: id,
          afterOfferId: "",
          status: "pending",
          availableAt: from(-60_000),
          ...state,
        });

      // The worker's managed offer projection, over the facts each side has now.
      const projected = new Map<PgQueryable, string>();
      const project = async () => {
        for (const db of [native, inc]) {
          const handlers = buildManagedOfferProjectionHandlers(db);
          const rows = await all(
            db,
            `SELECT global_position::text AS place,event_type,stream_version,payload FROM event_store_events
              WHERE global_position>$1 AND event_type=ANY($2::text[]) ORDER BY global_position`,
            [projected.get(db) ?? "0", Object.keys(handlers)],
          );
          for (const row of rows) {
            await handlers[String(row.event_type)]!({ data: row.payload, streamVersion: row.stream_version } as never);
            projected.set(db, String(row.place));
          }
        }
      };

      const ts = async (job: Job, db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, job, "managed-offer-work-incumbent", () => incumbent(job, db, c, pricing).runOnce({} as never))).processed}`;
        } catch (error) {
          console.info("incumbent failed: " + (error instanceof Error ? error.message : "unknown"));
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ minted: true, one_time: true, stamped: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        await project();
        expect(await places(native)).toEqual(await places(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What a pass wrote since the last look: each offer it repriced, confirmed at
      // its price or held, and the work it asked for, claimed and progressed.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => !String(event.performed_by_user_id).startsWith("usr_party"));
        seen = rows.length;
        const told: string[] = [];
        let amount: unknown;
        let offers = 0;
        for (const event of fresh) {
          const fact = JSON.parse(String(event.payload)) as Record<string, unknown>;
          const taken = (fact.page as { offerIds: string[] } | null | undefined)?.offerIds;
          switch (event.event_type) {
            case "marketplace.offer.price-updated":
              amount = fact.priceAmount;
              break;
            case "marketplace.offer.managed-evaluated":
              offers++;
              told.push(
                `${String(fact.offerId)} ${String(fact.status === "applied" ? (amount ?? "confirmed") : fact.reason)}`,
              );
              amount = undefined;
              break;
            case "marketplace.offer.work-requested":
              told.push(`${String(fact.kind)} for ${String(fact.catalogItemId)}`);
              break;
            case "marketplace.offer.work-claimed":
              told.push("claimed");
              break;
            default:
              told.push(`took ${taken?.length} to ${String(fact.afterOfferId) || "none"}, ${String(fact.status)}`);
          }
        }
        return offers > 12 ? `${offers} offers, ${told.at(-1)}` : told.join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native job and the incumbent's over the same rows, whose facts are
        // projected before and after.
        const both = async (tag: string, job: Job) => {
          await project();
          await comeDue();
          note(tag, [await probe(job), await ts(job), await news()].join(" | "));
          await parity();
        };

        // One worker runs a job at a time, at most once in its interval. With
        // nothing to do the work leaves no trace, and the recovery turns its cursor.
        note("a-contended", await leased(control, "work", "another-worker", () => probe("work")));
        for (const job of ["work", "recovery"] as const) await both("a-idle-" + job, job);
        note("a-again", [await probe("recovery"), await ts("recovery")].join(" | "));
        note("a-shorter", await probe("recovery", { interval: 1 }));
        await parity();
        console.info("a: claims");

        // Each offer of the work's Product goes to its policy's price. One that is
        // confirmed there already, no longer open, not admitted as it stands, evaluated for
        // this work before or not on a page is left alone.
        await policy("bop_b", {
          product: "cat_b",
          offers: {
            off_b01: {},
            off_b02: {},
            off_b03: { maximumUnitItemAmount: "11.00" },
            off_b04: {},
            off_b05: {},
            off_b06: {},
            off_b08: { quantity: 3 },
            off_b09: { maximumUnitItemAmount: "9.99" },
            off_b10: {},
            off_b11: {},
            off_b12: {},
            off_b13: {},
            off_b15: {},
            off_b19: { selectedOptions: [{ dimensionId: "finish", optionId: "foil" }] },
            off_b20: { selectedOptions: [{ dimensionId: "finish", optionId: "foil" }] },
          },
        });
        for (const id of ["off_b01", "off_b03", "off_b04", "off_b05", "off_b06", "off_b08", "off_b09", "off_b10"])
          await offer("cat_b", { id, policy: "bop_b" });
        await offer("cat_b", { id: "off_b02", policy: "bop_b", submitted: { priceAmount: "12.00" } });
        await changed("off_b04", "paused");
        await changed("off_b05", "paused");
        await changed("off_b05", "resumed", { at: "2026-12-01T10:00:00+02:00" });
        await changed("off_b06", "withdrawn");
        await changed("off_b10", "price-updated", { priceAmount: "13.00", priceCurrencyCode: "USD" });
        await offer("cat_b", { id: "off_b11", policy: "bop_b", streamless: true });
        await stored("marketplace.offer-off_b12", "marketplace.offer.submitted", {
          ...((
            await all(
              native,
              "SELECT payload FROM event_store_events WHERE stream_id='marketplace.offer-off_b01' LIMIT 1",
            )
          )[0]!.payload as JsonObject),
          offerId: "off_b12",
        });
        await offer("cat_b", { id: "off_b12", policy: "bop_b", streamless: true });
        const evaluated = (id: string, operationId: string, status: string, reason: string) =>
          changed(id, "managed-evaluated", {
            policyId: "bop_b",
            policyVersion: 2,
            operationId,
            status,
            reason,
            evidence: { marketPrice: null },
          });
        await offer("cat_b", { id: "off_b13", policy: "bop_b" });
        await evaluated("off_b13", "wrk_b1_off_b13", "applied", "market-price-target");
        await offer("cat_b", { id: "off_b14", policy: "bop_b" });
        await offer("cat_b", { id: "off_b15", policy: "bop_b", page: "paused" });
        await policy("bop_paused_page", { product: "cat_b", offers: { off_b16: {} } }, "paused");
        await offer("cat_b", { id: "off_b16", policy: "bop_paused_page" });
        await policy("bop_paused", { product: "cat_b", offers: { off_b17: {} } });
        await policyFact("bop_paused", "paused");
        await offer("cat_b", { id: "off_b17", policy: "bop_paused" });
        await policy("bop_below", { product: "cat_b", offers: { off_b18: {} }, bps: -2500 });
        await offer("cat_b", { id: "off_b18", policy: "bop_below" });
        await offer("cat_b", {
          id: "off_b19",
          policy: "bop_b",
          submitted: { selectedOptions: [{ dimensionId: "finish", optionId: "foil" }] },
        });
        await offer("cat_b", { id: "off_b20", policy: "bop_b" });
        await policy("bop_other", { product: "cat_x", offers: { off_x: {} } });
        await offer("cat_x", { id: "off_x", policy: "bop_other" });
        await price("cat_b", "12.00");
        await price("cat_x", "14.00");
        await work("wrk_b1", "cat_b");
        await both("b-first", "work");
        await both("b-nothing-left", "work");
        await work("wrk_b2", "cat_b");
        await both("b-same-price", "work");
        await price("cat_b", "13.33");
        await work("wrk_b3", "cat_b");
        await both("b-new-price", "work");
        // The stream says what the work projection has yet to.
        await onBoth("UPDATE marketplace_managed_offer_work SET status='pending' WHERE work_id='wrk_b3'");
        await comeDue();
        note("b-projection-behind", [await probe("work"), await ts("work"), await news()].join(" | "));
        await onBoth("UPDATE marketplace_managed_offer_work SET status='completed' WHERE work_id='wrk_b3'");
        await parity();
        // Work asked for by a price goes before a recovery's, however old.
        await work("wrk_b4", "cat_x", "requested", { kind: "recovery", availableAt: from(-hour) });
        await work("wrk_b5", "cat_none");
        await both("b-reaction-first", "work");
        await both("b-recovery-next", "work");
        // Work that lacks its place takes no offer and is closed, so what waits behind it still runs. A time
        // that only the database reads is due.
        await work("wrk_b6", "cat_b", "requested", { afterOfferId: undefined } as never);
        await both("b-no-place", "work");
        await work("wrk_b7", "cat_b", "requested", { availableAt: "yesterday" });
        await both("b-worded-time", "work");
        console.info("b: offers at their price");

        // Without a price it can use, an offer is held and says why, once for each
        // reason and consent.
        await policy("bop_c", { product: "cat_c", offers: { off_c: {} } });
        await offer("cat_c", { id: "off_c", policy: "bop_c" });
        await policy("bop_c_low", { product: "cat_c", offers: { off_c_low: {} }, bps: -2500 });
        await offer("cat_c", { id: "off_c_low", policy: "bop_c_low" });
        const span = 336 * hour;
        const start = from(-hour);
        const until = (ms: number) => new Date(Date.parse(start) + ms).toISOString();
        const prices: Readonly<Record<string, () => Promise<unknown>>> = {
          unavailable: async () => undefined,
          "still-unavailable": async () => undefined,
          "other-currency": () => price("cat_c", "12.00", { currency_code: "EUR" }),
          "no-currency": () => price("cat_c", "12.00", { currency_code: "US1" }),
          ended: () => price("cat_c", "12.00", { fresh_until: from(-1000) }),
          zero: () => price("cat_c", "0.00"),
          early: () => price("cat_c", "12.00", { estimated_at: from(hour / 2) }),
          "too-long": () => price("cat_c", "12.00", { estimated_at: start, fresh_until: until(span + 1) }),
          "just-long-enough": () => price("cat_c", "12.00", { estimated_at: start, fresh_until: until(span) }),
          "lower-case": () =>
            price("cat_c", "15.00", { currency_code: "usd", estimated_at: start.replace("Z", "956Z") }),
          "version-zero": () => price("cat_c", "16.00", { estimate_version: 0 }),
          "a-cent": () => price("cat_c", "0.01"),
        };
        for (const [reason, change] of Object.entries(prices)) {
          await change();
          await work("wrk_c_" + reason, "cat_c");
          await both("c-" + reason, "work");
        }
        // A preview changes no consent, a new one asks again, and so does any other
        // fact of the offer.
        await pricing.query("DELETE FROM pricing_market_price_estimates WHERE catalog_catalog_item_id='cat_c'");
        const {
          revision: _revision,
          consentedAt: _consentedAt,
          ...preview
        } = consent({ product: "cat_c", offers: { off_c: { maximumUnitItemAmount: "8.00" } } }, 2);
        const steps: Readonly<Record<string, () => Promise<void>>> = {
          gone: async () => {},
          previewed: () => policyFact("bop_c", "previewed", preview),
          "consented-again": () =>
            policyFact("bop_c", "authorized", consent({ product: "cat_c", offers: { off_c: {} } }, 2)),
          "paused-and-resumed": async () => {
            await changed("off_c", "paused");
            await changed("off_c", "resumed");
          },
        };
        for (const [step, take] of Object.entries(steps)) {
          await take();
          await work("wrk_c_" + step, "cat_c");
          await both("c-" + step, "work");
        }
        console.info("c: holds");

        // An offer that stands at its policy's price without a current record of it
        // gets the record and no new price: its buyer typed the price, agreed to
        // another one, or to this one at a Market Price that has ended.
        const following = { off_s1: "bop_s1", off_s2: "bop_s2", off_s3: "bop_s3", off_s4: "bop_s4" };
        const terms = (id: string, agreed?: Terms["agreed"]): Terms => ({
          product: "cat_s",
          offers: { [id]: {} },
          ...(agreed && { agreed }),
        });
        await policy("bop_s1", terms("off_s1"));
        await policy("bop_s2", terms("off_s2", { off_s2: ["12.00", from(hour)] }));
        await policy("bop_s3", terms("off_s3", { off_s3: ["12.00", from(-1000)] }));
        await policy("bop_s4", terms("off_s4", { off_s4: ["11.00", from(hour)] }));
        for (const [id, of] of Object.entries(following))
          await offer("cat_s", {
            id,
            policy: of,
            submitted: { priceAmount: id === "off_s1" ? "10.00" : "12.00" },
          });
        await changed("off_s1", "price-updated", { priceAmount: "12.00", priceCurrencyCode: "USD" });
        /** An earlier record of an offer at its price. */
        const recorded = (id: keyof typeof following, policyRevision: unknown, freshUntil: string) =>
          changed(id, "managed-evaluated", {
            policyId: following[id],
            policyVersion: 2,
            operationId: "op_recorded",
            status: "applied",
            reason: "market-price-target",
            evidence: { policyRevision, marketPrice: { freshUntil } } as JsonObject,
          });
        const standing: Readonly<Record<string, () => Promise<unknown>>> = {
          typed: () => price("cat_s", "12.00"),
          again: async () => {},
          held: () => pricing.query("DELETE FROM pricing_market_price_estimates WHERE catalog_catalog_item_id='cat_s'"),
          // The price is back as it was.
          back: () => price("cat_s", "12.00"),
          resumed: async () => {
            for (const id of ["off_s1", "off_s2"]) {
              await changed(id, "paused");
              await changed(id, "resumed");
            }
          },
          // Only the second is a current record under this consent.
          recorded: async () => {
            await recorded("off_s1", 1, from(-1000));
            await recorded("off_s2", 1, from(hour));
            await recorded("off_s3", 1, "later");
            await recorded("off_s4", "1", from(hour));
          },
          ended: () => price("cat_s", "12.00", { fresh_until: from(-1000) }),
          // What the buyer agrees to counts until the first record under it.
          "consented-again": async () => {
            await price("cat_s", "12.00");
            await policyFact("bop_s2", "authorized", consent(terms("off_s2", { off_s2: ["12.00", from(hour)] }), 2));
          },
          "consented-to-no-price": () => policyFact("bop_s2", "authorized", consent(terms("off_s2"), 3)),
        };
        for (const [step, take] of Object.entries(standing)) {
          await take();
          await work("wrk_s_" + step, "cat_s");
          await both("s-" + step, "work");
        }
        console.info("s: offers that stand at their price");

        // Work takes a hundred offers at a time.
        const many = (count: number, prefix: string) =>
          Array.from({ length: count }, (_, i) => prefix + String(i + 1).padStart(3, "0"));
        const hundred = many(101, "off_d");
        await policy("bop_d1", {
          product: "cat_d",
          offers: Object.fromEntries(hundred.slice(0, 60).map((id) => [id, {}])),
        });
        await policy("bop_d2", {
          product: "cat_d",
          offers: Object.fromEntries(hundred.slice(60).map((id) => [id, {}])),
        });
        for (const [i, id] of hundred.entries()) await offer("cat_d", { id, policy: i < 60 ? "bop_d1" : "bop_d2" });
        await price("cat_d", "11.00");
        await work("wrk_d", "cat_d");
        await both("d-hundred", "work");
        await both("d-rest", "work");
        console.info("d: pages");

        // Each offer is its own transaction. One that cannot be written ends the
        // pass, those before it stand, and the claim keeps the work for a minute.
        await policy("bop_e", { product: "cat_e", offers: { off_e1: {}, off_e2: {}, off_e3: {} } });
        for (const id of ["off_e1", "off_e2", "off_e3"]) await offer("cat_e", { id, policy: "bop_e" });
        await price("cat_e", "11.00");
        await onBoth(`CREATE FUNCTION refuse_offer() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN IF NEW.stream_id='marketplace.offer-off_e2' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
        await onBoth(
          "CREATE TRIGGER refuse_offer BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION refuse_offer()",
        );
        await work("wrk_e", "cat_e");
        await both("e-refused", "work");
        await both("e-claimed", "work");
        await onBoth("DROP TRIGGER refuse_offer ON event_store_events; DROP FUNCTION refuse_offer()");
        const lapse = () => work("wrk_e", "cat_e", "progressed", { page: null });
        await lapse();
        await both("e-lapsed", "work");
        // A fact neither runtime knows ends the pass before anything is written.
        await offer("cat_f", { id: "off_f", policy: "bop_e" });
        await changed("off_f", "unheard-of");
        await work("wrk_f", "cat_f");
        await both("e-unknown-fact", "work");
        await work("wrk_f", "cat_f", "progressed", { page: null, status: "completed" });
        // So does a policy, or the claim itself, that moves on before the offer is
        // written. The held policy keeps the pass between its reads and its locks.
        const overtaken = async (db: PgTransactionalPool, moved: string, pass: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              "SELECT 1 FROM event_store_streams WHERE stream_id='marketplace.offer-policy-bop_e' FOR UPDATE",
            );
            const running = pass();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the pass never waited for the policy");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            const move = "UPDATE event_store_streams SET current_version=current_version+$2 WHERE stream_id=$1";
            const mover: PgQueryable = moved.includes("policy") ? held : db;
            await mover.query(move, [moved, 1]);
            await held.query("COMMIT");
            const result = await running;
            await db.query(move, [moved, -1]);
            return result;
          } finally {
            await held.query("ROLLBACK");
            held.release();
          }
        };
        for (const [tag, moved] of [
          ["policy", "marketplace.offer-policy-bop_e"],
          ["claim", "marketplace.offer-work-wrk_e_claim"],
        ] as const) {
          await price("cat_e", tag === "policy" ? "11.50" : "11.75");
          const id = "wrk_e_" + tag;
          await work(id, "cat_e");
          await project();
          await comeDue();
          note(
            "e-moved-" + tag,
            [
              await overtaken(native, moved, () => probe("work")),
              await overtaken(inc, moved, () => ts("work")),
              await news(),
            ].join(" | "),
          );
          await parity();
          await work(id, "cat_e", "progressed", { page: null });
          await both("e-unmoved-" + tag, "work");
        }
        console.info("e: failures and guards");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await price("cat_e", "12.25");
        await work("wrk_h", "cat_e");
        await project();
        await comeDue();
        await drainWakes();
        note("h-woke", await probe("work", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("work");
        const placed = async (db: PgQueryable, heard: unknown[]) => {
          const rows = await all(
            db,
            "SELECT global_position::text AS place,stream_id||'@'||stream_version AS fact FROM event_store_events",
          );
          const facts = new Map(rows.map(({ place, fact }) => [place, fact]));
          return heard.map((wake) => {
            const { payload, ...rest } = wake as { payload: Row };
            const { firstGlobalPosition, lastGlobalPosition, ...named } = payload;
            return {
              ...rest,
              payload: named,
              correlationId: "own",
              first: facts.get(firstGlobalPosition),
              last: facts.get(lastGlobalPosition),
            };
          });
        };
        const woken = await placed(native, nativeWakes);
        expect(woken).toEqual(await placed(inc, await drainWakes()));
        expect(woken).toHaveLength(5);
        for (const wake of woken) expect([typeof wake.first, typeof wake.last]).toEqual(["string", "string"]);
        note("h-facts", await news());
        await parity();
        console.info("h: commit wakes");

        // The recovery asks for work on every managed offer's Product, a hundred
        // offers at a time, and waits for a page's work before the next.
        await onBoth("UPDATE marketplace_offer_pages SET status='paused'");
        await onBoth(
          `INSERT INTO marketplace_offer_pages (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,price_amount,price_currency_code,quantity_requested)
            SELECT 'off_g'||lpad(n::text,3,'0'),'acc_buyer',p,p||'::','Item',10,'USD',2
            FROM generate_series(1,101) n, LATERAL (SELECT CASE WHEN n=101 THEN 'cat_g3' WHEN n%2=0 THEN 'cat_g1' ELSE 'cat_g2' END AS p) q`,
        );
        await onBoth(
          "INSERT INTO marketplace_buyer_offer_policy_memberships SELECT 'off_g'||lpad(n::text,3,'0'),'bop_e','acc_buyer' FROM generate_series(1,101) n",
        );
        // One Product's work is asked for already.
        await work("wrk_g", "cat_g1");
        await both("i-first-page", "recovery");
        await both("i-waiting", "recovery");
        await both("i-work-asked-before", "work");
        await both("i-still-waiting", "recovery");
        await both("i-work-asked-now", "work");
        await both("i-last-page", "recovery");
        await both("i-work-last", "work");
        await both("i-turned", "recovery");
        await both("i-over-again", "recovery");
        await both("i-over-work-1", "work");
        await both("i-over-work-2", "work");
        // A cursor set back asks for nothing its generation has asked for before.
        await onBoth("UPDATE marketplace_managed_offer_recovery SET after_offer_id='',pending_work_ids='{}'");
        await both("i-set-back", "recovery");
        await both("i-on-from-there", "recovery");
        await both("i-on-work", "work");
        // Work the cursor waits for that no stream holds keeps it waiting.
        await onBoth("UPDATE marketplace_managed_offer_recovery SET pending_work_ids='{wrk_nowhere}'");
        await both("i-lost-work", "recovery");
        note("i-not-due", await probe("recovery"));
        console.info("i: recovery");

        // Both workers know the job during a handover, and one runs each interval.
        await comeDue();
        note("j-native", await probe("work"));
        note("j-incumbent-waits", await ts("work", native, control));
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("j-incumbent", await ts("work", native, control));
        note("j-native-waits", await probe("work"));
        await comeDue();
        await work("wrk_j", "cat_g3");
        await both("j-handed-back", "work");
        console.info("j: handover and handback");

        // Each statement may take five seconds. Past half its time the native pass takes no more offers and records how far
        // it came, and the next goes on from there. The incumbent has no such limit,
        // so only the offers' own facts are the same in the end.
        const slow = many(6, "off_k");
        await policy("bop_k", { product: "cat_k", offers: Object.fromEntries(slow.map((id) => [id, {}])) });
        for (const id of slow) await offer("cat_k", { id, policy: "bop_k" });
        await price("cat_k", "11.00");
        await work("wrk_k", "cat_k");
        await project();
        await comeDue();
        await native.query(`CREATE FUNCTION slow_offer() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(4.1); RETURN NEW; END';
          CREATE TRIGGER slow_offer BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type='marketplace.offer.managed-evaluated') EXECUTE FUNCTION slow_offer()`);
        note("k-cut-short", [await probe("work"), await news()].join(" | "));
        await native.query("DROP TRIGGER slow_offer ON event_store_events; DROP FUNCTION slow_offer()");
        await project();
        await comeDue();
        note("k-went-on", [await probe("work"), await ts("work"), await news()].join(" | "));
        const slowFacts = async (db: PgQueryable) =>
          (await events(db)).filter((event) => String(event.stream_id).startsWith("marketplace.offer-off_k"));
        expect(await slowFacts(native)).toEqual(await slowFacts(inc));
        console.info("k: a pass out of time");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, ran and changed; what the incumbent's did; what the native one wrote.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-idle-work=ran 0 0 0 | processed 0 | ",
  "a-idle-recovery=ran 1 1 1 | processed 0 | ",
  "a-again=not due | processed 0",
  "a-shorter=not due",
  "b-first=ran 19 19 8 | processed 17 | claimed; off_b01 12.00; off_b02 confirmed; off_b03 11.00; off_b05 12.00; off_b10 12.00; off_b18 9.00; off_b19 12.00; took 17 to off_b20, completed",
  "b-nothing-left=ran 0 0 0 | processed 0 | ",
  "b-same-price=ran 19 19 2 | processed 17 | claimed; off_b13 12.00; took 17 to off_b20, completed",
  "b-new-price=ran 19 19 8 | processed 17 | claimed; off_b01 13.33; off_b02 13.33; off_b05 13.33; off_b10 13.33; off_b13 13.33; off_b18 9.99; off_b19 13.33; took 17 to off_b20, completed",
  "b-projection-behind=ran 0 0 0 | processed 0 | ",
  "b-reaction-first=ran 1 1 1 | processed 0 | claimed; took 0 to none, completed",
  "b-recovery-next=ran 3 3 2 | processed 1 | claimed; off_x 14.00; took 1 to off_x, completed",
  "b-no-place=ran 1 1 1 | processed 0 | claimed; took 0 to undefined, completed",
  "b-worded-time=ran 19 19 1 | processed 17 | claimed; took 17 to off_b20, completed",
  "c-unavailable=ran 4 4 3 | processed 2 | claimed; off_c market-price-unavailable; off_c_low market-price-unavailable; took 2 to off_c_low, completed",
  "c-still-unavailable=ran 4 4 1 | processed 2 | claimed; took 2 to off_c_low, completed",
  "c-other-currency=ran 4 4 3 | processed 2 | claimed; off_c market-price-currency-mismatch; off_c_low market-price-currency-mismatch; took 2 to off_c_low, completed",
  "c-no-currency=ran 4 4 3 | processed 2 | claimed; off_c market-price-invalid; off_c_low market-price-invalid; took 2 to off_c_low, completed",
  "c-ended=ran 4 4 3 | processed 2 | claimed; off_c market-price-stale; off_c_low market-price-stale; took 2 to off_c_low, completed",
  "c-zero=ran 4 4 3 | processed 2 | claimed; off_c market-price-invalid; off_c_low market-price-invalid; took 2 to off_c_low, completed",
  "c-early=ran 4 4 3 | processed 2 | claimed; off_c market-price-stale; off_c_low market-price-stale; took 2 to off_c_low, completed",
  "c-too-long=ran 4 4 3 | processed 2 | claimed; off_c market-price-invalid; off_c_low market-price-invalid; took 2 to off_c_low, completed",
  "c-just-long-enough=ran 4 4 3 | processed 2 | claimed; off_c 12.00; off_c_low 9.00; took 2 to off_c_low, completed",
  "c-lower-case=ran 4 4 3 | processed 2 | claimed; off_c 15.00; off_c_low 11.25; took 2 to off_c_low, completed",
  "c-version-zero=ran 4 4 3 | processed 2 | claimed; off_c market-price-invalid; off_c_low market-price-invalid; took 2 to off_c_low, completed",
  "c-a-cent=ran 4 4 3 | processed 2 | claimed; off_c 0.01; off_c_low target-below-minimum; took 2 to off_c_low, completed",
  "c-gone=ran 4 4 3 | processed 2 | claimed; off_c market-price-unavailable; off_c_low market-price-unavailable; took 2 to off_c_low, completed",
  "c-previewed=ran 4 4 1 | processed 2 | claimed; took 2 to off_c_low, completed",
  "c-consented-again=ran 4 4 2 | processed 2 | claimed; off_c market-price-unavailable; took 2 to off_c_low, completed",
  "c-paused-and-resumed=ran 4 4 2 | processed 2 | claimed; off_c market-price-unavailable; took 2 to off_c_low, completed",
  "s-typed=ran 6 6 4 | processed 4 | claimed; off_s1 confirmed; off_s3 confirmed; off_s4 confirmed; took 4 to off_s4, completed",
  "s-again=ran 6 6 1 | processed 4 | claimed; took 4 to off_s4, completed",
  "s-held=ran 6 6 5 | processed 4 | claimed; off_s1 market-price-unavailable; off_s2 market-price-unavailable; off_s3 market-price-unavailable; off_s4 market-price-unavailable; took 4 to off_s4, completed",
  "s-back=ran 6 6 5 | processed 4 | claimed; off_s1 confirmed; off_s2 confirmed; off_s3 confirmed; off_s4 confirmed; took 4 to off_s4, completed",
  "s-resumed=ran 6 6 3 | processed 4 | claimed; off_s1 confirmed; off_s2 confirmed; took 4 to off_s4, completed",
  "s-recorded=ran 6 6 4 | processed 4 | claimed; off_s1 confirmed; off_s3 confirmed; off_s4 confirmed; took 4 to off_s4, completed",
  "s-ended=ran 6 6 5 | processed 4 | claimed; off_s1 market-price-stale; off_s2 market-price-stale; off_s3 market-price-stale; off_s4 market-price-stale; took 4 to off_s4, completed",
  "s-consented-again=ran 6 6 4 | processed 4 | claimed; off_s1 confirmed; off_s3 confirmed; off_s4 confirmed; took 4 to off_s4, completed",
  "s-consented-to-no-price=ran 6 6 2 | processed 4 | claimed; off_s2 confirmed; took 4 to off_s4, completed",
  "d-hundred=ran 102 102 101 | processed 100 | 100 offers, took 100 to off_d100, pending",
  "d-rest=ran 3 3 2 | processed 1 | claimed; off_d101 11.00; took 1 to off_d101, completed",
  "e-refused=item refused | failed | claimed; off_e1 11.00",
  "e-claimed=ran 0 0 0 | processed 0 | ",
  "e-lapsed=ran 5 5 3 | processed 3 | claimed; off_e2 11.00; off_e3 11.00; took 3 to off_e3, completed",
  "e-unknown-fact=item refused | failed | claimed",
  "e-moved-policy=database refused | failed | claimed",
  "e-unmoved-policy=ran 5 5 4 | processed 3 | claimed; off_e1 11.50; off_e2 11.50; off_e3 11.50; took 3 to off_e3, completed",
  "e-moved-claim=database refused | failed | claimed",
  "e-unmoved-claim=ran 5 5 4 | processed 3 | claimed; off_e1 11.75; off_e2 11.75; off_e3 11.75; took 3 to off_e3, completed",
  "h-woke=ran 5 5 4",
  "h-facts=claimed; off_e1 12.25; off_e2 12.25; off_e3 12.25; took 3 to off_e3, completed",
  "i-first-page=ran 1 1 1 | processed 100 | recovery for cat_g2",
  "i-waiting=ran 1 1 0 | processed 0 | ",
  "i-work-asked-before=ran 52 52 1 | processed 50 | claimed; took 50 to off_g100, completed",
  "i-still-waiting=ran 1 1 0 | processed 0 | ",
  "i-work-asked-now=ran 52 52 1 | processed 50 | claimed; took 50 to off_g099, completed",
  "i-last-page=ran 1 1 1 | processed 1 | recovery for cat_g3",
  "i-work-last=ran 3 3 1 | processed 1 | claimed; took 1 to off_g101, completed",
  "i-turned=ran 1 1 1 | processed 0 | ",
  "i-over-again=ran 1 1 1 | processed 100 | recovery for cat_g2; recovery for cat_g1",
  "i-over-work-1=ran 52 52 1 | processed 50 | claimed; took 50 to off_g099, completed",
  "i-over-work-2=ran 52 52 1 | processed 50 | claimed; took 50 to off_g100, completed",
  "i-set-back=ran 1 1 1 | processed 100 | ",
  "i-on-from-there=ran 1 1 1 | processed 1 | recovery for cat_g3",
  "i-on-work=ran 3 3 1 | processed 1 | claimed; took 1 to off_g101, completed",
  "i-lost-work=ran 1 1 0 | processed 0 | ",
  "i-not-due=not due",
  "j-native=ran 0 0 0",
  "j-incumbent-waits=processed 0",
  "j-incumbent=processed 0",
  "j-native-waits=not due",
  "j-handed-back=ran 3 3 1 | processed 1 | claimed; took 1 to off_g101, completed",
  "k-cut-short=ran 8 6 5 | claimed; off_k001 11.00; off_k002 11.00; off_k003 11.00; off_k004 11.00; off_k005 11.00; took 5 to off_k005, pending",
  "k-went-on=ran 3 3 2 | processed 6 | claimed; off_k006 11.00; took 1 to off_k006, completed",
];
