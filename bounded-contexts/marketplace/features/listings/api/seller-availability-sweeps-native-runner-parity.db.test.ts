import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { composeModuleSchemaSql, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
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
import { module as marketplaceModule } from "../../../index";
import {
  createMarketplaceSellerAvailabilityRestoreSweepRunners,
  createMarketplaceSellerAwayWindowStartSweepRunners,
} from "../../../support/runtime-support/worker-jobs";

const name = "marketplace_seller_availability_sweeps_runner_parity";
const jobs = {
  restore: "marketplace.seller-availability-restore-sweep",
  away: "marketplace.seller-away-window-start-sweep",
} as const;
type Job = keyof typeof jobs;
const availability = "marketplace.seller-listing-availability.";
const channel = "platform_event_store_commits";
const intervalMs = 300_000;
const roles = ["seller_availability_target_writer", "seller_availability_lease_writer"] as const;
const schemas = [
  "seller_availability_native",
  "seller_availability_control",
  "seller_availability_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_SELLER_AVAILABILITY_SWEEPS_RUNNER_URL,
    marker = process.env.MARKETPLACE_SELLER_AVAILABILITY_SWEEPS_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_SELLER_AVAILABILITY_SWEEPS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_SELLER_AVAILABILITY_SWEEPS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_seller_availability_sweeps_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_seller_availability_sweeps_runner_parity$/u.test(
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
    throw new Error("invalid marketplace seller availability sweeps runner fixture");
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
          [name, "marketplace-seller-availability-sweeps-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A sweep reads the due rows, and reads and appends to the sellers' streams.
  await native.query(`GRANT SELECT ON marketplace_seller_listing_availability_pages TO seller_availability_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO seller_availability_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO seller_availability_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO seller_availability_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO seller_availability_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO seller_availability_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of a job, over this target and control plane. */
function incumbent(job: Job, target: PgTransactionalPool, control: PgTransactionalPool) {
  const input = {
    services: { marketplace: marketplaceModule.createServices(createProjectionAwarePool(target), {}) },
    config: { sellerAvailabilityRestoreSweepIntervalMs: intervalMs, sellerAwayWindowStartSweepIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  const runners =
    job === "restore"
      ? createMarketplaceSellerAvailabilityRestoreSweepRunners(input)
      : createMarketplaceSellerAwayWindowStartSweepRunners(input);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: jobs[job], kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, job: Job, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + jobs[job], ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the sweep's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and times. A side is
// restored at the sweep's own time, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_id LIKE 'evt_seed_%' THEN payload ELSE payload-'enabledAt' END)::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|moved|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        event_id LIKE 'evt_seed_%' OR NOT payload ? 'enabledAt' OR (payload->>'enabledAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'enabledAt')::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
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
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (job: Job, input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-seller-availability-runner-"));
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
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, job, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("marketplace seller availability runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("restore")).toBe("pass refused");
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
  "restores sellers and starts their away windows natively with the incumbent's claims, due rows, appended events, stream heads, failures, wakes and handback",
  async () => {
    if (!config) throw new Error("missing marketplace seller availability fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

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
        tenantId: "tnt_seller_availability_fixture",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const seller = (id: string) => "marketplace.seller-listing-availability-acc_" + id;
      // The same stored fact, id included, on a seller's stream of both targets.
      let seeds = 0;
      const stored = async (id: string, type: string, payload: JsonObject = {}) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId: seller(id),
            expectedVersion: "any",
            context,
            events: [{ eventId, eventType: availability + type, payload: { accountId: "acc_" + id, ...payload } }],
          });
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      // The seller's row, as the projection may have left it a while ago.
      const page = (id: string, row: Record<string, unknown>) => {
        const names = ["account_id", ...Object.keys(row)];
        return onBoth(
          `INSERT INTO marketplace_seller_listing_availability_pages (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
          ["acc_" + id, ...Object.values(row)],
        );
      };
      const gone = (...ids: string[]) =>
        onBoth("DELETE FROM marketplace_seller_listing_availability_pages WHERE account_id=ANY($1::text[])", [
          ids.map((id) => "acc_" + id),
        ]);
      const away = (at: string | null, reasonCategory: string | null = "travel") => ({
        reasonCategory,
        availableAgainOn: at?.slice(0, 10) ?? null,
        availableAgainAt: at,
        disabledAt: "2026-11-01T00:00:00.000Z",
        disabledBy: "seller",
      });
      const listingsDue = (at: string) => ({ status: "unavailable", available_again_at: at });
      const offersDue = (at: string) => ({ offers_status: "unavailable", offers_available_again_at: at });
      const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
      const window = async (
        id: string,
        startsAt: string,
        endsAt: string | null,
        scope: string | undefined,
        reasonCategory: string | null = "travel",
      ) => {
        const scheduled = { startsAt, endsAt, reasonCategory, scheduledAt: "2026-11-02T00:00:00.000Z" };
        await stored(id, "away-window-scheduled", scope === undefined ? scheduled : { ...scheduled, scope });
        await page(id, {
          away_window_starts_at: startsAt,
          away_window_ends_at: endsAt,
          away_window_reason_category: reasonCategory,
          away_window_scope: scope ?? "listings",
        });
      };

      const ts = async (job: Job, db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, job, "seller-availability-incumbent", () => incumbent(job, db, c).runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ minted: true, one_time: true, stamped: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What a sweep appended since the last look.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => event.performed_by_user_id === "usr_identity_system");
        seen = rows.length;
        return fresh
          .map((event) => {
            const id = String(event.stream_id).slice(seller("").length);
            return id + " " + String(event.event_type).slice(availability.length);
          })
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native sweep and the incumbent's over the same facts.
        const both = async (tag: string, job: Job) => {
          const receipt = await probe(job);
          note(tag, [receipt, await ts(job), await news()].join(" | "));
          await parity();
        };

        // One worker runs a sweep at a time, at most once in its interval.
        note("a-contended", await leased(control, "restore", "another-worker", () => probe("restore")));
        for (const job of ["restore", "away"] as const) {
          await both("a-first-" + job, job);
          await both("a-again-" + job, job);
        }
        const shorter = await probe("away", { interval: 1 });
        note("a-shorter", shorter);
        await parity();
        console.info("a: claims");

        // Sides due now, in the order they came due, each once: also both at
        // once, one the seller has restored, moved or never took away since the
        // row was read, and one from before a stored resume instant existed.
        await stored("both", "disabled", away(at(3)));
        await stored("both", "offers-disabled", away(at(3), null));
        await page("both", { ...listingsDue(at(3)), ...offersDue(at(3)) });
        await stored("listings", "disabled", away(at(1)));
        await page("listings", { ...listingsDue(at(1)), ...offersDue("2999-01-01T00:00:00.000Z") });
        await stored("offers", "offers-disabled", away(at(2)));
        await page("offers", { ...offersDue(at(2)), status: "unavailable" });
        await stored("resumed", "disabled", away(at(4)));
        await stored("resumed", "enabled", { enabledAt: at(5), enabledBy: "seller" });
        await page("resumed", listingsDue(at(4)));
        await stored("moved", "disabled", away(at(4)));
        await stored("moved", "disabled", away("2999-01-01T00:00:00.000Z"));
        await page("moved", listingsDue(at(4)));
        await stored("open-ended", "disabled", { reasonCategory: "travel", availableAgainOn: "2026-12-01" });
        await page("open-ended", listingsDue(at(4)));
        await page("no-stream", listingsDue(at(4)));
        await stored("future", "disabled", away("2999-01-01T00:00:00.000Z"));
        await page("future", listingsDue("2999-01-01T00:00:00.000Z"));
        await stored("microseconds", "disabled", away("2026-12-01T10:06:00.123Z"));
        await page("microseconds", listingsDue("2026-12-01T10:06:00.123Z"));
        await comeDue();
        await both("b-restored", "restore");
        const instants = `SELECT count(DISTINCT payload->>'enabledAt')::int AS n FROM event_store_events WHERE performed_by_user_id='usr_identity_system'`;
        expect([await all(native, instants), await all(inc, instants)]).toEqual([[{ n: 1 }], [{ n: 1 }]]);
        await comeDue();
        await both("b-stale-rows", "restore");
        await onBoth("DELETE FROM marketplace_seller_listing_availability_pages");
        await onBoth(
          `INSERT INTO marketplace_seller_listing_availability_pages (account_id,status,available_again_at)
            SELECT 'acc_many_'||n,'unavailable',$1 FROM generate_series(1,101) n`,
          [at(1)],
        );
        await comeDue();
        await both("b-hundred", "restore");
        await onBoth("DELETE FROM marketplace_seller_listing_availability_pages");
        console.info("b: due restores");

        // Windows that have started, dated from their own start.
        await window("w-listings", at(1), "2030-01-10T05:00:00.000Z", "listings");
        await window("w-offers", at(2), null, "offers", null);
        await window("w-both", "2026-12-01T10:03:00.500Z", "2030-01-10T05:00:00.250Z", "both");
        await window("w-unscoped", at(4), null, undefined);
        await window("w-over", at(5), at(6), "both");
        await window("w-cancelled", at(5), null, "both");
        await stored("w-cancelled", "away-window-cancelled", { cancelledAt: at(5) });
        await window("w-replaced", at(5), null, "both");
        await stored("w-replaced", "away-window-scheduled", {
          startsAt: "2999-01-01T00:00:00.000Z",
          endsAt: null,
          reasonCategory: "travel",
          scheduledAt: at(5),
          scope: "both",
        });
        await window("w-reason", at(5), null, "both");
        await onBoth(
          "UPDATE marketplace_seller_listing_availability_pages SET away_window_reason_category='other' WHERE account_id='acc_w-reason'",
        );
        await stored("w-standing", "disabled", away("2030-01-10T05:00:00.000Z"));
        await window("w-standing", at(6), "2030-01-10T05:00:00.000Z", "both");
        await window("w-later", "2999-01-01T00:00:00.000Z", null, "both");
        await comeDue();
        await both("c-started", "away");
        await comeDue();
        await both("c-stale-rows", "away");
        await onBoth("DELETE FROM marketplace_seller_listing_availability_pages");
        console.info("c: started windows");

        // A sweep stops at the first seller it cannot serve. Those before it
        // stand, those after it wait, and it is not recorded as completed.
        await window("d-first", at(1), null, "both");
        await window("d-backwards", at(3), at(2), "both");
        await window("d-last", at(4), null, "listings");
        await comeDue();
        await both("d-refused", "away");
        await both("d-waits", "away");
        await gone("d-first", "d-backwards");
        await comeDue();
        await both("d-mended", "away");
        await gone("d-last");
        for (const [n, id] of ["e-first", "e-unknown", "e-last"].entries()) {
          await stored(id, "disabled", away(at(n)));
          await page(id, listingsDue(at(n)));
        }
        await stored("e-unknown", "renamed");
        await comeDue();
        await both("e-refused", "restore");
        await gone("e-first", "e-unknown");
        await comeDue();
        await both("e-mended", "restore");
        await gone("e-last");
        console.info("d, e: a seller a sweep cannot serve");

        // An append the database refuses takes the whole seller's change with it.
        await window("f", at(1), null, "both");
        await onBoth(`CREATE FUNCTION refuse_offers() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN IF NEW.event_type LIKE '%.offers-disabled' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
        await onBoth(
          "CREATE TRIGGER refuse_offers BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION refuse_offers()",
        );
        await comeDue();
        await both("f-refused", "away");
        await onBoth("DROP TRIGGER refuse_offers ON event_store_events; DROP FUNCTION refuse_offers()");
        await comeDue();
        await both("f-mended", "away");
        await gone("f");
        console.info("f: one seller, one transaction");

        // The seller acts between the sweep's read and its append.
        await stored("g", "disabled", away(at(1)));
        await page("g", listingsDue(at(1)));
        const raced = async (db: PgTransactionalPool, sweep: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT 'evt_moved',$1,moved.current_version,'tnt_other','marketplace','marketplace.seller-listing-availability',$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
              [seller("g"), availability + "enabled", JSON.stringify({ accountId: "acc_g" })],
            );
            const pass = sweep();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the append never waited for the seller's stream");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query("COMMIT");
            return await pass;
          } catch (error) {
            await held.query("ROLLBACK");
            throw error;
          } finally {
            held.release();
          }
        };
        await comeDue();
        const lost = await raced(native, () => probe("restore"));
        note("g-raced", [lost, await raced(inc, () => ts("restore")), await news()].join(" | "));
        await parity();
        await comeDue();
        await both("g-again", "restore");
        await gone("g");
        console.info("g: a seller who acted meanwhile keeps their choice");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await window("h", at(1), null, "both");
        await comeDue();
        await drainWakes();
        note("h-woke", await probe("away", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("away");
        const strip = (all: unknown[]) => all.map((wake) => ({ ...(wake as object), correlationId: "own" }));
        expect(strip(nativeWakes)).toEqual(strip(await drainWakes()));
        expect(nativeWakes).toHaveLength(1);
        await news();
        await parity();
        await gone("h");
        console.info("h: commit wakes");

        // Both workers know the job during a handover, and one runs each interval.
        await stored("i", "disabled", away(at(1)));
        await page("i", listingsDue(at(1)));
        await comeDue();
        note("i-native", await probe("restore"));
        note("i-incumbent-waits", await ts("restore", native, control));
        await comeDue();
        note("i-incumbent", await ts("restore", native, control));
        note("i-native-waits", await probe("restore"));
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts("restore");
        }
        await parity();
        console.info("i: handover and handback");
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

// What the native sweep read as due, ran and changed; what the incumbent's processed; what the native one appended.
const RECEIPTS = [
  "a-contended=contended",
  "a-first-restore=ran 0 0 0 | processed 0 | ",
  "a-again-restore=not due | processed 0 | ",
  "a-first-away=ran 0 0 0 | processed 0 | ",
  "a-again-away=not due | processed 0 | ",
  "a-shorter=not due",
  "b-restored=ran 9 9 5 | processed 9 | listings enabled; offers offers-enabled; both enabled; both offers-enabled; microseconds enabled",
  "b-stale-rows=ran 9 9 0 | processed 9 | ",
  "b-hundred=ran 100 100 0 | processed 100 | ",
  "c-started=ran 9 9 6 | processed 9 | w-listings disabled; w-offers offers-disabled; w-both disabled; w-both offers-disabled; w-unscoped disabled; w-over disabled; w-over offers-disabled; w-standing offers-disabled",
  "c-stale-rows=ran 9 9 0 | processed 9 | ",
  "d-refused=item refused | failed | d-first disabled; d-first offers-disabled",
  "d-waits=not due | processed 0 | ",
  "d-mended=ran 1 1 1 | processed 1 | d-last disabled",
  "e-refused=item refused | failed | e-first enabled",
  "e-mended=ran 1 1 1 | processed 1 | e-last enabled",
  "f-refused=item refused | failed | ",
  "f-mended=ran 1 1 1 | processed 1 | f disabled; f offers-disabled",
  "g-raced=database refused | failed | ",
  "g-again=ran 1 1 0 | processed 1 | ",
  "h-woke=ran 1 1 1",
  "i-native=ran 1 1 1",
  "i-incumbent-waits=processed 0",
  "i-incumbent=processed 1",
  "i-native-waits=not due",
];
