import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { module as customerFeedback } from "../../../index";

const name = "customer_feedback_attention_digest_runner_parity";
const job = "customer-feedback.attention-digest";
const channel = "platform_event_store_commits";
const minute = 60_000;
/** Windows of days, so both runtimes see the same one. Each length has windows of its own. */
const days = (count: number) => count * 1440 * minute;
const intervalMs = days(20);
const roles = ["attention_digest_target_writer", "attention_digest_lease_writer"] as const;
const schemas = [
  "attention_digest_native",
  "attention_digest_control",
  "attention_digest_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CUSTOMER_FEEDBACK_ATTENTION_DIGEST_RUNNER_URL,
    marker = process.env.CUSTOMER_FEEDBACK_ATTENTION_DIGEST_RUNNER_MARKER,
    binary = process.env.CUSTOMER_FEEDBACK_ATTENTION_DIGEST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CUSTOMER_FEEDBACK_ATTENTION_DIGEST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/customer_feedback_attention_digest_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/customer_feedback_attention_digest_runner_parity$/u.test(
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
    throw new Error("invalid customer feedback attention digest runner fixture");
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
          [name, "customer-feedback-attention-digest-runner-parity:" + marker, roles, major],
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
  // Customer Feedback's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(customerFeedback, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The digest reads the projected cases and their attention and appends to its
  // own streams. It writes no projected row.
  await native.query(`GRANT SELECT ON customer_feedback_feedback_cases,customer_feedback_case_attention TO attention_digest_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO attention_digest_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO attention_digest_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO attention_digest_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO attention_digest_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO attention_digest_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool, interval: number, team: string[]) {
  const runners = customerFeedback.workerJobFactories.createCustomerFeedbackAttentionDigestRunners({
    services: { "customer-feedback": customerFeedback.createServices(createProjectionAwarePool(target), {}) },
    config: {
      customerFeedbackAttentionDigestIntervalMs: interval,
      customerFeedbackAttentionTeamRecipientUserIds: team,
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
// Every column of the target's events but their ids and when they were recorded.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        occurred_at::text AS occurred_at,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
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

type ProbeInput = { interval?: number; team?: string[]; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "customer-feedback-attention-digest-runner-"));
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
        proc.stdin.end(
          JSON.stringify({ target, control, marker: config.marker, interval: intervalMs, team: [], ...input }),
        );
        if (!(await done)) throw new Error("customer feedback attention digest runner exited without receipt");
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
  "requests feedback attention digests natively with the incumbent's cases, order, recipients, appended events, stream heads, refusals, wakes and handback",
  async () => {
    if (!config) throw new Error("missing customer feedback attention digest fixture");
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
      /** When the last whole window of this many days ended. */
      const ended = (length: number) => Math.floor(Date.now() / length) * length;
      const at = (ms: number) => new Date(ms).toISOString();
      const hour = 60 * minute;

      type Case = {
        owner?: string | null;
        priority?: string;
        status?: string;
        opened?: string;
        triaged?: string | null;
        due?: string | null;
        /** Whether the case has attention of its own, and in which state. */
        attention?: "active" | "resolved" | null;
        reason?: string;
      };
      const open = async (id: string, given: Case = {}) => {
        const { owner = null, priority = "normal", status = "new", attention = "active" } = given;
        const { opened = "2026-07-14T11:00:00Z", triaged = null, due = null, reason = "low-score" } = given;
        await onBoth(
          `INSERT INTO customer_feedback_feedback_cases (case_id,stream_id,invitation_id,survey_kind,survey_version,question_version,rating,
              submission_idempotency_key,submitted_at,open_reason,status,priority,consent_status,consent_version,follow_up_status,opened_at,owner_id,triaged_at,due_at)
            VALUES ($1,'stream_'||$1,'inv_'||$1,'transactional-csat','v1','v1',1,'sub_'||$1,$2,'low-score',$3,$4,'not-granted','v1','not-requested',$2,$5,$6,$7)`,
          [id, opened, status, priority, owner, triaged, due],
        );
        if (attention)
          await onBoth(
            `INSERT INTO customer_feedback_case_attention (attention_id,case_id,state,reason,rule_version,rating,priority,opened_at,triaged_at,due_at,triage_due_at,owner_id)
              VALUES ('fca_'||$1,$1,$2,$3,'low-score-v1',1,$4,$5,$6,$7,$5::timestamptz+interval '1 day',$8)`,
            [id, attention, reason, priority, opened, triaged, due, owner],
          );
      };
      const gone = () =>
        onBoth("DELETE FROM customer_feedback_case_attention; DELETE FROM customer_feedback_feedback_cases");

      type Pass = { interval?: number; team?: string[] };
      const ts = async ({ interval = intervalMs, team = [] }: Pass = {}, db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "job:" + job, "attention-digest-incumbent", () => incumbent(db, c, interval, team).runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // The digests requested since the last look: whose, for whom and which cases.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen);
        seen = rows.length;
        return fresh
          .map((event) => {
            const data = JSON.parse(String(event.payload)) as {
              groupKey: string;
              recipientUserId: string | null;
              items: { caseId: string }[];
              capped: boolean;
            };
            const cases = data.items.map((item) => item.caseId);
            return [
              `${data.groupKey} to ${data.recipientUserId}:`,
              cases.length > 12 ? `${cases[0]} to ${cases.at(-1)}, ${cases.length} cases` : cases.join(" "),
              ...(data.capped ? ["capped"] : []),
            ].join(" ");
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
        // The native digest and the incumbent's over the same rows.
        const both = async (tag: string, pass: Pass = {}) => {
          note(tag, [await probe(pass), await ts(pass), await news()].join(" | "));
          await parity();
        };
        const again = async (tag: string, pass: Pass = {}) => {
          await comeDue();
          await both(tag, pass);
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-again");
        note("a-shorter", await probe({ interval: minute }));
        await parity();
        console.info("a: schedule");

        // Owners by code unit, the team last, each group by priority, due date
        // and case.
        const team = [" usr_team_b", "usr_team_a", "", "usr_team_b "];
        await open("b_low", { priority: "low" });
        await open("b_urgent", { priority: "urgent" });
        await open("b_high_undated_2", { priority: "high" });
        await open("b_high_undated_1", { priority: "high" });
        await open("b_high_later", { priority: "high", due: "2026-08-02T00:00:00Z" });
        // A due date is read to the millisecond, so these two tie.
        await open("b_high_tied_2", { priority: "high", due: "2026-08-01T00:00:00.123456Z" });
        await open("b_high_tied_1", { priority: "high", due: "2026-08-01T00:00:00.123999Z" });
        await open("b_high_sooner", { priority: "high", due: "2026-08-01T00:00:00.122999Z" });
        await open("b_reopened", { priority: "low", reason: "reopened" });
        await open("b_no_one", { owner: "" });
        await open("b_owned", { owner: "usr_b" });
        await open("b_owned_first", { owner: "usr_Z" });
        await open("b_owned_too", { owner: "usr_b", priority: "urgent" });
        await open("b case/\u00e9?&", { owner: "usr_a" });
        await open("b_resolved", { attention: "resolved", triaged: "2026-07-14T12:00:00Z" });
        await onBoth(
          "INSERT INTO customer_feedback_case_attention (attention_id,case_id,state,reason,rule_version,rating,priority,opened_at,triage_due_at) VALUES ('fca_no_case','b_no_case','active','low-score','v1',1,'urgent',now(),now())",
        );
        await again("b-queue", { team });
        // The same window again: every digest was requested already.
        await again("b-same", { team });
        // A group the window has not told of yet still is.
        await open("b_new_owner", { owner: "usr_c" });
        await again("b-late", { team });
        await gone();
        console.info("b: groups, order and recipients");

        // A case without attention of its own joins once it breaches its deadline,
        // measured at the window's end. The end itself is not past it.
        const breached = days(15);
        const end = ended(breached);
        const missed = { attention: null, priority: "urgent" } as const;
        await open("c_at_end", { ...missed, opened: at(end - hour) });
        await open("c_past_end", { ...missed, opened: at(end - hour - 1) });
        for (const [priority, hours] of [
          ["high", 4],
          ["normal", 24],
          ["low", 48],
        ] as const) {
          await open("c_at_" + priority, { ...missed, priority, opened: at(end - hours * hour) });
          await open("c_past_" + priority, { ...missed, priority, opened: at(end - hours * hour - 1) });
        }
        await open("c_triaged", { ...missed, status: "triaged", triaged: "2026-07-14T11:30:00Z" });
        await open("c_due", { ...missed, status: "triaged", triaged: "2026-07-14T11:30:00Z", due: at(end) });
        await open("c_overdue", { ...missed, status: "actioned", triaged: "2026-07-14T11:30:00Z", due: at(end - 1) });
        await open("c_closed", { ...missed, status: "closed" });
        await open("c_resolved_before", { priority: "urgent", attention: "resolved" });
        await open("c_after_window", { ...missed, opened: at(end + 1) });
        await again("c-breached", { interval: breached, team: ["usr_team"] });
        await gone();
        console.info("c: deadlines");

        // Twenty-five cases to a digest, and five hundred to a run.
        const many = (prefix: string, count: number, owner: string | null, priority: string) =>
          onBoth(
            `WITH opened AS (INSERT INTO customer_feedback_feedback_cases (case_id,stream_id,invitation_id,survey_kind,survey_version,question_version,rating,
                submission_idempotency_key,submitted_at,open_reason,status,priority,consent_status,consent_version,follow_up_status,opened_at,owner_id)
              SELECT id,'stream_'||id,'inv_'||id,'transactional-csat','v1','v1',1,'sub_'||id,'2026-07-14T11:00:00Z','low-score','new',$3,'not-granted','v1','not-requested','2026-07-14T11:00:00Z',$4
              FROM (SELECT $1||lpad(n::text,3,'0') AS id FROM generate_series(1,$2::int) AS n) own RETURNING case_id,priority,owner_id)
              INSERT INTO customer_feedback_case_attention (attention_id,case_id,state,reason,rule_version,rating,priority,opened_at,triage_due_at,owner_id)
              SELECT 'fca_'||case_id,case_id,'active','low-score','v1',1,priority,'2026-07-14T11:00:00Z','2026-07-15T11:00:00Z',owner_id FROM opened`,
            [prefix, count, priority, owner],
          );
        await many("d_full_", 25, "usr_full", "urgent");
        await many("d_over_", 26, "usr_over", "urgent");
        await many("d_rest_", 448, null, "high");
        await open("d_last", { owner: "usr_last" });
        await open("d_unread", { owner: "usr_unread" });
        await again("d-many", { interval: days(19) });
        await gone();
        console.info("d: limits");

        // Another run requests the digest between this one's read and its append.
        await open("e", { owner: "usr_e" });
        const window = [ended(days(18)) - days(18), ended(days(18))].map(at);
        const digest = createHash("sha256")
          .update([...window, "operator:usr_e", "usr_e"].join("\u0000"))
          .digest("hex");
        const raced = async (db: PgTransactionalPool, run: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            const stream = "customer-feedback.attention-digest-" + digest;
            await held.query(
              `WITH own AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,1,now()) RETURNING stream_id)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT 'evt_01ARZ3NDEKTSV4RRFFQ69G5FAV',stream_id,1,'tnt_other','customer-feedback','customer-feedback.attention-digest','customer-feedback.attention.digest-requested',
                  '{"groupKey":"another run","recipientUserId":null,"items":[],"capped":false}',$2,now(),'usr_other','acc_other' FROM own`,
              [stream, window[1]],
            );
            const pass = run();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the append never waited for the stream");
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
        const lost = await raced(native, () => probe({ interval: days(18) }));
        const incumbentLost = await raced(inc, () => ts({ interval: days(18) }));
        note("e-raced", [lost, incumbentLost, await news()].join(" | "));
        await again("e-again", { interval: days(18) });
        await gone();
        console.info("e: a digest requested meanwhile");

        // The incumbent notifies nobody, since the wake registry has not enabled
        // Customer Feedback; a host given it as a wake context names the commit.
        await open("f", { owner: "usr_f" });
        await comeDue();
        await drainWakes();
        note("f-woke", await probe({ interval: days(17), wakes: true }));
        const [last] = await all(native, "SELECT max(global_position)::text AS n FROM event_store_events");
        const woken = await drainWakes();
        expect(woken).toEqual([
          {
            schemaVersion: 1,
            payloadVersion: 1,
            source: "event-core-postgres",
            kind: "event-store.commit",
            correlationId: expect.any(String),
            emitted: "string",
            payload: {
              sourceContextName: "customer-feedback",
              streamCategory: "customer-feedback.attention-digest",
              eventTypes: ["customer-feedback.attention.digest-requested"],
              eventCount: 1,
              firstGlobalPosition: last?.n,
              lastGlobalPosition: last?.n,
            },
          },
        ]);
        await ts({ interval: days(17) });
        expect(await drainWakes()).toEqual([]);
        await news();
        await parity();
        await gone();
        console.info("f: commit wakes");

        // Both workers know the job during a handover, and one runs each interval.
        const handover = { interval: days(16), team: ["usr_team"] };
        await open("g");
        await comeDue();
        note("g-native", await probe(handover));
        note("g-incumbent-waits", await ts(handover, native, control));
        await comeDue();
        // The window's digest exists, and it appends nothing.
        note("g-incumbent", await ts(handover, native, control));
        note("g-native-waits", await probe(handover));
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts(handover);
        }
        note("g-news", await news());
        await parity();
        console.info("g: handover and handback");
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

// What the native job read as due, ran and appended; what the incumbent counted; the digests the native one requested.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-again=not due | processed 0 | ",
  "a-shorter=not due",
  "b-queue=ran 5 5 5 | processed 5 | operator:usr_Z to usr_Z: b_owned_first; operator:usr_a to usr_a: b case/\u00e9?&; operator:usr_b to usr_b: b_owned_too b_owned; team:support to usr_team_a: b_urgent b_high_sooner b_high_tied_1 b_high_tied_2 b_high_later b_high_undated_1 b_high_undated_2 b_no_one b_low b_reopened; team:support to usr_team_b: b_urgent b_high_sooner b_high_tied_1 b_high_tied_2 b_high_later b_high_undated_1 b_high_undated_2 b_no_one b_low b_reopened",
  "b-same=ran 5 5 0 | processed 0 | ",
  "b-late=ran 6 6 1 | processed 1 | operator:usr_c to usr_c: b_new_owner",
  "c-breached=ran 1 1 1 | processed 1 | team:support to usr_team: c_overdue c_past_end c_resolved_before c_past_high c_past_normal c_past_low",
  "d-many=ran 4 4 4 | processed 4 | operator:usr_full to usr_full: d_full_001 to d_full_025, 25 cases; operator:usr_last to usr_last: d_last; operator:usr_over to usr_over: d_over_001 to d_over_025, 25 cases capped; team:support to null: d_rest_001 to d_rest_025, 25 cases capped",
  "e-raced=database refused | processed 0 | another run to null: ",
  "e-again=ran 1 1 0 | processed 0 | ",
  "f-woke=ran 1 1 1",
  "g-native=ran 1 1 1",
  "g-incumbent-waits=processed 0",
  "g-incumbent=processed 0",
  "g-native-waits=not due",
  "g-news=team:support to usr_team: g",
];
