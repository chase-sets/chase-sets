import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import { mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  rebuildProjectionGroup,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createChannelsWorkerExternalChannelSaleRecorder } from "@chase-sets/channels/server";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  bootstrapPlatformControlPlane,
  createPostgresPlatformControlPlane,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import { createWorkerHost } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort } from "@chase-sets/platform-runtime/worker-lease";
import { createBuyerOfferPricing } from "@chase-sets/pricing/server";
import type { JsonObject } from "@chase-sets/primitives/json";
import { getPlatformWorkerContextsForRuntimeProfile } from "../src/config";
import { workerContextRegistry } from "../src/context-registry";
import {
  createFakeMoneyMovementGateway,
  createFakePaymentProcessorGateway,
  createSandboxPostageLabelProvider,
} from "../src/test-support/provider-gateways";

const name = "native_schedule_spec";
const contextNames = getPlatformWorkerContextsForRuntimeProfile("public");
/** What appends hold shared until they commit. */
const APPEND_FENCE = "-8041932795057830931";
/** An event that no group handles. */
const IGNORED = "identity.fixture.noted";
/** The groups whose rows are followed, each alone in its context here. */
const groups = {
  waitlist: {
    context: "public-presence",
    projection: "public-presence-waitlist-projection",
    checkpoint: "public-presence-waitlist-projection:public-presence:v1",
    table: "public_presence_waitlist_signups",
    row: "signup_id",
    id: "signupId",
  },
  "user-preferences": {
    context: "identity",
    projection: "identity-user-preferences-projection",
    checkpoint: "identity-user-preferences-projection:identity:v1",
    table: "identity_user_preferences",
    row: "user_id",
    id: "userId",
  },
} as const;
type GroupName = keyof typeof groups;
const groupNames = Object.keys(groups) as GroupName[];
const runnerName = (group: GroupName) => groups[group].context + "." + groups[group].projection;
const leaseName = (group: GroupName) => "projection-group:" + runnerName(group);

function configuration() {
  const { NATIVE_SCHEDULE_URL: url, NATIVE_SCHEDULE_MARKER: marker, NATIVE_SCHEDULE_BINARY: binary } = process.env;
  // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
  const major = process.env.NATIVE_SCHEDULE_PG_MAJOR ?? "18";
  const turns = process.env.NATIVE_SCHEDULE_TURNS ?? "one";
  // Has the worker without Node run beside the other. It is given every part there is, so it may reach no provider.
  const program = process.env.NATIVE_SCHEDULE_PROGRAM ?? "off";
  const addresses = Object.values(networkInterfaces()).flatMap((found) => found ?? []);
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  if (
    !url ||
    !/^postgresql:\/\/native_schedule_spec:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/native_schedule_spec$/u.test(url) ||
    new URL(url).port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    !["16", "18"].includes(major) ||
    !["one", "small", "any"].includes(turns) ||
    !["off", "on"].includes(program) ||
    (program === "on" && addresses.some((address) => !address.internal)) ||
    // The spec finds each worker's host, and what became of it, under /proc.
    process.platform !== "linux"
  )
    throw new Error("invalid native schedule fixture");
  return { url, marker, binary, major: Number(major), turns, program: program === "on" };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, limitMs: number, probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = performance.now() + limitMs;
  let failure: unknown;
  for (;;) {
    try {
      const found = await probe();
      if (found !== undefined && found !== false) return found;
      failure = undefined;
    } catch (error) {
      failure = error;
    }
    if (performance.now() > deadline)
      throw new Error("Not within " + limitMs / 1_000 + " s: " + what, failure ? { cause: failure } : undefined);
    await sleep(100);
  }
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const alive = (pid: number) =>
  readFile("/proc/" + pid + "/stat", "utf8").then(
    // A process nobody has waited for yet is over all the same.
    (stat) => !/\) [ZX] /u.test(stat),
    () => false,
  );

const config = configuration();
describe.skipIf(!config)("two workers, one of them with its native host's own schedule", () => {
  const { url, marker, binary, major, turns } = config ?? { url: "", marker: "", binary: "", major: 0, turns: "one" };
  const cleanups: (() => Promise<unknown>)[] = [];
  const pods: Pod[] = [];
  let directory: string;
  let urls: Readonly<Record<string, string>>;
  let environment: Record<string, string>;
  /** What gives the host each context's database. */
  let bindings: Readonly<Record<string, Readonly<Record<string, string>>>>;
  let pools: Readonly<Record<string, PgTransactionalPool>>;
  /** Stands for a worker of the TypeScript runtime, in this process. */
  let runtime: ReturnType<typeof composeRuntime>;
  const appended: Record<GroupName, string[]> = { waitlist: [], "user-preferences": [] };

  /** One worker process as it is deployed, with the host it starts. */
  class Pod {
    readonly log: string;
    readonly errors: string;
    readonly exit: Promise<number | string>;
    private readonly process: ChildProcess;
    private readonly hosts = new Set<number>();

    constructor(
      readonly id: string,
      readonly port: number,
      settings: Record<string, string>,
      private readonly withoutNode = false,
    ) {
      this.log = join(directory, id + ".jsonl");
      this.errors = join(directory, id + ".err");
      const [program, given] = withoutNode
        ? [binary, ["--worker"]]
        : [process.execPath, ["--import", "tsx", "src/main.ts"]];
      this.process = spawn(program, given, {
        cwd: join(import.meta.dirname, ".."),
        env: { ...environment, ...settings, WORKER_ID: id, PORT: String(port), LOG_FILE_PATH: this.log },
        // The worker without Node prints its lines.
        stdio: ["ignore", withoutNode ? openSync(this.errors, "a") : "ignore", openSync(this.errors, "a")],
      });
      this.exit = new Promise((resolve) => this.process.once("exit", (code, signal) => resolve(signal ?? code ?? -1)));
      pods.push(this);
    }

    async lines(type?: string): Promise<Record<string, unknown>[]> {
      const text = await readFile(this.log, "utf8").catch(() => "");
      return text
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => type === undefined || line.type === type);
    }

    async ready() {
      await until(this.id + " to be ready", 240_000, async () => {
        if (!this.running()) return true;
        return (await fetch("http://127.0.0.1:" + this.port + "/health/ready")).ok;
      });
      expect(this.running(), this.id).toBe(true);
    }

    /** That its hosts' schedules have started so many times in all. */
    async started(times: number) {
      await until(this.id + "'s schedule to start again", 90_000, async () => {
        return (await this.lines("native-schedule.started")).length >= times;
      });
      expect((await this.lines("native-schedule.started")).length).toBe(times);
    }

    /** How many hosts it has lost so far. */
    async exits() {
      return (await this.lines("discovery-category-host.exited")).length;
    }

    running() {
      return this.process.exitCode === null && this.process.signalCode === null;
    }

    /** The host process this worker runs now. */
    async host() {
      if (this.withoutNode) return this.process.pid!;
      const children = await readFile("/proc/" + this.process.pid + "/task/" + this.process.pid + "/children", "utf8");
      for (const pid of children.trim().split(" ").map(Number))
        if ((await readlink("/proc/" + pid + "/exe").catch(() => "")) === binary) {
          this.hosts.add(pid);
          return pid;
        }
      throw new Error(this.id + " runs no host");
    }

    signal(signal: NodeJS.Signals) {
      this.process.kill(signal);
      return this.exit;
    }

    /** Ends what is left of it, a host that has outlived its worker too. */
    async end() {
      if (this.running()) {
        await this.host().catch(() => undefined);
        await this.signal("SIGKILL");
      }
      for (const pid of this.hosts) if (await alive(pid)) process.kill(pid, "SIGKILL");
    }
  }

  const pod = async (id: string, scheduler: "native" | "off", more: Readonly<Record<string, string>> = {}) => {
    const settings = { WORKER_NATIVE_SCHEDULER: scheduler, WORKER_NATIVE_TURNS: turns, ...more };
    const started = new Pod(id, await freePort(), settings);
    await started.ready();
    expect((await started.lines("native-schedule.started")).length).toBe(scheduler === "native" ? 1 : 0);
    expect(await started.lines("native-schedule.boot_refused")).toEqual([]);
    await started.host();
    return started;
  };

  function composeRuntime(contexts: Readonly<Record<string, PgTransactionalPool>>) {
    const postage = createSandboxPostageLabelProvider();
    return createWorkerHost(workerContextRegistry, "platform-worker", {
      pools: contexts,
      runtimeProfile: "public",
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        moneyMovementGateway: createFakeMoneyMovementGateway(),
        operationsRecorder: { record: () => undefined },
        postageLabelProvider: postage,
        addressVerificationProvider: postage,
        commercialTermsResolver: createNoopCommercialTermsResolver(),
        channelConnectionIdentityReader: { resolve: async () => null },
        managedOfferPricing: createBuyerOfferPricing(contexts.pricing!),
        inventoryCleanupAuthority: { kind: "not-mounted" },
        channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(contexts.inventory!),
      },
    });
  }

  const incumbent = (group: GroupName, among = runtime) =>
    among.projectionGroups.find(
      (candidate) =>
        candidate.targetContextName === groups[group].context && candidate.projectionName === groups[group].projection,
    )!;

  const poolOf = (group: GroupName) => pools[groups[group].context]!;

  async function rowsOf<Row>(pool: PgTransactionalPool, sql: string, values: readonly unknown[] = []) {
    return (await pool.query<Row>(sql, values)).rows;
  }

  /**
   * What the workers did to the followed groups, kept by triggers: every row written, by which session,
   * and every checkpoint and receipt with the lease number it was written under. A pace above zero
   * makes each written row take that many seconds, so that a pass can be met in the middle, or each
   * append, which then holds the fence for as long.
   */
  async function audit() {
    for (const group of groupNames) {
      const { table, row, projection } = groups[group];
      await poolOf(group).query(`CREATE SCHEMA audit;
        CREATE TABLE audit.pace (of text PRIMARY KEY, seconds double precision NOT NULL);
        INSERT INTO audit.pace VALUES ('row', 0), ('append', 0);
        CREATE TABLE audit.writes (id bigserial PRIMARY KEY, row_key text NOT NULL, role text NOT NULL, backend integer NOT NULL);
        CREATE TABLE audit.checkpoints (id bigserial PRIMARY KEY, position bigint NOT NULL, owner text, token bigint);
        CREATE FUNCTION audit.write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          PERFORM pg_sleep((SELECT seconds FROM audit.pace WHERE of = 'row'));
          INSERT INTO audit.writes (row_key, role, backend) VALUES (to_jsonb(NEW) ->> TG_ARGV[0], session_user, pg_backend_pid());
          RETURN NULL; END $$;
        CREATE FUNCTION audit.checkpoint() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          INSERT INTO audit.checkpoints (position, owner, token)
          VALUES (NEW.last_global_position, NEW.lease_owner_id, NEW.lease_fencing_token);
          RETURN NULL; END $$;
        CREATE FUNCTION audit.append() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          PERFORM pg_sleep((SELECT seconds FROM audit.pace WHERE of = 'append'));
          RETURN NULL; END $$;
        CREATE TRIGGER audit_append AFTER INSERT ON event_store_events
          FOR EACH STATEMENT EXECUTE FUNCTION audit.append();
        CREATE TRIGGER audit_write AFTER INSERT OR UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION audit.write('${row}');
        CREATE TRIGGER audit_checkpoint AFTER INSERT OR UPDATE ON event_subscription_checkpoints
          FOR EACH ROW WHEN (NEW.projection_name = '${projection}') EXECUTE FUNCTION audit.checkpoint()`);
    }
    await pools.control!.query(`CREATE SCHEMA audit;
      CREATE TABLE audit.receipts (id bigserial PRIMARY KEY, runner text NOT NULL, owner text, token bigint);
      CREATE FUNCTION audit.receipt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
        INSERT INTO audit.receipts (runner, owner, token) VALUES (NEW.runner_name, NEW.owner_id, NEW.fencing_token);
        RETURN NULL; END $$;
      CREATE TRIGGER audit_receipt AFTER INSERT OR UPDATE ON platform_runner_statuses
        FOR EACH ROW EXECUTE FUNCTION audit.receipt();
      CREATE TABLE audit.leases (id bigserial PRIMARY KEY, name text NOT NULL, origin text);
      CREATE FUNCTION audit.lease() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
        INSERT INTO audit.leases (name, origin) VALUES (NEW.lease_name, NEW.metadata ->> 'origin');
        RETURN NULL; END $$;
      CREATE TRIGGER audit_lease AFTER INSERT ON platform_control_leases
        FOR EACH ROW EXECUTE FUNCTION audit.lease()`);
  }

  const pace = (group: GroupName, seconds: number, of: "row" | "append" = "row") =>
    poolOf(group).query("UPDATE audit.pace SET seconds = $1 WHERE of = $2", [seconds, of]);

  /** Whether a session of the group's database is held up by its pace. */
  const paced = async (group: GroupName) =>
    (
      await rowsOf(pools.admin!, "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event = 'PgSleep'", [
        new URL(urls[groups[group].context]!).pathname.slice(1),
      ])
    ).length > 0;

  const context = {
    tenantId: "tnt_schedule_fixture",
    audit: { performedByUserId: "usr_schedule", forAccountId: "acc_schedule" },
  } as EventStoreContext;

  /** One append of that many events to a new row's stream, each of which writes the row. Where it ends. */
  async function append(group: GroupName, count = 1) {
    const first = appended[group].length;
    const id = "row" + String(first).padStart(5, "0");
    const events = Array.from({ length: count }, (_, i) => {
      const at = new Date(Date.UTC(2026, 11, 1) + (first + i) * 1_000).toISOString();
      return group === "waitlist"
        ? {
            eventType: "public-presence.waitlist-signup." + (i === 0 ? "recorded" : "updated"),
            payload: {
              signupId: id,
              email: id + "@example.test",
              role: i % 2 === 0 ? "sell" : "buy",
              interests: ["singles"],
              emailConsentAcceptedAt: at,
              marketingConsentAcceptedAt: null,
              source: {
                pagePath: "/" + i,
                referrer: null,
                utmSource: null,
                utmMedium: null,
                utmCampaign: null,
                utmContent: null,
                utmTerm: null,
              },
              [i === 0 ? "recordedAt" : "updatedAt"]: at,
            } as JsonObject,
          }
        : {
            eventType: "identity.user-preferences.updated",
            payload: {
              userId: id,
              colorMode: i % 2 === 0 ? "dark" : "light",
              density: "comfortable",
              reducedMotion: "system",
              locale: "en-US",
              timeZone: "UTC",
            } as JsonObject,
          };
    });
    const facts = await createPostgresEventStore({ pool: poolOf(group) }).appendToStream({
      streamId: (group === "waitlist" ? "public-presence.waitlist-signup-" : "identity.user-preferences-") + id,
      expectedVersion: "any",
      context,
      events,
    });
    for (let i = 0; i < count; i++) appended[group].push(id);
    return Number(facts.at(-1)!.globalPosition);
  }

  /** Appends one event to Identity that none of its groups handles. Where it ends. */
  async function appendIgnored() {
    const [fact] = await createPostgresEventStore({ pool: pools.identity! }).appendToStream({
      streamId: "identity.fixture-notes",
      expectedVersion: "any",
      context,
      events: [{ eventType: IGNORED, payload: { noted: true } }],
    });
    return Number(fact!.globalPosition);
  }

  /** How often the group's lease was taken for a move of its checkpoint alone, and for anything else. */
  async function leasesTaken(group: GroupName) {
    const [taken] = await rowsOf<{ moves: string; others: string }>(
      pools.control!,
      "SELECT count(*) FILTER (WHERE origin = 'native-unhandled-events') AS moves, count(*) FILTER (WHERE origin IS DISTINCT FROM 'native-unhandled-events') AS others FROM audit.leases WHERE name = $1",
      [leaseName(group)],
    );
    return { moves: Number(taken!.moves), others: Number(taken!.others) };
  }

  /** The followed group's marker, its recorded readiness and the position its status tells. */
  async function told(group: GroupName) {
    const [marker] = await rowsOf<{ at: string }>(
      poolOf(group),
      "SELECT last_global_position AS at FROM event_projection_recovery_markers WHERE projection_kind = 'subscription' AND projection_key = $1",
      [groups[group].checkpoint],
    );
    const [ready] = await rowsOf<{ at: string }>(
      pools.control!,
      "SELECT ready_position AS at FROM platform_projection_checkpoint_readiness WHERE checkpoint_key = $1",
      [groups[group].checkpoint],
    );
    const [status] = await rowsOf<{ at: string }>(
      pools.control!,
      "SELECT status #>> '{subscriptions,0,lastGlobalPosition}' AS at FROM platform_projection_status_snapshots WHERE projection_key = $1",
      [runnerName(group)],
    );
    return [marker, ready, status].map((row) => Number(row?.at));
  }

  const checkpoint = async (group: GroupName) => {
    const [row] = await rowsOf<{ position: string; owner: string | null; token: string | null }>(
      poolOf(group),
      "SELECT last_global_position AS position, lease_owner_id AS owner, lease_fencing_token AS token FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
      [groups[group].checkpoint],
    );
    return { position: Number(row?.position ?? 0), owner: row?.owner, token: Number(row?.token) };
  };

  const level = (group: GroupName, position: number, limitMs = 60_000) =>
    until(group + " to reach " + position, limitMs, async () => {
      const at = await checkpoint(group);
      return at.position >= position && at;
    });

  /** How long each of so many single appends took to be applied, one after another. */
  async function lags(group: GroupName, count: number, restMs: number, limitMs: number) {
    const waits: number[] = [];
    for (let i = 0; i < count; i++) {
      const began = performance.now();
      await level(group, await append(group), limitMs);
      waits.push(Math.round(performance.now() - began));
      await sleep(restMs);
    }
    return waits;
  }

  const writes = async (group: GroupName) =>
    Number((await rowsOf<{ count: string }>(poolOf(group), "SELECT count(*) FROM audit.writes"))[0]!.count);

  const lease = async (group: GroupName) =>
    (
      await rowsOf<{ owner_id: string; fencing_token: string }>(
        pools.control!,
        "SELECT owner_id, fencing_token FROM platform_control_leases WHERE lease_name = $1 AND expires_at > now()",
        [leaseName(group)],
      )
    )[0];

  /**
   * Appends more events at once than a pass applies in one transaction, at a pace that takes it some
   * twelve seconds, and waits until it has committed the first of them and is busy with others.
   */
  async function midPass(group: GroupName) {
    await pace(group, 0.05);
    const before = await writes(group);
    const last = await append(group, 240);
    const held = await until(
      group + " to be in the middle of a pass",
      90_000,
      async () => (await paced(group)) && (await writes(group)) > before && lease(group),
    );
    expect((await writes(group)) - before).toBeLessThan(240);
    expect((await checkpoint(group)).position).toBeLessThan(last);
    return { last, held };
  }

  async function wake(group: GroupName, requiredPosition: number) {
    const { wakeIntentId } = await createPostgresWorkSignalStore(pools.control!).enqueueProjectionWakeIntent({
      sourceContextName: groups[group].context,
      targetContextName: groups[group].context,
      projectionName: groups[group].projection,
      checkpointKey: groups[group].checkpoint,
      requiredPosition,
      priorityLane: "hot",
      origin: "operator",
    });
    return wakeIntentId;
  }

  const saidOfWake = async (worker: Pod, outcome: string, wakeIntentId: string) =>
    (await worker.lines("projection-wake.intent." + outcome)).filter((line) => line.wakeIntentId === wakeIntentId);

  const content = async (group: GroupName, pool = poolOf(group)) =>
    (
      await rowsOf<{ content: Record<string, unknown> }>(
        pool,
        "SELECT to_jsonb(r) AS content FROM " + groups[group].table + " r ORDER BY " + groups[group].row,
      )
    ).map((row) => row.content);

  /** What the followed group's rows, checkpoints and receipts have to show, whatever happened. */
  async function proven(group: GroupName) {
    const pool = poolOf(group);
    const key = [groups[group].checkpoint];
    // Each event wrote its row once: nothing was lost and nothing applied twice.
    expect(await rowsOf(pool, "SELECT row_key, count(*) FROM audit.writes GROUP BY 1 ORDER BY 1")).toEqual(
      await rowsOf(
        pool,
        "SELECT payload ->> '" +
          groups[group].id +
          "' AS row_key, count(*) FROM event_store_events WHERE event_type <> $1 GROUP BY 1 ORDER BY 1",
        [IGNORED],
      ),
    );
    expect(
      await rowsOf(
        pool,
        "SELECT status, count(*) FROM event_subscription_applications WHERE projection_key = $1 GROUP BY 1",
        key,
      ),
    ).toEqual([{ status: "applied", count: String(appended[group].length) }]);
    // Events, checkpoints and receipts bear lease numbers that only rise, each of one worker.
    type Numbered = Readonly<{ owner: string; token: string; position?: string }>;
    const numbers = {
      applications: await rowsOf<Numbered>(
        pool,
        "SELECT lease_owner_id AS owner, lease_fencing_token AS token FROM event_subscription_applications WHERE projection_key = $1 ORDER BY global_position",
        key,
      ),
      checkpoints: await rowsOf<Numbered>(pool, "SELECT owner, token, position FROM audit.checkpoints ORDER BY id"),
      receipts: await rowsOf<Numbered>(
        pools.control!,
        "SELECT owner, token FROM audit.receipts WHERE runner = $1 ORDER BY id",
        [runnerName(group)],
      ),
    };
    const owners = new Map<string, string>();
    for (const [kind, rows] of Object.entries(numbers)) {
      expect(rows.length, kind).toBeGreaterThan(0);
      const tokens = rows.map((row) => Number(row.token));
      expect(tokens, kind).toEqual([...tokens].sort((a, b) => a - b));
      for (const { owner, token } of rows) {
        expect(owners.get(token) ?? owner, kind).toBe(owner);
        owners.set(token, owner);
      }
    }
    const positions = numbers.checkpoints.map((row) => Number(row.position));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // A pass writes over a session of its own, and none wrote in between another's rows.
    const sessions = await rowsOf<{ backend: number }>(
      pool,
      "SELECT backend FROM audit.writes WHERE role <> $1 ORDER BY id",
      [name],
    );
    const passes = sessions.filter((row, i) => row.backend !== sessions[i - 1]?.backend);
    expect(new Set(passes.map((row) => row.backend)).size).toBe(passes.length);
    return numbers;
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "native-schedule-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const { admin } = createMultiContextTestPools({ admin: url });
    cleanups.push(() => closeMultiContextTestPools({ admin }));
    expect(
      await rowsOf(
        admin,
        "SELECT current_setting('server_version_num')::int / 10000 AS major, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database() AND datname = $1",
        [name],
      ),
    ).toEqual([{ major, marker: "native-schedule:" + marker }]);
    urls = createMultiContextTestDatabaseUrls(url, [...contextNames, "control"], "native_schedule");
    const replayed: Readonly<Record<string, string>> = createMultiContextTestDatabaseUrls(
      url,
      groupNames.map((group) => groups[group].context),
      "native_replay",
    );
    await ensureMultiContextTestDatabases(url, urls);
    await ensureMultiContextTestDatabases(url, replayed);
    // Each database belongs to its own role. The spec itself works as the server's owner, whom no
    // credential refuses.
    const owned = createMultiContextTestPools({ ...urls });
    const ownedReplay = createMultiContextTestPools({ ...replayed });
    await bootstrapPlatformControlPlane(owned.control!);
    for (const { module, pool } of composeRuntime(owned).mountedContexts) {
      await bootstrapContextDatabase(module, pool);
      const replay = ownedReplay[module.contextName];
      if (replay) await bootstrapContextDatabase(module, replay);
    }
    await closeMultiContextTestPools(owned);
    await closeMultiContextTestPools(ownedReplay);
    const asOwner = (all: Readonly<Record<string, string>>, prefix = "") =>
      Object.fromEntries(
        Object.entries(all).map(([key, value]) => [
          prefix + key,
          Object.assign(new URL(url), { pathname: new URL(value).pathname }).href,
        ]),
      );
    const opened = createMultiContextTestPools({ ...asOwner(urls), ...asOwner(replayed, "replay:") });
    cleanups.push(() => closeMultiContextTestPools(opened));
    pools = { ...opened, admin };
    runtime = composeRuntime(pools);
    await audit();

    const certificates = await createCertificates(directory);
    const { port } = new URL(url);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(port) });
    cleanups.push(() => proxy.close());
    const local = (value: string, at = port) => Object.assign(new URL(value), { hostname: "localhost", port: at }).href;
    const verified = (value: string) =>
      local(value, String(proxy.port)) +
      "?" +
      new URLSearchParams({
        sslmode: "verify-full",
        sslrootcert: certificates.caA,
        uselibpqcompat: "true",
      }).toString();
    const variable = (prefix: string, key: string) => prefix + key.toUpperCase().replaceAll("-", "_");
    const example = parseEnv(await readFile(join(import.meta.dirname, "../.env.example"), "utf8")) as Record<
      string,
      string
    >;
    bindings = Object.fromEntries(
      contextNames.map((key) => [key, { [variable("BOOTSTRAP_DATABASE_URL_", key)]: verified(urls[key]!) }]),
    );
    environment = {
      ...Object.fromEntries(["PATH", "HOME", "TMPDIR"].map((key) => [key, process.env[key] ?? ""])),
      // All but the databases, which are a development stack's.
      ...Object.fromEntries(Object.entries(example).filter(([key]) => !key.includes("DATABASE"))),
      ...Object.fromEntries(contextNames.map((key) => [variable("DATABASE_URL_", key), local(urls[key]!)])),
      ...Object.assign(
        {},
        ...["catalog", "discovery", ...groupNames.map((group) => groups[group].context)].map((key) => bindings[key]),
      ),
      PLATFORM_CONTROL_DATABASE_URL: local(urls.control!),
      PLATFORM_WORK_SIGNAL_DATABASE_URL: local(urls.control!),
      BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: verified(urls.control!),
      DEPLOYMENT_ENVIRONMENT: "test",
      OBSERVABILITY_ENABLED: "false",
      NOTIFICATION_EMAIL_PROVIDER: "noop",
      WORKER_DISCOVERY_HOST_BINARY: binary,
      CHASE_SETS_DEV_POSTGRES_CA: certificates.caA,
      WORKER_NATIVE_PROJECTION_GROUPS: groupNames.join(","),
      WORKER_NATIVE_IDLE_CHECK: "native",
      // Only the wakes the spec asks for, so that what is left shows each worker's own polling.
      WORKER_PROJECTION_WAKE_RELAY_ENABLED: "false",
    };
  });

  let failed = false;
  afterAll(async () => {
    for (const each of pods) {
      await each.end();
      if (!failed) continue;
      // The groups that stay in TypeScript fail beside the native ones, and are many.
      const lines = (await each.lines()).filter((line) => /native|discovery|wake/u.test(String(line.type))).slice(-40);
      console.error(each.id + "\n" + lines.map((line) => JSON.stringify(line).slice(0, 600)).join("\n"));
      console.error(
        (await readFile(each.errors, "utf8"))
          .split("\n")
          .filter((line) => !line.startsWith("{"))
          .slice(-25)
          .join("\n"),
      );
    }
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  // Each step starts from what the one before left.
  afterEach(({ task }) => {
    failed ||= task.result?.state === "fail";
  });
  const step = (title: string, run: () => Promise<void>, timeout = 900_000) =>
    it(title, { timeout }, async ({ skip }) => {
      if (failed) skip();
      await run();
    });
  const note = (what: string) => console.info("measured: " + what);
  let scheduled: Pod;
  let polling: Pod;
  /** Of the scheduled worker's host for the waitlist. */
  let ownerId: string | null | undefined;

  step("take turns on one group, neither under an older lease number nor starved", async () => {
    for (const group of groupNames) for (let i = 0; i < 150; i++) await append(group);
    // A host holds leases under an owner id of its own; alone, a worker shows its.
    polling = await pod("polling-1", "off");
    const alone = { waitlist: await level("waitlist", 150), "user-preferences": await level("user-preferences", 150) };
    scheduled = await pod("scheduled-1", "native");
    const end = performance.now() + 60_000;
    while (performance.now() < end) {
      for (const group of groupNames) await append(group);
      await sleep(400);
    }
    for (const group of groupNames) {
      await level(group, appended[group].length);
      const turns = await rowsOf<{ owner: string; count: string }>(
        poolOf(group),
        "SELECT lease_owner_id AS owner, count(DISTINCT lease_fencing_token) FROM event_subscription_applications WHERE projection_key = $1 AND lease_fencing_token > $2 GROUP BY 1 ORDER BY 1",
        [groups[group].checkpoint, alone[group].token],
      );
      const polled = turns.filter((row) => row.owner === alone[group].owner).map((row) => row.count);
      const own = turns.filter((row) => row.owner !== alone[group].owner).map((row) => row.count);
      note(
        group + ", passes in 60 s: " + polled.join() + " of the polled host, " + own.join() + " of the scheduled one",
      );
      expect([polled.length, own.length]).toEqual([1, 1]);
      for (const row of turns) expect(Number(row.count)).toBeGreaterThanOrEqual(5);
      await proven(group);
    }
  });

  step("events that a group ignores take its checkpoint on, beside another worker's passes", async () => {
    const before = await leasesTaken("user-preferences");
    let last = 0;
    for (let i = 0; i < 100; i++) {
      last = i % 25 === 24 ? await append("user-preferences") : await appendIgnored();
      await sleep(250);
    }
    await level("user-preferences", last);
    const after = await leasesTaken("user-preferences");
    note(
      "beside a polling worker, 96 ignored events and 4 handled ones: " +
        (after.moves - before.moves) +
        " moves and " +
        (after.others - before.others) +
        " passes",
    );
    expect(after.moves).toBeGreaterThan(before.moves);
    for (const group of groupNames) await proven(group);
  });

  step("groups whose passes take uneven time share the hosts, and nothing is lost", async () => {
    const seconds = { waitlist: [0, 0.02, 0.2], "user-preferences": [0.1, 0, 0.01] };
    const databases = groupNames.map((group) => new URL(urls[groups[group].context]!).pathname.slice(1));
    let [samples, both] = [0, 0];
    let going = true;
    const watching = (async () => {
      for (; going; await sleep(20)) {
        const [writing] = await rowsOf<{ groups: string }>(
          pools.admin!,
          "SELECT count(DISTINCT datname) AS groups FROM pg_stat_activity WHERE datname = ANY($1) AND wait_event = 'PgSleep'",
          [databases],
        );
        samples += 1;
        if (Number(writing!.groups) === groupNames.length) both += 1;
      }
    })();
    try {
      for (let i = 0; i < 60; i++) {
        for (const group of groupNames) {
          await pace(group, seconds[group][i % 3]!);
          await append(group, 1 + ((i * 7) % 11));
        }
        await sleep(300);
      }
      for (const group of groupNames) await pace(group, 0);
      for (const group of groupNames) await level(group, await append(group));
    } finally {
      going = false;
      await watching;
    }
    note("both groups wrote at the same moment in " + both + " of " + samples + " samples");
    // With another worker always waiting a second turn is rare, so whether one was met is chance.
    // The step after next has this worker to itself and settles it.
    if (turns === "one") expect(both).toBe(0);
    for (const group of groupNames) await proven(group);
  });

  step("a wake that arrives during a scheduled pass waits for it and is done", async () => {
    expect(await polling.signal("SIGTERM")).toBe(0);
    const { held } = await midPass("waitlist");
    ownerId = held.owner_id;
    const last = await append("waitlist");
    const asked = performance.now();
    const wakeIntentId = await wake("waitlist", last);
    const completed = await until(
      "the wake to be completed",
      60_000,
      async () => (await saidOfWake(scheduled, "completed", wakeIntentId))[0],
    );
    note(
      "wake " +
        String(completed.outcome) +
        " after " +
        Math.round(performance.now() - asked) +
        " ms, attempts " +
        String(completed.attemptCount),
    );
    await level("waitlist", last, 1_000);
    await pace("waitlist", 0);
    await proven("waitlist");
  });

  step("a group with little to do waits for a long pass only where one at a time has its turn", async () => {
    await level("user-preferences", await append("user-preferences"));
    const { last, held } = await midPass("waitlist");
    const began = performance.now();
    await level("user-preferences", await append("user-preferences"));
    note("applied beside a pass of some five seconds after ms " + Math.round(performance.now() - began));
    // Each pass has a lease number of its own, and this one ends with a page.
    const during = (await lease("waitlist"))?.fencing_token === held.fencing_token;
    expect(during).toBe(turns !== "one");
    await level("waitlist", last);
    await pace("waitlist", 0);
    for (const group of groupNames) await proven(group);
  });

  step("a group with more than a page to apply waits for a long pass unless any may pass beside it", async () => {
    await level("user-preferences", await append("user-preferences"));
    const { last, held } = await midPass("waitlist");
    const before = await checkpoint("user-preferences");
    const position = await append("user-preferences", 240);
    const began = performance.now();
    await until("a page of the second group", 60_000, async () => {
      return (await checkpoint("user-preferences")).position >= before.position + 100;
    });
    note("a page applied beside a pass of some five seconds after ms " + Math.round(performance.now() - began));
    const during = (await lease("waitlist"))?.fencing_token === held.fencing_token;
    expect(during).toBe(turns === "any");
    await pace("waitlist", 0);
    await level("waitlist", last);
    await level("user-preferences", position);
    for (const group of groupNames) await proven(group);
  });

  step("a host killed with a pass of each group under way applies nothing twice", async () => {
    if (turns === "one") return;
    const exits = await scheduled.exits();
    const { last } = await midPass("waitlist");
    await pace("user-preferences", 0.5);
    const position = await append("user-preferences", 8);
    await until("the second pass to be under way", 10_000, async () => {
      return (await paced("user-preferences")) && (await paced("waitlist")) && lease("user-preferences");
    });
    process.kill(await scheduled.host(), "SIGKILL");
    for (const group of groupNames) await pace(group, 0);
    await level("waitlist", last, 180_000);
    await level("user-preferences", position, 180_000);
    await scheduled.started(exits + 2);
    await scheduled.ready();
    for (const group of groupNames) await proven(group);
  });

  step("a group has no pass for events it ignores, and its checkpoint is told all the same", async () => {
    await level("user-preferences", await append("user-preferences"));
    await sleep(2_000);
    const before = await leasesTaken("user-preferences");
    const waits: number[] = [];
    for (let i = 0; i < 20; i++) {
      const began = performance.now();
      const position = await appendIgnored();
      await level("user-preferences", position, 20_000);
      waits.push(Math.round(performance.now() - began));
      await until("the move to be told", 10_000, async () =>
        (await told("user-preferences")).every((at) => at === position),
      );
    }
    note("moved past ignored events after ms " + waits.join(", "));
    const after = await leasesTaken("user-preferences");
    expect(after.moves - before.moves).toBe(20);
    // The one that every group has now and then may fall into this.
    expect(after.others - before.others).toBeLessThanOrEqual(1);

    // A host that is killed while checkpoints move leaves each with its marker.
    let going = true;
    const appending = (async () => {
      // More than a thousand between two looks would be left to passes.
      while (going) {
        await appendIgnored();
        await sleep(20);
      }
    })();
    const exits = await scheduled.exits();
    try {
      for (let i = 0; i < 3; i++) {
        const host = await scheduled.host();
        const { moves } = await leasesTaken("user-preferences");
        await until("its checkpoint to move again", 60_000, async () => {
          return (await leasesTaken("user-preferences")).moves > moves;
        });
        process.kill(host, "SIGKILL");
        const { position } = await checkpoint("user-preferences");
        const [marker] = await told("user-preferences");
        expect(marker).toBeGreaterThanOrEqual(position);
        await scheduled.started(exits + i + 2);
        expect(await scheduled.host()).not.toBe(host);
      }
    } finally {
      going = false;
      await appending;
    }
    await level("user-preferences", await append("user-preferences"));
    await scheduled.ready();
    for (const group of groupNames) await proven(group);
  });

  step("a pass whose lease is taken over writes nothing after the new holder", async () => {
    const exits = await scheduled.exits();
    const { last, held } = await midPass("waitlist");
    const taken = await withPgTransaction(pools.control!, async (db) => {
      await db.query(
        "UPDATE platform_control_leases SET expires_at = now() - interval '1 second' WHERE lease_name = $1",
        [leaseName("waitlist")],
      );
      return createPostgresWorkerLeasePort(db).acquireLease({
        leaseName: leaseName("waitlist"),
        ownerId: "thief",
        ttlMs: 60_000,
      });
    });
    expect(Number(taken!.fencingToken)).toBe(Number(held.fencing_token) + 1);
    await pace("waitlist", 0);
    await syncProjectionGroup(incumbent("waitlist"), {
      ownerId: "thief",
      fencingToken: taken!.fencingToken,
      settleIdleCheckpoints: true,
    });
    expect(await checkpoint("waitlist")).toMatchObject({ position: last, owner: "thief" });
    await createPostgresWorkerLeasePort(pools.control!).releaseLease(taken!);
    // The host ends after a pass whose end it can't tell, and the next one has an owner id of its own.
    const after = await level("waitlist", await append("waitlist"));
    expect(["thief", ownerId]).not.toContain(after.owner);
    expect(await scheduled.exits()).toBe(exits + 1);
    await scheduled.started(exits + 2);
    const unconfirmed = await scheduled.lines("discovery-waitlist-host.pass_unconfirmed");
    note("lost lease " + JSON.stringify(unconfirmed.at(-1)));
    expect(unconfirmed.length).toBeGreaterThan(0);
    await proven("waitlist");
  });

  step("appends that overlap without a gap, or one that takes long, hold up nobody for good", async () => {
    // Four sessions, each append longer than the first tries wait for, begun one after another.
    let going = true;
    const appenders = [0, 1, 2, 3].map(async (i) => {
      await sleep(i * 300);
      while (going)
        await withPgTransaction(poolOf("waitlist"), async (db) => {
          await db.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [APPEND_FENCE]);
          await db.query("SELECT pg_sleep(1.2)");
        });
    });
    try {
      note("applied beside overlapping appends after ms " + (await lags("waitlist", 12, 1_000, 45_000)).join(", "));
    } finally {
      going = false;
      await Promise.all(appenders);
    }

    // Each read that no append keeps waiting halves the limit that those above have raised.
    for (let i = 0; i < 6; i++) await level("waitlist", await append("waitlist"));
    // One append that takes 20 s: each try of the schedule for the head ends after its own limit.
    const { position: before } = await checkpoint("waitlist");
    await pace("waitlist", 20, "append");
    let holding = true;
    const appending = append("waitlist").finally(() => (holding = false));
    // Watched from before the fence is held, so the first and shortest try is seen too.
    const tries = new Map<string, number>();
    const watching = (async () => {
      while (holding) {
        const waiting = await rowsOf<{ pid: number; began: string; ms: string }>(
          pools.admin!,
          "SELECT pid, query_start::text AS began, extract(epoch FROM clock_timestamp() - query_start) * 1000 AS ms FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'WITH patience%'",
        );
        for (const one of waiting) tries.set(one.pid + " " + one.began, Number(one.ms));
        await sleep(20);
      }
    })();
    await until("the append to hold the fence", 15_000, () => paced("waitlist"));
    await pace("waitlist", 0, "append");
    await sleep(5_000);
    note("another context beside a long append after ms " + (await lags("user-preferences", 3, 0, 8_000)).join(", "));
    expect((await checkpoint("waitlist")).position).toBe(before);
    expect(holding).toBe(true);
    const position = await appending;
    await watching;
    note("tries for the head during a long append, ms " + [...tries.values()].map(Math.round).join(", "));
    expect(tries.size).toBeGreaterThanOrEqual(4);
    expect(Math.max(...tries.values())).toBeLessThan(4_500);
    expect(Math.min(...tries.values())).toBeLessThan(400);
    await level("waitlist", position, 30_000);
    expect(await scheduled.lines("native-schedule.unread")).toEqual([]);
    for (const group of groupNames) await proven(group);
  });

  step("a read that is given up ends on the server as well", async () => {
    const exits = await scheduled.exits();
    const waited = new Map<string, number>();
    await withPgTransaction(poolOf("waitlist"), async (db) => {
      await db.query("LOCK TABLE event_projection_blocked_streams IN ACCESS EXCLUSIVE MODE");
      // Longer than the schedule waits for any of its reads, twice over.
      for (const end = performance.now() + 25_000; performance.now() < end; await sleep(100))
        for (const one of await rowsOf<{ pid: number; began: string; ms: string }>(
          pools.admin!,
          "SELECT pid, query_start::text AS began, extract(epoch FROM clock_timestamp() - query_start) * 1000 AS ms FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT ''head'' AS kind%'",
        ))
          waited.set(one.pid + " " + one.began, Number(one.ms));
    });
    note("the schedule's reads waited on the server, ms " + [...waited.values()].map(Math.round).join(", "));
    expect(waited.size).toBeGreaterThan(1);
    expect(Math.max(...waited.values())).toBeLessThan(11_000);
    await level("waitlist", await append("waitlist"), 90_000);
    expect(await scheduled.exits()).toBe(exits);
    for (const group of groupNames) await proven(group);
  });

  step("a database that refuses its credential holds up its own groups only, and they recover", async () => {
    const exits = await scheduled.exits();
    const { username, password } = new URL(urls.identity!);
    await pools.admin!.query("ALTER ROLE " + username + " PASSWORD 'refused'");
    await pools.admin!.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [username]);
    const position = await append("user-preferences");
    // Its reads fail first; a pass that had already begun fails with the refusal itself.
    const said = await until("the schedule to say so", 30_000, async () =>
      [
        ...(await scheduled.lines("native-schedule.unread")),
        ...(await scheduled.lines("native-schedule.refused")),
      ].find((line) => JSON.stringify(line.contexts).includes("identity")),
    );
    note("a refused credential shows as " + String(said.type) + " " + JSON.stringify(said.contexts));
    // One that comes before the schedule has noticed may fail once, as any wake does then.
    const wakeIntentId = await wake("user-preferences", position);
    note("the other context while one is refused after ms " + (await lags("waitlist", 20, 500, 20_000)).join(", "));
    expect((await checkpoint("user-preferences")).position).toBeLessThan(position);
    const [intent] = await rowsOf<{ state: string; attempt_count: number }>(
      pools.control!,
      "SELECT state, attempt_count FROM platform_projection_wake_intents WHERE wake_intent_id = $1",
      [wakeIntentId],
    );
    const deferred = (await saidOfWake(scheduled, "deferred", wakeIntentId)).length;
    const charged = (await saidOfWake(scheduled, "run_failed", wakeIntentId)).length;
    note("the refused group's wake " + JSON.stringify({ ...intent, deferred, charged }));
    expect(deferred).toBeGreaterThan(0);
    expect(charged).toBe(0);
    expect(intent!.attempt_count).toBeLessThanOrEqual(1);
    await pools.admin!.query("ALTER ROLE " + username + " PASSWORD '" + password + "'");
    const began = performance.now();
    await level("user-preferences", position, 90_000);
    note("level again after the credential is accepted, ms " + Math.round(performance.now() - began));
    expect(await scheduled.exits()).toBe(exits);
    for (const group of groupNames) await proven(group);
  });

  step("a host killed in the middle of a pass is started again and applies nothing twice", async () => {
    const exits = await scheduled.exits();
    const { last } = await midPass("waitlist");
    const host = await scheduled.host();
    process.kill(host, "SIGKILL");
    const began = performance.now();
    await pace("waitlist", 0);
    await level("waitlist", last, 180_000);
    note("level again after the host was killed, ms " + Math.round(performance.now() - began));
    expect(await scheduled.host()).not.toBe(host);
    await scheduled.started(exits + 2);
    await level("waitlist", await append("waitlist"));
    await scheduled.ready();
    for (const group of groupNames) await proven(group);
  });

  step("a worker told to stop in the middle of a pass ends it and leaves nothing running", async () => {
    const { held } = await midPass("waitlist");
    const host = await scheduled.host();
    const began = performance.now();
    expect(await scheduled.signal("SIGTERM")).toBe(0);
    note("gone after a stop in the middle of a pass, ms " + Math.round(performance.now() - began));
    expect(await alive(host)).toBe(false);
    expect(await lease("waitlist")).toBeUndefined();
    expect(
      await rowsOf(
        pools.control!,
        "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name = $1",
        [leaseName("waitlist")],
      ),
    ).toEqual([{ fencing_token: held.fencing_token }]);
    await pace("waitlist", 0);
  });

  step("a host that loses its worker ends its pass, starts nothing, and the other worker takes over", async () => {
    scheduled = await pod("scheduled-2", "native");
    ownerId = (await level("waitlist", await append("waitlist"))).owner;
    polling = await pod("polling-2", "off");
    let met: Awaited<ReturnType<typeof midPass>>;
    // Until it is the scheduled one's turn.
    do {
      await pace("waitlist", 0);
      await level("waitlist", await append("waitlist"));
      met = await midPass("waitlist");
    } while (met.held.owner_id !== ownerId);
    const host = await scheduled.host();
    const began = performance.now();
    await scheduled.signal("SIGKILL");
    const over = await level("waitlist", await append("waitlist"), 90_000);
    note(
      "the other worker is level ms after one was lost: " +
        Math.round(performance.now() - began) +
        ", the host " +
        // It ends with its container, not with its worker.
        ((await alive(host)) ? "still there" : "gone"),
    );
    expect(over.owner).not.toBe(ownerId);
    await pace("waitlist", 0);
    for (let i = 0; i < 10; i++) {
      expect((await level("waitlist", await append("waitlist"))).owner).toBe(over.owner);
      await sleep(500);
    }
    expect(
      await rowsOf(
        poolOf("waitlist"),
        "SELECT event_id FROM event_subscription_applications WHERE lease_owner_id = $1 AND lease_fencing_token > $2",
        [ownerId, met.held.fencing_token],
      ),
    ).toEqual([]);
    await proven("waitlist");
    expect(await polling.signal("SIGTERM")).toBe(0);
  });

  step("a worker that takes over from another of its kind keeps checkpoints moving past ignored events", async () => {
    const first = await pod("scheduled-3", "native");
    const [{ id }] = (await rowsOf<{ id: string }>(
      poolOf("user-preferences"),
      "SELECT coalesce(max(id), 0) AS id FROM audit.checkpoints",
    )) as [{ id: string }];
    let going = true;
    const waiting: { position: number; since: number }[] = [];
    const appending = (async () => {
      for (let i = 0; going; i++) {
        const position = i % 20 === 19 ? await append("user-preferences") : await appendIgnored();
        waiting.push({ position, since: performance.now() });
        await sleep(200);
      }
    })();
    let longest = 0;
    const watching = (async () => {
      while (going) {
        const { position } = await checkpoint("user-preferences");
        while (waiting[0] && waiting[0].position <= position) waiting.shift();
        if (waiting[0]) longest = Math.max(longest, performance.now() - waiting[0].since);
        await sleep(50);
      }
    })();
    const second = await pod("scheduled-4", "native");
    await sleep(10_000);
    expect(await first.signal("SIGTERM")).toBe(0);
    await sleep(10_000);
    going = false;
    await Promise.all([appending, watching]);
    await level("user-preferences", await append("user-preferences"));
    note("an event waited at most ms while one worker took over from another: " + Math.round(longest));
    // A pass saves under an owner id of the host's own, a move under its worker's.
    const movers = await rowsOf<{ owner: string; moves: string }>(
      poolOf("user-preferences"),
      "SELECT owner, count(*) AS moves FROM audit.checkpoints WHERE id > $1 AND owner = ANY($2) GROUP BY owner ORDER BY owner",
      [id, [first.id, second.id]],
    );
    note("each moved the checkpoint so many times: " + movers.map((row) => row.moves).join(", "));
    expect(movers.map((row) => row.owner)).toEqual([first.id, second.id]);
    for (const { moves } of movers) expect(Number(moves)).toBeGreaterThanOrEqual(3);
    for (const group of groupNames) await proven(group);
    expect(await second.signal("SIGTERM")).toBe(0);
  });

  step("the wake relay tells the schedule of events without storing wakes, and stores one when it ends", async () => {
    const group = "user-preferences";
    const { context, checkpoint: key } = groups[group];
    const relayed = async () =>
      (
        await rowsOf<{ position: string; reason: string }>(
          pools.control!,
          "SELECT required_position::text AS position, metadata ->> 'projectionWakeRelayCatchUpReason' AS reason FROM platform_projection_wake_intents WHERE checkpoint_key = $1 AND origin = 'relay' ORDER BY required_position",
          [key],
        )
      ).map((row) => [Number(row.position), row.reason] as const);
    const committed = () => poolOf(group).query("SELECT pg_notify('platform_event_store_commits', '{}')");
    /** Whether the relay has passed that event, by what it logged of it. */
    const passed = async (worker: Pod, type: string, position: number) =>
      (await worker.lines("projection-wake-relay.fan_out." + type)).some(
        (line) => line.sourceContextName === context && Number(line.lastGlobalPosition) >= position,
      );
    const relaying = (id: string, mode: "off" | "native") =>
      pod(id, "native", {
        WORKER_PROJECTION_WAKE_RELAY_ENABLED: "true",
        WORKER_NATIVE_WAKE: mode,
        WORKER_LISTENER_DATABASE_URL_IDENTITY: environment.DATABASE_URL_IDENTITY!,
      });
    for (const mode of ["off", "native"] as const) {
      const type = mode === "native" ? "scheduled" : "succeeded";
      const worker = await relaying("relaying-" + mode, mode);
      await until("the relay to be at work", 120_000, async () => {
        await committed();
        return passed(worker, type, await append(group));
      });
      const from = await append(group);
      await level(group, from);
      const took: number[] = [];
      for (let i = 0; i < 20; i++) {
        const last = await append(group);
        const since = performance.now();
        await committed();
        await until("the event's turn", 30_000, async () => (await checkpoint(group)).position >= last);
        took.push(performance.now() - since);
        // Longer than a look, so that none finds the next event as soon as it is there.
        await sleep(700 + i * 17);
      }
      took.sort((one, other) => one - other);
      note(
        "from an event to its turn with WORKER_NATIVE_WAKE=" +
          mode +
          ", ms: median " +
          Math.round(took[10]!) +
          ", 90 percent " +
          Math.round(took[18]!),
      );
      const stored = (await relayed()).filter(([position]) => position > from);
      if (mode === "off") expect(stored.length).toBeGreaterThan(0);
      else {
        expect(stored).toEqual([]);
        const { last } = await midPass(group);
        await committed();
        await until("the relay to pass the event", 30_000, () => passed(worker, type, last));
        process.kill(await worker.host(), "SIGKILL");
        const owed = await until("the wake that the relay owes", 60_000, async () =>
          (await relayed()).find(([position]) => position >= last),
        );
        expect(owed).toEqual([last, "schedule-ended"]);
        await pace(group, 0);
        await level(group, last, 180_000);
      }
      await proven(group);
      expect(await worker.signal("SIGTERM")).toBe(0);
    }
  });

  step("checkpoints move only as they were read, with nothing else to see to", async () => {
    const source = await readFile(
      join(import.meta.dirname, "../../../infrastructure/platform-runtime/native-projection-schedule/src/postgres.rs"),
      "utf8",
    );
    const advance = /const ADVANCE: &str = "([^"]+)";/u.exec(source)![1]!.replaceAll("{schema}", "public");
    const pool = pools["replay:identity"]!;
    const keys = ["fixture-a", "fixture-b"];
    /** Rolls back whatever a case did. */
    const attempt = (change?: string, use: Partial<Record<"from" | "to" | "token" | "generation", string>> = {}) =>
      withPgTransaction(pool, async (db) => {
        await db.query(
          "INSERT INTO event_projection_group_revisions (target_context_name, projection_name, projection_revision, updated_at) VALUES ('identity', 'fixture', 3, now())",
        );
        await db.query(
          "INSERT INTO event_projection_group_generations (target_context_name, projection_name, active_generation, state, updated_at) VALUES ('identity', 'fixture', 2, 'active', now())",
        );
        for (const [i, key] of keys.entries()) {
          await db.query(
            "INSERT INTO event_subscription_checkpoints (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, lease_owner_id, lease_fencing_token, updated_at) VALUES ($1, 'fixture', $3, 1, $2, 'before', 7, now())",
            [key, 10 + i, ["identity", "catalog"][i]],
          );
          await db.query(
            "INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at) VALUES ('subscription', $1, $2, now())",
            [key, 10 + i],
          );
        }
        if (change) await db.query(change);
        await db.query(
          "PREPARE advance (text[], bigint[], bigint[], text, bigint, text, text, integer, bigint, text) AS " + advance,
        );
        const moved = await db.query(
          "EXECUTE advance(ARRAY['fixture-a','fixture-b'], '" +
            (use.from ?? "{10,11}") +
            "', '" +
            (use.to ?? "{20,11}") +
            "', 'after', " +
            (use.token ?? "8") +
            ", 'identity', 'fixture', 3, " +
            (use.generation ?? "2") +
            ", '500ms')",
        );
        const { rows } = await db.query<{ row: string }>(
          "SELECT concat_ws(' ', c.last_global_position, m.last_global_position, c.lease_owner_id, c.lease_fencing_token) AS row FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers m ON m.projection_key = c.checkpoint_key WHERE c.projection_name = 'fixture' ORDER BY c.checkpoint_key",
        );
        await db.query("DEALLOCATE advance");
        throw Object.assign(new Error("rolled back"), { result: [moved.rows.length, ...rows.map((row) => row.row)] });
      }).catch((error: Error & { result?: unknown }) => {
        if (!error.result) throw error;
        return error.result;
      });
    expect(await attempt()).toEqual([2, "20 20 after 8", "11 11 after 8"]);
    // A pass of the same lease may have been the last to write.
    expect(await attempt(undefined, { token: "7" })).toEqual([2, "20 20 after 7", "11 11 after 7"]);
    const kept = [0, "10 10 before 7", "11 11 before 7"];
    expect(await attempt(undefined, { token: "6" })).toEqual(kept);
    expect(await attempt(undefined, { from: "{10,10}" })).toEqual(kept);
    expect(await attempt(undefined, { to: "{20,10}" })).toEqual(kept);
    expect(await attempt(undefined, { generation: "1" })).toEqual(kept);
    const group = " WHERE projection_name = 'fixture'";
    for (const change of [
      "UPDATE event_projection_group_generations SET state = 'rebuilding', rebuilding_generation = 3, target_projection_revision = 3, started_at = now()" +
        group,
      "UPDATE event_projection_group_revisions SET projection_revision = 4" + group,
      "INSERT INTO event_projection_blocked_streams VALUES ('fixture-b', 's', 5, 1, 5, 0, 'blocked', now())",
      "INSERT INTO event_projection_poison_events (projection_key, event_id, projection_name, projection_kind, stream_id, stream_version, event_type, global_position, failure_kind, error_message, state, first_seen_at, last_seen_at) VALUES ('fixture-a', 'e', 'fixture', 'subscription', 's', 1, 't', 5, 'poison', 'm', 'retrying', now(), now())",
    ])
      expect(await attempt(change), change).toEqual(kept);
    expect(await attempt("DELETE FROM event_projection_recovery_markers WHERE projection_key = 'fixture-b'")).toEqual([
      0,
      "10 10 before 7",
      "11 before 7",
    ]);
    expect(
      await attempt(
        "UPDATE event_projection_recovery_markers SET last_global_position = 9 WHERE projection_key = 'fixture-a'",
      ),
    ).toEqual([0, "10 9 before 7", "11 11 before 7"]);
    expect(await attempt("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = 'fixture-a'")).toEqual([
      0,
      "11 11 before 7",
    ]);
  });

  step("what a source took lately is read by position, whatever the store holds", async () => {
    const source = await readFile(
      join(import.meta.dirname, "../../../infrastructure/platform-runtime/native-projection-schedule/src/postgres.rs"),
      "utf8",
    );
    const recent = /"(SELECT event_type, max[^"]+)\\"\{schema\}\\"([^"]+)"/u.exec(source)!;
    const sql = (recent[1]! + "public" + recent[2]!).replace(/\\\s+/gu, " ");
    const pool = pools["replay:public-presence"]!;
    await withPgTransaction(pool, async (db) => {
      await db.query(
        "INSERT INTO event_store_streams (stream_id, current_version, updated_at) SELECT 'fixture.s-' || i, 100, now() FROM generate_series(1, 3000) i",
      );
      await db.query(`INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
        SELECT 'e-' || i, 'fixture.s-' || (1 + i % 3000), 1 + i / 3000, 't', 'fixture', 's', 'fixture.s.' || (i % 40), '{}', now(), now(), 'u', 'a' FROM generate_series(0, 299999) i`);
      const [{ head }] = (
        await db.query<{ head: string }>("SELECT max(global_position) AS head FROM event_store_events")
      ).rows as [{ head: string }];
      for (const analyzed of [false, true]) {
        if (analyzed) await db.query("ANALYZE event_store_events");
        await db.query("PREPARE recent (bigint, bigint) AS " + sql);
        for (const behind of [1, 1_000]) {
          const { rows } = await db.query<{ "QUERY PLAN": [{ Plan: object; "Execution Time": number }] }>(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE recent(" + (Number(head) - behind) + ", " + head + ")",
          );
          const plan = JSON.stringify(rows[0]!["QUERY PLAN"]);
          note(
            "recent of 300,000 events, " +
              behind +
              " behind, analyzed " +
              analyzed +
              ": " +
              rows[0]!["QUERY PLAN"][0]["Execution Time"] +
              " ms",
          );
          expect(plan).toContain('"Index Name":"event_store_events_pkey"');
          expect(plan).not.toContain("Seq Scan");
        }
        await db.query("DEALLOCATE recent");
      }
      throw new Error("rolled back");
    }).catch((error: Error) => expect(error.message).toBe("rolled back"));
  });

  step("the rows are those of a clean replay", async () => {
    const replay = composeRuntime({
      ...pools,
      ...Object.fromEntries(
        groupNames.map((group) => [groups[group].context, pools["replay:" + groups[group].context]!]),
      ),
    });
    for (const group of groupNames) {
      const target = pools["replay:" + groups[group].context]!;
      for (const table of ["event_store_streams", "event_store_events"]) {
        const [all] = await rowsOf<{ rows: string }>(
          poolOf(group),
          "SELECT jsonb_agg(to_jsonb(t))::text AS rows FROM " + table + " t",
        );
        await target.query(
          "INSERT INTO " + table + " SELECT * FROM jsonb_populate_recordset(NULL::" + table + ", $1::jsonb)",
          [all!.rows],
        );
      }
      await target.query(
        "SELECT setval('event_store_events_global_position_seq', (SELECT max(global_position) FROM event_store_events))",
      );
      await syncProjectionGroup(incumbent(group, replay), { settleIdleCheckpoints: true });
      const rows = await content(group);
      expect(rows.length).toBe(new Set(appended[group]).size);
      expect(rows).toEqual(await content(group, target));
      const numbers = await proven(group);
      note(
        [
          group,
          appended[group].length + " events",
          rows.length + " rows",
          new Set(numbers.applications.map((row) => row.token)).size + " passes that applied some",
          numbers.receipts.length + " receipts",
        ].join(", "),
      );
    }
  });

  const accounts = {
    projection: "checkout-seller-accounts-projection",
    added: "checkout-seller-accounts-projection:identity:v2",
  };
  const generation = async (context: string, projection: string) =>
    (
      await rowsOf<{ state: string; active: string; rebuilding: string | null }>(
        pools[context]!,
        "SELECT state, active_generation AS active, rebuilding_generation AS rebuilding FROM event_projection_group_generations WHERE projection_name = $1",
        [projection],
      )
    )[0];
  const stored = (context: string, projection: string) =>
    rowsOf<{ key: string; owner: string; at: string; marker: string | null }>(
      pools[context]!,
      "SELECT c.checkpoint_key AS key, c.lease_owner_id AS owner, c.last_global_position AS at, m.last_global_position AS marker FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers m ON m.projection_kind = 'subscription' AND m.projection_key = c.checkpoint_key WHERE c.projection_name = $1 ORDER BY c.subscription_version, c.checkpoint_key",
      [projection],
    );
  const applied = (context: string, keys: readonly string[]) =>
    rowsOf<{ key: string; count: number }>(
      pools[context]!,
      "SELECT projection_key AS key, count(*)::int FROM event_subscription_applications WHERE projection_key = ANY($1) AND status = 'applied' GROUP BY projection_key ORDER BY projection_key COLLATE \"C\"",
      [keys],
    );
  /** Leaves what is stored of these subscriptions under another version alone. Their keys there. */
  const outdate = (context: string, keys: readonly string[], version: number) =>
    withPgTransaction(pools[context]!, async (db) => {
      const older: string[] = [];
      for (const key of keys) {
        const name = key.replace(/:v\d+$/u, ":v" + version);
        await db.query(
          "UPDATE event_subscription_checkpoints SET checkpoint_key = $2, subscription_version = $3 WHERE checkpoint_key = $1",
          [key, name, version],
        );
        for (const table of ["event_projection_recovery_markers", "event_subscription_applications"])
          await db.query("UPDATE " + table + " SET projection_key = $2 WHERE projection_key = $1", [key, name]);
        older.push(name);
      }
      return older;
    });
  /** Ends the workers of earlier tests: one that leaves a group to TypeScript would do the tested pass. */
  const alone = async () => {
    for (const worker of pods.filter((each) => each.running())) expect(await worker.signal("SIGTERM")).toBe(0);
  };
  /** That a host which had not passed before wrote each of these: an owner names one start of one host. */
  const writtenByNewHost = (
    rows: readonly { owner: string }[],
    group: string,
    before: readonly { owner: string }[],
  ) => {
    for (const { owner } of rows) {
      expect(owner.startsWith("native-" + group + "-"), owner).toBe(true);
      expect(before.map((row) => row.owner)).not.toContain(owner);
    }
  };
  const withAccounts = () => ({
    ...bindings.checkout,
    ...bindings.marketplace,
    WORKER_NATIVE_PROJECTION_GROUPS: [...groupNames, "seller-accounts"].join(","),
  });

  step("a raised version and an added source start from the first event, and only lost rows are rebuilt", async () => {
    await alone();
    const more = withAccounts();
    const generations = async () => ({
      waitlist: await generation(groups.waitlist.context, groups.waitlist.projection),
      "user-preferences": await generation(groups["user-preferences"].context, groups["user-preferences"].projection),
      accounts: await generation("checkout", accounts.projection),
    });
    const { checkpoint: raised, projection } = groups.waitlist;
    const { checkpoint: lost, table } = groups["user-preferences"];
    for (const [i, scheduler] of (["native", "off"] as const).entries()) {
      const before = await generations();
      expect(Object.values(before).map((row) => row?.state)).toEqual(["active", "active", "active"]);
      const rows = { waitlist: await content("waitlist"), "user-preferences": await content("user-preferences") };
      const ends = { waitlist: await checkpoint("waitlist"), "user-preferences": await checkpoint("user-preferences") };
      const earlier = [
        ...(await stored(groups.waitlist.context, projection)),
        ...(await stored("checkout", accounts.projection)),
      ];
      const [source, ...others] = earlier.filter((row) => row.key === accounts.added);
      expect([Number(source!.at) > 0, others.length]).toEqual([true, 0]);

      // As a release that raises the version finds them: every row is there under the version before.
      const [older] = await outdate(groups.waitlist.context, [raised], 90 + i);
      // As one that adds a source to a group finds it: the other source's row alone.
      await pools.checkout!.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [
        accounts.added,
      ]);
      await pools.checkout!.query("DELETE FROM event_projection_recovery_markers WHERE projection_key = $1", [
        accounts.added,
      ]);
      // As a crash before the first saved checkpoint leaves them: the events count as applied, their rows are gone.
      await poolOf("user-preferences").query("TRUNCATE " + table);
      await poolOf("user-preferences").query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [
        lost,
      ]);
      await poolOf("user-preferences").query(
        "DELETE FROM event_projection_recovery_markers WHERE projection_key = $1",
        [lost],
      );

      const worker = await pod("raised-" + scheduler, scheduler, more);
      for (const group of groupNames) await level(group, ends[group].position, 120_000);
      await until("the added source to be level", 60_000, async () =>
        (await stored("checkout", accounts.projection)).some(
          (row) => row.key === accounts.added && Number(row.at) >= Number(source!.at),
        ),
      );
      const after = await until("the lost rows to be rebuilt", 60_000, async () => {
        const now = await generations();
        return now["user-preferences"]?.state === "active" && now;
      });
      expect(after.waitlist, scheduler).toEqual(before.waitlist);
      expect(after.accounts, scheduler).toEqual(before.accounts);
      expect(Number(after["user-preferences"]!.active)).toBeGreaterThan(Number(before["user-preferences"]!.active));
      for (const group of groupNames) expect(await content(group), scheduler + " " + group).toEqual(rows[group]);
      expect(await applied(groups.waitlist.context, [raised, older!])).toEqual(
        [raised, older].map((key) => ({ key, count: appended.waitlist.length })),
      );
      const kept = await stored(groups.waitlist.context, projection);
      expect(kept.map((row) => row.key)).toContain(older);
      const ofAccounts = await stored("checkout", accounts.projection);
      const own = (rows: typeof kept, key: string) => rows.filter((row) => row.key === key);
      writtenByNewHost(own(kept, raised), "waitlist", earlier);
      writtenByNewHost(own(ofAccounts, accounts.added), "seller-accounts", earlier);
      for (const row of [...kept, ...ofAccounts]) expect(row.marker, scheduler + " " + row.key).toBe(row.at);
      for (const each of ["waitlist", "seller-accounts"])
        expect(await worker.lines("discovery-" + each + "-host.pass_unconfirmed"), scheduler).toEqual([]);
      expect(await worker.signal("SIGTERM")).toBe(0);
    }

    // A marker that has moved says that this checkpoint had: nobody can tell what else is gone.
    const { position: last } = await checkpoint("waitlist");
    const rows = await content("waitlist");
    await poolOf("waitlist").query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [raised]);
    const written = await writes("waitlist");
    for (const scheduler of ["native", "off"] as const) {
      const refusing = await pod("refused-" + scheduler, scheduler, more);
      await until("the group to be refused", 60_000, async () =>
        (await refusing.lines("discovery-waitlist-host.pass_unconfirmed")).some((line) => line.cause === "refused"),
      );
      expect((await stored(groups.waitlist.context, projection)).map((row) => row.key)).not.toContain(raised);
      expect(await writes("waitlist"), scheduler).toBe(written);
      expect(await refusing.signal("SIGTERM")).toBe(0);
    }
    await rebuildProjectionGroup(incumbent("waitlist"));
    const repaired = await pod("repaired", "native", more);
    await level("waitlist", Math.max(last, await append("waitlist")));
    expect((await content("waitlist")).slice(0, rows.length)).toEqual(rows);
    expect(await repaired.lines("discovery-waitlist-host.pass_unconfirmed")).toEqual([]);
    expect(await repaired.signal("SIGTERM")).toBe(0);
  });

  step("every source of a group starts from the first event when a release raises them all", async () => {
    await alone();
    const more = withAccounts();
    const sources = [accounts.added, accounts.projection + ":marketplace:v2"];
    const put = async (
      source: "identity" | "marketplace",
      streamId: string,
      events: readonly { eventType: string; payload: JsonObject }[],
    ) => {
      const facts = await createPostgresEventStore({ pool: pools[source]! }).appendToStream({
        streamId,
        expectedVersion: "any",
        context,
        events: [...events],
      });
      return Number(facts.at(-1)!.globalPosition);
    };
    const accountEvents = [
      { eventType: "identity.account.created", payload: { accountId: "acc_several", displayName: "Several" } },
      { eventType: "identity.account.profile-updated", payload: { displayName: "Several Sources" } },
    ];
    const reviewEvents = [
      {
        eventType: "marketplace.review.submitted",
        payload: {
          reviewId: "rev_several",
          orderId: "ord_several",
          subjectAccountId: "acc_several",
          authorRole: "buyer",
          rating: 5,
          submittedAt: "2026-12-02T00:00:00Z",
        },
      },
    ];
    const ends = [
      await put("identity", "identity.account-acc_several", accountEvents),
      await put("marketplace", "marketplace.review-rev_several", reviewEvents),
    ];
    const counts = [accountEvents.length, reviewEvents.length];
    const bothLevel = () =>
      until("both sources to be level", 60_000, async () => {
        const now = await stored("checkout", accounts.projection);
        return sources.every((key, i) => now.some((row) => row.key === key && Number(row.at) >= ends[i]!));
      });
    const sellers = async () =>
      Promise.all(
        ["checkout_seller_accounts", "checkout_seller_account_reviews"].map((table) =>
          rowsOf<{ content: unknown }>(
            pools.checkout!,
            "SELECT to_jsonb(r) AS content FROM " +
              table +
              " r WHERE to_jsonb(r)::text LIKE '%acc_several%' ORDER BY 1",
          ),
        ),
      );
    const first = await pod("several", "native", more);
    await bothLevel();
    expect(await first.signal("SIGTERM")).toBe(0);
    const shown = await sellers();
    expect(shown.map((rows) => rows.length)).toEqual([1, 1]);
    for (const [i, scheduler] of (["native", "off"] as const).entries()) {
      const before = await generation("checkout", accounts.projection);
      const earlier = await stored("checkout", accounts.projection);
      const older = await outdate("checkout", sources, 80 + i);
      const worker = await pod("several-" + scheduler, scheduler, more);
      await bothLevel();
      expect(await generation("checkout", accounts.projection), scheduler).toEqual(before);
      expect(await applied("checkout", [...sources, ...older]), scheduler).toEqual(
        [sources, older]
          .flatMap((keys) => keys.map((key, at) => ({ key, count: counts[at] })))
          .sort((a, b) => (a.key < b.key ? -1 : 1)),
      );
      expect(await sellers(), scheduler).toEqual(shown);
      const kept = await stored("checkout", accounts.projection);
      expect(kept.map((row) => row.key)).toEqual(expect.arrayContaining([...sources, ...older]));
      for (const row of kept) expect(row.marker, scheduler + " " + row.key).toBe(row.at);
      writtenByNewHost(
        kept.filter((row) => sources.includes(row.key)),
        "seller-accounts",
        earlier,
      );
      expect(await worker.lines("discovery-seller-accounts-host.pass_unconfirmed"), scheduler).toEqual([]);
      expect(await worker.signal("SIGTERM")).toBe(0);
    }
  });

  type Jobs = Readonly<{ minutely: readonly string[]; idle: readonly string[] }>;
  /** Jobs that take turns with the groups: two due every minute, and one every second that finds nothing to do. */
  const taking: Jobs = {
    minutely: ["marketplace.managed-offer-recovery", "marketplace.review-opportunity-backfill"],
    idle: ["marketplace.review-opportunity-publication"],
  };
  /** Those beside a long job and one that delivers, whose context no hosted group reads. */
  const mixed: Jobs = {
    minutely: ["auth.session-closure-recovery", ...taking.minutely],
    idle: ["auth.agent-webhook-dispatcher", ...taking.idle],
  };
  const every = ({ minutely, idle }: Jobs) => [...minutely, ...idle];
  const withJobs = (jobs: Jobs, schedule: "native" | "off") => ({
    ...bindings.marketplace,
    ...bindings.auth,
    WORKER_NATIVE_JOBS: every(jobs).join(","),
    WORKER_NATIVE_JOB_SCHEDULE: schedule,
  });
  type JobTold = Readonly<{
    runner_name: string;
    runner_kind: string;
    owner_id: string;
    fencing_token: string;
    state: string;
    last_processed: number;
    last_error: string | null;
    ran: boolean;
  }>;
  const jobsTold = (jobs: Jobs) =>
    rowsOf<JobTold>(
      pools.control!,
      "SELECT runner_name, runner_kind, owner_id, fencing_token, state, last_processed, last_error, last_ran_at IS NOT NULL AS ran FROM platform_runner_statuses WHERE runner_name = ANY($1) ORDER BY 1",
      [every(jobs)],
    );
  const jobTimes = (jobs: Jobs) =>
    rowsOf<{ name: string; interval: number; began: string | null; ended: boolean; next: number | null }>(
      pools.control!,
      "SELECT runner_name AS name, interval_ms AS interval, last_started_at::text AS began, last_completed_at >= last_started_at AS ended, extract(epoch FROM next_run_at - last_started_at)::int AS next FROM platform_scheduled_runners WHERE runner_name = ANY($1) ORDER BY 1",
      [jobs.minutely],
    );
  const jobLeases = () =>
    rowsOf<{ name: string; owner: string }>(
      pools.control!,
      "SELECT lease_name AS name, owner_id AS owner FROM platform_control_leases WHERE lease_name = ANY($1) AND expires_at > now() ORDER BY 1",
      [mixed.minutely.map((job) => "native-job:" + job)],
    );
  const jobsDue = () =>
    pools.control!.query(
      "UPDATE platform_scheduled_runners SET next_run_at = now() - interval '1 second' WHERE runner_name = ANY($1)",
      [taking.minutely],
    );
  const jobsDone = (jobs: Jobs, limitMs: number) =>
    until("the jobs to have run", limitMs, async () => {
      const [times, told] = [await jobTimes(jobs), await jobsTold(jobs)];
      return (
        times.length === jobs.minutely.length &&
        times.every((row) => row.ended) &&
        told.length === every(jobs).length &&
        // One that did something reads `running` until a later pass finds nothing.
        told.every((row) => row.ran && (row.state !== "running" || row.last_processed > 0)) && { times, told }
      );
    });

  const admissionElsewhere = (admission: string) =>
    until("the admission to be another worker's", 10_000, async () => {
      const taken = await pools.control!.query(
        "INSERT INTO platform_control_leases (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at, metadata) VALUES ($1, 'elsewhere', 1, now() + interval '1 hour', now(), now(), '{}') ON CONFLICT DO NOTHING",
        ["projection-host-admission:" + admission],
      );
      return taken.rowCount === 1;
    });
  const admissionFree = (admission: string) =>
    pools.control!.query("DELETE FROM platform_control_leases WHERE lease_name = $1", [
      "projection-host-admission:" + admission,
    ]);

  step("jobs that the host's schedule runs leave what the worker's own loop leaves", async () => {
    await alone();
    const left: unknown[] = [];
    for (const schedule of ["off", "native"] as const) {
      await pools.control!.query("DELETE FROM platform_scheduled_runners WHERE runner_name = ANY($1)", [every(mixed)]);
      await pools.control!.query("DELETE FROM platform_runner_statuses WHERE runner_name = ANY($1)", [every(mixed)]);
      const worker = await pod("jobs-" + schedule, "native", withJobs(mixed, schedule));
      const { times, told } = await jobsDone(mixed, 90_000);
      for (const row of told) expect([row.owner_id, Number(row.fencing_token) > 0]).toEqual([worker.id, true]);
      const said = await until("the worker to tell each run", 10_000, async () => {
        const lines = (await worker.lines()).filter((line) => line.message === "Native scheduled job completed.");
        const types = new Set(lines.map((line) => line.type));
        return mixed.minutely.every((job) => types.has(job)) && [...types].sort();
      });
      // Whoever asks for it, the long job waits while another worker has the admission of those.
      const [long] = mixed.minutely;
      const began = async () => (await jobTimes(mixed)).find((row) => row.name === long)!.began;
      const before = await began();
      await admissionElsewhere("notification-dispatch");
      await pools.control!.query(
        "UPDATE platform_scheduled_runners SET next_run_at = now() - interval '1 second' WHERE runner_name = $1",
        [long],
      );
      await sleep(4_000);
      expect(await began()).toBe(before);
      await admissionFree("notification-dispatch");
      await until("the long job to run again", 30_000, async () => (await began()) !== before);
      if (schedule === "native") {
        // Nothing here reads its context, so the host has a pass of the dispatcher each second, which claims its schedule.
        const claimed = async () =>
          (
            await rowsOf<{ at: string }>(
              pools.control!,
              "SELECT last_started_at::text AS at FROM platform_scheduled_runners WHERE runner_name = $1",
              [mixed.idle[0]],
            )
          )[0]!.at;
        const again = async (what: string) => {
          const at = await claimed();
          await until(what, 30_000, async () => (await claimed()) !== at);
        };
        await again("the dispatcher to run");
        await admissionElsewhere("delivery");
        const at = await claimed();
        await sleep(4_000);
        expect(await claimed()).toBe(at);
        await admissionFree("delivery");
        await again("the dispatcher to run again");
      }
      await jobsDone(mixed, 30_000);
      expect((await worker.lines("native-job-schedule.started")).length).toBe(schedule === "native" ? 1 : 0);
      expect(await worker.lines("platform-worker.runner.failed")).toEqual([]);
      const failed = (await worker.lines()).filter((line) =>
        String(line.message).startsWith("Native scheduled job item failed"),
      );
      expect(failed).toEqual([]);
      expect(await worker.signal("SIGTERM")).toBe(0);
      expect(await jobLeases()).toEqual([]);
      left.push({
        said,
        times: times.map((row) => [row.name, row.interval, row.next]),
        // Without state and count: a later pass that finds nothing changes both, and when it comes differs.
        told: told.map((row) => [row.runner_name, row.runner_kind, row.last_error]),
      });
    }
    expect(left[1]).toEqual(left[0]);
    note("what the jobs leave " + JSON.stringify(left[1]));
  });

  step("jobs that wait for their turn when their worker dies do not begin, and another worker runs them", async () => {
    const dying = await pod("jobs-dying", "native", withJobs(taking, "native"));
    await jobsDue();
    await jobsDone(taking, 90_000);
    const written = async () =>
      new Map(
        (
          await rowsOf<{ row_key: string; count: string }>(
            poolOf("waitlist"),
            "SELECT row_key, count(*) FROM audit.writes GROUP BY 1",
          )
        ).map((row) => [row.row_key, Number(row.count)]),
      );
    const earlier = await written();
    const { last } = await midPass("waitlist");
    const before = await jobTimes(taking);
    await jobsDue();
    const waiting = await until("both jobs to wait for their turn", 10_000, async () => {
      const leases = await jobLeases();
      return leases.length === taking.minutely.length && leases;
    });
    expect(waiting.map((lease) => lease.owner)).toEqual([dying.id, dying.id]);
    expect((await jobTimes(taking)).map((row) => row.began)).toEqual(before.map((row) => row.began));
    const host = await dying.host();
    await dying.signal("SIGKILL");
    // Its host ends with the container, so here it goes on: it gives both their turn and leaves it unused.
    await until("the host to give the jobs' leases back", 60_000, async () => (await jobLeases()).length === 0);
    await sleep(3_000);
    expect(await alive(host)).toBe(true);
    expect(await jobLeases()).toEqual([]);
    expect((await jobTimes(taking)).map((row) => row.began)).toEqual(before.map((row) => row.began));
    await pace("waitlist", 0);

    const began = performance.now();
    const next = await pod("jobs-next", "native", withJobs(taking, "native"));
    const { told } = await until("the other worker to have run them", 180_000, async () => {
      const done = await jobsDone(taking, 5_000);
      const others = done.told.every((row) => row.owner_id === next.id);
      return others && done.times.every((row, i) => row.began !== before[i]!.began) && done;
    });
    note("run by another worker after ms " + Math.round(performance.now() - began));
    expect(told.map((row) => row.owner_id)).toEqual(every(taking).map(() => next.id));
    await level("waitlist", last, 180_000);
    // The cases before replayed the group, so only the row of this one has a write for each of its events.
    const later = [...(await written())].filter(([row, count]) => count !== earlier.get(row));
    expect(later.map(([row, count]) => [earlier.has(row), count])).toEqual([[false, 240]]);
    expect(await next.lines("platform-worker.runner.failed")).toEqual([]);
    expect(await next.signal("SIGTERM")).toBe(0);
  });

  /** One with every part there is, in TypeScript or as the worker without Node. Its keys open nothing. */
  const everything = async () => {
    const cases = await readFile(join(import.meta.dirname, "../native/tests/worker_cases.json"), "utf8");
    return (JSON.parse(cases) as { everything: { env: Record<string, string> } }).everything.env;
  };
  const whole = async (id: string, runtime: "node" | "native") => {
    const settings = {
      ...Object.fromEntries(
        Object.entries(await everything()).filter(([key]) => !/DATABASE|^DEPLOYMENT_|^WORKER_ID$/u.test(key)),
      ),
      ...(Object.assign({}, ...Object.values(bindings)) as Record<string, string>),
      CHANNELS_CREDENTIAL_KEYRING_JSON: JSON.stringify({
        activeKeyId: "one",
        keys: [{ keyId: "one", keyBase64: randomBytes(32).toString("base64") }],
      }),
      WORKER_NATIVE_JOB_SCHEDULE: "native",
      WORKER_NATIVE_TURNS: turns,
    };
    const worker = new Pod(id, await freePort(), settings, runtime === "native");
    await worker.ready();
    await worker.host();
    return worker;
  };
  const both = ["node", "native"] as const;
  /** A worker and its host, as when its container dies. */
  const lost = async (worker: Pod) => {
    const host = await worker.host();
    await worker.signal("SIGKILL");
    if (await alive(host)) process.kill(host, "SIGKILL");
  };
  const applications = (group: GroupName, after: number) =>
    rowsOf<{ owner: string; count: number }>(
      poolOf(group),
      "SELECT lease_owner_id AS owner, count(DISTINCT lease_fencing_token)::int AS count FROM event_subscription_applications WHERE projection_key = $1 AND global_position > $2 GROUP BY 1 ORDER BY 1",
      [groups[group].checkpoint, after],
    );
  const stepWithout = (title: string, run: () => Promise<void>) => {
    if (config?.program) step(title, run, 1_800_000);
  };
  const states = () =>
    rowsOf<{ state: string; error: string | null; count: number; first: string }>(
      pools.control!,
      "SELECT state, last_error AS error, count(*)::int AS count, min(runner_name) AS first FROM platform_runner_statuses WHERE runner_kind = 'projection-group' GROUP BY 1, 2 ORDER BY 1, 2",
    );

  stepWithout("a worker without Node and one with it take turns, and each shows itself", async () => {
    await alone();
    for (const group of groupNames) await pace(group, 0);
    const native = await whole("whole-native-1", "native");
    // It sets up each of the two hundred other groups, which takes its turns for that long.
    const listed = (await everything()).WORKER_NATIVE_PROJECTION_GROUPS!.split(",").length;
    const empty = performance.now();
    let seen: Awaited<ReturnType<typeof states>> = [];
    const isSetUp = async () => {
      seen = await states();
      await sleep(900);
      return seen.length === 1 && seen[0]!.state === "caught-up" && seen[0]!.count >= listed;
    };
    await until("every group to be set up", 1_200_000, isSetUp).finally(() =>
      note("groups after " + Math.round((performance.now() - empty) / 1_000) + " s: " + JSON.stringify(seen)),
    );
    const node = await whole("whole-node-1", "node");
    const before: Record<GroupName, number> = { waitlist: 0, "user-preferences": 0 };
    for (const group of groupNames) before[group] = (await level(group, await append(group), 180_000)).position;
    const began = performance.now();
    for (const group of groupNames) {
      const turnsTaken = await until("both workers to have passed " + group, 400_000, async () => {
        for (const name of groupNames) await append(name);
        await sleep(300);
        const taken = await applications(group, before[group]);
        return taken.length === 2 && taken;
      });
      const shares = turnsTaken.map((row) => row.owner + " " + row.count).join();
      note(group + ", passes in " + Math.round((performance.now() - began) / 1_000) + " s: " + shares);
      await level(group, appended[group].length, 180_000);
      await proven(group);
    }
    const beats = await rowsOf<{ worker_id: string; runtime: string | null; events: number }>(
      pools.control!,
      "SELECT worker_id, metadata ->> 'runtime' AS runtime, jsonb_array_length(metadata -> 'consumedEventTypes') AS events FROM platform_worker_heartbeats WHERE worker_id = ANY($1) AND heartbeat_at > now() - interval '30 seconds' ORDER BY worker_id",
      [[node.id, native.id]],
    );
    expect(beats.map((row) => [row.worker_id, row.runtime])).toEqual([
      [native.id, "native"],
      [node.id, null],
    ]);
    // Each can read what the other can.
    expect(beats[0]!.events).toBe(beats[1]!.events);
    for (const worker of [node, native]) {
      const answer = await fetch("http://127.0.0.1:" + worker.port + "/internal/workers/status");
      expect(answer.status, worker.id).toBe(200);
      expect(JSON.stringify(await answer.json())).toContain(native.id);
    }
    // No job has begun more often than its interval allows, whichever worker ran it.
    const early = await rowsOf<{ name: string }>(
      pools.control!,
      "SELECT runner_name AS name FROM platform_scheduled_runners WHERE next_run_at < last_started_at + make_interval(secs => interval_ms / 1000.0) ORDER BY 1",
    );
    expect(early).toEqual([]);
    for (const worker of [node, native]) expect(await worker.signal("SIGTERM"), worker.id).toBe(0);
    expect(
      await rowsOf(
        pools.control!,
        "SELECT lease_name FROM platform_control_leases WHERE owner_id = ANY($1) AND expires_at > now()",
        [[node.id, native.id]],
      ),
    ).toEqual([]);
  });

  for (const [dying, next] of [both, [...both].reverse()] as const) {
    const names = { node: "a worker with Node", native: "one without" };
    stepWithout(names[dying] + " dies in the middle of a pass, and " + names[next] + " goes on", async () => {
      const first = await whole("whole-dying-" + dying, dying);
      for (const group of groupNames) await level(group, await append(group), 180_000);
      const { last, held } = await midPass("waitlist");
      await lost(first);
      const began = performance.now();
      const second = await whole("whole-next-" + next, next);
      await pace("waitlist", 0);
      const over = await level("waitlist", last, 240_000);
      note(names[next] + " is level ms after " + names[dying] + " died: " + Math.round(performance.now() - began));
      expect(over.owner).not.toBe(held.owner_id);
      expect(over.token).toBeGreaterThan(Number(held.fencing_token));
      for (const group of groupNames) {
        await level(group, await append(group));
        await proven(group);
      }
      expect(await second.signal("SIGTERM")).toBe(0);
    });
  }

  for (const [dying, next] of [both, [...both].reverse()] as const)
    stepWithout("a rebuild that a worker (" + dying + ") began is ended by the next (" + next + ")", async () => {
      const first = await whole("whole-rebuilding-" + dying, dying);
      // So many that a rebuild takes several passes, whatever ran before. Run by itself, the
      // worker first sets up each of its other groups.
      const position = (await level("waitlist", await append("waitlist", 480), 1_200_000)).position;
      const rows = await content("waitlist");
      const controlPlane = createPostgresPlatformControlPlane(pools.control!);
      await pace("waitlist", 0.05);
      const { operationId } = await controlPlane.enqueueProjectionOperation({
        operationKind: "rebuild-projection-group",
        contextName: groups.waitlist.context,
        projectionName: groups.waitlist.projection,
      });
      const started = await until("the rebuild to be under way", 120_000, async () => {
        const operation = await controlPlane.getProjectionOperation(operationId);
        const at = await checkpoint("waitlist");
        return operation?.state === "running" && at.position > 0 && at.position < position && operation;
      });
      const told = async () =>
        rowsOf<{ state: string; attempt: string; error: string | null }>(
          pools.control!,
          "SELECT snapshot ->> 'state' AS state, snapshot ->> 'attemptCount' AS attempt, snapshot ->> 'error' AS error FROM platform_projection_operation_events WHERE operation_id = $1 ORDER BY sequence",
          [operationId],
        );
      // One that waits long for the group's turn beside all the others is given back and tried again.
      note("the rebuild began: " + JSON.stringify(await told()));
      await lost(first);
      const began = performance.now();
      const second = await whole("whole-rebuilt-" + next, next);
      await pace("waitlist", 0);
      const ended = await until("the rebuild to end", 400_000, async () => {
        const operation = await controlPlane.getProjectionOperation(operationId);
        return operation !== null && !["queued", "running"].includes(operation.state) && operation;
      });
      note("the rebuild ended ms after its worker died: " + Math.round(performance.now() - began));
      note("the rebuild: " + JSON.stringify(await told()));
      expect([ended.state, ended.attemptCount]).toEqual(["succeeded", started.attemptCount + 1]);
      await level("waitlist", position);
      expect(await content("waitlist")).toEqual(rows);
      expect((await generation(groups.waitlist.context, groups.waitlist.projection))?.state).toBe("active");
      expect(await second.signal("SIGTERM")).toBe(0);
    });
});
