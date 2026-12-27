import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createStripeConnectMoneyMovementGateway } from "@chase-sets/stripe-connect";
import { module as settlementModule } from "../../../index";
import { createSettlementLiabilityReconciliationRunners } from "../../../support/runtime-support/worker-jobs";

const name = "settlement_liability_reconciliation_runner_parity";
const job = "settlement.liability-reconciliation";
const intervalMs = 3_600_000;
const stripeKey = "sk_test_liability_reconciliation_fixture";
const roles = ["liability_reconciliation_target_writer", "liability_reconciliation_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "liability_reconciliation_native",
  "liability_reconciliation_control",
  "liability_reconciliation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.LIABILITY_RECONCILIATION_RUNNER_URL,
    marker = process.env.LIABILITY_RECONCILIATION_RUNNER_MARKER,
    binary = process.env.LIABILITY_RECONCILIATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.LIABILITY_RECONCILIATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_liability_reconciliation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_liability_reconciliation_runner_parity$/u.test(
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
    throw new Error("invalid liability reconciliation runner fixture");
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
          [name, "liability-reconciliation-runner-parity:" + marker, roles, major],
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
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const [native, inc] = [pool("liability_reconciliation_native"), pool("liability_reconciliation_incumbent")];
  const [control, otherControl] = [pool("liability_reconciliation_control"), pool("incumbent_control")];
  // The context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(settlementModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON settlement_wallet_pages,settlement_payout_pages TO liability_reconciliation_target_writer;
        GRANT SELECT,INSERT ON settlement_liability_reconciliation_runs TO liability_reconciliation_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO liability_reconciliation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO liability_reconciliation_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

type Asked = Readonly<{ method?: string; url?: string; authorization?: string; version?: string | string[] }>;
/** Stands in for Stripe on this machine: it keeps what it was asked and answers as the test last said. */
async function startStripe() {
  const asked: Asked[] = [];
  let answer: (response: ServerResponse) => void = () => {};
  const server = createServer((request: IncomingMessage, response) => {
    asked.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      version: request.headers["stripe-version"],
    });
    answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** What was asked since the last look. */
    asked: () => asked.splice(0),
    answers: (status: number, body: string) => {
      answer = (response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(body);
      };
    },
    hangsUp: () => {
      answer = (response) => response.destroy();
    },
    staysSilent: () => {
      answer = () => {};
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type Stripe = Awaited<ReturnType<typeof startStripe>>;

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool, stripe: Stripe) {
  const moneyMovementGateway = createStripeConnectMoneyMovementGateway({
    secretKey: stripeKey,
    webhookSecret: "whsec_fixture",
    apiBaseUrl: stripe.base,
  });
  const runners = createSettlementLiabilityReconciliationRunners({
    services: {
      settlement: settlementModule.createServices(createProjectionAwarePool(target), { moneyMovementGateway }),
    },
    config: { liabilityReconciliationIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the recorded runs but their ids and times, which must be fresh, ordered and whole milliseconds.
const recorded = (db: PgQueryable) =>
  all(
    db,
    `SELECT currency_code AS currency,wallet_liability_amount::text AS wallets,in_flight_payout_demand_amount::text AS payouts,
        provider_available_amount::text AS available,expected_obligation_amount::text AS obligation,drift_amount::text AS drift,
        tolerance_amount::text AS tolerance,status,reconciliation_run_id ~ '^rec_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        started_at BETWEEN now()-interval '10 minutes' AND completed_at AND completed_at<=now()+interval '1 minute' AS recent,
        date_trunc('milliseconds',started_at)=started_at AND date_trunc('milliseconds',completed_at)=completed_at AS whole
        FROM settlement_liability_reconciliation_runs ORDER BY completed_at,reconciliation_run_id`,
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

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  stripe: Stripe,
  work: (probe: (interval?: number) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "liability-reconciliation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
      const probe = async (interval = intervalMs) => {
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
          JSON.stringify({ target, control, marker: config.marker, interval, key: stripeKey, base: stripe.base }),
        );
        if (!(await done)) throw new Error("liability reconciliation runner exited without receipt");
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
  "reconciles what sellers are owed with Stripe's balance natively with the incumbent's totals, tolerance, refusals and handback",
  async () => {
    if (!config) throw new Error("missing liability reconciliation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const stripe = await startStripe();
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

      type Wallet = [available: string, pending?: string, currency?: string, prepaid?: string];
      type Payout = [net: string, status?: string, currency?: string];
      /** What both sides owe: each wallet's balances and each payout. */
      const owe = async (wallets: Wallet[], payouts: Payout[] = []) => {
        for (const db of [native, inc]) {
          await db.query("DELETE FROM settlement_wallet_pages");
          await db.query("DELETE FROM settlement_payout_pages");
          for (const [i, [available, pending = "0", currency = "usd", prepaid = "0"]] of wallets.entries())
            await db.query(
              `INSERT INTO settlement_wallet_pages (account_id,currency_code,pending_balance_amount,available_balance_amount,prepaid_balance_amount,total_credited_amount,total_debited_amount)
                VALUES ($1,$2,$3,$4,$5,0,0)`,
              [`acc_${i}`, currency, pending, available, prepaid],
            );
          for (const [i, [net, status = "requested", currency = "usd"]] of payouts.entries())
            await db.query(
              // Only the net amount leaves the platform's balance.
              `INSERT INTO settlement_payout_pages (payout_id,account_id,amount,requested_amount,fee_amount,net_amount,currency_code,status,requested_at,updated_at)
                VALUES ($1,'acc_0',7000,7000,1,$2,$3,$4,now(),now())`,
              [`pyt_${i}`, net, currency, status],
            );
        }
      };
      /** What Stripe answers: each available amount in cents, in usd unless named. */
      const holds = (...entries: (number | [number, string])[]) =>
        stripe.answers(
          200,
          JSON.stringify({
            object: "balance",
            available: entries.map((entry) => {
              const [amount, currency] = typeof entry === "number" ? [entry, "usd"] : entry;
              return { amount, currency, source_types: { card: amount } };
            }),
            // Money on its way is not there yet.
            pending: [{ amount: 9_900_000, currency: "usd" }],
          }),
        );

      const ts = async (db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "job:" + job, "liability-reconciliation-incumbent", () => incumbent(db, c, stripe).runOnce({} as never))).processed}`;
        } catch (error) {
          console.info("incumbent failed: " + (error instanceof Error ? error.message : "unknown"));
          return "failed";
        }
      };
      async function parity() {
        const runs = await recorded(native);
        expect(runs).toEqual(await recorded(inc));
        for (const run of runs)
          expect(run).toMatchObject({ currency: "usd", tolerance: "1.00", minted: true, recent: true, whole: true });
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // The runs recorded since the last look: what is owed, what Stripe holds, their drift, and the status.
      let seen = 0;
      const news = async () => {
        const fresh = (await recorded(native)).slice(seen);
        seen += fresh.length;
        return fresh
          .map((run) => `${run.wallets}+${run.payouts}=${run.obligation} ${run.available} ${run.drift} ${run.status}`)
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        console.info(receipts.at(-1));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, stripe, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(stripe.asked()).toEqual([]);
        // The native job and the incumbent's over the same balances, each asking Stripe the same.
        const both = async (tag: string) => {
          const ran = await probe();
          const asked = stripe.asked();
          const processed = await ts();
          expect(stripe.asked(), tag).toEqual(asked);
          for (const request of asked)
            expect(request).toEqual({
              method: "GET",
              url: "/v1/balance",
              authorization: "Basic " + Buffer.from(stripeKey + ":").toString("base64"),
              version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/u),
            });
          note(tag, [ran, processed, asked.length, await news()].join(" | "));
          await parity();
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };

        // One worker runs the job at a time, at most once in its interval, and only
        // that one asks Stripe. Owing nothing is recorded too.
        holds();
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        expect(stripe.asked()).toEqual([]);
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe(60_000));
        expect(stripe.asked()).toEqual([]);
        await parity();
        console.info("a: schedule");

        // Every balance of every wallet, money added by card among them, a debt
        // against them, and only the payouts still on their way.
        await owe(
          [["100.10", "20.05", "usd", "12.34"], ["0.00", "30.00"], ["-15.15"], ["5000.00", "0", "cad", "70.00"]],
          [
            ["40.00"],
            ["25.50", "in-transit"],
            ["600.00", "completed"],
            ["700.00", "failed"],
            ["800.00", "retry-scheduled"],
            ["900.00", "requested", "cad"],
          ],
        );
        // Several entries in one currency add up; another currency does not count.
        holds(15_000, 5_051, 1_234, [1_000_000, "cad"], -1);
        await again("b-sums");
        // A later pass is its own record.
        await again("b-same");
        console.info("b: what is owed");

        // On the tolerance's edge, a cent past it, and either side of nothing.
        for (const [tag, wallet, ...held] of [
          ["c-equal", "250.00", 25_000],
          ["c-surplus", "250.00", 9_999_999],
          ["c-within", "250.00", 24_900],
          ["c-beyond", "250.00", 24_899],
          ["c-overdrawn", "0.00", -101],
          ["c-overdrawn-within", "0.00", -100],
          ["c-in-debt", "-50.00", 0],
          ["c-none", "1.01"],
          // The most Stripe can hold for the tolerance still to fit on top.
          ["c-largest", "9999999998.99", 999_999_999_899],
        ] as const) {
          await owe([[wallet]]);
          holds(...held);
          await again(tag);
        }
        console.info("c: tolerance");

        // More than an amount may be: owed, held, and held with the tolerance.
        await owe([["9999999999.99", "0.01"]]);
        holds(0);
        await again("d-owed-too-large");
        await owe([["9999999999.99"], ["0.01"]], [["0.01"]]);
        await again("d-sum-too-large");
        await owe([]);
        for (const [tag, held] of [
          ["d-held-too-large", 1_000_000_000_000],
          ["d-tolerance-too-large", 999_999_999_900],
        ] as const) {
          holds(held);
          await again(tag);
        }
        console.info("d: overflow");

        // Stripe refuses, answers something else or hangs up: nothing is recorded, and the next pass asks again.
        await owe([["10.00"]]);
        const refusal = (message: string) => JSON.stringify({ error: { type: "api_error", message } });
        for (const [tag, status, body] of [
          ["e-unauthorized", 401, refusal("Invalid API Key provided")],
          ["e-limited", 429, refusal("Too many requests")],
          ["e-down", 500, "down"],
          ["e-not-json", 200, "<html>"],
          ["e-null", 200, "null"],
          ["e-null-entry", 200, '{"available":[null]}'],
        ] as const) {
          stripe.answers(status, body);
          await again(tag);
        }
        stripe.hangsUp();
        await again("e-hung-up");
        holds(1_000);
        await again("e-back");
        console.info("e: refused answers");

        // Where they differ, only the native job is asked. The incumbent reads a balance it
        // cannot make out as nothing held, and waits for one that does not come.
        const alone = async (tag: string) => {
          await comeDue();
          note(tag, [await probe(), stripe.asked().length, await news()].join(" | "));
        };
        for (const [tag, body] of [
          ["f-no-list", { object: "balance" }],
          ["f-no-amount", { available: [{ currency: "usd" }] }],
          ["f-part-cent", { available: [{ currency: "usd", amount: 1.5 }] }],
        ] as const) {
          stripe.answers(200, JSON.stringify(body));
          await alone(tag);
        }
        stripe.staysSilent();
        const began = performance.now();
        await alone("f-silent");
        // Stripe never answers here, so only the limit can have ended the wait, and not an earlier refusal.
        expect(performance.now() - began).toBeGreaterThan(9_900);
        holds(1_000);
        await again("f-back");
        console.info("f: unreadable answers");

        // A table that cannot be read records nothing either.
        for (const db of [native, inc]) await db.query("ALTER TABLE settlement_payout_pages RENAME TO gone");
        await again("g-no-payouts");
        for (const db of [native, inc]) await db.query("ALTER TABLE gone RENAME TO settlement_payout_pages");
        await again("g-back");
        console.info("g: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        await comeDue();
        note("h-native", await probe());
        note("h-incumbent-waits", await ts(native, control));
        await comeDue();
        note("h-incumbent", await ts(native, control));
        note("h-native-waits", await probe());
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts();
        }
        note("h-news", await news());
        await parity();
        console.info("h: handover and handback");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await stripe.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, ran and found short, and the obligation, balance and drift it gave the
// worker to log; what the incumbent counted; how often each asked
// Stripe; and the runs the native one recorded: wallets, payouts, obligation, held, drift and status.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 1 1 0 0.00 0.00 0.00 | processed 0 | 1 | 0.00+0.00=0.00 0.00 0.00 ok",
  "a-again=not due | processed 0 | 0 | ",
  "a-shorter=not due",
  "b-sums=ran 1 1 0 212.84 212.84 0.00 | processed 0 | 1 | 147.34+65.50=212.84 212.84 0.00 ok",
  "b-same=ran 1 1 0 212.84 212.84 0.00 | processed 0 | 1 | 147.34+65.50=212.84 212.84 0.00 ok",
  "c-equal=ran 1 1 0 250.00 250.00 0.00 | processed 0 | 1 | 250.00+0.00=250.00 250.00 0.00 ok",
  "c-surplus=ran 1 1 0 250.00 99999.99 99749.99 | processed 0 | 1 | 250.00+0.00=250.00 99999.99 99749.99 ok",
  "c-within=ran 1 1 0 250.00 249.00 -1.00 | processed 0 | 1 | 250.00+0.00=250.00 249.00 -1.00 ok",
  "c-beyond=ran 1 1 1 250.00 248.99 -1.01 | processed 1 | 1 | 250.00+0.00=250.00 248.99 -1.01 shortfall-alarm",
  "c-overdrawn=ran 1 1 1 0.00 -1.01 -1.01 | processed 1 | 1 | 0.00+0.00=0.00 -1.01 -1.01 shortfall-alarm",
  "c-overdrawn-within=ran 1 1 0 0.00 -1.00 -1.00 | processed 0 | 1 | 0.00+0.00=0.00 -1.00 -1.00 ok",
  "c-in-debt=ran 1 1 0 -50.00 0.00 50.00 | processed 0 | 1 | -50.00+0.00=-50.00 0.00 50.00 ok",
  "c-none=ran 1 1 1 1.01 0.00 -1.01 | processed 1 | 1 | 1.01+0.00=1.01 0.00 -1.01 shortfall-alarm",
  "c-largest=ran 1 1 0 9999999998.99 9999999998.99 0.00 | processed 0 | 1 | 9999999998.99+0.00=9999999998.99 9999999998.99 0.00 ok",
  "d-owed-too-large=item refused | failed | 1 | ",
  "d-sum-too-large=item refused | failed | 1 | ",
  "d-held-too-large=item refused | failed | 1 | ",
  "d-tolerance-too-large=item refused | failed | 1 | ",
  "e-unauthorized=source refused | failed | 1 | ",
  "e-limited=source refused | failed | 1 | ",
  "e-down=source refused | failed | 1 | ",
  "e-not-json=source refused | failed | 1 | ",
  "e-null=source refused | failed | 1 | ",
  "e-null-entry=source refused | failed | 1 | ",
  "e-hung-up=source refused | failed | 1 | ",
  "e-back=ran 1 1 0 10.00 10.00 0.00 | processed 0 | 1 | 10.00+0.00=10.00 10.00 0.00 ok",
  "f-no-list=source refused | 1 | ",
  "f-no-amount=source refused | 1 | ",
  "f-part-cent=source refused | 1 | ",
  "f-silent=source refused | 1 | ",
  "f-back=ran 1 1 0 10.00 10.00 0.00 | processed 0 | 1 | 10.00+0.00=10.00 10.00 0.00 ok",
  "g-no-payouts=database refused | failed | 1 | ",
  "g-back=ran 1 1 0 10.00 10.00 0.00 | processed 0 | 1 | 10.00+0.00=10.00 10.00 0.00 ok",
  "h-native=ran 1 1 0 10.00 10.00 0.00",
  "h-incumbent-waits=processed 0",
  "h-incumbent=processed 0",
  "h-native-waits=not due",
  "h-news=10.00+0.00=10.00 10.00 0.00 ok; 10.00+0.00=10.00 10.00 0.00 ok",
];
