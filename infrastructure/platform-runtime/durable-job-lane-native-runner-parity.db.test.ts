import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgPoolClient,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { expect, it } from "vitest";
import { platformControlPlaneSchemaSql } from "./control-plane";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "./durable-job-store";
import { createPostgresDurableJobWorkUnitStore, durableJobWorkUnitSchemaSql } from "./durable-job-work-units";
import { parseWorkSignalEnvelope } from "./work-signal-composite";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "./worker-lease";

// What every native lane shares, on tables of its own. Each lane's work has a spec of its own beside its runner.
const name = "durable_job_lane_runner_parity";
const lane = "job:fixture.jobs.lane-1";
const parked = "parked:" + lane;
const tables = {
  jobsTable: "fixture_jobs",
  eventsTable: "fixture_job_events",
  workUnitsTable: "fixture_work_units",
} as const;
/** The lane's own context, the one whose requests reserve what it writes, and the worker's leases. */
const logins = [
  { input: "target", role: "durable_job_lane_target_writer", schema: "durable_job_lane_native" },
  { input: "marketplace", role: "durable_job_lane_terminal_writer", schema: "durable_job_lane_marketplace" },
  { input: "control", role: "durable_job_lane_lease_writer", schema: "durable_job_lane_control" },
] as const;
const incumbentSchema = "incumbent_jobs";

type Data = Record<string, unknown>;

function configuration() {
  const url = process.env.DURABLE_JOB_LANE_RUNNER_URL,
    marker = process.env.DURABLE_JOB_LANE_RUNNER_MARKER,
    binary = process.env.DURABLE_JOB_LANE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DURABLE_JOB_LANE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/durable_job_lane_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/durable_job_lane_runner_parity$/u.test(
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
    throw new Error("invalid durable job lane runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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
  const passwords = logins.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "durable-job-lane-runner-parity:" + marker, logins.map(({ role }) => role), major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    await db.query("CREATE SCHEMA " + incumbentSchema);
    for (const [i, { role, schema }] of logins.entries()) {
      await db.query("CREATE SCHEMA " + schema);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const [native, marketplace, control] = logins.map(({ schema }) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const incumbent = schemaPool(raw, incumbentSchema);
  for (const db of [native, incumbent]) {
    await db.query(durableJobSchemaSql(tables));
    await db.query(durableJobWorkUnitSchemaSql(tables));
  }
  for (const db of [native, marketplace]) await db.query(eventCorePostgresSchemaSql);
  await control.query(platformControlPlaneSchemaSql);
  await marketplace.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  await native.query(`GRANT SELECT,UPDATE ON fixture_jobs,fixture_work_units,event_owner_stream_reservations TO durable_job_lane_target_writer;
        GRANT SELECT,INSERT ON fixture_job_events,event_store_events TO durable_job_lane_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO durable_job_lane_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO durable_job_lane_target_writer`);
  await marketplace.query(`GRANT SELECT,UPDATE ON event_request_terminals,event_owner_stream_reservations TO durable_job_lane_terminal_writer;
        GRANT SELECT ON event_configuration_store_identity TO durable_job_lane_terminal_writer;
        GRANT SELECT,INSERT ON event_store_events TO durable_job_lane_terminal_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO durable_job_lane_terminal_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO durable_job_lane_terminal_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO durable_job_lane_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO durable_job_lane_lease_writer`);
  return { native, marketplace, control, incumbent, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Data>(sql, values)).rows;

const jobsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id AS id,status,progress,result,error_message AS error,claim_owner_id AS owner,claimed_until>now() AS held,attempt_count AS attempts,
        CASE WHEN next_eligible_at>updated_at THEN round(extract(epoch FROM next_eligible_at-updated_at))::int END AS waits,
        started_at IS NOT NULL AS started,completed_at=updated_at AS ended_last FROM fixture_jobs ORDER BY created_at,job_id`,
  );
const unitsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id AS id,state,result,error_message AS error,claim_owner_id AS owner,claim_token IS NOT NULL AS claimed,claimed_until>now() AS held,
        attempt_count AS attempts,completed_at IS NOT NULL AS ended FROM fixture_work_units ORDER BY created_at,job_id,unit_id`,
  );
/** What the readers of each job were told. */
const toldOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id AS id,sequence,event_name,snapshot-'updatedAt'-'completedAt' AS snapshot,
        (snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',created_at) AS at_once
        FROM fixture_job_events ORDER BY job_id,sequence`,
  );

/** All a lane writes in its own tables. */
const rowsOf = (db: PgQueryable) => Promise.all([jobsOf, unitsOf, toldOf].map((read) => read(db)));

type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
  /** Tells work that waits to go on to its end. */
  go: () => void;
  /** Ends its process wherever it is. */
  kill: () => Promise<unknown>;
}>;
type Start = (input?: Readonly<{ stopping?: true; wholeFirst?: true }>) => Pass;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "durable-job-lane-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        logins.map(({ input, role }, i) => {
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
          return [input, u.href];
        }),
      );
      const start: Start = (input = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 45_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 256) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        // It may end before it reads all it is told.
        proc.stdin.on("error", () => {});
        proc.stdin.write(JSON.stringify({ ...urls, marker: config.marker, ...input }) + "\n");
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("durable job lane runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || !/^[\w ]+$/u.test(receipt)) throw new Error("invalid runner receipt");
            return receipt;
          },
          stop: () => void proc.stdin.write("stop\n"),
          go: () => void proc.stdin.write("go\n"),
          kill: () => {
            proc.kill("SIGKILL");
            return done;
          },
        };
      };
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "takes turns with a TypeScript lane over the same jobs and units, whatever stops its work",
  async () => {
    if (!config) throw new Error("missing durable job lane fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as PgPoolClient & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, marketplace, control, incumbent, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const store = createPostgresDurableJobStore<Data, Data, Data>(incumbent, tables);
      const unitStore = createPostgresDurableJobWorkUnitStore<Data, Data, Data, Data, Data>(incumbent, tables, {
        workflowName: "fixture",
      });

      const insert = async (db: PgQueryable, table: string, row: Data) => {
        const names = Object.keys(row);
        const holes = names.map((_, i) => "$" + (i + 1));
        await db.query(`INSERT INTO ${table} (${names.join(",")}) VALUES (${holes.join(",")})`, Object.values(row));
      };
      let asked = 0;
      /** A job the lane may claim, and the units it may have, each with its other columns. */
      const ask = async (id: string, kind: string, payload: Data, row: Data = {}, ...units: Data[]) => {
        const at = new Date(Date.UTC(2026, 11, 1, 10, 0, asked++)).toISOString();
        await insert(native, "fixture_jobs", {
          job_id: id,
          job_kind: kind,
          status: "queued",
          payload,
          event_context: {
            tenantId: "tnt_lane_fixture",
            audit: { performedByUserId: "usr_asker", forAccountId: "acc_seller" },
          },
          next_eligible_at: at,
          created_at: at,
          updated_at: at,
          ...row,
        });
        for (const [i, unit] of units.entries())
          await insert(native, "fixture_work_units", {
            job_id: id,
            unit_id: "unit_" + (i + 1),
            state: "queued",
            created_at: at,
            updated_at: at,
            ...unit,
          });
      };
      /** As when the wait of a job has passed. */
      const due = (id: string) => native.query("UPDATE fixture_jobs SET next_eligible_at=now() WHERE job_id=$1", [id]);
      /** As when that of every unit has. */
      const waited = () => native.query("UPDATE fixture_work_units SET updated_at=updated_at-interval '2 minutes'");
      const jobOf = async (id: string) => (await jobsOf(native)).find((job) => job.id === id);
      const unitOf = async (id: string) => (await unitsOf(native)).find((unit) => unit.id === id);
      /** Waits for what a pass under way is to do. */
      const until = async (done: () => Promise<boolean>) => {
        for (let i = 0; i < 500 && !(await done()); i++) await delay(20);
        expect(await done()).toBe(true);
      };

      /** An item's stock is the lane's own context's to write, and a listing Marketplace's. */
      const ownerOf = (id: string) =>
        id.startsWith("lst_")
          ? { db: marketplace, stream: "marketplace.listing-" + id, key: ["repricing-listing", id] }
          : { db: native, stream: "inventory.item-" + id, key: ["repricing-stock", "acc_seller", id] };
      const reservation = (id: string) => {
        const { key } = ownerOf(id);
        const resourceKey = "predicate:" + JSON.stringify(key);
        return {
          reservationId: "res_" + id,
          operationId: "op_" + id,
          ownerStreamId: resourceKey,
          purpose: key[0]!,
          resourceKey,
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: "req_" + id },
          seal: { version: 1, storeIncarnation: "fixture" },
          target: { id },
          commandFingerprint: "print_" + id,
        };
      };
      /** What Marketplace says of the request that reserved it. */
      const request = (id: string, status: "OPEN" | "COMMITTED") => {
        const reserved = reservation(id);
        const { storeId, incarnation, requestId } = reserved.consumer;
        const at = new Date().toISOString();
        return insert(marketplace, "event_request_terminals", {
          consumer_store_id: storeId,
          request_id: requestId,
          status,
          binding: {
            consumerStoreId: storeId,
            consumerIncarnation: incarnation,
            requestId,
            commandFingerprint: reserved.commandFingerprint,
            target: reserved.target,
            reservations: [reserved],
            preparationDeadline: "2026-12-02T10:01:00.000Z",
          },
          created_at: at,
          updated_at: at,
        });
      };
      const reserve = async (id: string, status?: "OPEN" | "COMMITTED") => {
        const reserved = reservation(id);
        await insert(ownerOf(id).db, "event_owner_stream_reservations", {
          reservation_id: reserved.reservationId,
          operation_id: reserved.operationId,
          owner_stream_id: reserved.ownerStreamId,
          purpose: reserved.purpose,
          resource_key: reserved.resourceKey,
          consumer_store_id: reserved.consumer.storeId,
          consumer_incarnation: reserved.consumer.incarnation,
          request_id: reserved.consumer.requestId,
          seal_version: reserved.seal.version,
          store_incarnation: reserved.seal.storeIncarnation,
          target: reserved.target,
          command_fingerprint: reserved.commandFingerprint,
          status: "OPEN",
          created_at: new Date().toISOString(),
        });
        if (status) await request(id, status);
      };
      /** How often it was written, and what became of the reservation of it and of its request. */
      const written = async (id: string) => {
        const { db, stream } = ownerOf(id);
        const [events] = await all(db, "SELECT count(*)::int AS n FROM event_store_events WHERE stream_id=$1", [
          stream,
        ]);
        const [reserved] = await all(
          db,
          "SELECT concat_ws(' ',status,release_status) AS now FROM event_owner_stream_reservations WHERE reservation_id=$1",
          ["res_" + id],
        );
        const [asked] = await all(marketplace, "SELECT status FROM event_request_terminals WHERE request_id=$1", [
          "req_" + id,
        ]);
        return [events?.n, reserved?.now, asked?.status ?? "unknown"].join(", ");
      };

      /** Makes the incumbent's jobs an exact copy of the native lane's. */
      const mirror = async () => {
        const [from, to] = [logins[0].schema, incumbentSchema];
        await pools.admin.query(`TRUNCATE ${to}.fixture_jobs CASCADE`);
        for (const table of Object.values(tables))
          await pools.admin.query(`INSERT INTO ${to}.${table} SELECT * FROM ${from}.${table}`);
      };
      const gone = () => native.query("TRUNCATE fixture_jobs CASCADE");

      const began = Date.now();
      const heard: string[] = [];
      listener.on("notification", ({ payload }) => void heard.push(payload ?? ""));
      await listener.query("LISTEN durable_job_events");
      /** What those who wait for a job were woken with since the last look. */
      const wakes = async () => {
        const last = randomUUID();
        await pools.admin.query("SELECT pg_notify('durable_job_events',$1)", [last]);
        for (let i = 0; i < 250 && !heard.includes(last); i++) await delay(20);
        expect(heard.at(-1)).toBe(last);
        return heard
          .splice(0)
          .slice(0, -1)
          .map((message) => {
            const { emittedAt, ...wake } = parseWorkSignalEnvelope(message)!;
            // Stamped when it was sent: after this test began and before it is read here.
            expect(Date.parse(emittedAt)).toBeGreaterThanOrEqual(began);
            expect(Date.parse(emittedAt)).toBeLessThanOrEqual(Date.now());
            return JSON.stringify(wake);
          });
      };
      /** Runs what the incumbent does instead of the native pass before it, from the same rows. */
      const agree = async (incumbentWork: () => Promise<void>) => {
        const woken = await wakes();
        await incumbentWork();
        expect((await wakes()).sort()).toEqual(woken.sort());
        expect(woken).not.toEqual([]);
        expect(await rowsOf(native)).toEqual(await rowsOf(incumbent));
      };

      await withProbe(config, passwords, async (start) => {
        const pass = (input?: Parameters<Start>[0]) => start(input).receipt();
        expect(await pass()).toBe("ran 0 0 0");

        // An open request that reserved what the lane writes is settled, whatever the lane was doing, and its
        // job or unit goes on in the same attempt.
        await reserve("itm_open", "OPEN");
        await ask("job_open", "whole", { item: "itm_open" });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_open")).toMatchObject({ status: "completed", attempts: 1, result: { attempt: 1 } });
        expect(await written("itm_open")).toBe("1, RELEASED ABORTED, ABORTED");

        await reserve("itm_committed", "COMMITTED");
        await ask("job_committed", "whole", { item: "itm_committed" });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_committed")).toMatchObject({ status: "completed", attempts: 1 });
        expect(await written("itm_committed")).toBe("1, RELEASED COMMITTED, COMMITTED");

        // What it writes in another context commits apart from its claim.
        await reserve("lst_open", "OPEN");
        await ask("job_elsewhere", "whole", { listing: "lst_open" });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_elsewhere")).toMatchObject({ status: "completed", attempts: 1 });
        expect(await written("lst_open")).toBe("1, RELEASED ABORTED, ABORTED");

        await reserve("itm_unit", "OPEN");
        await ask("job_unit", "parts", {}, {}, { payload: { item: "itm_unit" } });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await unitOf("job_unit")).toMatchObject({ state: "completed", attempts: 1, result: { attempt: 1 } });
        expect(await jobOf("job_unit")).toMatchObject({ status: "completed", progress: { unit: "completed" } });
        expect(await written("itm_unit")).toBe("1, RELEASED ABORTED, ABORTED");

        await reserve("itm_spent", "OPEN");
        await ask("job_spent", "whole", { item: "itm_spent" }, { attempt_count: 10 });
        expect(await pass()).toBe("ran 1 0 0 job_spent");
        expect(await jobOf("job_spent")).toMatchObject({
          status: "failed",
          attempts: 10,
          error: "Durable job retry attempts exhausted.",
        });
        expect(await written("itm_spent")).toBe("1, RELEASED ABORTED, ABORTED");

        await reserve("itm_ended", "OPEN");
        await ask("job_ended", "parts", { item: "itm_ended", ends: "completed", progress: { units: 0 } });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_ended")).toMatchObject({ status: "completed", progress: { units: 0 } });
        expect(await written("itm_ended")).toBe("1, RELEASED ABORTED, ABORTED");

        // Marketplace does not know these requests yet, so nothing says how they ended. Each job waits for that.
        for (const [id, payload] of [
          ["itm_blocked", { item: "itm_blocked" }],
          ["lst_blocked", { listing: "lst_blocked" }],
        ] as const) {
          const job = "job_of_" + id;
          await reserve(id);
          await ask(job, "whole", payload);
          expect(await pass()).toBe("ran 1 0 0 " + job);
          expect(await jobOf(job)).toMatchObject({ status: "queued", attempts: 1, error: null, waits: 1 });
          expect(await written(id)).toBe("0, OPEN, unknown");
          await request(id, "OPEN");
          await due(job);
          expect(await pass()).toBe("ran 1 1 1");
          expect(await jobOf(job)).toMatchObject({ status: "completed", attempts: 2 });
          expect(await written(id)).toBe("1, RELEASED ABORTED, ABORTED");
        }
        await gone();

        // A row that could not be read says nothing of the job: it is tried again, not failed for good.
        await ask("job_unread", "whole", { spoils: true });
        expect(await pass()).toBe("ran 1 0 0 job_unread");
        expect(await jobOf("job_unread")).toMatchObject({ status: "queued", attempts: 1, error: null, progress: {} });
        await due("job_unread");
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_unread")).toMatchObject({ status: "completed", attempts: 2 });
        await gone();

        // Nor does a reservation that stays open end a unit, however often it was tried and by which lane. Its job
        // waits with it, so that its units keep their order and it is not cut again. Other work goes on.
        const limits = { workflowMaxActiveClaims: 2, jobMaxActiveClaims: 2 };
        await reserve("itm_stuck");
        await ask("job_stuck", "cut", {}, {}, { payload: { item: "itm_stuck" }, attempt_count: 100 }, {});
        for (let tries = 1; tries <= 12; tries++) {
          expect(await pass()).toBe("ran 1 0 0 job_stuck");
          const [stuck, next] = (await unitsOf(native)).filter((unit) => unit.id === "job_stuck");
          expect(stuck).toMatchObject({ state: "queued", owner: null, error: null, attempts: 100 + tries });
          expect(next).toMatchObject({ state: "queued", attempts: 0 });
          if (tries === 1) {
            expect(await pass()).toBe("ran 0 0 0");
            await ask("job_after_of_unit", "parts", {}, {}, {});
            await ask("job_after", "whole", {});
            expect(await pass()).toBe("ran 2 2 2");
            // A TypeScript lane that takes over does not wait.
            await mirror();
            const { claim } = await unitStore.claimNext({ claimOwnerId: "incumbent", claimTtlMs: 120_000, ...limits });
            expect(claim?.unit).toMatchObject({ jobId: "job_stuck", unitId: "unit_1", attemptCount: 102 });
          }
          await waited();
        }
        await request("itm_stuck", "OPEN");
        expect(await pass()).toBe("ran 2 2 2");
        expect(await jobOf("job_stuck")).toMatchObject({ status: "completed", attempts: 0 });
        expect(await written("itm_stuck")).toBe("1, RELEASED ABORTED, ABORTED");
        await gone();

        // Any other error that keeps coming back fails the unit on its 100th attempt, and the rest of its job goes on.
        await ask("job_refused", "parts", {}, {}, { payload: { refused: true }, attempt_count: 98 }, {});
        const refusedUnits = async () => (await unitsOf(native)).filter((unit) => unit.id === "job_refused");
        expect(await pass()).toBe("ran 1 0 0 job_refused");
        expect(await refusedUnits()).toMatchObject([
          { state: "queued", owner: null, error: null, attempts: 99 },
          { state: "queued", attempts: 0 },
        ]);
        await waited();
        expect(await pass()).toBe("ran 2 1 1 job_refused");
        expect(await refusedUnits()).toMatchObject([
          { state: "failed", attempts: 100, error: "The fixture's job failed." },
          { state: "completed", attempts: 1 },
        ]);
        expect(await jobOf("job_refused")).toMatchObject({ status: "completed", error: null });
        await gone();

        // One that the lane does not mention is no success either: PostgreSQL only rolls back what is then committed.
        await ask("job_unsaid", "parts", {}, {}, { payload: { swallowed: true } });
        expect(await pass()).toBe("ran 1 0 0 job_unsaid");
        expect((await unitsOf(native)).filter((unit) => unit.id === "job_unsaid")).toMatchObject([
          { state: "queued", owner: null, error: null, attempts: 1 },
        ]);
        await gone();

        // While other lanes hold as many claims as there may be, no job is cut again for units that wait for room.
        const later = new Date(Date.now() + 600_000);
        const running = { status: "running", started_at: new Date(), attempt_count: 1 };
        const elsewhere = { state: "running", claim_owner_id: "another", claim_token: "token", claimed_until: later };
        await ask("job_full", "parts", {}, running, elsewhere, elsewhere);
        await ask("job_no_room", "cut", {}, {}, {});
        expect(await pass()).toBe("ran 0 0 0");
        expect(await jobOf("job_no_room")).toMatchObject({ status: "queued", attempts: 0 });
        await native.query("DELETE FROM fixture_jobs WHERE job_id='job_full'");
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_no_room")).toMatchObject({ status: "completed", attempts: 0 });
        await gone();

        // Work that ends its worker each time loses its claim with it. Ten of them in a row are the unit's last, and
        // one that was given back in between starts the count over.
        const waits = { steps: 250, waits: true };
        /** The end of the unit's live claim's token, which counts the claims lost before it. */
        const claimed = async () => {
          const [unit] = await all(
            native,
            "SELECT claim_token AS token FROM fixture_work_units WHERE claimed_until>now()",
          );
          return unit && String(unit.token).replace(/^durable-job-claim_[0-9A-Z]{26}/u, "");
        };
        const die = async (claim: string) => {
          const dying = start();
          await until(async () => (await claimed()) === claim);
          await dying.kill();
          // As when the time of its lease and of its claim has passed.
          await control.query("DELETE FROM platform_control_leases");
          await native.query("UPDATE fixture_work_units SET claimed_until=now()-interval '1 second'");
        };
        await ask("job_deadly", "parts", {}, {}, { payload: waits });
        await die("");
        const spared = start();
        await until(async () => (await claimed()) === "~1");
        spared.stop();
        expect(await spared.receipt()).toBe("ran 1 1 1");
        for (const claim of ["", "~1", "~2", "~3", "~4", "~5", "~6", "~7", "~8", "~9"]) await die(claim);
        expect(await pass()).toBe("ran 1 0 0 job_deadly");
        const failed = { state: "failed", attempts: 13, error: "The fixture's job failed." };
        expect(await unitOf("job_deadly")).toMatchObject(failed);
        expect(await jobOf("job_deadly")).toMatchObject({ status: "completed", progress: { unit: "failed" } });
        await gone();

        // A slice that is spent keeps the claim for the lane's next pass, on the same attempt.
        await ask("job_long", "whole", { steps: 500 });
        const others = { ...running, claimed_until: later };
        await ask("job_of_lane_2", "whole", {}, { ...others, claim_owner_id: "parked:job:fixture.jobs.lane-2" });
        await ask("job_of_another", "whole", {}, { ...others, claim_owner_id: "another-worker:" + lane });
        const step = async () => ((await jobOf("job_long"))?.progress as { step?: number } | undefined)?.step ?? 0;
        expect(await pass()).toBe("ran 1 1 1");
        const first = await step();
        expect(first).toBeGreaterThan(0);
        expect(await pass()).toBe("ran 1 1 1");
        expect(await step()).toBeGreaterThan(first);
        const kept = { status: "running", owner: parked, held: true, attempts: 1 };
        expect(await jobOf("job_long")).toMatchObject(kept);
        // A worker that stops gives it back at once, with its attempt, though another holds the lane's lease.
        await mirror();
        await wakes();
        const held = await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(control),
          { leaseName: "job:" + lane, ownerId: "another-worker", ttlMs: 20_000, renewIntervalMs: 1_500 },
          async () => {
            expect(await pass()).toBe("contended");
            expect(await jobOf("job_long")).toMatchObject(kept);
            return pass({ stopping: true });
          },
        );
        expect(held).toEqual({ acquired: true, result: "ran 1 1 1" });
        await agree(async () => {
          expect(await store.handOffClaim({ jobId: "job_long", claimOwnerId: parked })).toBe(true);
        });
        expect(await jobOf("job_long")).toMatchObject({ status: "queued", owner: null, attempts: 0, waits: 10 });
        expect(await pass({ stopping: true })).toBe("ran 0 0 0");
        await gone();

        // Nor does one that was kept on its last attempt fail when the next pass comes too late: it counts one less
        // until then, under a name that says so.
        const keptLast = { ...kept, owner: parked + "~last", attempts: 9 };
        const keepLast = async () => {
          await ask("job_last", "whole", { steps: 500 }, { attempt_count: 9 });
          expect(await pass()).toBe("ran 1 1 1");
          expect(await jobOf("job_last")).toMatchObject(keptLast);
        };
        await keepLast();
        await native.query("UPDATE fixture_jobs SET claimed_until=now()-interval '1 second',next_eligible_at=now()");
        await mirror();
        const claimedLast = await store.claimNext({ claimOwnerId: "incumbent", claimTtlMs: 120_000 });
        expect(claimedLast).toMatchObject({ jobId: "job_last", status: "running", attemptCount: 10 });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await jobOf("job_last")).toMatchObject(keptLast);
        // A worker that stops refunds it, and no other attempt.
        expect(await pass({ stopping: true })).toBe("ran 1 1 1");
        expect(await jobOf("job_last")).toMatchObject({ status: "queued", owner: null, attempts: 9, waits: 10 });
        await gone();

        // It stays the last one all the same: the job is not tried again once its work fails or its worker dies.
        const goesOnAs = (payload: Data) => native.query("UPDATE fixture_jobs SET payload=$1", [payload]);
        for (const dies of [false, true]) {
          await keepLast();
          if (dies) {
            await goesOnAs(waits);
            const dying = start();
            await until(async () => (await jobOf("job_last"))?.attempts === 10);
            await dying.kill();
            await control.query("DELETE FROM platform_control_leases");
            await native.query("UPDATE fixture_jobs SET claimed_until=now()-interval '1 second'");
          } else {
            await goesOnAs({ refused: true });
            expect(await pass()).toBe("ran 1 0 0 job_last");
            expect(await jobOf("job_last")).toMatchObject({ status: "queued", attempts: 10, error: null, waits: 60 });
          }
          await due("job_last");
          expect(await pass()).toBe("ran 1 0 0 job_last");
          expect(await jobOf("job_last")).toMatchObject({
            status: "failed",
            attempts: 10,
            error: "Durable job retry attempts exhausted.",
          });
          await gone();
        }

        // The unit store refunds nothing: a unit given back keeps its count, and its job is queued with it. That it
        // was kept for longer than its claim lasts changes nothing while no other lane has taken it.
        await ask("job_of_unit", "parts", {}, {}, { payload: { steps: 500 } });
        expect(await pass()).toBe("ran 1 1 1");
        expect(await unitOf("job_of_unit")).toMatchObject({ state: "running", owner: parked, held: true, attempts: 1 });
        await mirror();
        await native.query("UPDATE fixture_work_units SET claimed_until=now()-interval '1 second'");
        await wakes();
        expect(await pass({ stopping: true })).toBe("ran 1 1 1");
        await agree(async () => {
          const [unit] = await all(incumbent, "SELECT claim_token FROM fixture_work_units");
          const claim = { jobId: "job_of_unit", unitId: "unit_1", claimOwnerId: parked };
          expect(await unitStore.releaseClaim({ ...claim, claimToken: String(unit?.claim_token) })).toBe(true);
        });
        expect(await unitOf("job_of_unit")).toMatchObject({ state: "queued", owner: null, attempts: 1 });
        expect(await jobOf("job_of_unit")).toMatchObject({ status: "queued" });
        await gone();

        // One that is told to stop while it works does the same itself.
        await ask("job_waiting", "whole", waits);
        const working = start();
        await until(async () => (await toldOf(native)).length > 2);
        working.stop();
        expect(await working.receipt()).toBe("ran 1 1 1");
        expect(await jobOf("job_waiting")).toMatchObject({ status: "queued", owner: null, attempts: 0, waits: 10 });
        await gone();

        // A statement whose parameter a migration gives another type is refused once, and goes through the next time.
        await native.query("CREATE TABLE fixture_moved (kept json)");
        await native.query("GRANT SELECT ON fixture_moved TO " + logins[0].role);
        await ask("job_moved", "whole", { ...waits, moves: true });
        const reading = start();
        await until(async () => (await toldOf(native)).length > 2);
        await native.query("ALTER TABLE fixture_moved ALTER kept TYPE jsonb USING kept::jsonb");
        reading.go();
        expect(await reading.receipt()).toBe("ran 1 1 1");
        expect(await jobOf("job_moved")).toMatchObject({
          status: "completed",
          attempts: 1,
          result: { said: ["refused", "read", "read"] },
        });
        await gone();

        // What another lane takes or an operator ends while it is worked on stays as they wrote it.
        const another = { claimOwnerId: "another", claimTtlMs: 120_000 };
        /** Lets the claims in a table run out, and another lane take one before anyone sees that. */
        const takeOver = (table: string, claim: (db: PgQueryable) => Promise<unknown>) =>
          withPgTransaction(native, async (client) => {
            await client.query(`UPDATE ${table} SET claimed_until=now()-interval '1 second'`);
            await client.query("UPDATE fixture_jobs SET next_eligible_at=now()");
            // Without a `connect` the store runs in the transaction it is given.
            const db = { query: <Row>(sql: string, values?: readonly unknown[]) => client.query<Row>(sql, values) };
            expect(await claim(db)).toMatchObject({ claimOwnerId: "another" });
          });
        const takeJob = () =>
          takeOver("fixture_jobs", (db) =>
            createPostgresDurableJobStore<Data, Data, Data>(db, tables).claimNext(another),
          );
        const takeUnit = () =>
          takeOver("fixture_work_units", async (db) => {
            const units = createPostgresDurableJobWorkUnitStore(db, tables, { workflowName: "fixture" });
            return (await units.claimNext({ ...another, ...limits })).claim;
          });
        const cancel = async () => {
          const store = createPostgresDurableJobStore<Data, Data, Data>(native, tables);
          const ended = { jobId: "job_taken", progress: { cancelled: true }, errorMessage: "Cancelled." };
          expect(await store.cancel(ended)).toMatchObject({ status: "failed" });
        };
        const isRunning = async () => (await jobOf("job_taken"))?.status === "running";
        for (const [payload, units, take] of [
          [waits, [], takeJob],
          [waits, [], cancel],
          [{ loses: true }, [], takeJob],
          [{}, [{ payload: waits }], takeUnit],
        ] as const) {
          await ask("job_taken", units.length ? "parts" : "whole", payload, {}, ...units);
          const taken = start();
          await until(isRunning);
          await take();
          const left = await rowsOf(native);
          expect(await taken.receipt()).toBe("ran 1 0 0");
          expect(await rowsOf(native)).toEqual(left);
          await gone();
        }

        // A unit still ends whose job an operator ended meanwhile, and the job stays as it is.
        await ask("job_taken", "parts", {}, {}, { payload: waits });
        const ending = start();
        await until(isRunning);
        await cancel();
        await mirror();
        ending.go();
        expect(await ending.receipt()).toBe("ran 1 1 1");
        const [unit] = await all(
          incumbent,
          "SELECT claim_owner_id AS owner,claim_token AS token FROM fixture_work_units",
        );
        const outcome = await unitStore.recordTerminal({
          jobId: "job_taken",
          unitId: "unit_1",
          claimOwnerId: String(unit?.owner),
          claimToken: String(unit?.token),
          state: "completed",
          unitResult: { attempt: 1 },
          parentProgress: {},
          completeJob: true,
        });
        expect(outcome).toBe("parent-already-terminal");
        expect(await rowsOf(native)).toEqual(await rowsOf(incumbent));
        await gone();

        // A worker whose lease is gone still records what it did outside the database, as the claim is its own.
        await ask("job_taken", "whole", { loses: true });
        const unleased = start();
        await until(isRunning);
        await control.query("DELETE FROM platform_control_leases");
        expect(await unleased.receipt()).toBe("lease lost");
        const recorded = { status: "running", held: true, attempts: 1, progress: { settled: true } };
        expect(await jobOf("job_taken")).toMatchObject(recorded);
        await gone();

        // What it kept goes on before anything else, then a unit goes before a whole job, or after it in a lane that
        // says so. Either way a job without an attempt left fails when the lane looks for whole ones.
        for (const [input, order] of [
          [{}, ["job_kept", "job_parts", "job_out", "job_whole"]],
          [{ wholeFirst: true }, ["job_kept", "job_out", "job_whole", "job_parts"]],
        ] as const) {
          await ask("job_parts", "parts", {}, {}, {});
          await ask("job_whole", "whole", {});
          await ask("job_out", "whole", {}, { attempt_count: 10 });
          await ask("job_kept", "parts", {}, running, { ...elsewhere, claim_owner_id: parked, attempt_count: 1 });
          await wakes();
          expect(await pass(input)).toBe("ran 4 3 3 job_out");
          const told = (await wakes()).map((wake) => /job_[a-z]+/u.exec(wake)?.[0]);
          expect([...new Set(told)]).toEqual(order);
          expect((await unitsOf(native)).map(({ state, attempts }) => [state, attempts])).toEqual([
            ["completed", 1],
            ["completed", 1],
          ]);
          await gone();
        }

        // Jobs whose units have all ended, or that have none, and that nothing has ended.
        const over = { state: "completed", result: { sold: 1 }, completed_at: new Date() };
        const [progress, result] = [{ units: 1 }, { sold: 1 }];
        await ask("job_done", "parts", { ends: "completed", progress, result }, running, over);
        await ask("job_empty", "parts", { ends: "completed", progress }, { result });
        await ask("job_failed", "parts", { ends: "failed", progress }, running, { ...over, state: "failed" });
        await ask("job_refused", "parts", { ends: "refused", progress }, running, over);
        await ask("job_left", "parts", {}, running, { ...over, state: "skipped" });
        await ask("job_cut", "cut", { ends: "completed", progress, result }, running, over);
        // Not these: one that waits to be cut, one whose unit another works on, and one that has ended.
        await ask("job_uncut", "cut", { ends: "completed", progress }, { next_eligible_at: later });
        await ask("job_busy", "parts", { ends: "completed", progress }, running, elsewhere);
        await ask("job_over", "parts", { ends: "failed", progress }, { status: "completed", completed_at: new Date() });
        await mirror();
        await wakes();
        expect(await pass()).toBe("ran 5 4 4 job_refused");
        await agree(async () => {
          const end = { parentProgress: progress, completeJob: true };
          for (const jobId of ["job_done", "job_cut"])
            expect(await unitStore.reconcileTerminalParent({ jobId, ...end, parentResult: result })).toBe(true);
          expect(await unitStore.reconcileTerminalParent({ jobId: "job_empty", ...end })).toBe(true);
          for (const jobId of ["job_busy", "job_over"])
            expect(await unitStore.reconcileTerminalParent({ jobId, ...end })).toBe(false);
          const errorMessage = "Nothing is left of it.";
          expect(await store.cancel({ jobId: "job_failed", progress, errorMessage })).not.toBeNull();
        });
        expect((await jobsOf(native)).map(({ id, status }) => `${id} ${status}`)).toEqual([
          "job_done completed",
          "job_empty completed",
          "job_failed failed",
          "job_refused running",
          "job_left running",
          "job_cut completed",
          "job_uncut queued",
          "job_busy running",
          "job_over completed",
        ]);
      });
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  240_000,
);
