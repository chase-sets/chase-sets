import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { composeModuleSchemaSql, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as notificationsModule } from "@chase-sets/notifications";
import { createNotificationDispatchRunners, platformEmailTemplateRenderer } from "@chase-sets/notifications/server";
import type { EnqueueNotificationInput } from "@chase-sets/outbound-messaging";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as publicPresenceModule } from "@chase-sets/public-presence";
import { createSesEmailNotificationAdapter, createSesSendRequest } from "@chase-sets/ses-email";

// The last word on a waitlist email, from the worker's own dispatcher and from the native job, over one
// stand-in for SES. It runs the notification dispatcher's example, in a fresh database like that one's own
// comparison (`notification-dispatch-native-runner-parity.db.test.ts`), which covers every other message.
const name = "notification_dispatch_runner_parity";
const contexts = ["public-presence", "notifications", "customer-feedback", "control"] as const;
type Side = Record<(typeof contexts)[number], PgTransactionalPool>;
const plain = (context: string) => context.replace("-", "_");
const roles = contexts.map((context) => "notification_dispatch_" + plain(context));
const ORIGIN = "https://public.example.test";
const OLD = "1 Old Street, Testville";
const NEW = "2 New Street, Testville";
const context = {
  tenantId: "tnt_fixture",
  audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
} as EventStoreContext;

function configuration() {
  const url = process.env.NOTIFICATION_DISPATCH_RUNNER_URL,
    marker = process.env.NOTIFICATION_DISPATCH_RUNNER_MARKER,
    binary = process.env.NOTIFICATION_DISPATCH_RUNNER_BINARY,
    major = process.env.NOTIFICATION_DISPATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/notification_dispatch_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/notification_dispatch_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (!u || u.port === "5432" || !marker || !/^[a-f0-9]{64}$/u.test(marker) || !binary || !isAbsolute(binary))
    throw new Error("invalid notification dispatch runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
    return client;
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
  const fresh = await raw.query(
    `SELECT current_database()=$1 AND shobj_description(d.oid,'pg_database')=$2
        AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d WHERE d.datname=current_database()`,
    [name, "notification-dispatch-runner-parity:" + marker, roles, major],
  );
  expect(fresh.rows).toEqual([{ fresh: true }]);
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  for (const side of ["native", "incumbent"])
    for (const one of contexts) await raw.query(`CREATE SCHEMA ${side}_${plain(one)}`);
  for (const [i, role] of roles.entries()) {
    const schema = "native_" + plain(contexts[i]!);
    await raw.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
    await raw.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
    await raw.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  }
  const side = (of: string) =>
    Object.fromEntries(contexts.map((one) => [one, schemaPool(raw, `${of}_${plain(one)}`)])) as Side;
  const [native, inc] = [side("native"), side("incumbent")];
  for (const { "public-presence": presence, notifications, control } of [native, inc]) {
    await presence.query(composeModuleSchemaSql(publicPresenceModule));
    await notifications.query(composeModuleSchemaSql(notificationsModule));
    await control.query(platformControlPlaneSchemaSql);
  }
  await native["public-presence"].query(
    `GRANT SELECT,UPDATE ON notification_outbox TO notification_dispatch_public_presence;
        GRANT SELECT ON public_presence_waitlist_email_choices,platform_policy_documents TO notification_dispatch_public_presence`,
  );
  await native.notifications.query("GRANT SELECT ON notification_preferences TO notification_dispatch_notifications");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO notification_dispatch_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO notification_dispatch_control`);
  return { native, inc, passwords };
}

type Asked = Readonly<{ id: string; body: unknown }>;
/** Stands in for Amazon SES: it keeps what it was asked and refuses the deliveries named in `busy`. */
async function startSes() {
  const asked: Asked[] = [];
  const busy = new Set<string>();
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      const body = JSON.parse(text) as { Content: { Simple: { Headers: { Name: string; Value: string }[] } } };
      const id = body.Content.Simple.Headers.find((h) => h.Name === "X-ChaseSets-Idempotency-Key")!.Value;
      asked.push({ id, body });
      response.writeHead(busy.has(id) ? 503 : 200, { "content-type": "application/json" });
      response.end(busy.has(id) ? "{}" : JSON.stringify({ MessageId: "ses-" + id }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: () => asked.splice(0).sort((a, b) => (a.id < b.id ? -1 : 1)),
    busy,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The worker's own dispatcher of Public Presence's outbox. */
function incumbent(side: Side, base: string) {
  const mounted = (contextName: "public-presence" | "notifications", module: typeof notificationsModule) => {
    const pool = createProjectionAwarePool(side[contextName]);
    return { contextName, pool, services: module.createServices(pool, {}) };
  };
  const [runner] = createNotificationDispatchRunners({
    runtime: {
      mountedContexts: [
        mounted("public-presence", publicPresenceModule as never),
        mounted("notifications", notificationsModule),
      ],
    } as never,
    config: { workerId: "dispatch-worker" },
    notification: {
      emailAdapter: createSesEmailNotificationAdapter({
        fromEmail: "updates@example.test",
        configurationSetName: "fixture-events",
        sourceArn: "arn:aws:ses:us-east-1:000000000000:identity/example.test",
        templateRenderer: platformEmailTemplateRenderer,
        // The client keeps its own retries here, which a waitlist email must not get.
        sendRequest: createSesSendRequest({
          region: "us-east-1",
          clientConfig: {
            credentials: { accessKeyId: "AKIAFIXTURE", secretAccessKey: "fixture-secret" },
            endpoint: base,
          },
        }),
      }),
      mobileMessageAdapters: () => [],
      outboxContextNames: new Set(["public-presence"]),
    },
  });
  return runner!;
}

const config = configuration();
it.skipIf(!config)(
  "asks once more, right before each request, whether a waitlist email may go, as the incumbent does",
  async () => {
    if (!config) throw new Error("missing notification dispatch fixture");
    vi.stubEnv("CHASE_SETS_PUBLIC_ORIGIN", ORIGIN);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ses = await startSes();
    const dir = await mkdtemp(join(tmpdir(), "waitlist-email-dispatch-"));
    const caPath = join(dir, "digitalocean-managed-postgres-ca.pem");
    const cert = await createCertificates(dir);
    await copyFile(cert.caA, caPath);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const presences = [native["public-presence"], inc["public-presence"]];
      const everywhere = async (sql: string, values: unknown[] = []) => {
        for (const db of presences) await db.query(sql, values);
      };
      const urls = Object.fromEntries(
        contexts.map((one, i) => {
          const u = new URL(config.url);
          Object.assign(u, { username: roles[i], password: passwords[i], hostname: "localhost", port: proxy.port });
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: caPath,
          }).toString();
          return [one, u.href];
        }),
      );
      const probe = async () => {
        await native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => (result += chunk));
        const done = new Promise((resolve) => proc.once("close", resolve));
        proc.stdin.end(
          JSON.stringify({ urls, marker: config.marker, context: "public-presence", interval: 60_000, ses: ses.base }),
        );
        expect(await done).toBe(0);
        return JSON.parse(result) as string;
      };

      const keyOf = (id: string) => Buffer.from(id).toString("hex").padEnd(64, "0");
      const setAddress = (postalAddress: string | null) =>
        everywhere("UPDATE platform_policy_documents SET value=$1::jsonb", [JSON.stringify({ postalAddress })]);
      await everywhere(
        `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,value,status,effective_from,effective_until,created_at,updated_at)
          VALUES ('pol_emails','public-presence.waitlist-emails','public-presence','{ postalAddress }','{}','active','2026-01-01',NULL,now(),now())`,
      );
      /** Queues an invitation on both sides a minute ago, with the postal address of then. */
      const queue = async (id: string, own: { templateId?: string; link?: string | null; known?: boolean } = {}) => {
        const at = new Date(Date.now() - 60_000).toISOString();
        const link = own.link === undefined ? `${ORIGIN}/unsubscribe?key=${keyOf(id)}` : own.link;
        const templateData = {
          headline: "You are invited.",
          intro: "Create your account.",
          detailsLink: "https://marketplace.example.test/register",
          ...(link ? { unsubscribeLink: link, postalAddress: OLD } : {}),
        };
        const templateId = own.templateId ?? "waitlist_beta_invitation";
        const channel = { channel: "email", to: [{ email: id + "@example.test" }], subject: "Your invite" };
        for (const db of presences) {
          if (own.known !== false)
            await db.query(
              "INSERT INTO public_presence_waitlist_email_choices (email,link_key,created_at) VALUES ($1,$2,now())",
              [id + "@example.test", keyOf(id)],
            );
          await publicPresenceModule.createServices(db, {}).notificationOutbox.enqueueNotification({
            message: {
              messageType: "public-presence.waitlist-signup.admitted",
              criticality: "operational",
              title: "Your invite",
              body: "Your invite",
              templateId,
              templateVersion: 1,
              locale: "en",
              templateData,
              channels: [{ ...channel, templateId, templateVersion: 1, templateData }],
              idempotencyKey: id,
              correlationId: "trace_" + id,
              actor: { userId: null, accountId: null },
            },
            source: {
              sourceEventId: "evt_" + id,
              sourceGlobalPosition: "7",
              projectionName: "fixture-projection",
              occurredAt: at,
            },
            availableAt: at,
          } as unknown as EnqueueNotificationInput);
        }
      };
      const became = async (db: PgQueryable) =>
        (
          await db.query<{ line: string }>(
            `SELECT delivery_id||' '||status||' '||attempt_count||' '||coalesce(provider_name,'-')||' '||coalesce(provider_message_id,'-')
                ||CASE WHEN status='failed' THEN ' '||last_error ELSE '' END||CASE WHEN claim_owner_id IS NULL THEN '' ELSE ' claimed' END AS line
              FROM notification_outbox ORDER BY delivery_id`,
          )
        ).rows.map(({ line }) => line);
      /** One pass of each over its own side, which asks SES for the same and leaves the same. */
      const both = async () => {
        const ran = await probe();
        const asked = ses.asked();
        const { processed } = await incumbent(inc, ses.base).runOnce({} as never);
        expect(ses.asked()).toEqual(asked);
        const rows = await became(native["public-presence"]);
        expect(await became(inc["public-presence"])).toEqual(rows);
        await everywhere("DELETE FROM notification_outbox WHERE status<>'pending'");
        return { ran, processed, asked, rows };
      };
      const dueNow = () => everywhere("UPDATE notification_outbox SET next_attempt_at=now()-interval '1 second'");

      // The address is another than when these were queued. One reader has stopped since, which its row does not
      // know, as when a stop was cut short, and two have no link that works.
      await setAddress(" 2 New  Street,\tTestville ");
      await queue("goes");
      await queue("stopped");
      await queue("unknown", { known: false });
      await queue("bare", { link: null });
      await queue("other", { templateId: "order_confirmed", link: null, known: false });
      await everywhere("UPDATE public_presence_waitlist_email_choices SET stopped_at=now() WHERE link_key=$1", [
        keyOf("stopped"),
      ]);
      const first = await both();
      expect(first.ran).toBe("ran 5 5 2");
      expect(first.asked.map(({ id }) => id)).toEqual(["goes", "other"]);
      const sent = JSON.stringify(first.asked[0]!.body);
      expect(sent).toContain(NEW);
      expect(sent).not.toContain(OLD);
      expect(sent).toContain(`<${ORIGIN}/unsubscribe?key=${keyOf("goes")}>`);
      expect(first.rows).toEqual([
        "bare sent 1 waitlist-emails-no-link suppressed:bare",
        "goes sent 1 amazon-ses ses-goes",
        "other sent 1 amazon-ses ses-other",
        "stopped sent 1 waitlist-emails-stopped suppressed:stopped",
        "unknown sent 1 waitlist-emails-no-link suppressed:unknown",
      ]);

      // SES is busy: one request, and the next attempt asks again and finds that the reader stopped meanwhile.
      await queue("busy");
      ses.busy.add("busy");
      const tried = await both();
      expect(tried.asked).toHaveLength(1);
      expect(tried.rows).toEqual(["busy pending 1 - -"]);
      await everywhere("UPDATE public_presence_waitlist_email_choices SET stopped_at=now() WHERE link_key=$1", [
        keyOf("busy"),
      ]);
      await dueNow();
      const again = await both();
      expect(again).toMatchObject({ ran: "ran 1 1 0", asked: [] });
      expect(again.rows).toEqual(["busy sent 2 waitlist-emails-stopped suppressed:busy"]);
      ses.busy.clear();

      // No address is set when it comes due, and setting one later does not bring it back.
      await queue("late");
      await setAddress("  ");
      const late = await both();
      expect(late).toMatchObject({ ran: "ran 1 1 0", asked: [] });
      expect(late.rows).toEqual(["late sent 1 waitlist-emails-no-postal-address suppressed:late"]);
      expect(warn).toHaveBeenCalledOnce();
      await setAddress(NEW);
      expect(await both()).toMatchObject({ ran: "ran 0 0 0", asked: [], rows: [] });

      // While the check waits for the database, after the claim was renewed: the reader stops, the claim runs out,
      // or the policy with our postal address ends. The answer is of the moment it is given.
      const held = [
        {
          id: "between",
          // What a stop commits, in the transaction that holds the check up.
          meanwhile: [
            `UPDATE public_presence_waitlist_email_choices SET stopped_at=now() WHERE link_key='${keyOf("between")}'`,
            "UPDATE notification_outbox SET status='failed',claim_owner_id=NULL,claimed_until=NULL,last_error='stopped'",
          ],
          ran: "ran 0 0 0",
          became: "between failed 1 - - stopped",
        },
        {
          id: "overdue",
          meanwhile: ["UPDATE notification_outbox SET claimed_until=clock_timestamp()"],
          ran: "ran 0 0 0",
          became: "overdue sending 1 - - claimed",
        },
        {
          id: "expired",
          meanwhile: ["UPDATE platform_policy_documents SET effective_until=clock_timestamp()"],
          ran: "ran 1 1 0",
          became: "expired sent 1 waitlist-emails-no-postal-address suppressed:expired",
        },
      ];
      for (const { id, meanwhile, ran: expected, became: left } of held) {
        await queue(id);
        for (const [db, run] of [
          [native["public-presence"], probe],
          [inc["public-presence"], () => incumbent(inc, ses.base).runOnce({} as never)],
        ] as const) {
          const gate = await db.connect();
          await gate.query("BEGIN");
          await gate.query("LOCK TABLE public_presence_waitlist_email_choices IN ACCESS EXCLUSIVE MODE");
          const running = run();
          await vi.waitFor(
            async () => {
              const waiting = await pools.admin.query(
                "SELECT 1 FROM pg_locks WHERE NOT granted AND relation=$1::regclass",
                [
                  `${db === presences[0] ? "native" : "incumbent"}_public_presence.public_presence_waitlist_email_choices`,
                ],
              );
              expect(waiting.rows).toHaveLength(1);
            },
            { timeout: 20_000, interval: 50 },
          );
          for (const sql of meanwhile) await gate.query(sql);
          await gate.query("COMMIT");
          gate.release();
          const ran = await running;
          if (typeof ran === "string") expect(ran, id).toBe(expected);
          expect(ses.asked(), id).toEqual([]);
          expect(await became(db)).toEqual([left]);
        }
        await everywhere("DELETE FROM notification_outbox");
        await everywhere("UPDATE platform_policy_documents SET effective_until=NULL");
      }

      // The policy ends while the answer is on its way: it has a second left when it is read, and its address takes
      // two. The address is not used, and the email waits until its claim runs out.
      await queue("ending");
      await everywhere(`ALTER TABLE platform_policy_documents RENAME TO kept_policy_documents;
        CREATE FUNCTION in_a_second() RETURNS timestamptz LANGUAGE plpgsql STABLE
          AS $$ BEGIN RETURN clock_timestamp() + interval '1 second'; END $$;
        CREATE FUNCTION slowly(jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE
          AS $$ BEGIN PERFORM pg_sleep(2); RETURN $1; END $$;
        CREATE VIEW platform_policy_documents AS
          SELECT document_id,policy_key,status,effective_from,updated_at,in_a_second() AS effective_until,slowly(value) AS value
          FROM kept_policy_documents;
        GRANT SELECT ON platform_policy_documents TO notification_dispatch_public_presence`);
      const ending = await both();
      expect(ending).toMatchObject({ ran: "ran 0 0 0", asked: [] });
      expect(ending.rows).toEqual(["ending sending 1 - - claimed"]);
      await everywhere(`DROP VIEW platform_policy_documents;
        ALTER TABLE kept_policy_documents RENAME TO platform_policy_documents`);

      // The link that stops them works on a delivery queued for another public origin, and ends it.
      await queue("moved", { link: `https://old.example.test/unsubscribe?key=${keyOf("moved")}` });
      for (const db of presences)
        await publicPresenceModule
          .createServices(db, {})
          .waitlist.setWaitlistEmails({ linkKey: keyOf("moved"), wanted: false }, context);
      const moved = await both();
      expect(moved).toMatchObject({ ran: "ran 0 0 0", asked: [] });
      expect(moved.rows).toEqual(["moved failed 0 - - not sent: the address stopped waitlist emails"]);
    } finally {
      await proxy.close();
      await ses.close();
      await rm(dir, { recursive: true, force: true });
      await closeMultiContextTestPools(pools);
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  },
  300_000,
);
