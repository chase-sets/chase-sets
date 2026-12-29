import { spawn, type ChildProcess } from "node:child_process";
import { openSync } from "node:fs";
import { mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, syncProjectionGroup } from "@chase-sets/bounded-context-runtime";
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
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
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
    // The spec finds each worker's host, and what became of it, under /proc.
    process.platform !== "linux"
  )
    throw new Error("invalid native schedule fixture");
  return { url, marker, binary, major: Number(major) };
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
  const { url, marker, binary, major } = config ?? { url: "", marker: "", binary: "", major: 0 };
  const cleanups: (() => Promise<unknown>)[] = [];
  const pods: Pod[] = [];
  let directory: string;
  let urls: Readonly<Record<string, string>>;
  let environment: Record<string, string>;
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
    ) {
      this.log = join(directory, id + ".jsonl");
      this.errors = join(directory, id + ".err");
      this.process = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
        cwd: join(import.meta.dirname, ".."),
        env: { ...environment, ...settings, WORKER_ID: id, PORT: String(port), LOG_FILE_PATH: this.log },
        stdio: ["ignore", "ignore", openSync(this.errors, "a")],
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

    running() {
      return this.process.exitCode === null && this.process.signalCode === null;
    }

    /** The host process this worker runs now. */
    async host() {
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

  const pod = async (id: string, scheduler: "native" | "off") => {
    const started = new Pod(id, await freePort(), { WORKER_NATIVE_SCHEDULER: scheduler });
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
        FOR EACH ROW EXECUTE FUNCTION audit.receipt()`);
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
          "' AS row_key, count(*) FROM event_store_events GROUP BY 1 ORDER BY 1",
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
    environment = {
      ...Object.fromEntries(["PATH", "HOME", "TMPDIR"].map((key) => [key, process.env[key] ?? ""])),
      // All but the databases, which are a development stack's.
      ...Object.fromEntries(Object.entries(example).filter(([key]) => !key.includes("DATABASE"))),
      ...Object.fromEntries(contextNames.map((key) => [variable("DATABASE_URL_", key), local(urls[key]!)])),
      ...Object.fromEntries(
        ["catalog", "discovery", ...groupNames.map((group) => groups[group].context)].map((key) => [
          variable("BOOTSTRAP_DATABASE_URL_", key),
          verified(urls[key]!),
        ]),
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
  const step = (title: string, run: () => Promise<void>) =>
    it(title, { timeout: 900_000 }, async ({ skip }) => {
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

  step("a pass whose lease is taken over writes nothing after the new holder", async () => {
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
    expect((await scheduled.lines("discovery-category-host.exited")).length).toBe(1);
    await scheduled.started(2);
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

  step("a database that refuses its credential holds up its own groups only, and they recover", async () => {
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
    expect((await scheduled.lines("discovery-category-host.exited")).length).toBe(1);
    for (const group of groupNames) await proven(group);
  });

  step("a host killed in the middle of a pass is started again and applies nothing twice", async () => {
    const { last } = await midPass("waitlist");
    const host = await scheduled.host();
    process.kill(host, "SIGKILL");
    const began = performance.now();
    await pace("waitlist", 0);
    await level("waitlist", last, 180_000);
    note("level again after the host was killed, ms " + Math.round(performance.now() - began));
    expect(await scheduled.host()).not.toBe(host);
    await scheduled.started(3);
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
});
