import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";
import { createCatalogServices } from "../../../support/authoring-support/services";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/provider-integration-profile-store";
import { createPostgresProviderSendLedger } from "../../source-observations/api/providers/provider-send-ledger";
import { counting } from "../../source-observations/api/worker-counts-parity.test-support";
import type { ProviderScopeRefreshSummary } from "./runtime";

const name = "catalog_provider_scope_refresh_runner_parity";
const job = "catalog.provider-scope-refresh";
const channel = "platform_event_store_commits";
const intervalMs = 60 * 60 * 1000;
const roles = ["scope_refresh_target_writer", "scope_refresh_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "scope_refresh_native",
  "scope_refresh_control",
  "scope_refresh_incumbent",
  "incumbent_control",
] as const;
const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
} as unknown as EventStoreContext;

/** Where each provider keeps the list it is asked for first. */
const lists = {
  lorcanajson: "https://lorcanajson.org/files/current/en/allCards.json",
  lorcast: "https://api.lorcast.com/v0/sets",
  mtgjson: "https://mtgjson.com/api/v5/SetList.json",
  scryfall: "https://api.scryfall.com/sets",
  tcgdex: "https://api.tcgdex.net/v2/en/series",
  ygojson: "https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/aggregate/sets.json",
  ygoprodeck: "https://db.ygoprodeck.com/api/v7/cardsets.php",
} as const;
type Provider = keyof typeof lists;
const everyone = Object.keys(lists) as Provider[];
const tcgdexList = (language: "en" | "ja", kind: "series" | "sets") => `https://api.tcgdex.net/v2/${language}/${kind}`;

/** What a worker's environment says. */
type Settings = Readonly<Record<string, string>>;

function configuration() {
  const url = process.env.CATALOG_PROVIDER_SCOPE_REFRESH_RUNNER_URL,
    marker = process.env.CATALOG_PROVIDER_SCOPE_REFRESH_RUNNER_MARKER,
    binary = process.env.CATALOG_PROVIDER_SCOPE_REFRESH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_PROVIDER_SCOPE_REFRESH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_provider_scope_refresh_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_provider_scope_refresh_runner_parity$/u.test(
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
    throw new Error("invalid provider scope refresh runner fixture");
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
          [name, "catalog-provider-scope-refresh-runner-parity:" + marker, roles, major],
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
  // Catalog's whole deployed schema, its migrations included, with the profiles a deployment seeds.
  // One migration looks for this table's columns in every schema, so the first copy's is out of sight for the second.
  const seen = "catalog_tcgplayer_automation_domain_rate_limits";
  await bootstrapContextDatabase(catalogModule, native);
  await native.query(`ALTER TABLE ${seen} RENAME TO ${seen}_aside`);
  await bootstrapContextDatabase(catalogModule, inc);
  await native.query(`ALTER TABLE ${seen}_aside RENAME TO ${seen}`);
  for (const target of [native, inc])
    await createCatalogProviderIntegrationProfileVersionStore(target).seedProfileVersions();
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT,INSERT,UPDATE ON catalog_provider_refresh_schedule,catalog_provider_scope_observations,catalog_scope_record_proposals,catalog_provider_option_query_cache,event_store_streams TO scope_refresh_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO scope_refresh_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO scope_refresh_target_writer;
        GRANT SELECT ON catalog_provider_integration_profile_versions,catalog_scope_records,catalog_reference_record_aliases,catalog_provider_send_windows,catalog_provider_send_authority TO scope_refresh_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO scope_refresh_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO scope_refresh_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** What the stand-in answers at one address. `first` happens before the first answer there in a pass. */
type Reply = Readonly<{
  status?: number;
  body?: string;
  hangsUp?: true;
  cutShort?: true;
  first?: () => Promise<unknown>;
}>;
/** Answers by the address they stand at. Nothing is found at any other. */
type World = Readonly<Record<string, Reply>>;

/** Stands in for every provider on this machine, at `<base>/host/path` for `https://host/path`. */
async function startProviders() {
  let asked: string[] = [];
  let agents = new Set<string>();
  let world: World = {};
  const begun = new Set<string>();
  let broken: unknown;
  const server = createServer((request, response) => {
    const address = "https:/" + (request.url ?? "");
    asked.push(address);
    agents.add([request.headers["user-agent"], request.headers.accept].join(" | "));
    const reply = world[address] ?? { status: 404, body: "Not Found" };
    const first = begun.has(address) ? undefined : reply.first;
    begun.add(address);
    const answer = async () => {
      await first?.();
      if (reply.hangsUp) return response.destroy();
      const body = Buffer.from(reply.body ?? "");
      response.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        "content-length": body.length + (reply.cutShort ? 1 : 0),
      });
      if (!reply.cutShort) return response.end(body);
      return response.write(body, () => response.destroy());
    };
    answer().catch((error: unknown) => {
      broken = error;
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    says: (next: World) => {
      world = next;
    },
    /** Who asked for what since the last look. */
    heard: () => {
      if (broken) throw broken;
      const heard = { asked, agents };
      asked = [];
      agents = new Set();
      begun.clear();
      return heard;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** One runtime's own copy of everything. */
type Side = Readonly<{ db: PgTransactionalPool; control: PgTransactionalPool }>;

/** What both runtimes count. */
const counts = counting();
const services = ({ db }: Side, ports: Parameters<typeof createCatalogServices>[1] = {}) =>
  createCatalogServices(createProjectionAwarePool(db), ports);

async function leased<T>(control: PgQueryable, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

/** The worker's own scheduled runner over a side, and what its passes said last. */
function incumbentRunner(side: Side) {
  const says = { last: "not due" };
  const runners = catalogModule.workerJobFactories.createCatalogProviderScopeRefreshRunners({
    // What an operator does meanwhile is not the job's, so only this one counts.
    services: { catalog: services(side, { sourceObservationTelemetry: counts.telemetry }) },
    config: { catalogProviderScopeRefreshIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(side.control),
    logger: {
      info: (_: string, { result }: { result: ProviderScopeRefreshSummary }) => {
        says.last = `due ${result.providersDue} failed ${result.failures} kept ${result.observationsRecorded} mapped ${result.mappingsProposed}`;
      },
      warn: () => {},
      error: () => {},
    },
  } as never);
  return { runners, says };
}

/** One pass of the incumbent under these settings. */
async function incumbent(side: Side, settings: Settings = {}) {
  for (const [variable, value] of Object.entries(settings)) vi.stubEnv(variable, value);
  try {
    const { runners, says } = incumbentRunner(side);
    try {
      await leased(side.control, "scope-refresh-incumbent", () => runners[0]!.runOnce({} as never));
      return says.last;
    } catch {
      // It leaves a pass open in which a provider failed, which the native job does not.
      await side.control.query("UPDATE platform_scheduled_runners SET last_completed_at=now(),updated_at=now()");
      return says.last === "not due" ? "threw" : says.last;
    }
  } catch {
    return "setting refused";
  } finally {
    vi.unstubAllEnvs();
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

function grouped<Item, Key>(items: readonly Item[], by: (item: Item) => Key) {
  const groups = new Map<Key, Item[]>();
  for (const item of items) groups.set(by(item), [...(groups.get(by(item)) ?? []), item]);
  return groups;
}

// Every column of what the job keeps but times, of which only how they stand to each other and to when the pass
// began can agree.
const tables = {
  observations: `SELECT (to_jsonb(r)-ARRAY['scanned_at','first_observed_at','updated_at'])::text AS kept,
        scanned_at>=$1::timestamptz AS touched,first_observed_at=scanned_at AS new,
        first_observed_at<=scanned_at AND scanned_at<=updated_at AS in_order
        FROM catalog_provider_scope_observations r
        ORDER BY provider_key,unit_key,scope_kind,language_code,external_id COLLATE "C"`,
  // In the order they were proposed, which later matches depend on.
  proposals: `SELECT (to_jsonb(r)-ARRAY['first_proposed_at','updated_at'])::text AS kept,
        updated_at>=$1::timestamptz AS touched,first_proposed_at=updated_at AS new,first_proposed_at<=updated_at AS in_order
        FROM catalog_scope_record_proposals r ORDER BY product_domain,first_proposed_at,proposal_id`,
  options: `SELECT (to_jsonb(r)-ARRAY['fetched_at','expires_at','stale_until','updated_at'])::text AS kept,
        fetched_at>=$1::timestamptz AS touched,(expires_at-fetched_at)::text AS fresh_for,
        (stale_until-fetched_at)::text AS usable_for,fetched_at<=updated_at AS in_order
        FROM catalog_provider_option_query_cache r ORDER BY cache_key`,
  turns: `SELECT (to_jsonb(r)-ARRAY['paused_at','next_run_at','last_run_started_at','last_run_completed_at','updated_at'])::text AS kept,
        paused_at IS NULL AS running,last_run_started_at>=$1::timestamptz AS started,last_run_completed_at>=$1::timestamptz AS ended,
        next_run_at-last_run_started_at=make_interval(secs=>interval_ms/1000.0) AS on_interval,
        last_run_started_at<=last_run_completed_at AS in_order,updated_at>=$1::timestamptz AS touched
        FROM catalog_provider_refresh_schedule r ORDER BY provider_key`,
  // Each provider's mappings are read together.
  events: `SELECT (to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at'])::text AS kept,
        e.event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,e.occurred_at=e.recorded_at AS one_time,
        e.recorded_at>=$1::timestamptz AS new
        FROM event_store_events e JOIN event_store_events f ON f.stream_id=e.stream_id AND f.stream_version=1
        ORDER BY f.payload->>'providerKey',e.global_position`,
  heads: `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event,$1::text IS NULL AS never
        FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
} as const;
const passId = /job_[0-9A-HJKMNP-TV-Z]{26}/gu;

/** What a side keeps, since when its last pass began. */
async function keeps({ db }: Side, since: string) {
  const kept: Record<string, unknown[]> = {};
  for (const [table, sql] of Object.entries(tables)) kept[table] = await all(db, sql, [since]);
  // The id of a pass is random, so each is named by its place among those still kept.
  const text = JSON.stringify(kept);
  const ids = [...new Set(text.match(passId))].sort();
  return JSON.parse(text.replace(passId, (id) => "job_" + ids.indexOf(id))) as typeof kept;
}

// The row count of every table: a job that wrote anywhere else would show.
async function rowCounts(db: PgQueryable) {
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

type ProbeInput = Readonly<{
  settings?: Settings;
  interval?: number;
  wakes?: true;
  /** Whether a second worker runs it. */
  other?: true;
}>;
type Probe = Readonly<{
  /** One pass of the native job. */
  run: (input?: ProbeInput) => Promise<string>;
  /** Ends the worker that is running one. */
  kill: () => void;
}>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  base: string,
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-provider-scope-refresh-runner-"));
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
      let running: ChildProcess | undefined;
      const run = async ({ settings = {}, interval = intervalMs, wakes, other }: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 85_000,
          windowsHide: true,
        });
        running = proc;
        counts.hear(proc);
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const input = { target, control, marker: config.marker, base, settings, interval, wakes, other };
        proc.stdin.end(JSON.stringify(input));
        if (!(await done)) throw new Error("provider scope refresh runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || !/^[a-z0-9 :_-]+$/u.test(receipt)) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await run()).toBe("session refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work({ run, kill: () => void running?.kill("SIGKILL") });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the crate's own tests read: a page of each list, and what the incumbent records of one it refuses. */
type Fixture = Readonly<{
  answers: Readonly<Record<string, Readonly<{ status?: number; body?: string }>>>;
  refused: readonly Readonly<{ of: string; status?: number; body?: string; code?: string; says: string }>[];
}>;

type Seed = Readonly<{
  kind?: "series";
  key?: string;
  code?: string;
  released?: string;
  editions?: readonly string[];
  status?: "deprecated";
  alias?: string;
  review?: "pending";
}>;
/** Scope records, by id, game and name. */
const records: readonly (readonly [id: string, domain: string, name: string, seed?: Seed])[] = [
  ["lea", "magic", "Alpha", { code: "LEA" }],
  // Of two with one code the one released closer is meant, and where neither has a date, either may be.
  ["2ed_near", "magic", "Unlimited", { code: "2ED", released: "1993-12-02" }],
  ["2ed_far", "magic", "Unlimited Again", { code: "2ED", released: "2003-12-01" }],
  ["unl_b", "magic", "Undated B", { code: "UNL" }],
  ["unl_a", "magic", "Undated A", { code: "unl" }],
  ["cafe", "magic", "Cafe Set"],
  ["negative", "magic", "Below Zero", { alias: "Neg" }],
  // Neither an alias nobody has accepted nor a deprecated record is matched.
  ["odd_alias", "magic", "Odd", { alias: "123", review: "pending" }],
  ["odd_gone", "magic", "Gone", { code: "ODD", status: "deprecated" }],
  ["wild", "magic", "Wild"],
  ["chapter", "lorcana", "First", { code: "1" }],
  ["floodborn", "lorcana", "Rise of the Floodborn"],
  ["whispers", "lorcana", "Tenth", { key: "10" }],
  ["disney", "lorcana", "Hundred", { code: "D100" }],
  ["lob", "yugioh", "Blue Eyes", { code: "LOB" }],
  ["base", "pokemon", "Base Set", { editions: ["en"] }],
  ["base_ja", "pokemon", "Base in Japan", { code: "base1", editions: ["ja"] }],
  ["scarlet", "pokemon", "Scarlet in Japan", { code: "SV1S", editions: ["ja"] }],
  ["violet", "pokemon", "Violet in English", { code: "SV1V", editions: ["en"] }],
  ["none", "pokemon", "None"],
  ["original", "pokemon", "Original", { kind: "series", code: "base", editions: ["en"] }],
  ["eighth", "pokemon", "Eighth", { kind: "series", alias: "Sword & Shield", editions: ["en"] }],
  ["ninth", "pokemon", "Ninth", { kind: "series", code: "SV", editions: ["ja"] }],
];

const config = configuration();
it.skipIf(!config)(
  "refreshes what the providers list natively with the incumbent's requests, observations, stored options, proposals, mappings, run records, refusals and handback",
  async () => {
    if (!config) throw new Error("missing provider scope refresh fixture");
    const fixture = JSON.parse(
      await readFile(new URL("./provider-scope-refresh-runner/tests/fixtures/options.json", import.meta.url), "utf8"),
    ) as Fixture;
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const providers = await startProviders();
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    // The incumbent's adapters ask through `fetch`.
    const asks = globalThis.fetch;
    vi.stubGlobal("fetch", (address: string | URL | Request, init?: RequestInit) => {
      const { host, pathname, search } = new URL(address instanceof Request ? address.url : address);
      return asks(`${providers.base}/${host}${pathname}${search}`, init);
    });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const ours: Side = { db: native, control };
      const theirs: Side = { db: inc, control: otherControl };
      const sides = [ours, theirs] as const;
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };
      expect(incumbentRunner(theirs).runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
        { name: job, kind: "job", leaseName: undefined },
      ]);

      // Notifications arrive in commit order, so once a drain's own sentinel does, so has every wake before it.
      const wakes: unknown[] = [];
      let drained: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const wake = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if (!("drain" in wake)) wakes.push(wake);
        else if (wake.drain === drained?.id) drained?.resolve();
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = randomBytes(8).toString("hex");
        const seen = new Promise<void>((resolve) => {
          drained = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        await seen;
        return wakes.splice(0);
      };

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: readonly (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };

      /** Whose pass the stand-in answers, and when each side's last one began. */
      let running: Side = ours;
      const since = new Map<Side, string>();
      const begins = async (side: Side) => {
        running = side;
        const [row] = await all(side.db, "SELECT clock_timestamp()::text AS at");
        since.set(side, String(row?.at));
      };
      /** How each runtime names itself to the providers. */
      const agents = new Map<Side, Set<string>>([
        [ours, new Set()],
        [theirs, new Set()],
      ]);
      /** What was asked for since the last look, by the runtime of a side where it is named. */
      const heard = (side?: Side) => {
        const { asked, agents: by } = providers.heard();
        if (side) for (const agent of by) agents.get(side)!.add(agent);
        return asked;
      };

      /** How the turns came out that a side's last pass ended. */
      const came = async (side: Side) => {
        const rows = await all(
          side.db,
          `SELECT provider_key||' '||CASE last_run_status WHEN 'failed' THEN last_run_error
            ELSE last_run_status||' '||last_run_observation_count END AS came
            FROM catalog_provider_refresh_schedule WHERE last_run_completed_at>=$1::timestamptz ORDER BY provider_key`,
          [since.get(side)],
        );
        return rows.map(({ came }) => String(came)).join("; ") || "no run";
      };
      const lastRun = async (side: Side, provider: Provider, column: "last_run_error" | "last_run_triggered_by") => {
        const [row] = await all(
          side.db,
          `SELECT ${column} AS value FROM catalog_provider_refresh_schedule WHERE provider_key=$1`,
          [provider],
        );
        return String(row?.value);
      };
      /** The providers of a side whose turn has come, the longest due first. */
      const waiting = async ({ db }: Side) => {
        const rows = await all(
          db,
          `SELECT provider_key AS provider FROM catalog_provider_refresh_schedule
            WHERE (next_run_at IS NULL OR next_run_at<=now()) AND schedule_enabled AND NOT paused
            ORDER BY next_run_at NULLS FIRST,provider_key`,
        );
        return "due " + (rows.map(({ provider }) => String(provider)).join(",") || "none");
      };
      /** The providers whose turns a side took since its passes began, in that order. */
      const order = async (side: Side) => {
        const rows = await all(
          side.db,
          `SELECT provider_key AS provider FROM catalog_provider_refresh_schedule
            WHERE last_run_started_at>=$1::timestamptz ORDER BY last_run_started_at,provider_key`,
          [since.get(side)],
        );
        return rows.map(({ provider }) => String(provider));
      };
      /** Passes over a side until no provider is due, told as one. None takes more than one turn. */
      const passes = async (side: Side, pass: () => Promise<string>) => {
        const said: string[] = [];
        do {
          if (said.length > 0) await side.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          said.push(await pass());
          expect(said.at(-1)).not.toMatch(/^(?:ran|due) (?:[2-9]|\d\d)/u);
        } while (said.length <= everyone.length && (await waiting(side)) !== "due none");
        if (said.length === 1) return said[0]!;
        const named = / [a-z-]+:[a-z-]+/gu;
        const sums: number[] = [];
        for (const one of said)
          for (const [n, [count]] of [...one.matchAll(/\b\d+\b/gu)].entries()) sums[n] = (sums[n] ?? 0) + Number(count);
        const counted = said[0]!.replaceAll(named, "").replaceAll(/\b\d+\b/gu, () => String(sums.shift()));
        return counted + said.flatMap((one) => one.match(named) ?? []).join("");
      };
      /** The mappings proposed on the native side since the last look, by the record each option leads to. */
      let seen = "0";
      const news = async () => {
        const rows = await all(
          native,
          `SELECT global_position::text AS at,payload->'evidence'->>'externalId' AS option,
            CASE WHEN payload->>'scopeRecordId' LIKE 'proposed-scope-%' THEN 'new' ELSE payload->>'scopeRecordId' END
              ||' '||(payload->'evidence'->>'matchedBy')||'/'||(payload->>'reviewStatus') AS led
            FROM event_store_events
            WHERE event_type='catalog.provider-scope-mapping.proposed' AND global_position>$1::bigint ORDER BY global_position`,
          [seen],
        );
        seen = String(rows.at(-1)?.at ?? seen);
        const led = grouped(rows, (row) => String(row.led));
        const listed = (options: typeof rows) =>
          options.length > 9 ? options.length + " options" : options.map(({ option }) => String(option)).join(",");
        return [...led].map(([record, options]) => `${listed(options)}>${record}`).join("; ") || "no mapping";
      };

      const parity = async (tag: string) => {
        const [mine, other] = [await keeps(ours, since.get(ours)!), await keeps(theirs, since.get(theirs)!)];
        for (const table of Object.keys(tables)) expect(mine[table], `${tag}: ${table}`).toEqual(other[table]);
        for (const table of ["observations", "proposals", "options"])
          for (const row of mine[table]!) expect(row, `${tag}: ${table}`).toMatchObject({ in_order: true });
        for (const event of mine.events!) expect(event, tag).toMatchObject({ minted: true, one_time: true });
        for (const head of mine.heads!) expect(head, tag).toMatchObject({ moved_with_event: true });
        expect(await rowCounts(native), tag).toEqual(await rowCounts(inc));
        expect(await schedules(control), tag).toEqual(await schedules(otherControl));
      };

      const comeDue = async () => {
        for (const { control } of sides) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** Makes these providers' turns come, the first named the longest due, and no other's. */
      const due = async (...turns: readonly string[]) => {
        await onBoth(
          `UPDATE catalog_provider_refresh_schedule SET next_run_at=now()+CASE WHEN provider_key=ANY($1::text[])
            THEN (array_position($1::text[],provider_key)-100)*interval '1 minute' ELSE interval '1 day' END`,
          [turns],
        );
        await comeDue();
      };

      const listed: World = fixture.answers;
      /** Answers with parts of one of them replaced. */
      const edited = (world: World, address: string, ...edits: readonly (readonly [string, string])[]): World => {
        let body = world[address]?.body ?? "";
        for (const [from, to] of edits) {
          expect(body).toContain(from);
          body = body.replaceAll(from, to);
        }
        return { ...world, [address]: { body } };
      };
      /** Answers in which each set of MTGJSON's list says something of `n`. */
      const resized = (world: World, n: number) =>
        edited(
          { ...world, [lists.mtgjson]: listed[lists.mtgjson]! },
          lists.mtgjson,
          ['"totalSetSize":295', `"totalSetSize":${n}`],
          ['"302"', `"${n}"`],
          ['"totalSetSize":0,', `"totalSetSize":${n},`],
          ['"type":"expansion"', `"type":"expansion ${n}"`],
          ['"b":1.50', `"b":${n}`],
          ['"totalSetSize":2.50', `"totalSetSize":${n}`],
          ['"type":null', `"type":"${n}"`],
        );
      /** Answers with something done before a provider gives its list. */
      const before = (world: World, provider: Provider, first: () => Promise<unknown>): World => ({
        ...world,
        [lists[provider]]: { ...world[lists[provider]], first },
      });
      /** Answers in which each provider says something else. */
      const instead = (world: World, says: (provider: Provider) => Reply): World => ({
        ...world,
        ...Object.fromEntries(everyone.map((provider) => [lists[provider], says(provider)])),
      });

      await withProbe(config, passwords, providers.base, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(heard()).toEqual([]);
        type Both = Readonly<{
          settings?: Settings;
          /** The providers whose failure each runtime puts in its own words. */
          reworded?: readonly Provider[];
        }>;
        /** The native job and then the incumbent's, over the same rows and the same answers, until nobody is due. */
        const both = async (tag: string, { settings, reworded = [] }: Both = {}) => {
          await news();
          counts.taken();
          await begins(ours);
          const ran = await passes(ours, () => probe.run({ settings }));
          const asked = heard(ours);
          await begins(theirs);
          const counted = await passes(theirs, () => incumbent(theirs, settings));
          const others = heard(theirs);
          expect(await order(ours), tag).toEqual(await order(theirs));
          // It asks once for each unit that wants a list, and the native job once for all of them.
          expect([...new Set(others)].sort(), tag).toEqual([...new Set(asked)].sort());
          expect(asked.length, tag).toBeLessThanOrEqual(others.length);
          note(tag, ran, counted, `asked ${asked.length} ${others.length}`, await came(ours), await news());
          for (const provider of reworded) {
            note(`${tag}-${provider}`, await lastRun(theirs, provider, "last_run_error"));
            await inc.query("UPDATE catalog_provider_refresh_schedule SET last_run_error=$2 WHERE provider_key=$1", [
              provider,
              await lastRun(ours, provider, "last_run_error"),
            ]);
          }
          await parity(tag);
          const metrics = counts.taken();
          expect(metrics.ours, tag).toEqual(metrics.theirs);
        };
        /** One pass of the native job, or all there are, where the incumbent does otherwise or has no part. */
        const alone = async (tag: string, input?: ProbeInput, isAll = false) => {
          await news();
          await begins(ours);
          const pass = () => probe.run(input);
          const ran = await (isAll ? passes(ours, pass) : pass());
          note(tag, ran, `asked ${heard().length}`, await came(ours), await news(), await waiting(ours));
        };
        /** The incumbent likewise. */
        const itself = async (tag: string, settings?: Settings, isAll = false) => {
          await begins(theirs);
          const pass = () => incumbent(theirs, settings);
          const counted = await (isAll ? passes(theirs, pass) : pass());
          note(tag, counted, `asked ${heard().length}`, await came(theirs), await waiting(theirs));
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "another-worker", () => probe.run()));
        await both("a-not-found");
        await both("a-again");
        note("a-shorter", await probe.run({ interval: 60_000 }));
        await parity("a-shorter");
        console.info("a: schedule");

        // Lists that name nothing, then new ones. Two providers of one game take their turns apart, so that a receipt
        // tells what one of them proposed.
        const empty = Object.fromEntries(Object.keys(listed).map((address) => [address, { body: "[]" }]));
        providers.says({
          ...empty,
          [lists.lorcanajson]: { body: '{"sets":{}}' },
          [lists.lorcast]: { body: '{"results":[]}' },
          [lists.mtgjson]: { body: '{"data":[]}' },
          [lists.scryfall]: { body: '{"data":[]}' },
        });
        await due(...everyone);
        await both("b-empty");
        for (const [id, domain, name, seed = {}] of records) {
          const kind = seed.kind ?? (domain === "pokemon" ? "expansion" : "set");
          await onBoth(
            `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,
              reference_record_key,name,lifecycle_status,official_set_code,release_date,language_editions)
              VALUES ($1,$2,$3,$3,$1,$4,$5,$6,$7,$8::date,$9::jsonb)`,
            [
              id,
              domain,
              kind,
              seed.key ?? "key_" + id,
              name,
              seed.status ?? "active",
              seed.code ?? null,
              seed.released ?? null,
              JSON.stringify(seed.editions ?? []),
            ],
          );
          if (seed.alias)
            await onBoth(
              `INSERT INTO catalog_reference_record_aliases (alias_hash,reference_record_id,type_key,alias_text,normalized_alias_text,
                alias_language_code,alias_type,confidence,review_status,provider_key,source_category,source_profile_key,
                source_profile_version,mapping_fingerprint,policy_version)
                VALUES ($1,$2,$3,$4,$5,'en',$6,'high',$7,'fixture','provider-observation','fixture','1',$1,'1')`,
              [
                "alias_" + id,
                id,
                kind,
                seed.alias,
                seed.alias.toLowerCase().replaceAll(/[^a-z0-9]+/gu, " "),
                kind === "series" ? "series-equivalent" : "set-equivalent",
                seed.review ?? "accepted",
              ],
            );
        }
        const firsts = ["mtgjson", "lorcanajson", "ygoprodeck", "tcgdex"] as const;
        const seconds = ["scryfall", "lorcast", "ygojson"] as const;
        providers.says(listed);
        await due(...firsts);
        await both("b-new");
        await due(...seconds);
        await both("b-second");
        await due(...everyone);
        await both("b-unchanged");
        // One that never ran comes before all, then the longest due, and by name where two are due alike.
        await onBoth(
          `UPDATE catalog_provider_refresh_schedule SET next_run_at=CASE provider_key WHEN 'ygojson' THEN NULL
            WHEN 'tcgdex' THEN date_trunc('hour',now())-interval '3 hours' WHEN 'scryfall' THEN date_trunc('hour',now())-interval '2 hours'
            WHEN 'lorcast' THEN date_trunc('hour',now())-interval '2 hours' ELSE now()+interval '1 day' END`,
        );
        await comeDue();
        await both("b-in-turn");
        note("b-in-turn-order", ...(await order(ours)));
        console.info("b: lists");

        // What an operator decided about a mapping or a proposal stands when its option changes.
        const decide = async (decision: "Accept" | "Reject" | "Revoke", provider: Provider, option: string) => {
          const [mapping] = await all(
            native,
            `SELECT stream_id FROM event_store_events WHERE payload->>'providerKey'=$1 AND payload->'evidence'->>'externalId'=$2
              ORDER BY global_position LIMIT 1`,
            [provider, option],
          );
          for (const side of sides)
            await services(side).providerScopeMappings.commandHandler({
              streamId: String(mapping?.stream_id),
              command: { type: `${decision}ProviderScopeMapping`, actor: "user:operator", reason: "decided" },
              context,
            });
        };
        await decide("Accept", "mtgjson", "UNL");
        await decide("Reject", "mtgjson", "ODD");
        await decide("Revoke", "mtgjson", "LEA");
        await decide("Reject", "scryfall", "prm");
        const judge = (code: string, review: "accepted" | "rejected", record: string | null) =>
          onBoth(
            "UPDATE catalog_scope_record_proposals SET review_status=$2,accepted_scope_record_id=$3 WHERE official_set_code=$1",
            [code, review, record],
          );
        await judge("\u{1f600}", "accepted", "wild");
        await judge("Q1", "rejected", null);
        // One accepted onto a record of another language edition is matched no more.
        await judge("SV1V", "accepted", "violet");
        await judge("gone", "accepted", "ninth");
        const sixty = Array.from({ length: 60 }, (_, n) =>
          JSON.stringify({ code: `s${n}`, name: `Set ${n}`, released_at: "2026-01-01", card_count: n }),
        ).join(",");
        // MTGJSON's sets change only in details that no mapping uses, so 2ED and UNL, still to be reviewed, are not
        // proposed again.
        let revised = resized(listed, 301);
        revised = edited(
          revised,
          lists.lorcanajson,
          ['"type":"quest"', '"type":"quests"'],
          ['"type":"expansion"', '"type":"set"'],
          ['"many"', '"5"'],
          ['"name":""', '"name":"","type":"promo"'],
        );
        revised = edited(revised, lists.ygoprodeck, ['"num_of_cards":126', '"num_of_cards":127'], ['"44"', '"45"']);
        revised = edited(
          revised,
          tcgdexList("en", "sets"),
          ['"official":101', '"official":100'],
          ['"name":"None"', '"name":"Nameless"'],
        );
        revised = edited(
          revised,
          tcgdexList("ja", "sets"),
          ['"official":78', '"official":77'],
          ["SV1V/symbol", "SV1V/sign"],
        );
        revised = edited(revised, tcgdexList("ja", "series"), ['\\u30ab"', '\\u30ac"']);
        revised = edited(
          revised,
          lists.scryfall,
          ['"card_count":295', '"card_count":296'],
          ['"data":[', `"data":[${sixty},`],
        );
        revised = edited(revised, lists.lorcast, ['"name":"Zed"', '"name":"Zeta"'], ["2023-08-18", "2023-08-19"]);
        revised = edited(revised, lists.ygojson, ["2002-03-08", "2002-03-07"], ["1999-02-04", "1999-02-05"]);
        providers.says(revised);
        await due(...firsts);
        await both("c-changed");
        await due(...seconds);
        await both("c-changed-second");
        // A newer file alone changes none of its options.
        revised = edited(revised, lists.mtgjson, ["5.2.2+20261224", "5.2.2+20261225"]);
        revised = edited(revised, lists.lorcanajson, ['"2.3.4"', '"2.3.5"'], ["2026-12-20T10", "2026-12-21T10"]);
        providers.says(revised);
        await due("mtgjson", "lorcanajson");
        await both("c-newer-file");
        // An option that is listed no more is kept, and one under its code is taken for the same scope.
        revised = edited(revised, lists.ygoprodeck, ['"set_name":"Undated"', '"set_name":"Dated"']);
        providers.says(revised);
        await due("ygoprodeck");
        await both("c-renamed");
        // A set code alone is certain only where one set of the provider has it and has every word of our name.
        for (const [id, name, code] of [
          ["gold", "Gold Rares", "GLD"],
          ["battles", "Battles of Legend", "BOL"],
          ["tin", "Tin", "TIN"],
        ])
          await onBoth(
            `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,
              reference_record_key,name,lifecycle_status,official_set_code,language_editions)
              VALUES ($1,'yugioh','set','set',$1,'key_'||$1,$2,'active',$3,'[]')`,
            [id, name, code],
          );
        const coded = (...sets: readonly (readonly [name: string, code: string])[]): World => ({
          ...revised,
          [lists.ygoprodeck]: {
            body: JSON.stringify(sets.map(([set_name, set_code]) => ({ set_name, set_code, num_of_cards: 9 }))),
          },
        });
        // The two with one code are not stored in one batch.
        const first = [
          ["Premium Gold", "GLD"],
          ["Battle of Legends: Part One", "BOL"],
          ["Tin 2004", "TIN"],
          ...Array.from({ length: 30 }, (_, n) => [`Filler ${n}`, `FIL${n}`] as const),
          ["Tin 2005", "tin"],
        ] as const;
        providers.says(coded(...first));
        await due("ygoprodeck");
        await both("c-codes");
        // Only the new one is matched, beside one that did not change.
        providers.says(coded(...first, ["Premium Gold Rare", "GLD"]));
        await due("ygoprodeck");
        await both("c-codes-again");
        providers.says(revised);
        console.info("c: decisions and changes");

        // Everything a provider may answer but its list. The options stored earlier are not taken for a new list.
        const refusals = grouped(
          fixture.refused.filter(({ code }) => !code),
          ({ of }) => of.split(" ")[0] as Provider,
        );
        for (let round = 0; [...refusals.values()].some((of) => of[round]); round++) {
          const refused = [...refusals].flatMap(([provider, of]) => (of[round] ? [{ ...of[round], provider }] : []));
          const answers = refused.map(({ of, provider, status, body }) => {
            const [, kind, language] = of.split(" ") as [string, string, "en" | "ja"];
            const address =
              provider === "tcgdex" ? tcgdexList(language, kind === "series" ? kind : "sets") : lists[provider];
            return [address, { status, body }] as const;
          });
          providers.says({ ...revised, ...Object.fromEntries(answers) });
          await due(...refused.map(({ provider }) => provider));
          await both(`d-refused-${round}`);
          for (const { provider, says } of refused) expect(await lastRun(ours, provider, "last_run_error")).toBe(says);
        }
        providers.says(instead(revised, () => ({ hangsUp: true })));
        await due(...everyone);
        await both("d-hung-up");
        providers.says(instead(revised, (provider) => ({ ...revised[lists[provider]], cutShort: true })));
        await due(...everyone);
        await both("d-cut-short");
        const reworded = everyone.filter((provider) => provider !== "scryfall");
        providers.says(instead(revised, () => ({ body: "<html>" })));
        await due(...everyone);
        await both("d-unreadable", { reworded });
        providers.says(instead(revised, () => ({ body: "null" })));
        await due(...everyone);
        await both("d-nothing", { reworded: everyone });
        const twice = '{"id":"0009","name":{"en":"Twice"}}';
        providers.says({ ...revised, [lists.ygojson]: { body: `[${twice},${twice}]` } });
        await due("ygojson");
        await both("d-twice");
        providers.says(revised);
        await due(...everyone);
        await both("d-mended");
        console.info("d: refusals");

        // The stops an operator sets, and the options stored earlier where only those may be used.
        const under = async (tag: string, settings: Settings) => {
          await due("mtgjson", "lorcast", "tcgdex");
          await both("e-" + tag, { settings });
        };
        await under("adapter", { CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: " MTGJSON ,tcgdex" });
        await under("emergency", { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "all" });
        await under("closed", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "disabled" });
        await under("closed-one", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "lorcast" });
        // More options than the incumbent reads at once, still fresh.
        await due("scryfall");
        await both("e-stored-many", { settings: { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only" } });
        await onBoth("UPDATE catalog_provider_option_query_cache SET expires_at=fetched_at-interval '1 minute'");
        await under("stored", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only" });
        await onBoth(
          "UPDATE catalog_provider_option_query_cache SET stale_until=fetched_at-interval '1 minute' WHERE provider_key='mtgjson'",
        );
        await under("stored-too-long", {
          CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_CACHE_ONLY: "mtgjson,tcgdex",
        });
        await under("both-ways", {
          CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only",
          CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex",
        });
        const unknown = { CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "mtgjsn" };
        await due("mtgjson");
        await alone("e-unknown", { settings: unknown });
        await itself("e-unknown-incumbent", unknown);
        // One unit of a provider, and the only one of another.
        await under("units", {
          CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED:
            "lorcast:lorcana:set:reference-data,mtgjson:mtg:single-card:reference-data",
        });
        await under("open", {
          CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "open",
          CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "none",
        });
        console.info("e: stops");

        // A provider an operator paused is not asked, one without a profile has nothing to ask, and the cadences are
        // the code's whatever the rows said.
        const pause = (side: Side, providerKey: Provider, paused: boolean) =>
          services(side).providerScopeDiscovery.setRefreshPaused({
            providerKey,
            paused,
            actor: "user:operator",
            reason: "held",
          });
        for (const side of sides) await pause(side, "mtgjson", true);
        await onBoth(
          "UPDATE catalog_provider_integration_profile_versions SET active=false,lifecycle='test' WHERE provider_key='scryfall' AND active",
        );
        await onBoth(
          "UPDATE catalog_provider_refresh_schedule SET interval_ms=1,schedule_enabled=NOT schedule_enabled,manual_only=false,credit_aware=true",
        );
        await due(...everyone, "scrydex", "tcgplayer");
        await both("f-held");
        for (const side of sides) await pause(side, "mtgjson", false);
        await onBoth(
          "UPDATE catalog_provider_integration_profile_versions SET active=true,lifecycle='active' WHERE provider_key='scryfall' AND lifecycle='test'",
        );
        await due("mtgjson", "scryfall");
        await both("f-let-go");
        console.info("f: schedules and profiles");

        // Another worker finds the job taken while a provider answers.
        let met = "";
        const meets = async () => {
          if (running === ours) met = await probe.run({ other: true });
        };
        providers.says(before(revised, "mtgjson", meets));
        await due("mtgjson");
        await both("g-met");
        note("g-other-worker", met);
        // One that lost the lease keeps nothing, records no run and leaves the turns to whoever has it.
        const changed = edited(
          revised,
          lists.ygoprodeck,
          ['"num_of_cards":127', '"num_of_cards":128'],
          ['"45"', '"46"'],
          ['"set_name":"Dated"', '"set_name":"Redated"'],
        );
        const stolen = async () => {
          await control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          // Long enough for the next renewal to find out.
          await delay(3_000);
        };
        providers.says(before(changed, "ygoprodeck", stolen));
        await due("ygoprodeck", "ygojson");
        await alone("g-lease-lost");
        await control.query("DELETE FROM platform_control_leases");
        providers.says(changed);
        await due("ygoprodeck", "ygojson");
        await both("g-lease-back");
        // One that ended while a provider answered lost that turn, and the others stay due.
        providers.says(before(changed, "ygoprodeck", async () => probe.kill()));
        await due("ygoprodeck", "ygojson");
        await expect(probe.run()).rejects.toThrow("exited without receipt");
        note("g-killed", `asked ${heard().length}`, await waiting(ours));
        providers.says(changed);
        await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await alone("g-after-killed");
        await due("ygoprodeck", "ygojson");
        await both("g-both-again");
        // An operator's run that starts meanwhile is the newer one, and stays on record.
        const manually = () =>
          services(running).providerScopeDiscovery.runProviderRefreshNow({ providerKey: "ygoprodeck", context });
        providers.says(before(changed, "ygoprodeck", manually));
        await due("ygoprodeck");
        await both("g-operator");
        note(
          "g-operator-recorded",
          await lastRun(ours, "ygoprodeck", "last_run_triggered_by"),
          await lastRun(theirs, "ygoprodeck", "last_run_triggered_by"),
        );
        // A provider that is paused while another is asked has no turn in the next pass.
        providers.says(before(changed, "ygoprodeck", () => pause(ours, "ygojson", true)));
        await due("ygoprodeck", "ygojson");
        await alone("g-paused-meanwhile");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await alone("g-paused");
        await pause(ours, "ygojson", false);
        providers.says(changed);
        await due("ygoprodeck", "ygojson");
        await both("g-after-pause");
        console.info("g: leases, stops and other runs");

        // While a send window counts what is asked, the native job waits.
        const windows = { CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true", DEPLOYMENT_ENVIRONMENT: "staging" };
        await due("mtgjson");
        await both("h-unarmed", { settings: windows });
        await due("mtgjson", "lorcast");
        const elsewhere = { ...windows, DEPLOYMENT_ENVIRONMENT: "production" };
        await alone("h-not-staging", { settings: elsewhere });
        await itself("h-not-staging-incumbent", elsewhere);
        const members = (
          [
            [1, "scrydex:lorcana:single-card:source-observation-import", "a"],
            [2, "scrydex:lorcana:set:reference-data", "a"],
            [9, "scrydex:lorcana:single-card:source-observation-import", "b"],
            [10, "scrydex:lorcana:set:reference-data", "b"],
            [17, "scrydex:one-piece:single-card:source-observation-import", "c"],
            [18, "scrydex:one-piece:sealed-product:source-observation-import", "c"],
          ] as const
        ).map(([ordinal, unitKey, coordinate]) => ({ ordinal, unitKey, language: "en", coordinate }));
        const arm = ({ db }: Side) =>
          createPostgresProviderSendLedger(db).arm({
            windowId: "window",
            actor: "operator",
            armedAt: "2026-12-01T00:00:00.000Z",
            members,
          });
        const disarm = async () => {
          await onBoth("TRUNCATE catalog_provider_send_windows CASCADE");
          await onBoth("INSERT INTO catalog_provider_send_authority (singleton,window_id) VALUES (true,NULL)");
        };
        const spent = async ({ db }: Side) =>
          "spent " + String((await all(db, "SELECT used FROM catalog_provider_send_windows"))[0]?.used);
        for (const side of sides) await arm(side);
        await due("mtgjson", "lorcast");
        await alone("h-armed", { settings: windows });
        note("h-armed-spent", await spent(ours));
        await due();
        await alone("h-armed-none-due", { settings: windows });
        // Nor does it ask again when the window has ended, since every request is still refused.
        await onBoth("UPDATE catalog_provider_send_windows SET state='terminal'");
        await due("mtgjson", "lorcast");
        await alone("h-ended", { settings: windows });
        await disarm();
        providers.says(before(changed, "mtgjson", () => arm(ours)));
        await due("mtgjson", "lorcast");
        await alone("h-armed-meanwhile", { settings: windows });
        await disarm();
        providers.says(changed);
        await due("mtgjson", "lorcast");
        await both("h-over", { settings: windows });
        console.info("h: send windows");

        // Neither gets far without the schedule.
        await onBoth("ALTER TABLE catalog_provider_refresh_schedule RENAME TO gone");
        await comeDue();
        note("i-no-schedule", await probe.run(), await incumbent(theirs), heard().length);
        await onBoth("ALTER TABLE gone RENAME TO catalog_provider_refresh_schedule");
        // A profile it cannot make out keeps its own provider from being asked, and no other.
        const profile = "catalog_provider_integration_profile_versions";
        const ygojson = "WHERE provider_key='ygojson' AND profile_key='yugioh-set-reference-data' AND active";
        const stored = await all(native, `SELECT profile_json::text AS json FROM ${profile} ${ygojson}`);
        expect(stored).toHaveLength(1);
        await onBoth(`UPDATE ${profile} SET profile_json=profile_json-'optionQueries' ${ygojson}`);
        await due("ygojson", "ygoprodeck");
        await both("i-profile", { reworded: ["ygojson"] });
        await onBoth(`UPDATE ${profile} SET profile_json=$1::text::jsonb ${ygojson}`, [stored[0]?.json]);
        // An option commits with its mappings, so the next pass proposes what this one could not.
        providers.says(
          edited(changed, lists.ygojson, ['{"id":"0003"}', '{"id":"0003"},{"id":"0005","name":{"en":"Fifth"}}']),
        );
        await onBoth("ALTER TABLE catalog_scope_record_proposals ADD CONSTRAINT refused CHECK (false) NOT VALID");
        await due("ygojson");
        await both("i-no-proposals", { reworded: ["ygojson"] });
        await onBoth("ALTER TABLE catalog_scope_record_proposals DROP CONSTRAINT refused");
        await due("ygojson");
        await both("i-proposals");
        // A batch that met another transaction's changes is stored again, up to three times in all.
        const conflicts = async (often: number) => {
          await onBoth(`CREATE SEQUENCE conflicts;
            GRANT USAGE ON SEQUENCE conflicts TO scope_refresh_target_writer;
            CREATE FUNCTION conflict() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN
              IF nextval(''conflicts'')<=${often} THEN RAISE EXCEPTION ''met another'' USING ERRCODE=''40P01''; END IF;
              RETURN NULL; END';
            CREATE TRIGGER conflict BEFORE INSERT ON catalog_provider_scope_observations FOR EACH STATEMENT EXECUTE FUNCTION conflict()`);
          await due("ygojson");
          await both("i-conflicts-" + often, { reworded: often > 2 ? ["ygojson"] : [] });
          const tries = await Promise.all(
            sides.map(({ db }) => all(db, "SELECT last_value::int AS tries FROM conflicts")),
          );
          note(`i-conflicts-${often}-tries`, ...tries.map(([row]) => String(row?.tries)));
          await onBoth(
            "DROP TRIGGER conflict ON catalog_provider_scope_observations; DROP FUNCTION conflict(); DROP SEQUENCE conflicts",
          );
        };
        await conflicts(2);
        await conflicts(3);
        await onBoth(
          "TRUNCATE catalog_provider_scope_observations,catalog_scope_record_proposals,catalog_provider_option_query_cache,event_store_events,event_store_streams CASCADE",
        );
        providers.says(changed);
        await due(...firsts);
        await both("i-anew");
        await due(...seconds);
        await both("i-anew-second");
        console.info("i: refused reads and writes");

        // A host given Catalog as a wake context wakes whoever waits for what it appended, as the incumbent does.
        let size = 301;
        // The sizes alone propose nothing; the new name does.
        const grows = () => {
          const grown = resized(changed, ++size);
          providers.says(edited(grown, lists.mtgjson, ['"name":123', `"name":"Odd ${size}"`]));
        };
        /** What a pass said to its waiters, each wake naming one event it appended, and all of them named. */
        const woken = async (side: Side, work: () => Promise<string>) => {
          const positions =
            "SELECT global_position::text AS at,event_id AS id FROM event_store_events ORDER BY global_position";
          const earlier = await all(side.db, positions);
          await drainWakes();
          await begins(side);
          const ran = await work();
          heard();
          const woke = (await drainWakes()) as {
            emittedAt: string;
            correlationId: string;
            payload: Record<string, unknown>;
          }[];
          const fresh = (await all(side.db, positions)).slice(earlier.length);
          const said = woke.map(({ emittedAt, correlationId, payload, ...wake }, n) => {
            const { firstGlobalPosition, lastGlobalPosition, ...named } = payload;
            expect([firstGlobalPosition, lastGlobalPosition, correlationId]).toEqual([
              fresh[n]?.at,
              fresh[n]?.at,
              fresh[n]?.id,
            ]);
            expect(new Date(emittedAt).toISOString()).toBe(emittedAt);
            return { ...wake, payload: named };
          });
          expect(said).toHaveLength(fresh.length);
          return { ran, said };
        };
        grows();
        await due("mtgjson");
        const mine = await woken(ours, () => probe.run({ wakes: true }));
        const other = await woken(theirs, () => incumbent(theirs));
        expect(mine.said).toEqual(other.said);
        // Where a member stands in a wake's text depends on how its writer was built.
        const inOrder = (_: string, value: unknown) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
            : value;
        note("j-woke", mine.ran, other.ran, `${mine.said.length} wakes`, JSON.stringify(mine.said[0], inOrder));
        await parity("j");
        console.info("j: commit wakes");

        // Both workers know the job during a handover, and each goes on from what the other kept.
        await news();
        for (const turn of ["native", "incumbent", "native-again"]) {
          grows();
          await due(...firsts);
          await begins(ours);
          const workers = [() => probe.run(), () => incumbent(ours)];
          if (turn === "incumbent") workers.reverse();
          note("k-" + turn, await passes(ours, workers[0]!), await workers[1]!(), await came(ours), await news());
          heard();
          await begins(theirs);
          await passes(theirs, () => incumbent(theirs));
          heard();
          await parity("k-" + turn);
        }
        // Nor does it matter which of them takes the next turn.
        grows();
        await due(...firsts);
        await begins(ours);
        const said: string[] = [];
        for (const pass of [probe.run, () => incumbent(ours), probe.run, () => incumbent(ours)]) {
          said.push(await pass());
          await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 second'");
        }
        note("k-in-turn", ...said, await came(ours), await news(), await waiting(ours));
        heard();
        await begins(theirs);
        await passes(theirs, () => incumbent(theirs));
        heard();
        expect(await order(ours)).toEqual(await order(theirs));
        for (const { control } of sides)
          await control.query(
            "UPDATE platform_scheduled_runners SET next_run_at=last_started_at+interval_ms*interval '1 millisecond'",
          );
        await parity("k-in-turn");
        console.info("k: handover and handback");

        // A list too long for one pass is kept as far as the pass comes, and the provider's turn is given back.
        const hundreds = Array.from({ length: 400 }, (_, n) => ({ code: `h${n}`, name: `Hundreds ${n}` }));
        providers.says({ ...changed, [lists.scryfall]: { body: JSON.stringify({ data: hundreds }) } });
        await native.query(`CREATE FUNCTION slow_store() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(4); RETURN NULL; END';
          CREATE TRIGGER slow_store AFTER INSERT ON catalog_provider_scope_observations FOR EACH STATEMENT EXECUTE FUNCTION slow_store()`);
        await due("scryfall", "lorcast");
        await alone("l-out-of-time");
        await native.query(
          "DROP TRIGGER slow_store ON catalog_provider_scope_observations; DROP FUNCTION slow_store()",
        );
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await alone("l-the-rest", {}, true);
        await itself("l-incumbent", {}, true);
        const mapped = (db: PgQueryable) =>
          all(db, "SELECT stream_id,stream_version,payload::text AS payload FROM event_store_events ORDER BY 1,2");
        expect(await mapped(native)).toEqual(await mapped(inc));
        // Of a list longer than any, the first 1,250 are kept, for which one pass is enough.
        const thousands = Array.from({ length: 1300 }, (_, n) => ({ code: `t${n}`, name: `Thousands ${n}` }));
        providers.says({ ...changed, [lists.scryfall]: { body: JSON.stringify({ data: thousands }) } });
        await due("scryfall");
        const started = performance.now();
        await alone("l-longest");
        const [took, then] = [performance.now() - started, performance.now()];
        await itself("l-longest-incumbent");
        console.info(`l: ${Math.round(took)} ms, incumbent ${Math.round(performance.now() - then)} ms`);
        expect(await mapped(native)).toEqual(await mapped(inc));
        console.info("l: a pass that ran out of time");
      });
      note("z-agents", [...agents.get(ours)!].join(" and "));
      note("z-agents-incumbent", [...agents.get(theirs)!].sort().join(" and "));
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      listener.release();
      await providers.close();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-not-found=ran 7 0 0 lorcanajson:refresh-failed lorcast:refresh-failed mtgjson:refresh-failed scryfall:refresh-failed tcgdex:refresh-failed ygojson:refresh-failed ygoprodeck:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 7 7 | lorcanajson LorcanaJSON request failed with HTTP 404.; lorcast Lorcast request failed with HTTP 404.; mtgjson MTGJSON request failed with HTTP 404.; scryfall Scryfall /sets failed (HTTP 404).; tcgdex TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/series.; ygojson YGOJSON request failed with HTTP 404.; ygoprodeck YGOPRODeck request failed with HTTP 404. | no mapping",
  "a-again=not due | not due | asked 0 0 | no run | no mapping",
  "a-shorter=not due",
  "b-empty=ran 7 7 7 | due 7 failed 0 kept 34 mapped 0 | asked 10 13 | lorcanajson succeeded 0; lorcast succeeded 0; mtgjson succeeded 0; scryfall succeeded 0; tcgdex succeeded 34; ygojson succeeded 0; ygoprodeck succeeded 0 | no mapping",
  "b-new=ran 4 4 4 | due 4 failed 0 kept 84 mapped 52 | asked 14 16 | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | LEA,LEA>lea exact-id-or-code/auto-accepted; 2ED,2ED>2ed_near release-date-proximity/proposed; UNL,UNL>unl_a exact-id-or-code/proposed; UNL,UNL>unl_b exact-id-or-code/proposed; BIG,BIG>cafe normalized-name/auto-accepted; 19 options>new new-canonical-scope/proposed; NEG,NEG>negative accepted-alias/auto-accepted; ODD,3,D23,D23C,É,Q1,P1>new exact-id-or-code/proposed; 😀>new normalized-name/proposed; 2,2>floodborn normalized-name/auto-accepted; 1,1>chapter exact-id-or-code/auto-accepted; 10,10>whispers exact-id-or-code/auto-accepted; Legend of Blue Eyes White Dragon>lob exact-id-or-code/auto-accepted; base>original exact-id-or-code/proposed; swsh>eighth accepted-alias/auto-accepted; SV>ninth exact-id-or-code/auto-accepted; base1>base normalized-name/auto-accepted; none>none exact-id-or-code/auto-accepted; SV1S>scarlet exact-id-or-code/auto-accepted",
  "b-second=ran 3 3 3 | due 3 failed 0 kept 23 mapped 23 | asked 3 4 | lorcast succeeded 14; scryfall succeeded 5; ygojson succeeded 4 | lea>lea exact-id-or-code/auto-accepted; prm,X,40,nul,Z,0001,0002,0003,4>new new-canonical-scope/proposed; D100,D100>disney exact-id-or-code/auto-accepted; E,É,P1,E,É,P1,Z>new exact-id-or-code/proposed; 2,2>floodborn normalized-name/auto-accepted; 1,1>chapter exact-id-or-code/auto-accepted",
  "b-unchanged=ran 7 7 7 | due 7 failed 0 kept 107 mapped 0 | asked 17 20 | lorcanajson succeeded 18; lorcast succeeded 14; mtgjson succeeded 14; scryfall succeeded 5; tcgdex succeeded 49; ygojson succeeded 4; ygoprodeck succeeded 3 | no mapping",
  "b-in-turn=ran 4 4 4 | due 4 failed 0 kept 72 mapped 0 | asked 14 15 | lorcast succeeded 14; scryfall succeeded 5; tcgdex succeeded 49; ygojson succeeded 4 | no mapping",
  "b-in-turn-order=ygojson | tcgdex | lorcast | scryfall",
  "c-changed=ran 4 4 4 | due 4 failed 0 kept 84 mapped 5 | asked 14 16 | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | 😀,😀>wild normalized-name/auto-accepted; 3,D23C>new exact-id-or-code/proposed; 2-Player Starter Deck>new normalized-name/proposed",
  "c-changed-second=ran 3 3 3 | due 3 failed 0 kept 83 mapped 63 | asked 3 4 | lorcast succeeded 14; scryfall succeeded 65; ygojson succeeded 4 | 60 options>new new-canonical-scope/proposed; Z,Z>new exact-id-or-code/proposed; 0002>new normalized-name/proposed",
  "c-newer-file=ran 2 2 2 | due 2 failed 0 kept 32 mapped 0 | asked 2 4 | lorcanajson succeeded 18; mtgjson succeeded 14 | no mapping",
  "c-renamed=ran 1 1 1 | due 1 failed 0 kept 3 mapped 1 | asked 1 1 | ygoprodeck succeeded 3 | Dated>new exact-id-or-code/proposed",
  "c-codes=ran 1 1 1 | due 1 failed 0 kept 34 mapped 34 | asked 1 1 | ygoprodeck succeeded 34 | Premium Gold>gold exact-id-or-code/proposed; Battle of Legends: Part One>battles exact-id-or-code/auto-accepted; Tin 2004,Tin 2005>tin exact-id-or-code/proposed; 30 options>new new-canonical-scope/proposed",
  "c-codes-again=ran 1 1 1 | due 1 failed 0 kept 35 mapped 1 | asked 1 1 | ygoprodeck succeeded 35 | Premium Gold Rare>gold exact-id-or-code/proposed",
  "d-refused-0=ran 7 0 0 mtgjson:refresh-failed lorcanajson:refresh-failed lorcast:refresh-failed scryfall:refresh-failed ygoprodeck:refresh-failed ygojson:refresh-failed tcgdex:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 7 7 | lorcanajson LorcanaJSON request failed with HTTP 404.; lorcast Lorcast request failed with HTTP 429.; mtgjson MTGJSON request failed with HTTP 503.; scryfall Scryfall /sets failed (HTTP 429).; tcgdex TCGdex option query failed with upstream HTTP 502.; ygojson YGOJSON request failed with HTTP 500.; ygoprodeck YGOPRODeck request failed with HTTP 400. | no mapping",
  "d-refused-1=ran 6 0 0 lorcanajson:refresh-failed lorcast:refresh-failed scryfall:refresh-failed ygoprodeck:refresh-failed ygojson:refresh-failed tcgdex:refresh-failed | due 6 failed 6 kept 0 mapped 0 | asked 6 6 | lorcanajson LorcanaJSON promo grouping '1' collides with a set code.; lorcast Lorcast set payload did not include name.; scryfall Scryfall /sets returned invalid JSON (HTTP 200).; tcgdex TCGdex request failed with 404 for https://api.tcgdex.net/v2/en/series.; ygojson YGOJSON set option is missing id.; ygoprodeck YGOPRODeck request failed: No sets today. | no mapping",
  "d-refused-2=ran 5 0 0 lorcanajson:refresh-failed lorcast:refresh-failed scryfall:refresh-failed ygoprodeck:refresh-failed tcgdex:refresh-failed | due 5 failed 5 kept 0 mapped 0 | asked 13 13 | lorcanajson LorcanaJSON promo grouping 'Q2' has the form of a set code.; lorcast Lorcast set payload did not include code.; scryfall Scryfall set option is missing code.; tcgdex TCGdex option query failed with upstream HTTP 599.; ygoprodeck YGOPRODeck set option is missing set_name. | no mapping",
  "d-hung-up=ran 7 0 0 lorcanajson:refresh-failed lorcast:refresh-failed mtgjson:refresh-failed scryfall:refresh-failed tcgdex:refresh-failed ygojson:refresh-failed ygoprodeck:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 8 8 | lorcanajson fetch failed; lorcast fetch failed; mtgjson fetch failed; scryfall Scryfall /sets failed (UND_ERR_SOCKET).; tcgdex fetch failed; ygojson fetch failed; ygoprodeck fetch failed | no mapping",
  "d-cut-short=ran 7 0 0 lorcanajson:refresh-failed lorcast:refresh-failed mtgjson:refresh-failed scryfall:refresh-failed tcgdex:refresh-failed ygojson:refresh-failed ygoprodeck:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 7 7 | lorcanajson terminated; lorcast terminated; mtgjson terminated; scryfall Scryfall /sets returned invalid JSON (HTTP 200, UND_ERR_SOCKET).; tcgdex terminated; ygojson terminated; ygoprodeck terminated | no mapping",
  "d-unreadable=ran 7 0 0 lorcanajson:refresh-failed lorcast:refresh-failed mtgjson:refresh-failed scryfall:refresh-failed tcgdex:refresh-failed ygojson:refresh-failed ygoprodeck:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 7 7 | lorcanajson LorcanaJSON did not return valid JSON.; lorcast Lorcast did not return valid JSON.; mtgjson MTGJSON did not return valid JSON.; scryfall Scryfall /sets returned invalid JSON (HTTP 200).; tcgdex TCGdex did not return valid JSON.; ygojson YGOJSON did not return valid JSON.; ygoprodeck YGOPRODeck did not return valid JSON. | no mapping",
  "d-unreadable-lorcanajson=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-unreadable-lorcast=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-unreadable-mtgjson=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-unreadable-tcgdex=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-unreadable-ygojson=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-unreadable-ygoprodeck=Unexpected token '<', \"<html>\" is not valid JSON",
  "d-nothing=ran 7 0 0 lorcanajson:refresh-failed lorcast:refresh-failed mtgjson:refresh-failed scryfall:refresh-failed tcgdex:refresh-failed ygojson:refresh-failed ygoprodeck:refresh-failed | due 7 failed 7 kept 0 mapped 0 | asked 7 7 | lorcanajson LorcanaJSON returned something other than the list that was asked for.; lorcast Lorcast returned something other than the list that was asked for.; mtgjson MTGJSON returned something other than the list that was asked for.; scryfall Scryfall returned something other than the list that was asked for.; tcgdex TCGdex returned something other than the list that was asked for.; ygojson YGOJSON returned something other than the list that was asked for.; ygoprodeck YGOPRODeck returned something other than the list that was asked for. | no mapping",
  "d-nothing-lorcanajson=Cannot read properties of null (reading 'cards')",
  "d-nothing-lorcast=Cannot read properties of null (reading 'results')",
  "d-nothing-mtgjson=Cannot read properties of null (reading 'data')",
  "d-nothing-scryfall=Cannot read properties of null (reading 'data')",
  "d-nothing-tcgdex=Cannot read properties of null (reading 'filter')",
  "d-nothing-ygojson=Cannot read properties of null (reading 'map')",
  "d-nothing-ygoprodeck=Cannot read properties of null (reading 'map')",
  'd-twice=ran 1 0 0 ygojson:refresh-failed | due 1 failed 1 kept 0 mapped 0 | asked 1 1 | ygojson Duplicate Provider Scope Observation identity \'["ygojson","ygojson:yugioh:set:reference-data","set","en","0009"]\'. | no mapping',
  "d-mended=ran 7 7 7 | due 7 failed 0 kept 167 mapped 0 | asked 17 20 | lorcanajson succeeded 18; lorcast succeeded 14; mtgjson succeeded 14; scryfall succeeded 65; tcgdex succeeded 49; ygojson succeeded 4; ygoprodeck succeeded 3 | no mapping",
  "e-adapter=ran 3 1 1 mtgjson:refresh-failed tcgdex:refresh-failed | due 3 failed 2 kept 14 mapped 0 | asked 1 2 | lorcast succeeded 14; mtgjson Provider adapter access is disabled for the configured provider scope. Not refreshed: mtgjson:mtg:single-card:reference-data, mtgjson:mtg:set:reference-data.; tcgdex Provider adapter access is disabled for the configured provider scope. Not refreshed: tcgdex:pokemon:single-card:source-observation-import. | no mapping",
  "e-emergency=ran 3 0 0 mtgjson:refresh-failed lorcast:refresh-failed tcgdex:refresh-failed | due 3 failed 3 kept 0 mapped 0 | asked 0 0 | lorcast Provider API emergency stop is active for the configured provider scope. Not refreshed: lorcast:lorcana:single-card:reference-data, lorcast:lorcana:set:reference-data.; mtgjson Provider API emergency stop is active for the configured provider scope. Not refreshed: mtgjson:mtg:single-card:reference-data, mtgjson:mtg:set:reference-data.; tcgdex Provider API emergency stop is active for the configured provider scope. Not refreshed: tcgdex:pokemon:single-card:source-observation-import. | no mapping",
  "e-closed=ran 3 0 0 mtgjson:refresh-failed lorcast:refresh-failed tcgdex:refresh-failed | due 3 failed 3 kept 0 mapped 0 | asked 0 0 | lorcast Provider option queries are disabled. Not refreshed: lorcast:lorcana:single-card:reference-data, lorcast:lorcana:set:reference-data.; mtgjson Provider option queries are disabled. Not refreshed: mtgjson:mtg:single-card:reference-data, mtgjson:mtg:set:reference-data.; tcgdex Provider option queries are disabled. Not refreshed: tcgdex:pokemon:single-card:source-observation-import. | no mapping",
  "e-closed-one=ran 3 2 2 lorcast:refresh-failed | due 3 failed 1 kept 63 mapped 0 | asked 12 13 | lorcast Provider option queries are disabled for the configured provider scope. Not refreshed: lorcast:lorcana:single-card:reference-data, lorcast:lorcana:set:reference-data.; mtgjson succeeded 14; tcgdex succeeded 49 | no mapping",
  "e-stored-many=ran 1 1 1 | due 1 failed 0 kept 65 mapped 0 | asked 0 0 | scryfall succeeded 65 | no mapping",
  "e-stored=ran 3 3 3 | due 3 failed 0 kept 77 mapped 0 | asked 0 0 | lorcast succeeded 14; mtgjson succeeded 14; tcgdex succeeded 49 | no mapping",
  "e-stored-too-long=ran 3 2 2 mtgjson:refresh-failed | due 3 failed 1 kept 63 mapped 0 | asked 1 2 | lorcast succeeded 14; mtgjson Provider option query cache is empty for cache-only mode.; tcgdex succeeded 49 | no mapping",
  "e-both-ways=ran 3 1 1 mtgjson:refresh-failed tcgdex:refresh-failed | due 3 failed 2 kept 14 mapped 0 | asked 0 0 | lorcast succeeded 14; mtgjson Provider option query cache is empty for cache-only mode.; tcgdex Provider adapter access is disabled for the configured provider scope. Not refreshed: tcgdex:pokemon:single-card:source-observation-import. | no mapping",
  "e-unknown=setting refused | asked 0 | no run | no mapping | due mtgjson",
  "e-unknown-incumbent=setting refused | asked 0 | no run | due mtgjson",
  "e-units=ran 3 1 1 mtgjson:refresh-failed lorcast:refresh-failed | due 3 failed 2 kept 63 mapped 0 | asked 13 13 | lorcast Provider option queries are disabled for the configured ingestion-unit scope. Not refreshed: lorcast:lorcana:set:reference-data.; mtgjson Provider option queries are disabled for the configured ingestion-unit scope. Not refreshed: mtgjson:mtg:single-card:reference-data.; tcgdex succeeded 49 | no mapping",
  "e-open=ran 3 3 3 | due 3 failed 0 kept 77 mapped 0 | asked 13 15 | lorcast succeeded 14; mtgjson succeeded 14; tcgdex succeeded 49 | no mapping",
  "f-held=ran 6 6 5 | due 6 failed 0 kept 88 mapped 0 | asked 15 17 | lorcanajson succeeded 18; lorcast succeeded 14; scryfall skipped-no-targets 0; tcgdex succeeded 49; ygojson succeeded 4; ygoprodeck succeeded 3 | no mapping",
  "f-let-go=ran 2 2 2 | due 2 failed 0 kept 79 mapped 0 | asked 2 3 | mtgjson succeeded 14; scryfall succeeded 65 | no mapping",
  "g-met=ran 1 1 1 | due 1 failed 0 kept 14 mapped 0 | asked 1 2 | mtgjson succeeded 14 | no mapping",
  "g-other-worker=contended",
  "g-lease-lost=lease lost | asked 1 | no run | no mapping | due ygojson,ygoprodeck",
  "g-lease-back=ran 2 2 2 | due 2 failed 0 kept 7 mapped 1 | asked 2 2 | ygojson succeeded 4; ygoprodeck succeeded 3 | Redated>new exact-id-or-code/proposed",
  "g-killed=asked 1 | due ygojson",
  "g-after-killed=ran 1 1 1 | asked 1 | ygojson succeeded 4 | no mapping | due none",
  "g-both-again=ran 2 2 2 | due 2 failed 0 kept 7 mapped 0 | asked 2 2 | ygojson succeeded 4; ygoprodeck succeeded 3 | no mapping",
  "g-operator=ran 1 1 1 | due 1 failed 0 kept 3 mapped 0 | asked 2 2 | ygoprodeck succeeded 3 | no mapping",
  "g-operator-recorded=manual | manual",
  "g-paused-meanwhile=ran 1 1 1 | asked 1 | ygoprodeck succeeded 3 | no mapping | due none",
  "g-paused=ran 0 0 0 | asked 0 | no run | no mapping | due none",
  "g-after-pause=ran 2 2 2 | due 2 failed 0 kept 7 mapped 0 | asked 2 2 | ygojson succeeded 4; ygoprodeck succeeded 3 | no mapping",
  "h-unarmed=ran 1 1 1 | due 1 failed 0 kept 14 mapped 0 | asked 1 2 | mtgjson succeeded 14 | no mapping",
  "h-not-staging=setting refused | asked 0 | no run | no mapping | due mtgjson,lorcast",
  "h-not-staging-incumbent=setting refused | asked 0 | no run | due mtgjson,lorcast",
  "h-armed=ran 1 0 0 provider-send-window:in-force | asked 0 | no run | no mapping | due mtgjson,lorcast",
  "h-armed-spent=spent 0",
  "h-armed-none-due=ran 0 0 0 | asked 0 | no run | no mapping | due none",
  "h-ended=ran 1 0 0 provider-send-window:in-force | asked 0 | no run | no mapping | due mtgjson,lorcast",
  "h-armed-meanwhile=ran 1 1 1 | asked 1 | mtgjson succeeded 14 | no mapping | due lorcast",
  "h-over=ran 2 2 2 | due 2 failed 0 kept 28 mapped 0 | asked 2 4 | lorcast succeeded 14; mtgjson succeeded 14 | no mapping",
  "i-no-schedule=database refused | threw | 0",
  "i-profile=ran 2 1 1 ygojson:refresh-failed | due 2 failed 1 kept 3 mapped 0 | asked 1 1 | ygojson An active provider profile could not be read: Catalog provider profile ygojson/yugioh-set-reference-data is malformed.; ygoprodeck succeeded 3 | no mapping",
  "i-profile-ygojson=An active provider profile could not be read: version.profile.optionQueries is not iterable",
  "i-no-proposals=ran 1 0 0 ygojson:record-refused | due 1 failed 1 kept 0 mapped 0 | asked 1 1 | ygojson Catalog's database refused what the provider listed. | no mapping",
  'i-no-proposals-ygojson=new row for relation "catalog_scope_record_proposals" violates check constraint "refused"',
  "i-proposals=ran 1 1 1 | due 1 failed 0 kept 5 mapped 1 | asked 1 1 | ygojson succeeded 5 | 0005>new new-canonical-scope/proposed",
  "i-conflicts-2=ran 1 1 1 | due 1 failed 0 kept 5 mapped 0 | asked 1 1 | ygojson succeeded 5 | no mapping",
  "i-conflicts-2-tries=3 | 7",
  "i-conflicts-3=ran 1 0 0 ygojson:record-unavailable | due 1 failed 1 kept 0 mapped 0 | asked 1 1 | ygojson Catalog's database was not available while what the provider listed was stored. | no mapping",
  "i-conflicts-3-ygojson=met another",
  "i-conflicts-3-tries=3 | 3",
  "i-anew=ran 4 4 4 | due 4 failed 0 kept 84 mapped 52 | asked 14 16 | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | LEA,LEA>lea exact-id-or-code/auto-accepted; 2ED,2ED>2ed_near release-date-proximity/proposed; UNL,UNL>unl_a exact-id-or-code/proposed; UNL,UNL>unl_b exact-id-or-code/proposed; BIG,BIG>cafe normalized-name/auto-accepted; 19 options>new new-canonical-scope/proposed; NEG,NEG>negative accepted-alias/auto-accepted; ODD,3,D23,D23C,É,Q1,P1>new exact-id-or-code/proposed; 😀>new normalized-name/proposed; 2,2>floodborn normalized-name/auto-accepted; 1,1>chapter exact-id-or-code/auto-accepted; 10,10>whispers exact-id-or-code/auto-accepted; Legend of Blue Eyes White Dragon>lob exact-id-or-code/auto-accepted; base>original exact-id-or-code/proposed; swsh>eighth accepted-alias/auto-accepted; SV>ninth exact-id-or-code/auto-accepted; base1>base normalized-name/auto-accepted; none>none exact-id-or-code/auto-accepted; SV1S>scarlet exact-id-or-code/auto-accepted",
  "i-anew-second=ran 3 3 3 | due 3 failed 0 kept 83 mapped 83 | asked 3 4 | lorcast succeeded 14; scryfall succeeded 65; ygojson succeeded 4 | 69 options>new new-canonical-scope/proposed; lea>lea exact-id-or-code/auto-accepted; D100,D100>disney exact-id-or-code/auto-accepted; E,É,P1,E,É,P1,Z>new exact-id-or-code/proposed; 2,2>floodborn normalized-name/auto-accepted; 1,1>chapter exact-id-or-code/auto-accepted",
  'j-woke=ran 1 1 1 | due 1 failed 0 kept 14 mapped 3 | 3 wakes | {"kind":"event-store.commit","payload":{"eventCount":1,"eventTypes":["catalog.provider-scope-mapping.proposed"],"sourceContextName":"catalog","streamCategory":"catalog.provider-scope-mapping"},"payloadVersion":1,"schemaVersion":1,"source":"event-core-postgres"}',
  "k-native=ran 4 4 4 | not due | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | ODD,ODD>new exact-id-or-code/proposed",
  "k-incumbent=due 4 failed 0 kept 84 mapped 2 | not due | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | ODD,ODD>new exact-id-or-code/proposed",
  "k-native-again=ran 4 4 4 | not due | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | ODD,ODD>new exact-id-or-code/proposed",
  "k-in-turn=ran 1 1 1 | due 1 failed 0 kept 18 mapped 0 | ran 1 1 1 | due 1 failed 0 kept 49 mapped 0 | lorcanajson succeeded 18; mtgjson succeeded 14; tcgdex succeeded 49; ygoprodeck succeeded 3 | ODD,ODD>new exact-id-or-code/proposed | due none",
  "l-out-of-time=ran 1 0 0 scryfall:out-of-time | asked 1 | scryfall The refresh ran out of time before everything the provider listed was stored. It goes on at the next pass. | 375 options>new new-canonical-scope/proposed | due lorcast,scryfall",
  "l-the-rest=ran 2 2 2 | asked 2 | lorcast succeeded 14; scryfall succeeded 400 | 25 options>new new-canonical-scope/proposed | due none",
  "l-incumbent=due 2 failed 0 kept 414 mapped 400 | asked 3 | lorcast succeeded 14; scryfall succeeded 400 | due none",
  "l-longest=ran 1 1 1 | asked 1 | scryfall succeeded 1250 | 1250 options>new new-canonical-scope/proposed | due none",
  "l-longest-incumbent=due 1 failed 0 kept 1250 mapped 1250 | asked 1 | scryfall succeeded 1250 | due none",
  "z-agents=ChaseSetsCatalogValidation/1.0 (engineering-validation; https://github.com/chase-sets/chase-sets) | application/json;q=0.9,*/*;q=0.8",
  "z-agents-incumbent=ChaseSetsCatalogValidation/1.0 (engineering-validation; https://github.com/chase-sets/chase-sets) | application/json;q=0.9,*/*;q=0.8 and node | */*",
];
