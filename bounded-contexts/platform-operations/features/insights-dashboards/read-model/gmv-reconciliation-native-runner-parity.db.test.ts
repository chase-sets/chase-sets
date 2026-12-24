import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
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
import { module as pricingModule } from "@chase-sets/pricing";
import { module as settlementModule } from "@chase-sets/settlement";
import { module as platformOperations } from "../../../index";

const name = "platform_operations_gmv_reconciliation_runner_parity";
const job = "platform-operations.gmv-reconciliation";
const intervalMs = 86_400_000;
const roles = [
  "gmv_reconciliation_target_writer",
  "gmv_reconciliation_lease_writer",
  "gmv_reconciliation_pricing_reader",
  "gmv_reconciliation_settlement_reader",
] as const;
/** Each role's own schema, then the incumbent's two. Both runtimes read the same Pricing and Settlement. */
const schemas = [
  "gmv_reconciliation_native",
  "gmv_reconciliation_control",
  "gmv_reconciliation_pricing",
  "gmv_reconciliation_settlement",
  "gmv_reconciliation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.GMV_RECONCILIATION_RUNNER_URL,
    marker = process.env.GMV_RECONCILIATION_RUNNER_MARKER,
    binary = process.env.GMV_RECONCILIATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.GMV_RECONCILIATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/platform_operations_gmv_reconciliation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/platform_operations_gmv_reconciliation_runner_parity$/u.test(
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
    throw new Error("invalid GMV reconciliation runner fixture");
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
          [name, "gmv-reconciliation-runner-parity:" + marker, roles, major],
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
  const [native, inc] = [pool("gmv_reconciliation_native"), pool("gmv_reconciliation_incumbent")];
  const [control, otherControl] = [pool("gmv_reconciliation_control"), pool("incumbent_control")];
  const [pricing, settlement] = [pool("gmv_reconciliation_pricing"), pool("gmv_reconciliation_settlement")];
  // Each context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(platformOperations, target);
  await bootstrapContextDatabase(pricingModule, pricing);
  await bootstrapContextDatabase(settlementModule, settlement);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query("GRANT INSERT ON platform_operations_gmv_reconciliation_runs TO gmv_reconciliation_target_writer");
  await pricing.query("GRANT SELECT ON pricing_platform_daily_rollups TO gmv_reconciliation_pricing_reader");
  await settlement.query("GRANT SELECT ON settlement_ledger_entry_pages TO gmv_reconciliation_settlement_reader");
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO gmv_reconciliation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO gmv_reconciliation_lease_writer`);
  return { native, control, inc, otherControl, pricing, settlement, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(
  target: PgTransactionalPool,
  control: PgTransactionalPool,
  { pricing, settlement }: Readonly<{ pricing: PgTransactionalPool; settlement: PgTransactionalPool }>,
) {
  const runners = platformOperations.workerJobFactories.createPlatformOperationsGmvReconciliationRunners({
    services: {
      "platform-operations": platformOperations.createServices(createProjectionAwarePool(target), {}),
      // The month's total asks neither of its ports.
      pricing: pricingModule.createServices(createProjectionAwarePool(pricing), {
        commercialTermsResolver: { resolveListingTerms: async () => null } as never,
        channelConnectionIdentityReader: { resolve: async () => null },
      }),
      settlement: settlementModule.createServices(createProjectionAwarePool(settlement), {}),
    },
    config: { gmvReconciliationIntervalMs: intervalMs },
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
    `SELECT year_month,tape_gmv_amount::text AS trades,ledger_sale_amount::text AS ledger,delta_amount::text AS delta,
        delta_ratio::text AS ratio,status,reconciliation_run_id ~ '^gmvrec_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        started_at BETWEEN now()-interval '10 minutes' AND completed_at AND completed_at<=now()+interval '1 minute' AS recent,
        date_trunc('milliseconds',started_at)=started_at AND date_trunc('milliseconds',completed_at)=completed_at AS whole
        FROM platform_operations_gmv_reconciliation_runs ORDER BY completed_at,reconciliation_run_id`,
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
  work: (probe: (interval?: number) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "gmv-reconciliation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, pricing, settlement] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ target, control, pricing, settlement, marker: config.marker, interval }));
        if (!(await done)) throw new Error("GMV reconciliation runner exited without receipt");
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
  "reconciles last month's trades with the ledger natively with the incumbent's totals, band, rounding, refusals and handback",
  async () => {
    if (!config) throw new Error("missing GMV reconciliation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords, ...sources } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const { pricing, settlement } = sources;
      // The last month to end in UTC, the first days around it and its own name.
      const today = new Date();
      const month = (offset: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
      const [start, end] = [month(-1), month(0)];
      const day = (date: Date, offset = 0) => new Date(date.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
      const last = start.toISOString().slice(0, 7);

      await settlement.query(
        `INSERT INTO settlement_wallet_pages (account_id,currency_code,pending_balance_amount,available_balance_amount,total_credited_amount,total_debited_amount)
          VALUES ('acc_seller','USD',0,0,0,0)`,
      );
      let entries = 0;
      type Entry = { kind?: string; direction?: string; at?: string };
      /** What the two contexts hold: each day's trades, and the ledger's entries. */
      const hold = async (days: Record<string, string>, credits: [string, Entry?][] = []) => {
        await pricing.query("DELETE FROM pricing_platform_daily_rollups");
        await settlement.query("DELETE FROM settlement_ledger_entry_pages");
        for (const [on, amount] of Object.entries(days))
          await pricing.query(
            "INSERT INTO pricing_platform_daily_rollups (day,gmv_amount,updated_at) VALUES ($1,$2,now())",
            [on, amount],
          );
        for (const [amount, { kind = "sale", direction = "credit", at = start.toISOString() } = {}] of credits)
          await settlement.query(
            `INSERT INTO settlement_ledger_entry_pages (ledger_entry_id,account_id,kind,direction,amount,currency_code,funds_status,posted_at,updated_at)
              VALUES ($1,'acc_seller',$2,$3,$4,'USD','available',$5,now())`,
            [`led_${++entries}`, kind, direction, amount, at],
          );
      };

      const ts = async (db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "job:" + job, "gmv-reconciliation-incumbent", () => incumbent(db, c, sources).runOnce({} as never))).processed}`;
        } catch (error) {
          console.info("incumbent failed: " + (error instanceof Error ? error.message : "unknown"));
          return "failed";
        }
      };
      async function parity() {
        const runs = await recorded(native);
        expect(runs).toEqual(await recorded(inc));
        for (const run of runs)
          expect(run).toMatchObject({ year_month: last, minted: true, recent: true, whole: true });
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // The runs recorded since the last look: both totals, their delta and ratio, and the status.
      let seen = 0;
      const news = async () => {
        const fresh = (await recorded(native)).slice(seen);
        seen += fresh.length;
        return fresh
          .map((run) => `${run.trades} ${run.ledger} ${run.delta} ${run.ratio ?? "none"} ${run.status}`)
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native job and the incumbent's over the same totals.
        const both = async (tag: string) => {
          note(tag, [await probe(), await ts(), await news()].join(" | "));
          await parity();
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };

        // One worker runs the job at a time, at most once in its interval. A
        // month without trades or sales is recorded too.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe(60_000));
        await parity();
        console.info("a: schedule");

        // The whole of the last month in both, and nothing either side of it.
        const before = new Date(start.getTime() - 1).toISOString();
        const latest = new Date(end.getTime() - 1).toISOString();
        await hold(
          { [day(start, -1)]: "7000.00", [day(start)]: "600.10", [day(end, -1)]: "399.90", [day(end)]: "8000.00" },
          [
            ["450.25"],
            ["499.75", { at: latest }],
            ["5000.00", { at: before }],
            ["6000.00", { at: end.toISOString() }],
            ["30.00", { direction: "debit" }],
            ["40.00", { kind: "refund" }],
            ["50.00", { kind: "bonus-credit" }],
          ],
        );
        await again("b-month");
        // A later run of the same month is its own record.
        await again("b-same");
        console.info("b: the month");

        // On the band's edges, a cent past each, and ties to the fourth place.
        for (const [tag, trades, ledger] of [
          ["c-equal", "1000.00", "1000.00"],
          ["c-above", "1000.00", "1000.01"],
          ["c-far-above", "0.10", "999.99"],
          ["c-below", "1000.00", "600.00"],
          ["c-far-below", "1000.00", "599.99"],
          ["c-unsold", "1000.00", undefined],
          ["c-tie", "32.00", "31.00"],
          ["c-tie-above", "32.00", "33.00"],
          ["c-double", "0.30", "0.10"],
          ["c-large", "999999999999.99", "9999999999.99"],
          ["c-no-trades", undefined, "10.00"],
          ["c-not-a-number", "NaN", "1.00"],
        ] as const) {
          await hold(trades ? { [day(start)]: trades } : {}, ledger ? [[ledger]] : []);
          await again(tag);
        }
        console.info("c: band and rounding");

        // A ratio its column cannot hold, and a month too large for its total.
        await hold({ [day(start)]: "0.01" }, [["1000.00"]]);
        await again("d-ratio-too-large");
        await hold({ [day(start)]: "999999999999.99", [day(start, 1)]: "0.01" });
        await again("d-total-too-large");
        console.info("d: overflow");

        // A context that cannot be read records nothing, and the next pass does.
        await hold({ [day(start)]: "100.00" }, [["95.00"]]);
        for (const [tag, db, table] of [
          ["e-no-pricing", pricing, "pricing_platform_daily_rollups"],
          ["e-no-settlement", settlement, "settlement_ledger_entry_pages"],
        ] as const) {
          await db.query(`ALTER TABLE ${table} RENAME TO gone`);
          await again(tag);
          await db.query(`ALTER TABLE gone RENAME TO ${table}`);
        }
        await again("e-back");
        // The native job waits four seconds for a context; the incumbent has no such limit.
        await comeDue();
        await withPgTransaction(settlement, async (held) => {
          await held.query("LOCK TABLE settlement_ledger_entry_pages IN ACCESS EXCLUSIVE MODE");
          const began = performance.now();
          note("e-held", await probe());
          const waited = performance.now() - began;
          // The lock is still held here, so only the limit can have ended the wait, and
          // not an earlier refusal.
          expect(waited).toBeGreaterThan(3_900);
        });
        note("e-held-news", await news());
        await again("e-released");
        console.info("e: refused reads");

        // Both workers know the job during a handover, and one runs each interval.
        await comeDue();
        note("f-native", await probe());
        note("f-incumbent-waits", await ts(native, control));
        await comeDue();
        note("f-incumbent", await ts(native, control));
        note("f-native-waits", await probe());
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts();
        }
        note("f-news", await news());
        await parity();
        console.info("f: handover and handback");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, ran and recorded; what the incumbent counted; the runs the native one recorded.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 1 1 1 | processed 1 | 0.00 0.00 0.00 none ok",
  "a-again=not due | processed 0 | ",
  "a-shorter=not due",
  "b-month=ran 1 1 1 | processed 1 | 1000.00 950.00 50.00 0.0500 ok",
  "b-same=ran 1 1 1 | processed 1 | 1000.00 950.00 50.00 0.0500 ok",
  "c-equal=ran 1 1 1 | processed 1 | 1000.00 1000.00 0.00 0.0000 ok",
  "c-above=ran 1 1 1 | processed 1 | 1000.00 1000.01 -0.01 0.0000 drift-alarm",
  "c-far-above=ran 1 1 1 | processed 1 | 0.10 999.99 -999.89 -9998.9000 drift-alarm",
  "c-below=ran 1 1 1 | processed 1 | 1000.00 600.00 400.00 0.4000 ok",
  "c-far-below=ran 1 1 1 | processed 1 | 1000.00 599.99 400.01 0.4000 drift-alarm",
  "c-unsold=ran 1 1 1 | processed 1 | 1000.00 0.00 1000.00 1.0000 drift-alarm",
  "c-tie=ran 1 1 1 | processed 1 | 32.00 31.00 1.00 0.0313 ok",
  "c-tie-above=ran 1 1 1 | processed 1 | 32.00 33.00 -1.00 -0.0313 drift-alarm",
  "c-double=ran 1 1 1 | processed 1 | 0.30 0.10 0.20 0.6667 drift-alarm",
  "c-large=ran 1 1 1 | processed 1 | 999999999999.99 9999999999.99 990000000000.00 0.9900 drift-alarm",
  "c-no-trades=ran 1 1 1 | processed 1 | 0.00 10.00 -10.00 none drift-alarm",
  "c-not-a-number=ran 1 1 1 | processed 1 | NaN 1.00 NaN NaN ok",
  "d-ratio-too-large=item refused | failed | ",
  "d-total-too-large=source refused | failed | ",
  "e-no-pricing=source refused | failed | ",
  "e-no-settlement=source refused | failed | ",
  "e-back=ran 1 1 1 | processed 1 | 100.00 95.00 5.00 0.0500 ok",
  "e-held=source refused",
  "e-held-news=",
  "e-released=ran 1 1 1 | processed 1 | 100.00 95.00 5.00 0.0500 ok",
  "f-native=ran 1 1 1",
  "f-incumbent-waits=processed 0",
  "f-incumbent=processed 1",
  "f-native-waits=not due",
  "f-news=100.00 95.00 5.00 0.0500 ok; 100.00 95.00 5.00 0.0500 ok",
];
