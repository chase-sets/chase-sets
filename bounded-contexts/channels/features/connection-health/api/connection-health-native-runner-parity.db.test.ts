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

const name = "channels_connection_health_runner_parity";
const job = "channels.connector-liveness-sweep";
const channel = "platform_event_store_commits";
const minute = 60_000;
const intervalMs = 60 * minute;
const roles = ["connection_health_target_writer", "connection_health_lease_writer"] as const;
const schemas = [
  "connection_health_native",
  "connection_health_control",
  "connection_health_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNELS_CONNECTION_HEALTH_RUNNER_URL,
    marker = process.env.CHANNELS_CONNECTION_HEALTH_RUNNER_MARKER,
    binary = process.env.CHANNELS_CONNECTION_HEALTH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_CONNECTION_HEALTH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_connection_health_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_connection_health_runner_parity$/u.test(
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
    throw new Error("invalid channels connection health runner fixture");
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
          [name, "channels-connection-health-runner-parity:" + marker, roles, major],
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
  // A row lock and the policy table's lock need UPDATE; neither row is written.
  await native.query(`GRANT SELECT,UPDATE ON channel_connections,channel_connector_liveness_authority,platform_policy_documents TO connection_health_target_writer;
        GRANT SELECT ON platform_policy_document_history,event_projection_group_generations TO connection_health_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_connection_health,channel_connection_attention TO connection_health_target_writer;
        GRANT SELECT,INSERT ON channel_health_observations,event_store_events TO connection_health_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO connection_health_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO connection_health_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO connection_health_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO connection_health_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = channels.workerJobFactories.createChannelsConnectorLivenessSweepRunners({
    services: {
      channels: channels.createServices(createProjectionAwarePool(target), {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      }),
    },
    config: { channelsConnectorLivenessSweepIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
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
// Every column of the target's events but their ids and when they were recorded.
// A changed policy is judged at the time of the pass, so a time that close reads as "now".
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN recorded_at-(payload->>'observedAt')::timestamptz < interval '45 seconds'
          THEN jsonb_set(payload,'{observedAt}','"now"') ELSE payload END AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        recorded_at-occurred_at BETWEEN interval '0' AND interval '45 seconds' AS at_once,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events WHERE event_id NOT LIKE 'evt\\_seed%' ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const kept = async (db: PgQueryable) => ({
  health: await all(db, "SELECT * FROM channel_connection_health ORDER BY connection_id"),
  observations: await all(
    db,
    "SELECT * FROM channel_health_observations ORDER BY source_kind,source_work_id,source_attempt,result_ordinal",
  ),
  attention: await all(
    db,
    "SELECT * FROM channel_connection_attention ORDER BY connection_id,reason_code,reason_generation",
  ),
  authorities: await all(db, "SELECT * FROM channel_connector_liveness_authority ORDER BY connection_id"),
  connections: await all(db, "SELECT * FROM channel_connections ORDER BY connection_id"),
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
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-connection-health-runner-"));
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
        if (!(await done)) throw new Error("channels connection health runner exited without receipt");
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
  "opens and closes connector liveness natively with the incumbent's health, observations, attention, facts, stream heads, refusals, limits, wakes and handback",
  async () => {
    if (!config) throw new Error("missing channels connection health fixture");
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

      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const anchor = Date.now();
      const ago = (seconds: number) => new Date(anchor - seconds * 1000).toISOString();
      const served = "c".repeat(64);
      const digest = (letter: string) => letter.repeat(64);
      const seeded = "2026-12-01T08:00:00.000Z";
      let facts = 0;
      /** Adds a fact to a connection's own stream, as its lifecycle does. */
      const say = async (id: string, kind: string, data: Record<string, unknown> = {}) => {
        const event = "evt_seed_" + String(++facts).padStart(5, "0");
        await onBoth(
          `WITH head AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,1,$5)
              ON CONFLICT (stream_id) DO UPDATE SET current_version=event_store_streams.current_version+1 RETURNING current_version)
            INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
            SELECT $2,$1,current_version,'tnt_'||$6,'channels',regexp_replace($1,'-[^-]*$',''),$3,$4::text::jsonb,$5,$5,'usr_seller',$6 FROM head`,
          [
            "channels.connection-" + id,
            event,
            "channels.connection." + kind,
            JSON.stringify({ connectionId: id, ...data }),
            seeded,
            "acc_" + id,
          ],
        );
      };
      type Authority = {
        pairing?: string | null;
        revision?: number;
        /** Seconds since the last poll, or null for a pairing that never polled. */
        seen?: number | null;
        window?: number;
      };
      /** What the connector's pairing and polls have left behind. */
      const authority = async (id: string, given: Authority) => {
        const { pairing = "pair_" + id, revision = 1, seen = 5400, window = 3600 } = given;
        const at = pairing === null || seen === null ? null : ago(seen);
        await onBoth(
          `INSERT INTO channel_connector_liveness_authority (connection_id,authority_generation,live_pairing_id,heartbeat_revision,
              last_seen_at,served_poll_window_seconds,served_policy_identity,heartbeat_due_at)
            VALUES ($1,1,$2,$3,$4,$5,$6,$4::timestamptz+make_interval(secs => $5::integer))
            ON CONFLICT (connection_id) DO UPDATE SET live_pairing_id=excluded.live_pairing_id,heartbeat_revision=excluded.heartbeat_revision,
              last_seen_at=excluded.last_seen_at,served_poll_window_seconds=excluded.served_poll_window_seconds,
              served_policy_identity=excluded.served_policy_identity,heartbeat_due_at=excluded.heartbeat_due_at`,
          [id, pairing, revision, at, at && window, at && served],
        );
      };
      type Given = Authority & { status?: string; stream?: string[] | null; paired?: false };
      const connect = async (id: string, given: Given = {}) => {
        const { status = "active", stream = ["activated"], paired = true, ...rest } = given;
        await onBoth(
          `INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
            VALUES ($1,'acc_'||$1,'tcgplayer','production',$2,$3::text,$3::text::timestamptz,$3::text::timestamptz,1)`,
          [id, status, seeded],
        );
        if (stream) {
          await say(id, "connected", {
            accountId: "acc_" + id,
            providerKey: "tcgplayer",
            environment: "production",
            createdAt: seeded,
          });
          for (const kind of stream)
            await say(
              id,
              kind,
              kind === "activated"
                ? { credentialReference: null, bindings: [{ storageLocationId: "loc_1", revision: 1 }] }
                : {},
            );
        }
        if (paired) await authority(id, rest);
      };
      const reason = (reasonCode: string, given: Record<string, unknown> = {}) => ({
        reasonCode,
        generation: 1,
        fingerprint: digest("a"),
        state: "closed",
        consecutiveFailures: 0,
        trailingFailures: 0,
        opening: { sourceWorkId: digest("b"), sourceAttempt: 1, occurredAt: seeded },
        lastOccurredAt: seeded,
        ...given,
      });
      const sick = async (id: string, state: string, reasons: ReturnType<typeof reason>[], observedAt = seeded) =>
        onBoth("INSERT INTO channel_connection_health VALUES ($1,'acc_'||$1,$2,4,$3,$4::text::jsonb,$5)", [
          id,
          digest("0"),
          state,
          JSON.stringify(reasons),
          observedAt,
        ]);
      /** Failures another source of health recorded, one a minute up to this many seconds ago. */
      const failed = (id: string, code: string, generation: number, count: number, seconds: number) =>
        onBoth(
          `INSERT INTO channel_health_observations SELECT $2,$7,n,1,$1,$2,$4,$3,'failure',$6::timestamptz-n*interval '1 minute','{}' FROM generate_series(1,$5::int) AS n`,
          [id, code, digest("d"), generation, count, ago(seconds), String(++facts).padStart(64, "0")],
        );

      const ts = async (db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "job:" + job, "connector-liveness-incumbent", () => incumbent(db, c).runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, recent: true, at_once: true });
        expect(await kept(native)).toEqual(await kept(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // The facts appended since the last look: of which connection, and what they say.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen);
        seen = rows.length;
        const said = fresh.map((event) => {
          const data = event.payload as Record<string, unknown> & { connection: { connectionId: string } };
          const what = data.diagnosticCode ?? (data.resolutionReason === null ? "attention" : "resolved");
          const late = data.observedAt === "now" ? " now" : "";
          return `${data.connection.connectionId} ${String(data.reasonCode)} ${String(data.generation)} ${String(what)}${late}`;
        });
        return said.length > 60 ? `${said[0]} to ${said.at(-1)}, ${said.length} facts` : said.join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native sweep and the incumbent's over the same rows.
        const both = async (tag: string) => {
          note(tag, [await probe(), await ts(), await news()].join(" | "));
          await parity();
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };

        const policy = (id: string, value: unknown, given: { from?: string; until?: string | null; event: string }) =>
          onBoth(
            `WITH document AS (INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at,stream_version)
                VALUES ($1,'channels.connection-health','channels','v1','active',$2::text::jsonb,$3,$4,$3,$6::timestamptz+$7*interval '1 second',$7)
                ON CONFLICT (document_id) DO UPDATE SET value=excluded.value,effective_until=excluded.effective_until,updated_at=excluded.updated_at
                RETURNING document_id,policy_key,status,value,effective_from,effective_until,updated_at)
              INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
              SELECT $5,document_id,policy_key,'platform-policy.document.revised','usr_operator',status,value,effective_from,effective_until,updated_at FROM document`,
            [
              id,
              JSON.stringify(value),
              given.from ?? "2026-12-02T00:00:00.123456Z",
              given.until ?? null,
              given.event,
              "2026-12-02T00:00:00.654321Z",
              ++facts,
            ],
          );

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-again");
        note("a-shorter", await probe({ interval: minute }));
        await parity();
        // With nothing due, only the incumbent looks at a policy its codec refuses.
        await policy("pol_refused", { windowSeconds: 0 }, { event: "evt_policy_0" });
        await comeDue();
        note("a-refused", [await probe(), await ts(), await news()].join(" | "));
        for (const table of ["platform_policy_document_history", "platform_policy_documents"])
          await onBoth(`DELETE FROM ${table} WHERE document_id='pol_refused'`);
        await again("a-restored");
        console.info("a: schedule");

        // Until the connection projection has settled, no row of it is trusted.
        await connect("b_late");
        await again("b-unsettled");
        const generation = (state: string, rebuilding: number | null) =>
          onBoth(
            `INSERT INTO event_projection_group_generations (target_context_name,projection_name,active_generation,rebuilding_generation,state,updated_at)
              VALUES ('channels','channel-connection-projection',1,$2,$1,now())
              ON CONFLICT (target_context_name,projection_name) DO UPDATE SET state=excluded.state,rebuilding_generation=excluded.rebuilding_generation`,
            [state, rebuilding],
          );
        await generation("rebuilding", 2);
        await again("b-rebuilding");
        await generation("active", null);

        // A connector that missed a whole window opens the reason, dated at the
        // last window it missed.
        await connect("b_later", { seen: 5 * 3600 + 1800 });
        await connect("b-dashed", { seen: 2700, window: 1800, revision: 7 });
        // This failure is recent enough to count towards the budget.
        await connect("b_recent", { seen: 3660 });
        await connect("b_in_time", { seen: 1800 });
        await connect("b_never_polled", { seen: null, revision: 0 });
        await connect("b_unpaired", { pairing: null });
        await connect("b_unknown", { paired: false });
        await connect("b_pending", { status: "pending-setup", stream: [] });
        await connect("b_disconnected", { status: "disconnected", stream: ["activated", "disconnected"] });
        // The stream decides, not the row that may be behind it.
        await connect("b_paused_since", { stream: ["activated", "paused"] });
        await connect("b_resumed_since", { stream: ["activated", "paused", "resumed"] });
        await connect("b_no_stream", { stream: null });
        // Health another source keeps: judged again, as its policy is unknown here.
        const codes = ["credential", "drift", "polling", "provider-availability", "provider-rate", "sale-follow-up"];
        const well = [...codes, "seller-setup", "subscription"].map((code) => reason(code));
        await connect("b_well");
        await sick("b_well", "healthy", well);
        await connect("b_unwell");
        const polling = { generation: 3, state: "degraded", consecutiveFailures: 2, trailingFailures: 9 };
        const drift = { state: "failing", consecutiveFailures: 1, trailingFailures: 1 };
        await sick("b_unwell", "failing", [reason("drift", drift), reason("polling", polling)], ago(60));
        await failed("b_unwell", "polling", 3, 5, 60);
        await failed("b_unwell", "polling", 2, 4, 60);
        await connect("b_less_unwell");
        await sick("b_less_unwell", "degraded", [reason("polling", polling)]);
        await failed("b_less_unwell", "polling", 3, 4, 60);
        await again("b-late");
        await again("b-same");
        console.info("b: late connectors");

        // A later poll, another pairing or none closes it. Without its authority
        // nothing is known.
        await authority("b_late", { revision: 2, seen: 600 });
        await authority("b_later", { pairing: "pair_other", revision: 1, seen: 5400 });
        await authority("b-dashed", { pairing: null, revision: 8 });
        await onBoth("DELETE FROM channel_connector_liveness_authority WHERE connection_id='b_recent'");
        await authority("b_unwell", { revision: 2, seen: 7200 + 1800 });
        await authority("b_well", { revision: 2, seen: null });
        // Closed for a connection in setup, not for one that its seller paused.
        await onBoth("UPDATE channel_connections SET status='pending-setup' WHERE connection_id='b_well'");
        await onBoth("UPDATE channel_connections SET status='paused' WHERE connection_id='b_resumed_since'");
        await authority("b_resumed_since", { revision: 2, seen: 600 });
        await say("b_less_unwell", "paused");
        await authority("b_less_unwell", { revision: 2, seen: 600 });
        await again("c-back");
        // Two of them were late again already: each opens its next series.
        await again("c-late-again");
        await again("c-same");
        // The window b-dashed missed is older than the last failure on its reason.
        await authority("b_late", { revision: 3, seen: 5400 });
        await authority("b-dashed", { pairing: "pair_b-dashed", revision: 9, seen: 5400 });
        await again("c-reopened");
        console.info("c: closing and reopening");

        // A policy document is judged by its revision, not its values alone.
        const strict = { windowSeconds: 2_592_000, consecutiveFailureThreshold: 1, failureBudgetCount: 1 };
        await policy("pol_strict", strict, { event: "evt_policy_1" });
        await policy("pol_ended", strict, { from: "2026-12-03T00:00:00Z", until: ago(60), event: "evt_policy_2" });
        await policy("pol_later", strict, { from: ago(-86_400), event: "evt_policy_3" });
        // Only b-dashed is judged again: its poll is refused, yet its health takes the new policy.
        await again("d-unused");
        // One poll away from its next failure, under the stricter dials.
        await connect("d_degraded");
        const once = { state: "degraded", consecutiveFailures: 1, trailingFailures: 1 };
        await sick("d_degraded", "degraded", [reason("polling", once), reason("subscription", once)]);
        await failed("d_degraded", "polling", 1, 2, 3600);
        await connect("d_new");
        await authority("b_late", { revision: 4, seen: 600 });
        await again("d-strict");
        await policy("pol_strict", strict, { until: ago(-86_400), event: "evt_policy_4" });
        await authority("d_new", { revision: 2, seen: 600 });
        await again("d-revised");
        console.info("d: policy");

        // A policy its codec refuses, or a document without its history, ends a
        // pass that has a connection due.
        await policy("pol_strict", { ...strict, more: 1 }, { event: "evt_policy_5" });
        await connect("e_late");
        await comeDue();
        note("e-refused", [await probe(), await ts(), await news()].join(" | "));
        await policy("pol_strict", strict, { event: "evt_policy_6" });
        const history = "UPDATE platform_policy_document_history SET document_id=replace(document_id,$1,$2)";
        await onBoth(history, ["pol_strict", "pol_gone"]);
        await comeDue();
        note("e-no-history", [await probe(), await ts(), await news()].join(" | "));
        await onBoth(history, ["pol_gone", "pol_strict"]);
        await again("e-late");
        console.info("e: refused policies");

        // Health that its codec refuses ends the pass at that connection.
        await connect("f_broken", { seen: 7000 });
        await sick("f_broken", "degraded", [reason("polling", { generation: 0 })]);
        await connect("f_late", { seen: 6000 });
        await comeDue();
        note("f-broken", [await probe(), await ts(), await news()].join(" | "));
        await onBoth(
          "UPDATE channel_connection_health SET reasons='[]',state='unknown' WHERE connection_id='f_broken'",
        );
        await again("f-mended");
        console.info("f: refused health");

        // A connector that polls while the sweep waits for its connection is not late.
        await connect("g_polling");
        const raced = async (db: PgTransactionalPool, run: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              "SELECT stream_id FROM event_store_streams WHERE stream_id='channels.connection-g_polling' FOR UPDATE",
            );
            const pass = run();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the sweep never waited for the connection");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query(
              `UPDATE channel_connector_liveness_authority SET heartbeat_revision=2,last_seen_at=$1,
                heartbeat_due_at=$1::timestamptz+served_poll_window_seconds*interval '1 second' WHERE connection_id='g_polling'`,
              [ago(600)],
            );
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
        const polled = await raced(native, () => probe());
        note("g-raced", [polled, await raced(inc, () => ts()), await news()].join(" | "));
        await parity();
        console.info("g: a poll meanwhile");

        // A pass takes a hundred of each kind, in the incumbent's order.
        const many = Array.from({ length: 103 }, (_, i) => "h_" + String(i).padStart(3, "0"));
        for (const [i, id] of many.entries()) await connect(id, { seen: 7000 - i });
        await again("h-hundred");
        await again("h-rest");
        for (const [i, id] of many.entries()) await authority(id, { revision: 2, seen: 600 + i });
        await again("h-hundred-back");
        await again("h-rest-back");
        console.info("h: limits");

        // The incumbent notifies nobody, since the wake registry has not enabled
        // Channels; a host given it as a wake context names each commit.
        await connect("i_late");
        await comeDue();
        await drainWakes();
        note("i-woke", await probe({ wakes: true }));
        const positions = await all(
          native,
          "SELECT global_position::text AS n FROM event_store_events ORDER BY global_position DESC LIMIT 2",
        );
        const wake = (n: unknown, stream: string, type: string) => ({
          schemaVersion: 1,
          payloadVersion: 1,
          source: "event-core-postgres",
          kind: "event-store.commit",
          correlationId: expect.any(String),
          emitted: "string",
          payload: {
            sourceContextName: "channels",
            streamCategory: stream,
            eventTypes: [type],
            eventCount: 1,
            firstGlobalPosition: n,
            lastGlobalPosition: n,
          },
        });
        expect(await drainWakes()).toEqual([
          wake(positions[1]?.n, "channels.connection-attention", "channels.connection.attention-opened"),
          wake(positions[0]?.n, "channels.connection-health", "channels.connection.health-changed"),
        ]);
        await ts();
        expect(await drainWakes()).toEqual([]);
        await news();
        await parity();
        console.info("i: commit wakes");

        // Both workers know the job during a handover, and one runs each
        // interval. Each closes what the other opened.
        await connect("j_late");
        await connect("j_later", { seen: 5000 });
        await comeDue();
        note("j-native", await probe());
        note("j-incumbent-waits", await ts(native, control));
        await ts();
        await parity();
        await authority("j_late", { revision: 2, seen: 600 });
        await comeDue();
        note("j-incumbent", await ts(native, control));
        note("j-native-waits", await probe());
        await ts();
        await parity();
        await authority("j_late", { revision: 3, seen: 5400 });
        await comeDue();
        note("j-incumbent-reopens", await ts(native, control));
        await ts();
        await authority("j_late", { revision: 4, seen: 600 });
        await again("j-handback");
        console.info("j: handover and handback");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native sweep listed, looked at and recorded; what the incumbent accepted; the facts the native one appended.
const RECEIPTS = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-again=not due | processed 0 | ",
  "a-shorter=not due",
  "a-refused=ran 0 0 0 | failed | ",
  "a-restored=ran 0 0 0 | processed 0 | ",
  "b-unsettled=ran 1 1 0 | processed 0 | ",
  "b-rebuilding=ran 1 1 0 | processed 0 | ",
  "b-late=ran 10 10 8 | processed 8 | b_later connector-liveness 1 attention; b_later connector-liveness 1 reason-failing; b_late connector-liveness 1 attention; b_late connector-liveness 1 reason-failing; b_less_unwell connector-liveness 1 attention; b_less_unwell connector-liveness 1 reason-failing; b_resumed_since connector-liveness 1 attention; b_resumed_since connector-liveness 1 reason-failing; b_unwell polling 3 attention; b_unwell polling 3 reason-failing now; b_unwell connector-liveness 1 attention; b_unwell connector-liveness 1 reason-failing; b_well connector-liveness 1 attention; b_well connector-liveness 1 reason-failing; b-dashed connector-liveness 1 attention; b-dashed connector-liveness 1 reason-failing; b_recent connector-liveness 1 attention; b_recent connector-liveness 1 reason-failing",
  "b-same=ran 2 2 0 | processed 0 | ",
  "c-back=ran 9 9 5 | processed 5 | b-dashed connector-liveness 1 resolved; b-dashed connector-liveness 1 reason-closed; b_late connector-liveness 1 resolved; b_late connector-liveness 1 reason-closed; b_later connector-liveness 1 resolved; b_later connector-liveness 1 reason-closed; b_unwell connector-liveness 1 resolved; b_unwell connector-liveness 1 reason-closed; b_well connector-liveness 1 resolved; b_well connector-liveness 1 reason-closed",
  "c-late-again=ran 6 6 2 | processed 2 | b_unwell connector-liveness 2 attention; b_unwell connector-liveness 2 reason-failing; b_later connector-liveness 2 attention; b_later connector-liveness 2 reason-failing",
  "c-same=ran 4 4 0 | processed 0 | ",
  "c-reopened=ran 6 6 1 | processed 1 | b_late connector-liveness 2 attention; b_late connector-liveness 2 reason-failing",
  "d-unused=ran 5 5 0 | processed 0 | ",
  "d-strict=ran 8 8 3 | processed 3 | d_degraded polling 1 attention; d_degraded polling 1 reason-failing now; d_degraded subscription 1 attention; d_degraded subscription 1 reason-failing now; d_degraded connector-liveness 1 attention; d_degraded connector-liveness 1 reason-failing; d_new connector-liveness 1 attention; d_new connector-liveness 1 reason-failing; b_late connector-liveness 2 resolved; b_late connector-liveness 2 reason-closed",
  "d-revised=ran 6 6 1 | processed 1 | d_new connector-liveness 1 resolved; d_new connector-liveness 1 reason-closed",
  "e-refused=item refused | failed | ",
  "e-no-history=item refused | failed | ",
  "e-late=ran 6 6 1 | processed 1 | e_late connector-liveness 1 attention; e_late connector-liveness 1 reason-failing",
  "f-broken=item refused | failed | ",
  "f-mended=ran 7 7 2 | processed 2 | f_broken connector-liveness 1 attention; f_broken connector-liveness 1 reason-failing; f_late connector-liveness 1 attention; f_late connector-liveness 1 reason-failing",
  "g-raced=ran 6 6 0 | processed 0 | ",
  "h-hundred=ran 102 102 100 | processed 100 | h_000 connector-liveness 1 attention to h_099 connector-liveness 1 reason-failing, 200 facts",
  "h-rest=ran 8 8 3 | processed 3 | h_100 connector-liveness 1 attention; h_100 connector-liveness 1 reason-failing; h_101 connector-liveness 1 attention; h_101 connector-liveness 1 reason-failing; h_102 connector-liveness 1 attention; h_102 connector-liveness 1 reason-failing",
  "h-hundred-back=ran 103 103 98 | processed 98 | h_000 connector-liveness 1 resolved to h_097 connector-liveness 1 reason-closed, 196 facts",
  "h-rest-back=ran 10 10 5 | processed 5 | h_098 connector-liveness 1 resolved; h_098 connector-liveness 1 reason-closed; h_099 connector-liveness 1 resolved; h_099 connector-liveness 1 reason-closed; h_100 connector-liveness 1 resolved; h_100 connector-liveness 1 reason-closed; h_101 connector-liveness 1 resolved; h_101 connector-liveness 1 reason-closed; h_102 connector-liveness 1 resolved; h_102 connector-liveness 1 reason-closed",
  "i-woke=ran 6 6 1",
  "j-native=ran 7 7 2",
  "j-incumbent-waits=processed 0",
  "j-incumbent=processed 1",
  "j-native-waits=not due",
  "j-incumbent-reopens=processed 1",
  "j-handback=ran 6 6 1 | processed 1 | j_late connector-liveness 1 attention; j_late connector-liveness 1 reason-failing; j_later connector-liveness 1 attention; j_later connector-liveness 1 reason-failing; j_late connector-liveness 1 resolved; j_late connector-liveness 1 reason-closed; j_late connector-liveness 2 attention; j_late connector-liveness 2 reason-failing; j_late connector-liveness 2 resolved; j_late connector-liveness 2 reason-closed",
];
