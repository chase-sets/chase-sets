import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { composeModuleSchemaSql, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as customerFeedbackModule } from "@chase-sets/customer-feedback";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresNotificationOutbox,
  notificationOutboxSchemaSql,
  REPLAYED_AFTER_RETENTION_LAST_ERROR,
} from "@chase-sets/notification-outbox";
import type { EnqueueNotificationInput } from "@chase-sets/outbound-messaging";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createSesEmailNotificationAdapter, createSesSendRequest } from "@chase-sets/ses-email";
import { module as notificationsModule } from "../../index";
import { platformEmailTemplateRenderer } from "./email-template-renderer";
import { createMobileMessageAdapters, createPlatformEmailNotificationAdapter } from "./worker-adapters";
import { createNotificationDispatchRunners } from "./worker-jobs";

const name = "notification_dispatch_runner_parity";
const worker = "dispatch-worker";
const channel = "platform_event_store_commits";
const intervalMs = 3_600_000;
/** What a delivery the crash of a worker left claimed for its last attempt is marked with. */
const STRANDED = "attempts exhausted after crash";
/** Ordering stands for the contexts that have an outbox and are neither of the other two. */
const contexts = ["ordering", "notifications", "customer-feedback", "control"] as const;
type ContextName = (typeof contexts)[number];
type Target = "ordering" | "notifications";
type Side = Record<ContextName, PgTransactionalPool>;
const plain = (context: ContextName) => context.replace("-", "_");
const roles = contexts.map((context) => "notification_dispatch_" + plain(context));

function configuration() {
  const url = process.env.NOTIFICATION_DISPATCH_RUNNER_URL,
    marker = process.env.NOTIFICATION_DISPATCH_RUNNER_MARKER,
    binary = process.env.NOTIFICATION_DISPATCH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.NOTIFICATION_DISPATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/notification_dispatch_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/notification_dispatch_runner_parity$/u.test(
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
    throw new Error("invalid notification dispatch runner fixture");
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

/** A worker's databases until it dies: from then on nothing it asks reaches them, nor is it told anything. */
function mortal(side: Side) {
  let dead = false;
  const unlessDead = <T>(ask: () => Promise<T>) => (dead ? new Promise<T>(() => {}) : ask());
  const pool = (living: PgTransactionalPool): PgTransactionalPool => ({
    connect: () => unlessDead(() => living.connect()),
    query: <Row>(sql: string, values?: readonly unknown[]) => unlessDead(() => living.query<Row>(sql, values)),
  });
  const pools = Object.fromEntries(contexts.map((context) => [context, pool(side[context])])) as Side;
  return { pools, die: () => void (dead = true) };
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
          [name, "notification-dispatch-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const side of ["native", "incumbent"])
      for (const context of contexts) await db.query(`CREATE SCHEMA ${side}_${plain(context)}`);
    for (const [i, role] of roles.entries()) {
      const schema = "native_" + plain(contexts[i]!);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const side = (of: "native" | "incumbent") =>
    Object.fromEntries(contexts.map((context) => [context, schemaPool(raw, `${of}_${plain(context)}`)])) as Side;
  const [native, inc] = [side("native"), side("incumbent")];
  for (const { ordering, notifications, "customer-feedback": feedback, control } of [native, inc]) {
    await ordering.query(notificationOutboxSchemaSql);
    await notifications.query(composeModuleSchemaSql(notificationsModule));
    await feedback.query(composeModuleSchemaSql(customerFeedbackModule));
    await control.query(platformControlPlaneSchemaSql);
  }
  await native.ordering.query("GRANT SELECT,UPDATE ON notification_outbox TO notification_dispatch_ordering");
  await native.notifications.query(`GRANT SELECT,UPDATE ON notification_outbox TO notification_dispatch_notifications;
        GRANT SELECT ON notification_preferences TO notification_dispatch_notifications;
        GRANT SELECT,INSERT ON web_notifications,event_store_events TO notification_dispatch_notifications;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO notification_dispatch_notifications;
        GRANT USAGE ON SEQUENCE web_notifications_notification_id_seq,event_store_events_global_position_seq TO notification_dispatch_notifications`);
  await native["customer-feedback"].query(
    "GRANT SELECT ON event_store_events,customer_feedback_feedback_cases TO notification_dispatch_customer_feedback",
  );
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO notification_dispatch_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO notification_dispatch_control`);
  return { native, inc, passwords };
}

type Asked = Readonly<{ id: string; path: string; credential?: string; body: unknown }>;
type Answer = Readonly<{ status?: number; type?: string; body?: string; hangsUp?: true; after?: number }>;
/** Stands in for Amazon SES on this machine: it keeps what it was asked and answers each delivery as the test said. */
async function startSes() {
  const asked: Asked[] = [];
  const plans = new Map<string, (time: number) => Answer>();
  let before: (() => Promise<void>) | undefined;
  const reply = (response: ServerResponse, id: string, { status = 200, type, body, hangsUp }: Answer) => {
    if (hangsUp) return response.destroy();
    response.writeHead(status, { "content-type": "application/json", ...(type ? { "x-amzn-errortype": type } : {}) });
    return response.end(body ?? (status === 200 ? JSON.stringify({ MessageId: "ses-" + id }) : '{"message":"no"}'));
  };
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      const body = JSON.parse(text) as {
        Content: { Simple: { Headers: { Name: string; Value: string }[] } };
      };
      const id = body.Content.Simple.Headers.find((h) => h.Name === "X-ChaseSets-Idempotency-Key")?.Value ?? "";
      asked.push({
        id,
        path: `${request.method} ${request.url}`,
        credential: request.headers.authorization?.split("Credential=")[1]?.split(",")[0],
        body,
      });
      const plan = plans.get(id);
      const time = asked.filter((other) => other.id === id).length;
      const answer = typeof plan === "function" ? plan(time) : {};
      void (async () => {
        await before?.();
        if (answer.after) await new Promise((resolve) => setTimeout(resolve, answer.after));
        reply(response, id, answer);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** What was asked since the last look. */
    asked: () => asked.splice(0),
    /** How it answers a delivery the nth time it is asked since the last look; without a plan it takes the email. */
    plans,
    /** Runs before each answer. */
    beforeAnswering: (work?: () => Promise<void>) => {
      before = work;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type StandIn = Awaited<ReturnType<typeof startSes>>;

/** The worker's own dispatcher of one context's outbox, with every adapter the worker gives it. */
function incumbent(side: Side, target: Target, ses: (StandIn & Readonly<{ attempts?: number }>) | undefined) {
  const quiet = { info: () => {}, warn: () => {} };
  const emailAdapter = ses
    ? createSesEmailNotificationAdapter({
        fromEmail: "updates@example.test",
        configurationSetName: "fixture-events",
        sourceArn: "arn:aws:ses:us-east-1:000000000000:identity/example.test",
        ...(ses.attempts ? { maxAttempts: ses.attempts } : {}),
        templateRenderer: platformEmailTemplateRenderer,
        sendRequest: createSesSendRequest({
          region: "us-east-1",
          clientConfig: {
            credentials: { accessKeyId: "AKIAFIXTURE", secretAccessKey: "fixture-secret" },
            endpoint: ses.base,
            // The gateway counts its own attempts; the client's would come on top of each.
            maxAttempts: 1,
          },
        }),
      })
    : createPlatformEmailNotificationAdapter({ provider: "noop", ses: {}, localCapture: { filePath: "" } }, quiet);
  const pools = {
    notifications: createProjectionAwarePool(side.notifications),
    "customer-feedback": createProjectionAwarePool(side["customer-feedback"]),
  };
  const runners = createNotificationDispatchRunners({
    runtime: {
      mountedContexts: [
        { contextName: "ordering", pool: side.ordering, services: {} },
        {
          contextName: "notifications",
          pool: pools.notifications,
          services: notificationsModule.createServices(pools.notifications, {}),
        },
        {
          contextName: "customer-feedback",
          pool: pools["customer-feedback"],
          services: customerFeedbackModule.createServices(pools["customer-feedback"], {}),
        },
      ],
    } as never,
    config: { workerId: worker },
    notification: {
      emailAdapter,
      mobileMessageAdapters: () => createMobileMessageAdapters({ kind: "noop" }),
      outboxContextNames: new Set([target]),
    },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: target + ".notification-dispatcher", kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

async function leased<T>(control: PgQueryable, target: Target, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: `job:${target}.notification-dispatcher`, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of an outbox but its row ids. Only the texts the dispatcher itself fixes are compared:
// the native job records a short code where the incumbent records the error's message.
const outbox = (db: PgQueryable) =>
  all(
    db,
    `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position,source_occurred_at::text AS occurred,projection_name,status,attempt_count,max_attempts,claim_owner_id,
        (claimed_until-updated_at)::text AS claim,provider_name,provider_message_id,
        CASE WHEN last_error=ANY($1) THEN last_error WHEN last_error IS NOT NULL THEN 'failure' END AS error,
        CASE WHEN status='pending' AND attempt_count>0 THEN round(extract(epoch FROM next_attempt_at-updated_at))::text ELSE next_attempt_at::text END AS next,
        accepted_at<=sent_at AS accepted,sent_at=updated_at AS sent,created_at::text AS created,
        date_trunc('milliseconds',updated_at)=updated_at AS whole,updated_at<=now()+interval '1 minute' AS past
        FROM notification_outbox ORDER BY delivery_id`,
    [[STRANDED, REPLAYED_AFTER_RETENTION_LAST_ERROR]],
  );
const feed = (db: PgQueryable) =>
  all(
    db,
    `SELECT delivery_id,user_id,account_id,message_type,criticality,title,body,action_href,correlation_id,source_idempotency_key,read_at,
        date_trunc('milliseconds',created_at)=created_at AS whole,created_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM web_notifications ORDER BY delivery_id`,
  );
// Every column of the reports but their ids, times and place among the others, which follow the
// order the deliveries were claimed in. Each says when it was made, which is when it occurred.
const reports = (db: PgQueryable) =>
  all(
    db,
    `SELECT e.stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload-'reportedAt' AS payload,metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        payload->>'reportedAt'=to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS dated,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent,
        s.current_version AS head,s.updated_at=e.recorded_at AS moved_with_event
        FROM event_store_events e JOIN event_store_streams s ON s.stream_id=e.stream_id ORDER BY 1,2`,
  );
// The row count of every table: a job that wrote anywhere else would show.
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

type ProbeInput = Readonly<{ context?: Target; ses?: string; interval?: number }>;
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput, started?: (proc: ChildProcess) => void) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "notification-dispatch-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        contexts.map((context, i) => {
          const u = new URL(config.url);
          u.username = roles[i]!;
          u.password = passwords[i]!;
          u.hostname = "localhost";
          u.port = String(proxy.port);
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(dir),
          }).toString();
          return [context, u.href];
        }),
      );
      const probe = async (input: ProbeInput = {}, started?: (proc: ChildProcess) => void) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        started?.(proc);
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
        proc.stdin.end(
          JSON.stringify({ urls, marker: config.marker, context: "ordering", interval: intervalMs, ...input }),
        );
        if (!(await done)) throw new Error("notification dispatch runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string") throw new Error("invalid runner receipt");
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

type Channel = Readonly<{ channel: string }> & Readonly<Record<string, unknown>>;
type Options = Readonly<{ attempts?: number; occurred?: Date; available?: Date; target?: Target; sides?: Side[] }>;
const email = (own: object = {}): Channel => ({ channel: "email", to: [{ email: "buyer@example.test" }], ...own });
const web = (accountId: string | null = null, own: object = {}): Channel => ({
  channel: "web",
  recipient: { userId: null, accountId },
  ...own,
});
const phone = (kind: "sms" | "rcs"): Channel => ({ channel: kind, to: { phoneNumber: "+15555550100" } });
const push: Channel = { channel: "push", recipient: { userId: "usr_push" } };
const pushAsWeb: Channel = { ...push, channel: "web" };

const config = configuration();
it.skipIf(!config)(
  "dispatches a context's notifications natively with the incumbent's claims, emails, feed, suppressions, retries, feedback reports and handback",
  async () => {
    if (!config) throw new Error("missing notification dispatch fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ses = await startSes();
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: string[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const wake = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in wake) {
          if (wake.drain === pending?.id) pending?.resolve();
          return;
        }
        // Positions follow the order the deliveries were claimed in, and times the clock.
        const kept = Object.entries(wake).filter(([member]) => !/position|emittedAt/iu.test(member));
        wakes.push(JSON.stringify(Object.fromEntries(kept)));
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
        return wakes.splice(0).sort();
      };

      /** Enqueues a message a minute ago on both sides, as the contexts' projections do. */
      const post = async (key: string, channels: Channel[], message: object = {}, options: Options = {}) => {
        const at = new Date(Date.now() - 60_000);
        const input = {
          message: {
            messageType: "ordering.order.updated",
            criticality: "operational",
            title: "An update",
            body: "Something changed.",
            templateId: "order_confirmed",
            templateVersion: 1,
            locale: "en",
            templateData: {},
            // The outbox refuses push, so a push delivery is queued as web and renamed below.
            channels: channels.map((entry) => (entry === push ? pushAsWeb : entry)),
            idempotencyKey: key,
            correlationId: "trace_" + key,
            actor: { userId: null, accountId: null },
            ...message,
          },
          source: {
            sourceEventId: "evt_" + key,
            sourceGlobalPosition: "7",
            projectionName: "fixture-projection",
            occurredAt: (options.occurred ?? at).toISOString(),
          },
          ...(options.attempts ? { maxAttempts: options.attempts } : {}),
          ...(options.available ? { availableAt: options.available.toISOString() } : {}),
        } as unknown as EnqueueNotificationInput;
        for (const side of options.sides ?? sides) {
          const db = side[options.target ?? "ordering"];
          await createPostgresNotificationOutbox({ db, now: () => at }).enqueueNotification(input);
          await db.query(
            `UPDATE notification_outbox SET channel='push', channel_json=$2, message_json=replace(message_json,$1,$2),
               delivery_id=replace(delivery_id,':web:',':push:') WHERE channel_json=$1`,
            [JSON.stringify(pushAsWeb), JSON.stringify(push)],
          );
        }
      };
      const change = async (sql: string, values: unknown[] = [], target: Target = "ordering", of = sides) => {
        for (const side of of) await side[target].query("UPDATE notification_outbox SET " + sql, values);
      };
      /** Lets every delivery that waits for another attempt have it now. */
      const retryNow = (target: Target = "ordering") =>
        change(
          "next_attempt_at=$1 WHERE status='pending' AND attempt_count>0",
          [new Date(Date.now() - 1000).toISOString()],
          target,
        );

      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      const caseId = (n: number) => "fbcase_01ARYZ6S41" + String(n).padStart(16, "0");
      const caseStream = (n: number) =>
        "customer-feedback.feedback-case-" +
        createHash("sha256")
          .update("inv_" + n)
          .digest("hex");
      /** One feedback case on both sides: its stream, and the row of the case page that names it. */
      const feedbackCase = async (n: number, history: [type: string, payload: object][]) => {
        const opened = {
          sourceResponse: { invitationId: "inv_" + n, subjectAccountId: "acc_case" + n, rating: 2 },
          openReason: "low-score",
          priority: "high",
          consent: {
            status: "granted",
            version: "consent-v1",
            statement: "You may write to me about this.",
            subjectAccountId: "acc_case" + n,
            purpose: "case-specific-follow-up",
            applicability: "this-response-only",
            grantedAt: day(1),
            withdrawnAt: null,
          },
        };
        for (const { "customer-feedback": db } of sides) {
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: caseStream(n),
            expectedVersion: "no_stream",
            context: {
              tenantId: "tnt_fixture",
              audit: { performedByUserId: "usr_agent", forAccountId: "acc_platform" },
            } as unknown as EventStoreContext,
            events: [["opened", opened] as [string, object], ...history].map(([type, payload]) => ({
              eventType: "customer-feedback.case." + type,
              payload: { eventSchemaVersion: 1, caseId: caseId(n), actorId: "usr_agent", actedAt: day(2), ...payload },
            })) as never,
          });
          await db.query(
            `INSERT INTO customer_feedback_feedback_cases (case_id,stream_id,invitation_id,survey_kind,survey_version,question_version,rating,
              submission_idempotency_key,submitted_at,open_reason,status,priority,consent_status,consent_version,follow_up_status,opened_at)
              VALUES ($1,$2,$3,'post-purchase','2','3',2,'key',now(),'low-score','new','high','granted','consent-v1','not-requested',now())`,
            [caseId(n), caseStream(n), "inv_" + n],
          );
        }
      };
      const requested = (n: number, own: object = {}): [string, object] => [
        "follow-up-requested",
        {
          consentVersion: "consent-v1",
          recipientAccountId: "acc_case" + n,
          channel: "email",
          templateVersion: 1,
          ...own,
        },
      ];
      const followUp = (n: number, data: object = {}, own: object = {}) => ({
        messageType: "customer-feedback.case.follow-up-requested",
        recipientAccountId: "acc_case" + n,
        templateId: "customer_feedback_follow_up",
        templateData: { sourceTenantId: "tnt_fixture", caseId: caseId(n), consentVersion: "consent-v1", ...data },
        ...own,
      });

      const ts = async (target: Target, mail?: StandIn, side = inc, control = inc.control) => {
        const { runOnce } = incumbent(side, target, mail);
        try {
          return await leased(control, target, "dispatch-incumbent", async () => {
            let processed = 0;
            for (;;) {
              const batch = (await runOnce({} as never)).processed;
              processed += batch;
              if (batch < 50) return "processed " + processed;
            }
          });
        } catch (error) {
          console.info("incumbent failed: " + (error instanceof Error ? error.message : "unknown"));
          return "failed";
        }
      };
      async function parity(tag: string) {
        for (const target of ["ordering", "notifications"] as const) {
          const rows = await outbox(native[target]);
          expect(rows, tag).toEqual(await outbox(inc[target]));
          for (const row of rows) expect(row, tag).toMatchObject({ whole: true, past: true });
        }
        const shown = await feed(native.notifications);
        expect(shown, tag).toEqual(await feed(inc.notifications));
        for (const row of shown) expect(row, tag).toMatchObject({ whole: true, recent: true });
        const reported = await reports(native.notifications);
        expect(reported, tag).toEqual(await reports(inc.notifications));
        for (const row of reported)
          expect(row, tag).toMatchObject({ minted: true, dated: true, recent: true, moved_with_event: true });
        for (const context of ["ordering", "notifications", "customer-feedback"] as const)
          expect(await counts(native[context]), tag).toEqual(await counts(inc[context]));
      }
      /** What became of a phase's deliveries: how many each channel's provider or status has. */
      const tally = async (phase: string, target: Target = "ordering", side = native) =>
        (
          await all(
            side[target],
            `SELECT channel||'>'||CASE status WHEN 'sent' THEN provider_name ELSE status END||' '||count(*) AS line
              FROM notification_outbox WHERE idempotency_key LIKE $1 GROUP BY channel,status,provider_name ORDER BY 1`,
            [phase + "-%"],
          )
        )
          .map(({ line }) => line)
          .join(", ");
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      const comeDue = () => native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");

      await withProbe(config, passwords, async (probe) => {
        /** The native job and the incumbent's over the same outbox, each sending the same emails. */
        const both = async (tag: string, { target = "ordering" as Target, noop = false } = {}) => {
          await comeDue();
          const ran = await probe({ context: target, ...(noop ? {} : { ses: ses.base }) });
          const [asked, woke] = [ses.asked(), await drainWakes()];
          const processed = await ts(target, noop ? undefined : ses);
          const others = ses.asked();
          expect(woke, tag).toEqual(await drainWakes());
          // A refused email may be tried again on one side only, but never with other words.
          const sent = (requests: Asked[]) =>
            [...new Map(requests.map((request) => [request.id, request])).values()].sort((a, b) =>
              a.id < b.id ? -1 : 1,
            );
          expect(sent(asked), tag).toEqual(sent(others));
          for (const request of [...asked, ...others]) {
            expect(request, tag).toEqual(asked.find(({ id }) => id === request.id));
            expect(request).toMatchObject({
              path: "POST /v2/email/outbound-emails",
              credential: expect.stringMatching(/^AKIAFIXTURE\/\d{8}\/us-east-1\/ses\/aws4_request$/u),
            });
          }
          note(tag, ran, processed, `${asked.length}/${others.length}`, await tally(tag[0]!, target));
          await parity(tag);
        };

        // One worker runs the job at a time, at most once in its interval.
        await post("a-1", [email()]);
        note("a-contended", await leased(native.control, "ordering", "another-worker", () => probe({ ses: ses.base })));
        await both("a-sent");
        note("a-again", await probe({ ses: ses.base }));
        note("a-shorter", await probe({ ses: ses.base, interval: 60_000 }));
        expect(ses.asked()).toEqual([]);
        await both("a-none");
        console.info("a: schedule");

        // Every channel, for nobody in particular and for an account that chose nothing.
        const everywhere = (account: string | null) => [email(), web(account), phone("sms"), phone("rcs"), push];
        for (const { notifications } of sides)
          await notifications.query(
            `INSERT INTO notification_preferences (account_id,preference_key,enabled,updated_at) VALUES
              ('acc_quiet','email',false,now()),('acc_quiet','web',false,now()),('acc_quiet','push',false,now()),
              ('acc_alerts','product-alerts',false,now()),('acc_alerts','email',true,now())`,
          );
        await post("b-nobody", everywhere(null));
        await post("b-account", everywhere("acc_plain"));
        await post("b-quiet", everywhere("acc_quiet"));
        await post("b-actor", [email()], { actor: { userId: "usr_1", accountId: "acc_quiet" } });
        await post("b-named", [email(), web("acc_quiet")], { recipientAccountId: "acc_plain" });
        await post("b-anonymous", [email(), web("acc_quiet")], { recipientAccountId: null });
        // What an account may not turn off.
        for (const [key, own] of [
          ["commerce", { criticality: "commerce" }],
          ["security", { criticality: "security", category: "product-alerts" }],
          ["legal", { category: "legal" }],
        ] as const)
          await post("b-" + key, [email(), web("acc_quiet")], own);
        await post("b-alert", [email(), web("acc_alerts")], { category: "product-alerts" });
        await post("b-other", [email(), web("acc_alerts")]);
        await both("b-channels");
        // The channel's own words come before the message's, unless they are blank.
        await post(
          "b-own",
          [
            web("acc_plain", { title: "  Own title ", body: "Own body", actionHref: " /own " }),
            web("acc_plain", { title: " ", body: "", actionHref: "  " }),
            { channel: "web", recipient: { userId: "usr_2" } },
            email({
              to: [{ email: "a@example.test", name: "A" }, { email: "b@example.test" }],
              cc: [{ email: "c@example.test" }],
              bcc: [{ email: "d@example.test" }],
              subject: " Own <subject> ",
              templateId: " own_template ",
              templateVersion: 2,
              templateData: { second: "own", third: 1.5 },
            }),
            email({ cc: [], bcc: [], subject: " ", templateId: null, templateVersion: null }),
          ],
          {
            actionHref: " /message ",
            templateData: { first: "one", second: "two", none: null, yes: true, "3": "three", large: 1e21, tiny: 1e-7 },
          },
        );
        await both("b-own");
        console.info("b: channels and preferences");

        // Every template, with all it may say and with nothing.
        const words = {
          magicLink: "https://example.test/magic?a=1&b=2",
          invitationLink: "https://example.test/invite",
          claimLink: "https://example.test/claim",
          securityLink: "https://example.test/account/security",
          accountName: 'Cards "&" <Co>',
          roleLabel: "owner",
          headline: "It's here",
          intro: "See http://example.test/a<b and https://example.test/c, then https://",
          nextStep: "Next\u00a0step",
          orderReference: "ORD-1",
          orderTotal: "$10.00",
          moneyLine: "Nothing was charged.",
          purchaseHref: "https://example.test/orders/1",
          supportReference: "SUP-1",
          supportRequestId: "sup_1",
          orderId: "ord_1",
          flowType: "not-received",
          resolutionType: "refund",
          paymentReference: "PAY-1",
          amount: 12.5,
          currencyCode: "USD",
          trackingNumber: "1Z999",
          founders: "Founders",
          checklist: "  ",
          missingAsk: "Tell us more",
          detailsLink: "https://example.test/details",
          foundersTermsLink: "https://example.test/terms",
          discordInviteLink: "https://example.test/discord",
          preferencesLink: "https://example.test/preferences",
          referralLink: "https://example.test/r",
        };
        // Waitlist news is refused without these.
        const footer = {
          unsubscribeLink: "https://example.test/unsubscribe?key=ab",
          postalAddress: "1 Example Street",
        };
        for (const template of [
          "auth_magic_link",
          "auth_invitation_acceptance_link",
          "auth_guest_checkout_claim_link",
          "auth_sign_in_method_changed",
          "waitlist_signup_confirmation",
          "waitlist_nurture_welcome",
          "order_confirmed",
          "order_cancelled",
          "support_request_opened",
          "support_request_resolved",
          "payment_captured",
          "shipment_delivered",
          "any_other",
        ]) {
          await post("c-full-" + template, [email()], {
            templateId: template,
            templateData: { ...words, ...footer },
          });
          await post("c-bare-" + template, [email()], {
            templateId: template,
            ...(template.startsWith("waitlist_nurture_") ? { templateData: footer } : {}),
          });
        }
        await post("c-welcome", [email()], {
          templateId: "waitlist_nurture_later",
          templateData: { welcomeLink: "https://example.test/welcome", ...footer },
        });
        await both("c-templates");
        // A worker without an email provider takes each email and sends none.
        await post("c-noop", [email(), web("acc_plain")]);
        await post("c-noop-quiet", [email()], { recipientAccountId: "acc_quiet" });
        await both("c-noop", { noop: true });
        console.info("c: emails");

        // SES refuses, is busy, hangs up or does not name the email.
        const refused = (status: number, type?: string): Answer => ({ status, ...(type ? { type } : {}) });
        const plans: [string, (time: number) => Answer][] = [
          ["d-rejected", () => refused(400, "MessageRejected:http://example.test/")],
          ["d-limited", () => refused(429, "TooManyRequestsException")],
          ["d-down", () => refused(500)],
          ["d-recovers", (time) => (time < 3 ? refused(500) : {})],
          ["d-hung-up", () => ({ hangsUp: true })],
          ["d-nameless", () => ({ body: "{}" })],
          ["d-last", () => refused(400, "MessageRejected")],
        ];
        for (const [key, plan] of plans) {
          ses.plans.set(key, plan);
          await post(key, [email()], {}, key === "d-last" ? { attempts: 1 } : {});
        }
        await both("d-refused");
        // Each waits for its next attempt.
        await both("d-waiting");
        await retryNow();
        ses.plans.clear();
        ses.plans.set("d-rejected", () => refused(400, "MessageRejected"));
        await both("d-second");
        console.info("d: refusals");

        // A follow-up is sent only while its case still allows it.
        await feedbackCase(1, [requested(1)]);
        await feedbackCase(2, [requested(2), ["follow-up-consent-withdrawn", { withdrawnAt: day(3) }]]);
        await feedbackCase(3, []);
        await feedbackCase(4, [requested(4)]);
        for (const { "customer-feedback": db } of sides)
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [caseStream(4)]);
        await post("e-allowed", [email()], followUp(1));
        await post("e-withdrawn", [email()], followUp(2));
        await post("e-not-requested", [email()], followUp(3));
        await post("e-unreadable-case", [email()], followUp(4));
        await post("e-unknown", [email()], followUp(5));
        await post("e-recipient", [email()], followUp(1, {}, { recipientAccountId: "acc_other" }));
        await post("e-channel", [web("acc_case1")], followUp(1));
        await post("e-template", [email()], followUp(1, {}, { templateVersion: 2 }));
        await post("e-consent", [email()], followUp(1, { consentVersion: "consent-v2" }));
        await post("e-no-consent", [email()], followUp(1, { consentVersion: undefined }));
        await post("e-no-tenant", [email()], followUp(1, { sourceTenantId: undefined }));
        // Customer Feedback is told of each of its own deliveries, whatever became of it.
        const attention = (own: object = {}) => ({
          messageType: "customer-feedback.case.attention-requested",
          templateData: { sourceTenantId: "tnt_fixture", caseId: caseId(1), attentionId: "att_1" },
          ...own,
        });
        const digest = {
          messageType: "customer-feedback.case.attention-digest",
          templateData: { sourceTenantId: "tnt_fixture", digestId: "dig_1", caseId: caseId(1) },
        };
        await post("e-attention", [{ channel: "web", recipient: { userId: "usr_owner" } }], attention());
        await post("e-attention-quiet", [email()], attention({ recipientAccountId: "acc_quiet" }));
        await post("e-attention-fails", [push], attention());
        await post("e-digest", [email()], digest);
        await post("e-digest-last", [push], digest, { attempts: 1 });
        await both("e-feedback");
        await retryNow();
        await both("e-second");
        // Told before the delivery was marked, it is not told again.
        await change(
          "status='pending',attempt_count=0,provider_name=NULL,provider_message_id=NULL,accepted_at=NULL,sent_at=NULL WHERE idempotency_key='e-attention'",
        );
        await both("e-repeated");
        console.info("e: feedback");

        // Claims other workers left, and deliveries that are not to be claimed.
        for (const key of ["stranded", "exhausted", "foreign", "unclaimed"]) await post("f-" + key, [phone("sms")]);
        const claimed = (key: string, attempt: number, until: number) =>
          change(
            "status='sending',attempt_count=$2,claim_owner_id='another',claimed_until=$3,updated_at=$4 WHERE idempotency_key=$1",
            [
              "f-" + key,
              attempt,
              new Date(Date.now() + until).toISOString(),
              new Date(Date.now() - 90_000).toISOString(),
            ],
          );
        await claimed("stranded", 1, -1000);
        await claimed("exhausted", 5, -1000);
        await claimed("foreign", 1, 3_600_000);
        await post("f-later", [phone("sms")], {}, { available: new Date(Date.now() + 3_600_000) });
        await post("f-replayed", [phone("sms")], {}, { occurred: new Date(Date.now() - 31 * 86_400_000) });
        await post("f-late", [phone("sms")], {}, { occurred: new Date(Date.now() - 29 * 86_400_000) });
        await both("f-claims");
        // More than one batch.
        for (let n = 0; n < 23; n++) await post("g-" + n, [phone("sms")]);
        await both("g-batches");
        console.info("f, g: claims and batches");

        // A table that cannot be read or written fails the deliveries that need it, which are tried again.
        const rename = async (from: string, to: string) => {
          for (const { notifications } of sides) await notifications.query(`ALTER TABLE ${from} RENAME TO ${to}`);
        };
        for (const [tag, table] of [
          ["h-preferences", "notification_preferences"],
          ["h-feed", "web_notifications"],
        ] as const) {
          await post(tag, [web("acc_plain"), phone("sms")]);
          await rename(table, "gone");
          await comeDue();
          note(tag, await probe({ ses: ses.base }), await ts("ordering", ses), await tally("h"));
          await rename("gone", table);
          await parity(tag);
          await retryNow();
          await both(tag + "-back");
        }
        // A report that cannot be made leaves its delivery claimed, and it is delivered again.
        await post("h-report", [email()], digest);
        await rename("event_store_events", "gone");
        await comeDue();
        note("h-reports", await probe({ ses: ses.base }), await ts("ordering", ses), await tally("h"));
        expect(ses.asked().map(({ id }) => id)).toEqual(["h-report", "h-report"]);
        await rename("gone", "event_store_events");
        await parity("h-reports");
        await both("h-reports-claimed");
        await change("claimed_until=$1 WHERE status='sending' AND idempotency_key='h-report'", [
          new Date(Date.now() - 1000).toISOString(),
        ]);
        await both("h-reports-back");
        console.info("h: refused tables");

        // Notifications' own outbox, whose other tables are then the job's own context.
        const own = { target: "notifications" as Target };
        await post("k-1", everywhere("acc_plain"), {}, own);
        await post("k-2", [email()], { recipientAccountId: "acc_quiet" }, own);
        await post("k-3", [email()], followUp(1), own);
        await post("k-4", [email()], followUp(2), own);
        await both("k-notifications", own);
        await retryNow("notifications");
        await both("k-second", own);
        console.info("k: Notifications");

        // Both workers know the job during a handover, and what one sent the other does not.
        await comeDue();
        await post("j-1", [email()]);
        note("j-native", await probe({ ses: ses.base }));
        note("j-incumbent", await ts("ordering", ses, native, native.control));
        await post("j-2", [email()]);
        note("j-incumbent-sends", await ts("ordering", ses, native, native.control));
        await comeDue();
        note("j-native-after", await probe({ ses: ses.base }));
        await ts("ordering", ses);
        expect(
          ses
            .asked()
            .map(({ id }) => id)
            .sort(),
        ).toEqual(["j-1", "j-1", "j-2", "j-2"]);
        await parity("j");
        console.info("j: handover and handback");

        // Where they differ, only the native job is asked: what no dispatcher can read fails for good, where the
        // incumbent throws and never comes to the rest, and an email for nobody is not sent, where it asks SES.
        const alone = { sides: [native] };
        await post("i-unreadable", [phone("sms")], {}, alone);
        await change("message_json='{}' WHERE idempotency_key='i-unreadable'", [], "ordering", [native]);
        await post("i-no-recipient", [email({ to: [] })], {}, alone);
        await post("i-list", [email()], { templateId: "any_other", templateData: { list: [1, 2] } }, alone);
        await comeDue();
        note("i-alone", await probe({ ses: ses.base }), ses.asked().length, await tally("i"));
        const forget = () =>
          native.ordering.query("DELETE FROM notification_outbox WHERE idempotency_key LIKE ANY('{i-%,m-%}')");
        const held = async () =>
          (
            await all(
              native.ordering,
              `SELECT status||' '||attempt_count||' '||coalesce(claim_owner_id,'free')||' '||count(*) AS line FROM notification_outbox
                WHERE idempotency_key LIKE ANY('{i-%,m-%}') GROUP BY status,attempt_count,claim_owner_id ORDER BY 1`,
            )
          )
            .map(({ line }) => line)
            .join(", ");
        await forget();
        // Another worker takes the lease while an email is on its way: that one is recorded, and the rest given back.
        for (const key of ["i-1", "i-2", "i-3"]) {
          await post(key, [email()], {}, alone);
          ses.plans.set(key, () => ({ after: 3000 }));
        }
        ses.beforeAnswering(async () => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
        });
        await comeDue();
        note("i-lease-lost", await probe({ ses: ses.base }), ses.asked().length, await held());
        ses.beforeAnswering();
        await native.control.query("DELETE FROM platform_control_leases");
        await forget();
        // No email is started so late that it could outlast the pass.
        for (const key of ["i-1", "i-2", "i-3", "i-4", "i-5"]) {
          await post(key, [email()], {}, alone);
          ses.plans.set(key, () => ({ after: 8000 }));
        }
        await comeDue();
        note("i-slow", await probe({ ses: ses.base }), ses.asked().length, await held());
        await forget();
        // SES refuses the first only once its claim ran out and the other runtime sent the email.
        for (const first of ["native", "incumbent"] as const) {
          const key = "i-refused-late";
          await post(key, [email()], {}, alone);
          ses.plans.set(key, (time) => (time === 1 ? { status: 400, type: "MessageRejected", after: 2000 } : {}));
          let other = "";
          ses.beforeAnswering(async () => {
            ses.beforeAnswering();
            await change(
              "claimed_until=$1 WHERE status='sending' AND idempotency_key=$2",
              [new Date(Date.now() - 1000).toISOString(), key],
              "ordering",
              [native],
            );
            await native.control.query("DELETE FROM platform_control_leases");
            await comeDue();
            other =
              first === "native" ? await ts("ordering", ses, native, native.control) : await probe({ ses: ses.base });
          });
          await comeDue();
          // The gateway asks SES again after a refusal, which would be taken; here it hears of the first one alone.
          const own =
            first === "native"
              ? await probe({ ses: ses.base })
              : (await incumbent(native, "ordering", { ...ses, attempts: 1 }).runOnce({} as never)).processed;
          note(`i-refused-late-${first}`, own, other, ses.asked().length, await held());
          await forget();
        }
        await parity("i");
        expect(
          await all(
            native.control,
            "SELECT runner_name,interval_ms,last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners ORDER BY 1",
          ),
        ).toEqual(
          ["notifications", "ordering"].map((target) => ({
            runner_name: target + ".notification-dispatcher",
            interval_ms: intervalMs,
            completed: true,
          })),
        );
        console.info("i: the native job alone");

        // A worker dies once SES has taken an email and before that is stored. Whoever takes over sends that one
        // again, once, and every other one the dead worker had claimed only once, whichever runtime each of them is.
        ses.plans.clear();
        const run = {
          native: () => probe({ ses: ses.base }),
          incumbent: () => ts("ordering", ses, native, native.control),
        };
        /** Lets the claims and the lease of a worker that is gone, or that hears nothing for long, run out. */
        const runOut = async () => {
          await change(
            "claimed_until=$1 WHERE status='sending' AND idempotency_key LIKE 'm-%'",
            [new Date(Date.now() - 1000).toISOString()],
            "ordering",
            [native],
          );
          await native.control.query("DELETE FROM platform_control_leases");
          await comeDue();
        };
        const timesAsked = () => {
          const times = new Map<string, number>();
          for (const { id } of ses.asked()) times.set(id, (times.get(id) ?? 0) + 1);
          return [...times.values()].sort().join(" ");
        };
        const runtimes = ["native", "incumbent"] as const;
        for (const first of runtimes)
          for (const second of runtimes) {
            for (const key of ["m-1", "m-2", "m-3"]) await post(key, [email()], {}, alone);
            await comeDue();
            let taken = 0;
            await new Promise<void>((resolve, reject) => {
              const secondTaken = (die: () => void | Promise<void>) =>
                ses.beforeAnswering(async () => {
                  if (++taken !== 2) return;
                  await die();
                  resolve();
                });
              if (first === "native")
                probe({ ses: ses.base }, (proc) =>
                  secondTaken(async () => {
                    const gone = new Promise((closed) => proc.once("close", closed));
                    proc.kill("SIGKILL");
                    await gone;
                  }),
                ).then(
                  () => reject(new Error("the native dispatcher outlived its end")),
                  () => (taken < 2 ? reject(new Error("the native dispatcher ended early")) : undefined),
                );
              else {
                const { pools: until, die } = mortal(native);
                secondTaken(die);
                incumbent(until, "ordering", ses)
                  .runOnce({} as never)
                  .then(() => reject(new Error("the incumbent outlived its end")), reject);
              }
            });
            ses.beforeAnswering();
            const left = await held();
            await runOut();
            note(`m-killed-${first}-${second}`, left, await run[second](), timesAsked(), await held());
            // Nothing is left for either of them.
            await comeDue();
            for (const runtime of runtimes) await run[runtime]();
            expect(ses.asked()).toEqual([]);
            await forget();
          }
        console.info("m: a worker that dies");

        // SES answers a worker only after its claim ran out and another worker sent the email.
        for (const first of runtimes)
          for (const second of runtimes) {
            await post("m-late", [email()], {}, alone);
            ses.plans.set("m-late", (time) => (time === 1 ? { after: 2000 } : {}));
            await comeDue();
            let others = "";
            ses.beforeAnswering(async () => {
              ses.beforeAnswering();
              await runOut();
              others = await run[second]();
            });
            // The incumbent's lane keeps no lease here, which would run out as the native job's does.
            const own =
              first === "native"
                ? await run.native()
                : "processed " + (await incumbent(native, "ordering", ses).runOnce({} as never)).processed;
            note(`m-late-${first}-${second}`, own, others, timesAsked(), await held());
            await runOut();
            for (const runtime of runtimes) await run[runtime]();
            expect(ses.asked()).toEqual([]);
            await forget();
          }
        ses.plans.clear();
        console.info("m: an answer that comes late");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await ses.close();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native job tried, settled and sent, and what failed by its message's type; what the incumbent claimed;
// how often each asked SES; and what became of the phase's deliveries.
const RECEIPTS = [
  "a-contended=contended",
  "a-sent=ran 1 1 1 | processed 1 | 1/1 | email>amazon-ses 1",
  "a-again=not due",
  "a-shorter=not due",
  "a-none=ran 0 0 0 | processed 0 | 0/0 | email>amazon-ses 1",
  "b-channels=ran 30 26 17 ordering.order.updated:feed-refused ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:no-adapter | processed 30 | 8/8 | email>amazon-ses 8, email>preference-filter 3, push>pending 3, rcs>noop 1, rcs>preference-filter 2, sms>noop 1, sms>preference-filter 2, web>pending 1, web>preference-filter 2, web>web-notification-feed 7",
  "b-own=ran 5 5 5 | processed 5 | 2/2 | email>amazon-ses 10, email>preference-filter 3, push>pending 3, rcs>noop 1, rcs>preference-filter 2, sms>noop 1, sms>preference-filter 2, web>pending 1, web>preference-filter 2, web>web-notification-feed 10",
  "c-templates=ran 27 27 27 | processed 27 | 27/27 | email>amazon-ses 27",
  "c-noop=ran 3 3 2 | processed 3 | 0/0 | email>amazon-ses 27, email>noop 1, email>preference-filter 1, web>web-notification-feed 1",
  "d-refused=ran 7 1 1 ordering.order.updated:ses-no-reply ordering.order.updated:ses-refused-400-MessageRejected ordering.order.updated:ses-refused-400-MessageRejected ordering.order.updated:ses-refused-429-TooManyRequestsException ordering.order.updated:ses-refused-500 ordering.order.updated:ses-unreadable | processed 7 | 13/21 | email>amazon-ses 1, email>failed 1, email>pending 5",
  "d-waiting=ran 0 0 0 | processed 0 | 0/0 | email>amazon-ses 1, email>failed 1, email>pending 5",
  "d-second=ran 9 4 4 ordering.order.updated:feed-refused ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:ses-refused-400-MessageRejected | processed 9 | 5/7 | email>amazon-ses 5, email>failed 1, email>pending 1",
  "e-feedback=ran 16 13 4 customer-feedback.case.attention-digest:no-adapter customer-feedback.case.attention-requested:no-adapter customer-feedback.case.follow-up-requested:case-refused | processed 16 | 3/3 | email>amazon-ses 3, email>delivery-policy 7, email>pending 1, email>preference-filter 1, push>failed 1, push>pending 1, web>delivery-policy 1, web>web-notification-feed 1",
  "e-second=ran 7 0 0 customer-feedback.case.attention-requested:no-adapter customer-feedback.case.follow-up-requested:case-refused ordering.order.updated:feed-refused ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:ses-refused-400-MessageRejected | processed 7 | 1/3 | email>amazon-ses 3, email>delivery-policy 7, email>pending 1, email>preference-filter 1, push>failed 1, push>pending 1, web>delivery-policy 1, web>web-notification-feed 1",
  "e-repeated=ran 1 1 1 | processed 1 | 0/0 | email>amazon-ses 3, email>delivery-policy 7, email>pending 1, email>preference-filter 1, push>failed 1, push>pending 1, web>delivery-policy 1, web>web-notification-feed 1",
  "f-claims=ran 3 3 3 | processed 3 | 0/0 | sms>failed 2, sms>noop 3, sms>pending 1, sms>sending 1",
  "g-batches=ran 23 23 23 | processed 23 | 0/0 | sms>noop 23",
  "h-preferences=ran 2 0 0 ordering.order.updated:preferences-unavailable ordering.order.updated:preferences-unavailable | processed 2 | sms>pending 1, web>pending 1",
  "h-preferences-back=ran 9 2 1 customer-feedback.case.attention-requested:no-adapter customer-feedback.case.follow-up-requested:case-refused ordering.order.updated:feed-refused ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:ses-refused-400-MessageRejected | processed 9 | 1/3 | sms>preference-filter 1, web>web-notification-feed 1",
  "h-feed=ran 2 1 0 ordering.order.updated:feed-unavailable | processed 2 | sms>preference-filter 2, web>pending 1, web>web-notification-feed 1",
  "h-feed-back=ran 8 1 1 customer-feedback.case.attention-requested:no-adapter customer-feedback.case.follow-up-requested:case-refused ordering.order.updated:feed-refused ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:no-adapter ordering.order.updated:ses-refused-400-MessageRejected | processed 8 | 1/3 | sms>preference-filter 2, web>web-notification-feed 2",
  "h-reports=ran 1 0 0 customer-feedback.case.attention-digest:not-reported | failed | email>sending 1, sms>preference-filter 2, web>web-notification-feed 2",
  "h-reports-claimed=ran 0 0 0 | processed 0 | 0/0 | email>sending 1, sms>preference-filter 2, web>web-notification-feed 2",
  "h-reports-back=ran 1 1 1 | processed 1 | 1/1 | email>amazon-ses 1, sms>preference-filter 2, web>web-notification-feed 2",
  "k-notifications=ran 8 7 3 ordering.order.updated:no-adapter | processed 8 | 2/2 | email>amazon-ses 2, email>delivery-policy 1, email>preference-filter 1, push>pending 1, rcs>preference-filter 1, sms>preference-filter 1, web>web-notification-feed 1",
  "k-second=ran 1 0 0 ordering.order.updated:no-adapter | processed 1 | 0/0 | email>amazon-ses 2, email>delivery-policy 1, email>preference-filter 1, push>pending 1, rcs>preference-filter 1, sms>preference-filter 1, web>web-notification-feed 1",
  "j-native=ran 1 1 1",
  "j-incumbent=processed 0",
  "j-incumbent-sends=processed 1",
  "j-native-after=ran 0 0 0",
  "i-alone=ran 3 0 0 message:message-unreadable ordering.order.updated:no-recipient ordering.order.updated:unrenderable | 0 | email>pending 2, sms>failed 1",
  "i-lease-lost=lease lost | 1 | pending 0 free 2, sent 1 free 1",
  "i-slow=ran 4 4 4 | 4 | pending 0 free 1, sent 1 free 4",
  "i-refused-late-native=lease lost | processed 1 | 2 | sent 2 free 1",
  "i-refused-late-incumbent=1 | ran 1 1 1 | 2 | sent 2 free 1",
  "m-killed-native-native=sending 1 dispatch-worker:ordering:notifications 2, sent 1 free 1 | ran 2 2 2 | 1 1 2 | sent 1 free 1, sent 2 free 2",
  "m-killed-native-incumbent=sending 1 dispatch-worker:ordering:notifications 2, sent 1 free 1 | processed 2 | 1 1 2 | sent 1 free 1, sent 2 free 2",
  "m-killed-incumbent-native=sending 1 dispatch-worker:ordering:notifications 2, sent 1 free 1 | ran 2 2 2 | 1 1 2 | sent 1 free 1, sent 2 free 2",
  "m-killed-incumbent-incumbent=sending 1 dispatch-worker:ordering:notifications 2, sent 1 free 1 | processed 2 | 1 1 2 | sent 1 free 1, sent 2 free 2",
  "m-late-native-native=lease lost | ran 1 1 1 | 2 | sent 2 free 1",
  "m-late-native-incumbent=lease lost | processed 1 | 2 | sent 2 free 1",
  "m-late-incumbent-native=processed 1 | ran 1 1 1 | 2 | sent 2 free 1",
  "m-late-incumbent-incumbent=processed 1 | processed 1 | 2 | sent 2 free 1",
];
