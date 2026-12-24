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
import { module as channels } from "../../../index";

const name = "channels_ebay_receipt_expiry_runner_parity";
const job = "channels.ebay-account-deletion-receipt-expiry";
const intervalMs = 1_800_000;
const roles = ["ebay_receipt_expiry_target_writer", "ebay_receipt_expiry_lease_writer"] as const;
const schemas = [
  "ebay_receipt_expiry_native",
  "ebay_receipt_expiry_control",
  "ebay_receipt_expiry_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNELS_EBAY_RECEIPT_EXPIRY_RUNNER_URL,
    marker = process.env.CHANNELS_EBAY_RECEIPT_EXPIRY_RUNNER_MARKER,
    binary = process.env.CHANNELS_EBAY_RECEIPT_EXPIRY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_RECEIPT_EXPIRY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_receipt_expiry_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_receipt_expiry_runner_parity$/u.test(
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
    throw new Error("invalid channels ebay receipt expiry runner fixture");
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
          [name, "channels-ebay-receipt-expiry-runner-parity:" + marker, roles, major],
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
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Channels' whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(channels, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // FOR UPDATE needs UPDATE; the completions go with their receipt, under their own table's owner.
  await native.query(
    "GRANT SELECT,UPDATE,DELETE ON channels_ebay_account_deletion_receipts TO ebay_receipt_expiry_target_writer",
  );
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_receipt_expiry_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_receipt_expiry_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own runner of the job over this target and control plane, as a worker that just started has it. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = channels.workerJobFactories.createChannelsEbayAccountDeletionReceiptExpiryRunners({
    services: {
      channels: channels.createServices(createProjectionAwarePool(target), {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      }),
    },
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
const kept = async (db: PgQueryable) => ({
  receipts: await all(db, "SELECT * FROM channels_ebay_account_deletion_receipts ORDER BY notification_id"),
  completions: await all(
    db,
    "SELECT * FROM channels_ebay_account_deletion_completions ORDER BY notification_id,connection_id",
  ),
});
// The row count of every table: a sweep that wrote anywhere else would show.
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
/** When the job runs again: an interval or at most a minute after its last start, and whether that run completed. */
const schedule = async (db: PgQueryable) => {
  const rows = await all(
    db,
    `SELECT CASE next_run_at-last_started_at WHEN interval_ms*interval '1 millisecond' THEN 'interval'
          WHEN interval '1 minute' THEN 'minute' ELSE 'other' END AS next,
        interval_ms,coalesce(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners WHERE runner_name=$1`,
    [job],
  );
  return rows.map((row) => `${String(row.next)} ${row.completed ? "completed" : "unfinished"}`).join();
};

type ProbeInput = { interval?: number };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-receipt-expiry-runner-"));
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
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("channels ebay receipt expiry runner exited without receipt");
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
  "deletes expired receipts natively with the incumbent's rows, batches, locked rows, refusals, retries and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay receipt expiry fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const anchor = Date.now();
      /** Receipts that expired this many seconds ago, or expire that long from now if it is negative. */
      const receipts = async (prefix: string, count: number, expired: number) => {
        const expires = new Date(anchor - expired * 1000).toISOString();
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO channels_ebay_account_deletion_receipts
              SELECT $1||n,'MARKETPLACE_ACCOUNT_DELETION','2026-11-01T00:00:00.000Z','2026-11-01T00:00:01.000Z',1,'key-1',
                'v1:ebay-subject-root-v1:'||repeat('a',64),decode(repeat('01',12),'hex'),decode('02','hex'),decode(repeat('03',16),'hex'),
                $3::timestamptz-interval '30 days',$3::timestamptz FROM generate_series(1,$2::int) AS n`,
            [prefix, count, expires],
          );
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      /** The incumbent's worker calls its runner again for as long as it asks to be. */
      const ts = async (db = inc, c = otherControl) => {
        try {
          return await leased(c, "job:" + job, "receipt-expiry-incumbent", async () => {
            const runner = incumbent(db, c);
            let processed = 0;
            let result;
            do {
              result = await runner.runOnce({} as never);
              processed += result.processed;
            } while (runner.rescheduleOnCompletion?.(result));
            return `processed ${processed}`;
          });
        } catch {
          return "failed";
        }
      };
      const parity = async () => {
        expect(await kept(native)).toEqual(await kept(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query(
            `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
              WHERE runner_name=$1 AND next_run_at>now()`,
            [job],
          );
      };
      const said: string[] = [];
      const note = (label: string, value: string) => said.push(`${label}=${value}`);
      /** Holds a transaction open on both targets while the work runs. */
      const during = async (sql: string, work: () => Promise<void>) => {
        const held = [await native.connect(), await inc.connect()];
        try {
          for (const client of held) {
            await client.query("BEGIN");
            await client.query(sql);
          }
          await work();
        } finally {
          for (const client of held) {
            await client.query("ROLLBACK");
            client.release();
          }
        }
      };
      await withProbe(config, passwords, async (probe) => {
        const both = async (label: string) => {
          note(label, [await probe(), await schedule(control), await ts(), await schedule(otherControl)].join(" | "));
          await parity();
        };

        // The job's one lease, and an interval claimed once.
        await leased(control, "job:" + job, "another-worker", async () => note("a-contended", await probe()));
        await both("a-empty");
        note("a-again", await probe());
        note("a-shorter", await probe({ interval: 1000 }));

        // What has expired goes with what was done about it; the rest stays.
        await receipts("b_old_", 3, 86_400);
        await receipts("b_just_", 1, 1);
        await receipts("b_kept_", 2, -3600);
        await onBoth(
          `INSERT INTO channels_ebay_account_deletion_completions
            SELECT notification_id,'conn_1','2026-11-02T00:00:00Z','unconfirmed' FROM channels_ebay_account_deletion_receipts
            WHERE notification_id IN ('b_old_1','b_kept_1')`,
        );
        note("b-not-due", await probe());
        await comeDue();
        await both("b-expired");
        expect(await kept(native)).toMatchObject({
          receipts: [{ notification_id: "b_kept_1" }, { notification_id: "b_kept_2" }],
          completions: [{ notification_id: "b_kept_1" }],
        });

        // One run goes on until none are left.
        await receipts("c_", 1501, 60);
        await comeDue();
        await both("c-batches");

        // A row another session holds keeps the run unfinished, and due within a minute.
        await receipts("d_", 3, 60);
        await comeDue();
        await during(
          "SELECT 1 FROM channels_ebay_account_deletion_receipts WHERE notification_id='d_2' FOR UPDATE",
          () => both("d-locked"),
        );
        note("d-waits", await probe());
        await comeDue();
        await both("d-released");
        note("d-done", await probe());

        // A failed run is due again within a minute too.
        await receipts("e_", 2, 60);
        await comeDue();
        await during("LOCK TABLE channels_ebay_account_deletion_receipts IN ACCESS EXCLUSIVE MODE", async () => {
          note(
            "e-table-locked",
            [await probe(), await schedule(control), await ts(), await schedule(otherControl)].join(" | "),
          );
        });
        await parity();
        await comeDue();
        await onBoth("ALTER TABLE channels_ebay_account_deletion_receipts RENAME COLUMN expires_at TO expired_at");
        note(
          "e-refused",
          [await probe(), await schedule(control), await ts(), await schedule(otherControl)].join(" | "),
        );
        await onBoth("ALTER TABLE channels_ebay_account_deletion_receipts RENAME COLUMN expired_at TO expires_at");
        await parity();
        await comeDue();
        await both("e-mended");

        // Both workers know the job during a handover. The incumbent sweeps when it
        // starts, whatever the schedule says, and leaves the next run an interval away.
        await receipts("f_", 2, 60);
        note("f-incumbent", [await ts(native, control), await schedule(control)].join(" | "));
        await ts();
        await parity();
        await receipts("g_", 2, 60);
        await comeDue();
        note("g-incumbent", [await ts(native, control), await schedule(control)].join(" | "));
        note("g-native-waits", await probe());
        await ts();
        await parity();
        await receipts("h_", 2, 60);
        await comeDue();
        await both("h-handback");
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

// What the native pass counted and when it is next due; what the incumbent deleted and when it is.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | interval completed | processed 0 | interval completed",
  "a-again=not due",
  "a-shorter=not due",
  "b-not-due=not due",
  "b-expired=ran 4 4 4 | interval completed | processed 4 | interval completed",
  "c-batches=ran 1501 1501 1501 | interval completed | processed 1501 | interval completed",
  "d-locked=ran 3 2 2 | minute unfinished | processed 2 | interval unfinished",
  "d-waits=not due",
  "d-released=ran 1 1 1 | interval completed | processed 1 | interval completed",
  "d-done=not due",
  "e-table-locked=database refused | minute unfinished | failed | interval unfinished",
  "e-refused=database refused | minute unfinished | failed | interval unfinished",
  "e-mended=ran 2 2 2 | interval completed | processed 2 | interval completed",
  "f-incumbent=processed 2 | interval completed",
  "g-incumbent=processed 2 | interval completed",
  "g-native-waits=not due",
  "h-handback=ran 2 2 2 | interval completed | processed 2 | interval completed",
];
