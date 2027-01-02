import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BcApiModule } from "@chase-sets/bounded-context-module";
import {
  composeModuleSchemaSql,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { expect, it } from "vitest";
import { platformControlPlaneSchemaSql } from "./control-plane";
import { startRoundTripLog, type RoundTrip } from "./round-trips.test-support";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "./worker-lease";

// Two small groups whose native passes have four seconds: events start in the first, a
// page ends at two, single events start until three.
const PASS_MS = 4_000;
const name = "pass_deadline_runner_parity";
const roles = ["timed_source_reader", "timed_target_writer", "timed_lease_writer"] as const;
const schemas = ["timed_upstream", "timed_native", "timed_control", "timed_incumbent"] as const;
const groups = {
  "timed-projection": [["upstream", "upstream.item.timed"]],
  "timed-pair-projection": [
    ["upstream", "upstream.pair.timed"],
    ["fixture", "fixture.pair.timed"],
  ],
} as const;
type Group = keyof typeof groups;
const keyOf = (group: Group, source = "upstream") => `${group}:${source}:v1`;
const leaseOf = (group: Group) => "projection-group:fixture." + group;

function configuration() {
  const url = process.env.PASS_DEADLINE_RUNNER_URL,
    marker = process.env.PASS_DEADLINE_RUNNER_MARKER,
    binary = process.env.PASS_DEADLINE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PASS_DEADLINE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pass_deadline_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pass_deadline_runner_parity$/u.test(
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
    throw new Error("invalid pass deadline runner fixture");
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
          [name, "pass-deadline-runner-parity:" + marker, roles, major],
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
  const [source, native, control, incumbent] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const schemaSql = `CREATE TABLE timed_items (item text PRIMARY KEY, applied int NOT NULL, last_position bigint NOT NULL);
    CREATE TABLE timed_pace (item text PRIMARY KEY, seconds float8 NOT NULL DEFAULT 0, refused boolean NOT NULL DEFAULT false);`;
  for (const db of [source, native, incumbent]) await db.query(composeModuleSchemaSql({ schemaSql }));
  await control.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO timed_source_reader",
  );
  await native.query(`GRANT SELECT,INSERT,UPDATE ON timed_items TO timed_target_writer;
        GRANT SELECT ON timed_pace,event_store_events,event_store_events_global_position_seq TO timed_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO timed_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO timed_target_writer`);
  // What the native session has prepared whenever a fact enters the ledger and when it
  // is done there. A fact of the item "altered" changes, once, what a statement of its own handler returns.
  await native.query(`CREATE TABLE timed_kept (entered boolean NOT NULL, statements int NOT NULL, texts int NOT NULL, generic int NOT NULL);
    CREATE SEQUENCE timed_alterations;
    CREATE FUNCTION timed_keep() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = timed_native, pg_catalog AS $$
      BEGIN
        INSERT INTO timed_kept (entered, statements, texts, generic)
          SELECT TG_OP = 'INSERT', count(*), count(DISTINCT statement), coalesce(sum(generic_plans), 0) FROM pg_prepared_statements;
        RETURN NULL;
      END $$;
    CREATE FUNCTION timed_alter() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = timed_native, pg_catalog AS $$
      BEGIN
        IF nextval('timed_alterations') = 1 THEN
          ALTER TABLE timed_pace ALTER refused DROP DEFAULT, ALTER refused TYPE text USING refused::text;
        END IF;
        RETURN NULL;
      END $$;
    CREATE TRIGGER timed_keep AFTER INSERT OR UPDATE ON event_subscription_applications FOR EACH ROW
      WHEN (session_user = 'timed_target_writer') EXECUTE FUNCTION timed_keep();
    CREATE TRIGGER timed_alter AFTER INSERT ON timed_items FOR EACH ROW
      WHEN (session_user = 'timed_target_writer' AND NEW.item = 'altered') EXECUTE FUNCTION timed_alter()`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO timed_lease_writer",
  );
  return { source, native, control, incumbent, passwords };
}

/** The TypeScript runner of the same group: the same write, at its own pace. */
function typescript(group: Group, target: PgTransactionalPool, upstream: PgTransactionalPool) {
  // The group's own facts stay on the native target, which both runtimes read them from.
  const runners = groups[group].map(([sourceContextName, eventType], order) =>
    createSubscriptionRunner("fixture", target, sourceContextName === "upstream" ? upstream : target, {
      subscriptionName: `fixture.${group}${groups[group].length > 1 ? "-" + sourceContextName : ""}`,
      handlerKind: "projection",
      sourceContextName,
      projectionName: group,
      subscriptionVersion: 1,
      handlers: {
        [eventType]: async (event, context) => {
          await context!.db!.query(
            `INSERT INTO timed_items (item, applied, last_position) VALUES ($1, 1, $2)
              ON CONFLICT (item) DO UPDATE SET applied = timed_items.applied + 1, last_position = EXCLUDED.last_position`,
            [(event.data as { item: string }).item, event.globalPosition],
          );
        },
      },
      inlineApply: false,
      eventTypes: [eventType],
      errorPolicy: "strict-per-stream",
      batchSize: 100,
      checkpointBatchSize: 100,
      order,
    }),
  );
  const module = {
    contextName: "fixture",
    projectionGroups: [
      {
        projectionName: group,
        sourceContextNames: groups[group].map(([source]) => source),
        ownedTables: ["timed_items"],
        resetStrategy: "replay-only",
      },
    ],
  } as unknown as BcApiModule;
  const [resolved] = resolveModuleProjectionGroups(
    [{ contextName: "fixture", module, services: {}, pool: target, projectionHandlerSets: [] }],
    runners,
  );
  return { runners, group: resolved! };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const itemsOf = (db: PgQueryable) => all(db, "SELECT * FROM timed_items ORDER BY item");
/** All that a pass records of its events, and where it stands. */
const recordsOf = (db: PgQueryable, key: string) =>
  Promise.all([
    all(
      db,
      "SELECT global_position::int AS at,status,output_global_positions AS out FROM event_subscription_applications WHERE projection_key=$1 ORDER BY 1",
      [key],
    ),
    all(
      db,
      "SELECT stream_id,first_blocked_global_position,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY 1",
      [key],
    ),
    all(
      db,
      "SELECT global_position,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY 1",
      [key],
    ),
    all(db, "SELECT last_global_position::int AS at FROM event_subscription_checkpoints WHERE checkpoint_key=$1", [
      key,
    ]),
  ]);

type Receipt = readonly [receipt: string, ms: number];
type Probe = {
  /** Runs these steps one after another in one process. */
  (...steps: string[]): Promise<Receipt[]>;
  /** Starts one step and ends its process `ms` later, wherever it is. */
  readonly killed: (step: string, ms: number) => Promise<void>;
  /** What the target session has sent since this was last asked. */
  readonly trips: () => RoundTrip[];
};

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pass-deadline-runner-"));
  try {
    const cert = await createCertificates(dir);
    const log = await startRoundTripLog(Number(config.url.port));
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: log.port });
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
      const start = (steps: readonly string[]) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => void (result += chunk));
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, steps }));
        return { proc, done, result: () => result };
      };
      const probe = async (...steps: string[]) => {
        const { done, result } = start(steps);
        if (!(await done)) throw new Error("pass deadline runner exited without receipt");
        const receipts = JSON.parse(result()) as Receipt[] | null;
        if (receipts?.length !== steps.length) throw new Error("invalid runner receipt");
        console.info(steps.join(","), JSON.stringify(receipts));
        return receipts;
      };
      const killed = async (step: string, ms: number) => {
        const { proc, done, result } = start([step]);
        await delay(ms);
        proc.kill("SIGKILL");
        await done;
        expect(result()).toBe("");
      };
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(Object.assign(probe, { killed, trips: () => log.take("timed_target_writer") }));
    } finally {
      await proxy.close();
      await log.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "ends a pass with its time, keeps what it finished and costs its group only that turn",
  async () => {
    if (!config) throw new Error("missing pass deadline fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { source, native, control, incumbent, passwords } = await setup(pools.admin, config.marker, config.major);
      const context = {
        tenantId: "tnt_timed_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      /** One fact for each item, in the item's stream; the positions they got. */
      const append = async (items: readonly string[], eventType = "upstream.item.timed", db = source) => {
        const store = createPostgresEventStore({ pool: db });
        const at: number[] = [];
        for (const item of items) {
          const [fact] = await store.appendToStream({
            streamId: eventType.split(".").slice(0, 2).join(".") + "-" + item,
            expectedVersion: "any",
            context,
            events: [{ eventType, payload: { item } }],
          });
          at.push(Number(fact!.globalPosition));
        }
        return at;
      };
      const pace = (item: string, row: Readonly<{ seconds?: number; refused?: boolean }>) =>
        native.query(
          "INSERT INTO timed_pace VALUES ($1,$2,$3) ON CONFLICT (item) DO UPDATE SET seconds=EXCLUDED.seconds,refused=EXCLUDED.refused",
          [item, row.seconds ?? 0, row.refused ?? false],
        );
      const leased = async <T>(group: Group, work: (context: ProjectionRunContext) => Promise<T>) => {
        // A killed host's lease holds until it expires.
        for (let i = 0; i < 100; i++) {
          const result = await tryRunWithRenewedLease(
            createPostgresWorkerLeasePort(control),
            { leaseName: leaseOf(group), ownerId: "pass-deadline-typescript", ttlMs: 20_000, renewIntervalMs: 1_500 },
            work,
          );
          if (result.acquired) return result.result;
          await delay(200);
        }
        throw new Error("the group's lease never came free");
      };
      /** One TypeScript pass over the native target, under its group's lease. */
      const handBack = (group: Group = "timed-projection") =>
        leased(group, async (ctx) => {
          for (const runner of typescript(group, native, source).runners)
            await runner.runOnce({ ...ctx, settleIdleCheckpoints: true });
        });
      /** The group's rows, ledger, quarantine and position are those of a clean TypeScript replay. */
      const replay = typescript("timed-projection", incumbent, source);
      const parity = async () => {
        await replay.runners[0]!.runOnce({ settleIdleCheckpoints: true } as ProjectionRunContext);
        expect(await itemsOf(native)).toEqual(await itemsOf(incumbent));
        const key = keyOf("timed-projection");
        expect(await recordsOf(native, key)).toEqual(await recordsOf(incumbent, key));
      };
      const leases = () => all(control, "SELECT lease_name FROM platform_control_leases");
      const records = () => recordsOf(native, keyOf("timed-projection"));
      const receiptsOf = (receipts: readonly Receipt[]) => receipts.map(([receipt]) => receipt);

      await rebuildProjectionGroup(replay.group);
      for (const group of ["timed-projection", "timed-pair-projection"] as const)
        await leased(group, (ctx) => rebuildProjectionGroup(typescript(group, native, source).group, ctx));

      await withProbe(config, passwords, async (probe) => {
        // A page of many events that each take a while: those of its first quarter commit
        // together, and nothing is left of the rest.
        const slow = Array.from({ length: 40 }, (_, i) => "slow_" + String(i).padStart(2, "0"));
        for (const item of slow) await pace(item, { seconds: 0.15 });
        const slowAt = await append(slow);
        const [[cut, took]] = (await probe("run")) as [Receipt];
        const [, checkpoint, processed] = /^applied (\d+) (\d+)$/u.exec(cut)!.map(Number) as [number, number, number];
        expect(processed).toBeGreaterThan(1);
        expect(processed).toBeLessThan(10);
        expect(checkpoint).toBe(slowAt[processed - 1]);
        expect(took).toBeLessThan(PASS_MS / 2);
        expect(await records()).toEqual([
          slowAt.slice(0, processed).map((at) => ({ at, status: "applied", out: null })),
          [],
          [],
          [{ at: checkpoint }],
        ]);
        expect(await leases()).toEqual([]);

        // The process ends in the middle of the next page, and TypeScript finishes.
        const before = await records();
        await probe.killed("run", 900);
        await delay(500);
        expect(await records()).toEqual(before);
        await handBack();
        await parity();

        // A page keeps its statements. One that no longer returns what it did when it was
        // prepared is no fault of its event: the page rolls back and each event applies alone.
        const altered = await append(["kept", "altered", "beyond"]);
        expect(receiptsOf(await probe("run"))).toEqual([`applied ${altered[2]} 3`]);
        expect(await all(native, "SELECT last_value::int AS altered FROM timed_alterations")).toEqual([{ altered: 2 }]);
        await parity();

        // A later event too slow for its page's half: the page rolls back, the events
        // before it commit one by one, and the next page begins with it.
        const [a, b, c] = await append(["first", "long", "last"]);
        await pace("long", { seconds: 2.5 });
        expect(receiptsOf(await probe("run"))).toEqual([`applied ${a} 1`]);
        expect((await records())[0]!.at(-1)).toEqual({ at: a, status: "applied", out: null });
        expect(receiptsOf(await probe("run", "run", "run"))).toEqual([
          `applied ${b} 1`,
          `applied ${c} 1`,
          `applied ${c} 0`,
        ]);
        await parity();

        // An event no pass has the time for: each ends by itself, with its lease given
        // back and nothing recorded, and the same process goes on. So too when a
        // statement had reached its own three seconds in the page's transaction.
        const [, after] = await append(["endless", "after"]);
        const held = await records();
        for (const seconds of [5, 60]) {
          await pace("endless", { seconds });
          for (const [receipt, ms] of await probe("run", "run")) {
            expect(receipt).toBe("overrun");
            expect(ms).toBeGreaterThan(PASS_MS - 500);
            expect(ms).toBeLessThan(PASS_MS + 1_500);
          }
          expect(await records()).toEqual(held);
          expect(await leases()).toEqual([]);
        }
        expect(receiptsOf(await probe("pair"))).toEqual([`applied ${after} 0 0 0`]);
        await handBack();
        expect(receiptsOf(await probe("run"))[0]).toMatch(/^applied \d+ 0$/u);
        await parity();

        // So does one that waits for another session's lock on its row.
        const lock = await native.connect();
        try {
          await lock.query("BEGIN");
          await lock.query("SELECT FROM timed_items WHERE item='first' FOR UPDATE");
          const [d, e] = await append(["free", "first"]);
          expect(receiptsOf(await probe("run", "run"))).toEqual([`applied ${d} 1`, "overrun"]);
          expect((await records())[0]!.at(-1)).toEqual({ at: d, status: "applied", out: null });
          await lock.query("ROLLBACK");
          expect(receiptsOf(await probe("run"))).toEqual([`applied ${e} 1`]);
        } finally {
          lock.release();
        }
        await parity();

        // A retry of a blocked stream: out of time without progress it records nothing of
        // the event, and with some it goes on where it was.
        await pace("blocked", { refused: true });
        await append(["blocked", "blocked", "beside"]);
        expect(receiptsOf(await probe("run"))[0]).toMatch(/^applied \d+ 3$/u);
        const [ledger, blocked, quarantined] = await records();
        expect(quarantined).toMatchObject([{ state: "blocked", retry_count: 0 }]);
        const stream = "upstream.item-blocked";
        await pace("blocked", { seconds: 5 });
        expect(receiptsOf(await probe("retry " + stream))).toEqual(["transient 0"]);
        expect((await records()).slice(0, 2)).toEqual([ledger, blocked]);
        // Too long for two in one call; the second call counts the first's event too.
        await pace("blocked", { seconds: 2.2 });
        expect(receiptsOf(await probe("retry " + stream, "retry " + stream))).toEqual(["deadline 1", "resolved 2"]);
        await replay.runners[0]!.runOnce({ settleIdleCheckpoints: true } as ProjectionRunContext);
        expect(await itemsOf(native)).toEqual(await itemsOf(incumbent));

        // Recovery replays every event once more. One it has no time for ends a call that
        // already moved as progress, and a call of its own as an overrun.
        const settled = await itemsOf(native);
        const facts = await all(
          source,
          "SELECT payload->>'item' AS item,count(*)::int AS facts FROM event_store_events WHERE event_type='upstream.item.timed' GROUP BY 1",
        );
        const factsOf = new Map(facts.map(({ item, facts }) => [item, facts as number]));
        await native.query(
          "UPDATE timed_pace SET seconds=CASE item WHEN 'long' THEN 60 WHEN 'blocked' THEN 0 WHEN 'endless' THEN 0 ELSE seconds END",
        );
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [
          keyOf("timed-projection"),
        ]);
        const steps: string[] = [];
        while (steps.at(-1) !== "overrun" && steps.length < 12) steps.push(...receiptsOf(await probe("recover")));
        expect(steps[0]).toBe("reset");
        expect(steps.length).toBeGreaterThan(3);
        expect(steps.slice(1, -1).every((step) => /^replayed \d+ [1-9]\d*$/u.test(step))).toBe(true);
        expect(steps.at(-2)).toMatch(new RegExp(`^replayed ${a} `, "u"));
        await pace("long", {});
        expect(receiptsOf(await probe("recover", "recover"))).toEqual([
          expect.stringMatching(/^completed \d+$/u),
          "current",
        ]);
        expect(await itemsOf(native)).toEqual(
          settled.map((row) => ({ ...row, applied: (row.applied as number) + factsOf.get(row.item)! })),
        );

        // A group of two subscriptions: the second runs out of time, and what the first
        // did stands.
        const pair = (item: string, own = false) =>
          own ? append([item], "fixture.pair.timed", native) : append([item], "upstream.pair.timed");
        const [up] = await pair("pair_up");
        const [own] = await pair("pair_own", true);
        await pace("pair_own", { seconds: 60 });
        expect(receiptsOf(await probe("pair", "pair"))).toEqual(["overrun", "overrun"]);
        const pairItems = async () => (await itemsOf(native)).filter(({ item }) => String(item).startsWith("pair_"));
        expect(await pairItems()).toEqual([{ item: "pair_up", applied: 1, last_position: String(up) }]);
        expect(await leases()).toEqual([]);
        await handBack("timed-pair-projection");
        expect(receiptsOf(await probe("pair"))).toEqual([`applied ${up} 0 ${own} 0`]);
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [
          keyOf("timed-pair-projection", "fixture"),
        ]);
        expect(receiptsOf(await probe("pair-recover", "pair-recover", "pair-recover"))).toEqual([
          "reset",
          // Only the member that ran.
          `replayed ${up} 1`,
          "overrun",
        ]);
        await pace("pair_own", {});
        expect(receiptsOf(await probe("pair-recover", "pair"))).toEqual([
          `completed ${up} 0 ${own} 1`,
          `applied ${up} 0 ${own} 0`,
        ]);
        expect(await pairItems()).toMatchObject([
          { item: "pair_own", applied: 2 },
          { item: "pair_up", applied: 2 },
        ]);

        // A pass that cannot open one of its sessions leaves none of the others behind,
        // while its process lives on.
        const sessions = async () =>
          (
            await pools.admin.query(
              "SELECT count(*)::int AS open FROM pg_stat_activity WHERE usename IN ('timed_source_reader','timed_target_writer','timed_lease_writer')",
            )
          ).rows[0].open as number;
        let running = true;
        const refused = probe("unverified source", "unverified target", "unverified control", "rest").finally(
          () => (running = false),
        );
        let [seen, last] = [0, 0];
        while (running) {
          const open = await sessions();
          if (open > 0) [seen, last] = [Math.max(seen, open), performance.now()];
          await delay(5);
        }
        expect(receiptsOf(await refused)).toEqual(["identity", "identity", "identity", "rest"]);
        expect(seen).toBeGreaterThan(0);
        expect(performance.now() - last).toBeGreaterThan(1_500);
        expect(receiptsOf(await probe("run"))[0]).toMatch(/^applied \d+ 0$/u);

        // An event alone: what goes out together, and in which order. Nothing is written before
        // the answers about the group's generation and checkpoint are there, and each
        // transaction ends by itself.
        const opens = [/^BEGIN; /u, /^SELECT g\.active_generation /u, /^SELECT checkpoint\.last_global_position/u];
        const claimed = /^INSERT INTO event_subscription_applications /u;
        const [alone] = await append(["alone"]);
        probe.trips();
        expect(receiptsOf(await probe("run"))).toEqual([`applied ${alone} 1`]);
        const sent = probe.trips();
        const begun = sent.findIndex((trip) => trip[0]!.startsWith("BEGIN"));
        const ended = sent.map((trip) => trip[0]!.endsWith("COMMIT")).lastIndexOf(true);
        const shape = [
          opens,
          [/^SELECT stream_id FROM event_projection_blocked_streams /u],
          [claimed],
          [/^prepare: INSERT INTO timed_items /u],
          [/^\(prepared\)$/u],
          [/^prepare: SELECT .*timed_pace/u],
          [/^\(prepared\)$/u],
          [/^\(prepared\)$/u],
          [/^DELETE FROM event_projection_cascade_progress /u, /^UPDATE event_subscription_applications SET status/u],
          [/^SELECT 1; COMMIT$/u],
          [...opens, /^SELECT pg_advisory_xact_lock/u],
          [/^WITH saved_checkpoint AS /u],
          [/^SELECT 1; COMMIT$/u],
        ];
        expect(sent.slice(begun, ended + 1)).toEqual(
          shape.map((trip) => trip.map((text) => expect.stringMatching(text))),
        );
        expect((await itemsOf(native)).filter(({ item }) => item === "alone")).toEqual([
          { item: "alone", applied: 1, last_position: String(alone) },
        ]);
        expect((await records())[3]).toEqual([{ at: alone }]);

        // However the transaction before it ended, each began with nothing prepared, or with
        // the one text that enters the facts of a larger page, all of them before the first is
        // applied. None prepared a text twice, and each use was planned for its values.
        const kept = await all(
          native,
          `SELECT entered,min(statements) AS least,max(statements) AS most,max(statements-texts) AS again,max(generic) AS generic
            FROM timed_kept GROUP BY entered ORDER BY entered DESC`,
        );
        expect(kept).toEqual([
          { entered: true, least: 0, most: 1, again: 0, generic: 0 },
          // How many more a fact needs depends on what it met: an earlier attempt, a block, the time.
          { entered: false, least: expect.any(Number), most: expect.any(Number), again: 0, generic: 0 },
        ]);
        expect(kept[1]!.most).toBeLessThan(10);
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
