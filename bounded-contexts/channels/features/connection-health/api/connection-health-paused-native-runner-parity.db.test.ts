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
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";

const name = "channels_connection_health_paused_parity";
const roles = ["connection_health_target_writer", "connection_health_lease_writer"] as const;
const schemas = ["connection_health_native", "connection_health_control", "connection_health_incumbent"] as const;

function configuration() {
  const url = process.env.CHANNELS_CONNECTION_HEALTH_PAUSED_URL,
    marker = process.env.CHANNELS_CONNECTION_HEALTH_PAUSED_MARKER,
    binary = process.env.CHANNELS_CONNECTION_HEALTH_PAUSED_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_CONNECTION_HEALTH_PAUSED_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_connection_health_paused_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_connection_health_paused_parity$/u.test(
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
    throw new Error("invalid channels connection health paused fixture");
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
          [name, "channels-connection-health-paused-parity:" + marker, roles, major],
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
  const [native, control, inc] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, inc]) await bootstrapContextDatabase(channels, target);
  await control.query(platformControlPlaneSchemaSql);
  // What the question needs and nothing more: the policy table's lock needs UPDATE; no policy row is written.
  await native.query(`GRANT SELECT,UPDATE ON platform_policy_documents TO connection_health_target_writer;
        GRANT SELECT ON platform_policy_document_history,channel_health_observations TO connection_health_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_connection_health,channel_connection_attention TO connection_health_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO connection_health_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO connection_health_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO connection_health_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO connection_health_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO connection_health_lease_writer`);
  return { native, inc, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and when they were recorded.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN recorded_at-(payload->>'observedAt')::timestamptz < interval '45 seconds'
          THEN jsonb_set(payload,'{observedAt}','"now"') ELSE payload END AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted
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
  attention: await all(
    db,
    `SELECT connection_id,account_id,reason_code,reason_generation,fingerprint,resolution_reason,
        opened_at > now()-interval '10 minutes' AS opened_now,resolved_at IS NULL AS open
      FROM channel_connection_attention ORDER BY connection_id,reason_code,reason_generation`,
  ),
});
// The row count of every table: a question that wrote anywhere else would show.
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

type Ask = { account: string; connection: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: Ask) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-connection-health-paused-"));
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
      const probe = async (input: Ask) => {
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
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("channels connection health paused probe exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid probe receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ account: "acc_none", connection: "none" })).toBe("pass refused");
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
  "tells natively, as readConnectionHealth does, whether a connection's health pauses its outbound work, with the incumbent's writes and refusals",
  async () => {
    if (!config) throw new Error("missing channels connection health paused fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const health = channels.createServices(createProjectionAwarePool(inc), {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      }).connectionHealth;
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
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
      /** A connection whose stream holds these facts after its connection, or none at all. */
      const connect = async (id: string, stream: string[] | null = ["activated"]) => {
        if (!stream) return;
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
      const sick = async (id: string, revision: string, state: string, reasons: ReturnType<typeof reason>[]) =>
        onBoth("INSERT INTO channel_connection_health VALUES ($1,'acc_'||$1,$2,4,$3,$4::text::jsonb,$5)", [
          id,
          revision,
          state,
          JSON.stringify(reasons),
          seeded,
        ]);
      const ts = async ({ account, connection }: Ask) => {
        try {
          return (await health.readConnectionHealth({ accountId: account, connectionId: connection })).systemPaused
            ? "paused"
            : "clear";
        } catch {
          return "refused";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true });
        expect(await kept(native)).toEqual(await kept(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The facts appended since the last look: of which connection, and what they say.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen);
        seen = rows.length;
        return fresh
          .map((event) => {
            const data = event.payload as Record<string, unknown> & { connection: { connectionId: string } };
            const what = data.diagnosticCode ?? (data.resolutionReason === null ? "attention" : "resolved");
            return `${data.connection.connectionId} ${String(data.reasonCode)} ${String(what)}`;
          })
          .join("; ");
      };
      const stored = async (id: string) =>
        (
          await all(
            native,
            "SELECT policy_revision,evaluation_generation,state FROM channel_connection_health WHERE connection_id=$1",
            [id],
          )
        )
          .map(
            (row) =>
              `${row.policy_revision === launch ? "launch" : String(row.policy_revision).slice(0, 4)} ${String(row.evaluation_generation)} ${String(row.state)}`,
          )
          .join("") || "none";
      let launch = "";
      const receipts: string[] = [];

      await withProbe(config, passwords, async (probe) => {
        const both = async (tag: string, id: string, account = "acc_" + id) => {
          const asked = { account, connection: id };
          receipts.push(`${tag}=${await probe(asked)} | ${await ts(asked)} | ${await stored(id)} | ${await news()}`);
          await parity();
        };

        // A connection that may change gets its first health under the policy in force.
        await connect("a_new");
        await both("a-new", "a_new");
        launch = String(
          (await all(native, "SELECT policy_revision FROM channel_connection_health WHERE connection_id='a_new'"))[0]!
            .policy_revision,
        );
        expect(launch).toMatch(/^[0-9a-f]{64}$/u);
        expect(launch).not.toBe(digest("0"));
        await both("a-again", "a_new");
        await connect("a_pending", []);
        await both("a-pending", "a_pending");
        // One that may not change gets none.
        await connect("a_paused", ["activated", "paused"]);
        await both("a-paused", "a_paused");
        await connect("a_disconnected", ["activated", "disconnected"]);
        await both("a-disconnected", "a_disconnected");

        // Failing health pauses, whatever the connection's status.
        await connect("b_failing");
        await sick("b_failing", launch, "failing", [reason("polling", { state: "failing", consecutiveFailures: 50 })]);
        await both("b-failing", "b_failing");
        await connect("b_degraded");
        await sick("b_degraded", launch, "degraded", [
          reason("polling", { state: "degraded", consecutiveFailures: 1 }),
        ]);
        await both("b-degraded", "b_degraded");
        await connect("b_paused_failing", ["activated", "paused"]);
        await sick("b_paused_failing", digest("0"), "failing", [
          reason("polling", { state: "failing", consecutiveFailures: 50 }),
        ]);
        await both("b-paused-failing", "b_paused_failing");
        await connect("b_paused_degraded", ["activated", "paused"]);
        await sick("b_paused_degraded", digest("0"), "degraded", [
          reason("polling", { state: "degraded", consecutiveFailures: 50 }),
        ]);
        await both("b-paused-degraded", "b_paused_degraded");

        // A changed policy judges the open reasons again first, and tells what changed.
        await connect("c_judged");
        await sick("c_judged", digest("0"), "degraded", [
          reason("polling", { state: "degraded", consecutiveFailures: 50 }),
          reason("subscription"),
        ]);
        await both("c-judged", "c_judged");
        await connect("c_kept");
        await sick("c_kept", digest("0"), "degraded", [
          reason("polling", { state: "degraded", consecutiveFailures: 1 }),
        ]);
        await both("c-kept", "c_kept");
        await both("c-again", "c_judged");

        // Another account's connection, or one without facts, is refused and changes nothing.
        await both("d-other-account", "b_failing", "acc_c_judged");
        await both("d-no-stream", "d_no_stream");

        // While the policy cannot be read, nothing is judged again; a new connection's health has no revision.
        await onBoth(
          `WITH document AS (INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at,stream_version)
              VALUES ('pol_refused','channels.connection-health','channels','v1','active','{"windowSeconds":0}','2026-12-02T00:00:00.123456Z',NULL,
                '2026-12-02T00:00:00.123456Z','2026-12-02T00:00:01.654321Z',1)
              RETURNING document_id,policy_key,status,value,effective_from,effective_until,updated_at)
            INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
            SELECT 'evt_policy_0',document_id,policy_key,'platform-policy.document.revised','usr_operator',status,value,effective_from,effective_until,updated_at FROM document`,
        );
        await connect("e_new");
        await both("e-new", "e_new");
        await connect("e_degraded");
        await sick("e_degraded", digest("0"), "degraded", [
          reason("polling", { state: "degraded", consecutiveFailures: 50 }),
        ]);
        await both("e-degraded", "e_degraded");
        await both("e-failing", "b_failing");
        await both("e-launch", "a_new");
        await connect("e_paused", ["activated", "paused"]);
        await both("e-paused", "e_paused");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

// What the native question answered | what the incumbent answered | the stored health after | the facts appended.
const RECEIPTS: string[] = [
  "a-new=clear | clear | 9fa8 1 unknown | ",
  "a-again=clear | clear | launch 1 unknown | ",
  "a-pending=clear | clear | launch 1 unknown | ",
  "a-paused=clear | clear | none | ",
  "a-disconnected=clear | clear | none | ",
  "b-failing=paused | paused | launch 4 failing | ",
  "b-degraded=clear | clear | launch 4 degraded | ",
  "b-paused-failing=paused | paused | 0000 4 failing | ",
  "b-paused-degraded=clear | clear | 0000 4 degraded | ",
  "c-judged=paused | paused | launch 5 failing | c_judged polling attention; c_judged polling reason-failing",
  "c-kept=clear | clear | launch 5 degraded | ",
  "c-again=paused | paused | launch 5 failing | ",
  "d-other-account=refused | refused | launch 4 failing | ",
  "d-no-stream=refused | refused | none | ",
  "e-new=clear | clear | 0000 1 unknown | ",
  "e-degraded=clear | clear | 0000 4 degraded | ",
  "e-failing=paused | paused | launch 4 failing | ",
  "e-launch=clear | clear | launch 1 unknown | ",
  "e-paused=clear | clear | none | ",
];
