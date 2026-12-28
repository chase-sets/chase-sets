import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startTlsProxy,
  type Certificates,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as identityModule } from "@chase-sets/identity";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as authModule } from "../../../index";
import { createAgentWebhookDispatchRunners } from "../../runtime-support/worker-jobs";
import { verifyAgentWebhookSignature } from "./webhook-signing";

const name = "auth_webhook_dispatch_runner_parity";
const job = "auth.agent-webhook-dispatcher";
const intervalMs = 3_600_000;
const contexts = ["auth", "identity", "control"] as const;
type ContextName = (typeof contexts)[number];
type Side = Record<ContextName, PgTransactionalPool>;
const roles = contexts.map((context) => "webhook_dispatch_" + context);
/** When everything happened that a pass finds. */
const BEFORE = "2026-12-20T10:00:00.000Z";
const FAR = "2099-01-01T00:00:00.000Z";
const CLAIM_MS = 60_000;
const READS_ORDERS = "dev.ucp.shopping.order:read";
const DELIVERIES = "identity_agent_webhook_deliveries";
const CLIENTS = "identity_ucp_oauth_clients";
const GRANTS = "identity_linked_platform_authorizations";

function configuration() {
  const url = process.env.WEBHOOK_DISPATCH_RUNNER_URL,
    marker = process.env.WEBHOOK_DISPATCH_RUNNER_MARKER,
    binary = process.env.WEBHOOK_DISPATCH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.WEBHOOK_DISPATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_webhook_dispatch_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_webhook_dispatch_runner_parity$/u.test(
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
    throw new Error("invalid webhook dispatch runner fixture");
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

/** Each context of each side has a pool of its own, as the contexts of a worker have. */
const poolNames = ["admin", ...["native", "incumbent"].flatMap((of) => contexts.map((context) => `${of}_${context}`))];
type Pools = Readonly<Record<string, PgTransactionalPool>>;

async function setup(pools: Pools, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(pools.admin!, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "webhook-dispatch-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of poolNames.slice(1)) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      const schema = "native_" + contexts[i]!;
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const side = (of: string) =>
    Object.fromEntries(
      contexts.map((context) => [context, schemaPool(pools[`${of}_${context}`]!, `${of}_${context}`)]),
    ) as Side;
  const [native, inc] = [side("native"), side("incumbent")];
  for (const { auth, identity, control } of [native, inc]) {
    // Each context's whole deployed schema, its migrations included.
    await bootstrapContextDatabase(identityModule, identity);
    await bootstrapContextDatabase(authModule, auth);
    await control.query(platformControlPlaneSchemaSql);
  }
  await native.auth.query(`GRANT SELECT,UPDATE ON ${DELIVERIES} TO webhook_dispatch_auth;
        GRANT SELECT ON ${CLIENTS} TO webhook_dispatch_auth`);
  await native.identity.query(`GRANT SELECT,UPDATE ON ${GRANTS} TO webhook_dispatch_identity`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO webhook_dispatch_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO webhook_dispatch_control`);
  return { native, inc, passwords };
}

const all = async <Row = Record<string, unknown>>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

/** A context a host cannot reach. */
const outOfReach = () => Promise.reject(new Error("fixture context out of reach"));
const unreachable: PgTransactionalPool = { query: outOfReach, connect: outOfReach };

/** The incumbent's own job. */
function dispatcherOf(side: Side, identity = side.identity) {
  const runners = createAgentWebhookDispatchRunners({
    runtime: {
      mountedContexts: [
        { contextName: "identity", pool: identity },
        { contextName: "auth", pool: side.auth },
      ],
      services: {},
    } as never,
    ports: {},
    config: { workerId: "dispatch-incumbent" },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!.runOnce;
}

async function leased<T>(control: PgQueryable, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("fixture could not acquire the lease");
  return result.result;
}

/** One whole request a receiver got. */
type Got = Readonly<{ method: string; path: string; headers: Record<string, string>; body: string }>;
/** Answers a request that is kept waiting, or hangs up on it. */
type Held = (answer: number | "hang up") => void;

/** A platform's server on this machine. The path says how it answers. */
async function startReceiver(certificate?: Certificates["serverA"]) {
  const got: Got[] = [];
  const held: Held[] = [];
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const [, kind, detail] = /^\/([a-z-]*)(?:\/(\d+))?/u.exec(request.url!)!;
    if (kind === "status") response.writeHead(Number(detail)).end();
    else if (kind === "redirect") response.writeHead(Number(detail), { location: "/status/200" }).end();
    else if (kind === "hang-up") request.socket.destroy();
    else if (kind === "garbage") request.socket.end("nonsense\r\n\r\n");
    // Its head says all there is to know, and its body never ends.
    else if (kind === "endless") response.writeHead(200).write("{");
    else if (kind === "held")
      held.push((answer) => {
        if (answer === "hang up") request.socket.destroy();
        else response.writeHead(answer).end();
      });
    else if (kind !== "silent") throw new Error("fixture path unknown");
  };
  const listener = (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(value)]));
      const body = Buffer.concat(chunks).toString("utf8");
      got.push({ method: request.method!, path: request.url!, headers, body });
      answer(request, response);
    });
  };
  const server: Server = certificate
    ? createTlsServer({ cert: await readFile(certificate.cert), key: await readFile(certificate.key) }, listener)
    : createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    got,
    held,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** When a pass ran. */
type Span = Readonly<{ from: number; to: number }>;
const WAITS = [0, 30, 60, 120, 240, 480, 960, 1920, 3840, 7680, 15360, 21600];

/** A row without what differs between two passes over the same rows: what the clock said, and which worker it was. */
function plain(row: Record<string, unknown>, spans: readonly Span[]) {
  const seen = (column: string, value: string) => {
    if (column === "claim_owner_id") return value.replace(/^dispatch-(?:incumbent|native-\d+):/u, "worker:");
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/u.test(value)) return value;
    const time = Date.parse(value);
    const after = (ms: number) => spans.some(({ from, to }) => from + ms <= time && time <= to + ms);
    if (column === "claimed_until") return after(CLAIM_MS) ? "claimed" : value;
    if (column !== "next_attempt_at") return after(0) ? "run" : value;
    const waits = WAITS.filter((seconds) => after(seconds * 1000));
    return waits.length === 1 ? `in ${waits[0]} s` : value;
  };
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [column, typeof value === "string" ? seen(column, value) : value]),
  );
}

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

/** Every row the job reads or writes. */
async function rowsOf({ auth, identity }: Side, spans: readonly Span[]) {
  const rows = async (db: PgQueryable, table: string, key: string) =>
    (await all<{ row: Record<string, unknown> }>(db, `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${key}`)).map(
      ({ row }) => plain(row, spans),
    );
  return {
    deliveries: await rows(auth, DELIVERIES, "outbox_id"),
    clients: await rows(auth, CLIENTS, "client_id"),
    grants: await rows(identity, GRANTS, "authorization_id"),
    auth: await counts(auth),
    identity: await counts(identity),
    // Times JavaScript could not have written.
    odd: await all(
      auth,
      `SELECT delivery_id FROM ${DELIVERIES} t WHERE EXISTS (SELECT FROM unnest(ARRAY[claimed_until,next_attempt_at,updated_at,delivered_at]) at
        WHERE date_trunc('milliseconds',at)<>at)`,
    ),
  };
}

type ProbeInput = Readonly<{
  without?: readonly ContextName[];
  interval?: number;
  /** The authority of a receiver's certificate. */
  root?: string;
}>;
type Pass = Readonly<{ receipt: Promise<string>; kill: () => void }>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass, certificates: Certificates) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "webhook-dispatch-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = contexts.map((context, i): [ContextName, string] => {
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
      });
      let started = 0;
      const start = ({ without = [], interval = intervalMs, root }: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 8192) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            urls: Object.fromEntries(urls.filter(([context]) => !without.includes(context))),
            marker: config.marker,
            interval,
            root,
            // As every host names itself: another worker, not the one before.
            owner: "dispatch-native-" + ++started,
          }),
        );
        const receipt = done.then((ended) => {
          if (!ended) throw new Error("webhook dispatch runner exited without receipt");
          const receipt: unknown = JSON.parse(result);
          if (typeof receipt !== "string") throw new Error("invalid runner receipt");
          return receipt;
        });
        return { receipt, kill: () => proc.kill("SIGKILL") };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start, cert);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Row = Readonly<Record<string, unknown>>;
/** A delivery that waits, with a platform and a grant of its own unless it says otherwise. */
type Case = Readonly<{ url: string; row?: Row; client?: Row | null; grant?: Row | null; more?: Row[] }>;

const clientOf = (id: string) => "client_" + id;
const grantOf = (id: string) => "gnt_" + id;
const secretOf = (client: string) => "whsec_" + client;
const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, n) => prefix + String(n + 1).padStart(String(count).length, "0"));
const each = <T>(of: readonly T[], id: (one: T) => string, to: (one: T, n: number) => Case) =>
  Object.fromEntries(of.map((one, n) => [id(one), to(one, n)]));

const client = (id: string, own: Row = {}): Row => ({
  client_id: id,
  platform_profile_url: "https://agent.example.test/profile",
  webhook_callback_url: "https://agent.example.test/hooks",
  webhook_signing_secret: secretOf(id),
  webhook_signing_secret_created_at: BEFORE,
  client_id_issued_at: BEFORE,
  created_at: BEFORE,
  ...own,
});
const grant = (id: string, of: string, own: Row = {}): Row => ({
  authorization_id: id,
  platform_profile_url: "https://agent.example.test/profile",
  client_id: clientOf(of),
  user_id: "usr_a",
  account_id: "acc_a",
  scopes: [READS_ORDERS],
  status: "active",
  access_token_hash: "access-" + id,
  refresh_token_hash: "refresh-" + id,
  access_token_expires_at: FAR,
  refresh_token_expires_at: FAR,
  granted_at: BEFORE,
  revoked_at: null,
  updated_at: BEFORE,
  ...own,
});
const delivery = (id: string, number: number, callbackUrl: string, own: Row = {}): Row => ({
  outbox_id: number,
  delivery_id: id,
  idempotency_key: id,
  client_id: clientOf(id),
  account_id: "acc_a",
  callback_url: callbackUrl,
  source_event_id: "evt_" + id,
  event_type: "ordering.order.created",
  order_id: "ord_" + id,
  order_status: "created",
  payload_json: JSON.stringify({ order: id }),
  status: "pending",
  attempt_count: 0,
  max_attempts: 8,
  claim_owner_id: null,
  claimed_until: null,
  next_attempt_at: new Date(Date.parse(BEFORE) + number * 1000).toISOString(),
  last_error: null,
  last_response_status: null,
  created_at: BEFORE,
  updated_at: BEFORE,
  delivered_at: null,
  grant_ids: [grantOf(id)],
  ...own,
});

const config = configuration();
it.skipIf(!config)(
  "sends agent webhooks natively as the incumbent does, once each and under an active grant, through refusals, hang-ups, revocations, lost claims and handback",
  async () => {
    if (!config) throw new Error("missing webhook dispatch fixture");
    const { href } = config.url;
    const pools: Pools = createMultiContextTestPools(Object.fromEntries(poolNames.map((of) => [of, href])));
    const receiver = await startReceiver();
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc];
      const at = (path: string) => `http://127.0.0.1:${receiver.port}/${path}`;
      const ok = at("status/200");

      const change = async (context: ContextName, sql: string, values: unknown[] = [], of = sides) => {
        for (const side of of) await side[context].query(sql, values);
      };
      /** Rows as they are, with the table's defaults for the columns they leave out. */
      const put = async (context: ContextName, table: string, rows: Row[]) => {
        if (rows.length === 0) return;
        const columns = Object.keys(rows[0]!).join();
        const sql = `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`;
        await change(context, sql, [JSON.stringify(rows)]);
      };

      /** The delivery that a number in a receipt stands for. */
      const known = new Map<string, string>();
      let spans: Span[] = [];
      /** What is there to be sent, in place of what was. */
      const wait = async (cases: Record<string, Case>) => {
        for (const table of [DELIVERIES, CLIENTS]) await change("auth", "DELETE FROM " + table);
        await change("identity", "DELETE FROM " + GRANTS);
        known.clear();
        spans = [];
        const named = Object.entries(cases);
        const rows = named.map(([id, { url, row }], n) => delivery(id, n + 1, url, row));
        for (const { outbox_id, delivery_id } of rows) known.set(String(outbox_id), String(delivery_id));
        await put("auth", DELIVERIES, rows);
        const clients = named.flatMap(([id, { client: own }]) => (own === null ? [] : [client(clientOf(id), own)]));
        await put("auth", CLIENTS, clients);
        const grants = named.flatMap(([id, { grant: own, more = [] }]) => [
          ...(own === null ? [] : [grant(grantOf(id), id, own)]),
          ...more.map((one, n) => grant(`${grantOf(id)}-${n + 2}`, id, one)),
        ]);
        await put("identity", GRANTS, grants);
      };

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      /** A native receipt with the names of the deliveries that failed, or how many. */
      const named = (receipt: string) => {
        const [pass, ...failed] = receipt.split(/ (?=\d+:)/u);
        const codes = new Map<string, string[]>();
        for (const [number, code] of failed.map((one) => one.split(":") as [string, string]))
          codes.set(code, [...(codes.get(code) ?? []), known.get(number) ?? "unknown"]);
        const listed = (ids: string[]) => (ids.length > 12 ? String(ids.length) : ids.join(" "));
        return [pass, ...[...codes].sort().map(([code, ids]) => `${code}: ${listed(ids)}`)].join(" | ");
      };
      /** What has become of the deliveries, and how many have. */
      const outcomes = async (side = native) => {
        const rows = await all<{ outcome: string; count: number }>(
          side.auth,
          `SELECT concat_ws(' ',status,last_error,CASE WHEN status='sent' THEN last_response_status END) AS outcome,count(*)::int AS count
            FROM ${DELIVERIES} GROUP BY 1 ORDER BY 1`,
        );
        return rows.map(({ outcome, count }) => `${count} ${outcome}`).join(", ");
      };

      const timed = async <T>(pass: () => Promise<T>) => {
        const from = Date.now();
        try {
          return await pass();
        } finally {
          spans.push({ from, to: Date.now() });
        }
      };
      const parity = async (tag: string) => {
        const ours = await rowsOf(native, spans);
        expect(ours, tag).toEqual(await rowsOf(inc, spans));
        expect(ours.odd, tag).toEqual([]);
      };
      const scheduled = () => native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      const ts = async (side = inc, identity = side.identity) => {
        try {
          const { processed } = await timed(() => dispatcherOf(side, identity)({} as never));
          return "processed " + processed;
        } catch (error) {
          const said = error instanceof Error ? error.message : "";
          return said === "agent_webhook_delivery_recovery_pending" ? "pending" : "failed";
        }
      };

      /** What the receiver got since it was last asked. Every webhook is signed as its platform checks it. */
      const sent = (of = receiver) => {
        const requests = of.got.splice(0).map((request) => {
          const { "agent-webhook-signature": header, ...headers } = request.headers;
          const id = headers["agent-webhook-id"]!;
          const signed = { body: request.body, header: header!, nowSeconds: Math.floor(Date.now() / 1000) };
          const verified = (signingSecret: string) =>
            verifyAgentWebhookSignature({ ...signed, signingSecret, toleranceSeconds: 60 });
          expect([verified(secretOf(clientOf(id))), verified("whsec_other")], id).toEqual([true, false]);
          return { ...request, id, headers };
        });
        return requests.sort((a, b) => (a.id < b.id ? -1 : 1));
      };
      const once = (requests: readonly Readonly<{ id: string }>[], count: number) => {
        expect(new Set(requests.map(({ id }) => id)).size).toBe(count);
        expect(requests).toHaveLength(count);
      };

      await withProbe(config, passwords, async (start, certificates) => {
        const probe = (input?: ProbeInput) => timed(() => start(input).receipt);
        /** The native job and the incumbent's over the same deliveries. */
        const both = async (tag: string, { identity = true } = {}) => {
          await scheduled();
          const ran = named(await probe({ without: identity ? [] : ["identity"] }));
          const ours = sent();
          const processed = await ts(inc, identity ? inc.identity : unreachable);
          expect(ours, tag).toEqual(sent());
          note(tag, ran, processed, await outcomes());
          await parity(tag);
          return ours;
        };
        /** The native job by itself. */
        const alone = async (tag: string, pass: () => Promise<string>) => {
          await scheduled();
          const ran = named(await pass());
          note(tag, ran, await outcomes());
          return sent();
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(native.control, "another-worker", () => probe()));
        await wait({});
        await both("a-none");
        note("a-again", await probe());
        note("a-shorter", await probe({ interval: 60_000 }));
        console.info("a: schedule");

        // What a platform gets, whatever is in it.
        await wait({
          "b-plain": { url: ok },
          "b-address": { url: at("status/200?of=a%20b&to=\u00e9 c") },
          "b-localhost": { url: `http://localhost:${receiver.port}/status/200` },
          "b-text": { url: ok, row: { payload_json: ' {"order":"\u00e9\u{1f600}\\n", "n":1e400}\n' } },
          "b-long": { url: ok, row: { payload_json: JSON.stringify({ lines: "x".repeat(300_000) }) } },
          "b-empty": { url: ok, row: { payload_json: "" } },
          "b-no-body": { url: at("status/204") },
          "b-odd-status": { url: at("status/299") },
          "b-endless": { url: at("endless") },
          "b-last-attempt": {
            url: ok,
            row: { attempt_count: 7, last_error: "callback responded 500", last_response_status: 500 },
          },
          "b-one-grant-left": {
            url: ok,
            row: { grant_ids: [grantOf("b-one-grant-left"), grantOf("b-one-grant-left") + "-2"] },
            grant: { status: "revoked" },
            more: [{}],
          },
        });
        const requests = await both("b-sent");
        expect(requests.find(({ id }) => id === "b-plain")).toEqual({
          id: "b-plain",
          method: "POST",
          path: "/status/200",
          body: '{"order":"b-plain"}',
          headers: {
            "agent-webhook-event-type": "ordering.order.created",
            "agent-webhook-id": "b-plain",
            "content-length": "19",
            connection: "close",
            "content-type": "application/json",
            host: "127.0.0.1:" + receiver.port,
          },
        });
        console.info("b: what is sent");

        // Every other answer, and none. Each platform gets each webhook once.
        const gone = await startReceiver();
        await gone.close();
        await wait({
          ...each(
            [300, 304, 400, 401, 403, 404, 408, 409, 410, 413, 422, 425, 429, 500, 502, 503],
            (status) => "c-" + status,
            (status) => ({ url: at("status/" + status) }),
          ),
          ...each(
            [301, 302, 303, 307, 308],
            (status) => "c-to-" + status,
            (status) => ({ url: at("redirect/" + status) }),
          ),
          "c-hang-up": { url: at("hang-up") },
          "c-garbage": { url: at("garbage") },
          "c-closed": { url: `http://127.0.0.1:${gone.port}/status/200` },
        });
        const answered = await both("c-answers");
        once(answered, 23);
        expect(answered.filter(({ path }) => path === "/status/200")).toEqual([]);
        await wait({ "c-silent": { url: at("silent") }, "c-after-silence": { url: ok } });
        once(await both("c-silent"), 2);
        console.info("c: answers");

        // What never leaves: no address that a webhook goes to, no secret, nothing a header can carry, no grant.
        const under = (own: Row): Case => ({ url: ok, grant: own });
        const twice = grantOf("d-named-twice");
        await wait({
          "d-no-address": { url: "hooks" },
          "d-empty-address": { url: "" },
          "d-scheme": { url: `ftp://127.0.0.1:${receiver.port}/status/200` },
          "d-credentials": { url: `http://user:word@127.0.0.1:${receiver.port}/status/200` },
          "d-fragment": { url: ok + "#part" },
          "d-not-public": { url: "https://192.0.2.1/" },
          "d-mapped": { url: "https://[::ffff:192.0.2.1]/" },
          "d-not-secure": { url: "http://receiver.example.test/" },
          // No name is this long, so it is looked up nowhere.
          "d-no-host": { url: `https://${"x".repeat(64)}.test/` },
          "d-event-type": { url: ok, row: { event_type: "ordering\nx-other: 1" } },
          "d-no-client": { url: ok, client: null },
          "d-no-secret": { url: ok, client: { webhook_signing_secret: null } },
          "d-empty-secret": { url: ok, client: { webhook_signing_secret: "" } },
          "d-revoked-no-secret": { url: ok, client: { webhook_signing_secret: null }, grant: { status: "revoked" } },
          "d-no-grants": { url: ok, row: { grant_ids: null } },
          "d-none-named": { url: ok, row: { grant_ids: [] } },
          "d-named-twice": { url: ok, row: { grant_ids: [twice, twice] } },
          "d-many-named": { url: ok, row: { grant_ids: [grantOf("d-many-named"), ...numbered("gnt_x", 500)] } },
          "d-unknown": { url: ok, grant: null },
          "d-revoked": under({ status: "revoked" }),
          "d-suspended": under({ status: "suspended" }),
          "d-other-account": under({ account_id: "acc_b" }),
          "d-other-client": under({ client_id: "client_x" }),
          "d-other-scope": under({ scopes: ["dev.ucp.shopping.checkout"] }),
        });
        expect(await both("d-never")).toEqual([]);
        console.info("d: what is not sent");

        // Twenty-five at a time, those that have been due the longest first.
        const due = (n: number) => new Date(Date.parse(BEFORE) - ((n * 7) % 30) * 1000).toISOString();
        await wait({
          ...each(
            numbered("e-", 30),
            (id) => id,
            (_, n) => ({ url: ok, row: { next_attempt_at: due(n) } }),
          ),
          "e-later": { url: ok, row: { next_attempt_at: FAR } },
          "e-used-up": { url: ok, row: { attempt_count: 8 } },
          "e-sent": {
            url: ok,
            row: { status: "sent", attempt_count: 1, delivered_at: BEFORE, last_response_status: 200 },
          },
          "e-failed": { url: ok, row: { status: "failed", attempt_count: 8, last_error: "delivery_outcome_unknown" } },
        });
        once(await both("e-first"), 25);
        once(await both("e-rest"), 5);
        once(await both("e-none"), 0);
        console.info("e: batches");

        // How long each attempt puts it off, and the one after which it is over.
        await wait(
          each(
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
            (attempts) => "f-" + attempts,
            (attempts) => ({
              url: at(attempts % 2 ? "status/500" : "hang-up"),
              row: { attempt_count: attempts, max_attempts: attempts === 7 ? 8 : 12 },
            }),
          ),
        );
        await both("f-retries");
        console.info("f: retries");

        // What a worker left that stopped in the middle of a send.
        const left = (attempts: number, until: string): Row => ({
          status: "sending",
          attempt_count: attempts,
          claim_owner_id: "stopped",
          claimed_until: until,
        });
        await wait({
          "g-first": { url: ok, row: left(1, BEFORE) },
          "g-seventh": { url: at("status/500"), row: left(7, BEFORE) },
          "g-last": { url: ok, row: left(8, BEFORE) },
          "g-last-too": { url: ok, row: left(8, "2026-12-19T00:00:00.000Z") },
          "g-still-claimed": { url: ok, row: left(1, FAR) },
          "g-last-still-claimed": { url: ok, row: left(8, FAR) },
          "g-waiting": { url: ok },
        });
        once(await both("g-stranded"), 3);
        console.info("g: stranded");

        /** Does `meanwhile` once the receiver has a webhook that it keeps waiting. */
        const inTheMiddle = async <T>(pass: Promise<T>, meanwhile: (answer: Held) => unknown) => {
          await vi.waitFor(() => expect(receiver.held).toHaveLength(1), { timeout: 15_000, interval: 10 });
          await meanwhile(receiver.held.splice(0)[0]!);
          return pass;
        };
        /** Does `work` while a transaction keeps what `sql` locks. */
        const holding = async <T>(pool: PgTransactionalPool, sql: string, work: () => Promise<T>) => {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await client.query(sql);
            return await work();
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        };
        const revoke = async (side: Side) => {
          await side.identity.query(`UPDATE ${GRANTS} SET status='revoked',revoked_at=$1`, [BEFORE]);
          // The revocation did not wait for the receiver, which has yet to answer.
          expect(await outcomes(side)).toBe("1 sending");
        };
        for (const [id, answer] of [
          ["h-revoked-then-taken", 200],
          ["h-revoked-then-refused", 500],
          ["h-revoked-then-cut-off", "hang up"],
        ] as const) {
          await wait({ [id]: { url: at("held") } });
          await scheduled();
          const meanwhile = (side: Side) => async (tell: Held) => {
            await revoke(side);
            tell(answer);
          };
          const ran = named(await inTheMiddle(probe(), meanwhile(native)));
          const ours = sent();
          const processed = await inTheMiddle(ts(), meanwhile(inc));
          expect(ours, id).toEqual(sent());
          note(id, ran, processed, await outcomes());
          await parity(id);
        }
        // What cannot be asked about its grants is not sent, and the pass ends there.
        await wait({ "h-no-identity": { url: ok } });
        expect(await both("h-no-identity", { identity: false })).toEqual([]);
        const three = each(
          numbered("h-", 3),
          (id) => id,
          () => ({ url: ok }),
        );
        await wait(three);
        expect(await alone("h-no-identity-alone", () => probe({ without: ["identity"] }))).toEqual([]);
        await wait(three);
        const everyGrant = `SELECT 1 FROM ${GRANTS} FOR UPDATE`;
        const locked = () => holding(native.identity, everyGrant, () => probe());
        expect(await alone("h-locked-grants", locked)).toEqual([]);
        await wait(
          each(
            [{ a: 1 }, "gnt_h-string", 1, true],
            (grants) => "h-" + typeof grants,
            (grants) => ({ url: ok, row: { grant_ids: grants } }),
          ),
        );
        expect(await alone("h-malformed-grants", () => probe())).toEqual([]);
        console.info("h: revocation");

        // Both at work on the same deliveries: each goes out once.
        const shared = (count: number) =>
          each(
            numbered("i-", count),
            (id) => id,
            (_, n) => ({ url: n === 0 ? at("held") : ok }),
          );
        await wait(shared(20));
        await scheduled();
        const nativeFirst = await inTheMiddle(probe(), async (tell) => {
          note("i-incumbent-beside", await ts(native));
          tell(200);
        });
        note("i-native-first", named(nativeFirst), await outcomes());
        once(sent(), 20);
        await wait(shared(30));
        await scheduled();
        const incumbentFirst = await inTheMiddle(ts(native), async (tell) => {
          note("i-native-beside", named(await probe()));
          tell(200);
        });
        note("i-incumbent-first", incumbentFirst, await outcomes());
        once(sent(), 30);

        const unlease = () => native.control.query("DELETE FROM platform_control_leases");
        const kept = async () =>
          JSON.stringify(
            await all(
              native.auth,
              `SELECT status,attempt_count,claim_owner_id='other' AS taken,claimed_until>now() AS claimed FROM ${DELIVERIES} ORDER BY outbox_id`,
            ),
          );
        // Killed while the platform has it: nobody sends it again before the claim runs out, and then under
        // the same id, as after a crash of the incumbent.
        await wait({ "i-killed": { url: at("held") } });
        await scheduled();
        const pass = start();
        const killed = pass.receipt.catch(() => "killed");
        await timed(() =>
          inTheMiddle(killed, async () => {
            pass.kill();
            await killed;
          }),
        );
        note("i-killed", await killed, await kept());
        once(sent(), 1);
        await unlease();
        await scheduled();
        note("i-killed-still-claimed", named(await probe()));
        await change(
          "auth",
          `UPDATE ${DELIVERIES} SET status='sending',attempt_count=1,claim_owner_id='stopped',claimed_until=$1,updated_at=$1,callback_url=$2`,
          [BEFORE, ok],
        );
        once(await both("i-killed-after"), 1);

        // Without its lease: what the platform took is recorded all the same, and nothing else is begun.
        await wait({ "i-stolen": { url: at("held") }, "i-not-begun": { url: ok } });
        await scheduled();
        const stolen = await inTheMiddle(probe(), async (tell) => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await new Promise((resolve) => setTimeout(resolve, 2_500));
          tell(200);
        });
        note("i-stolen", stolen, await outcomes());
        once(sent(), 1);
        await unlease();

        // Taken over by another worker, whose attempt it is from then on.
        await wait({ "i-taken-over": { url: at("held") } });
        await scheduled();
        const takenOver = await inTheMiddle(probe(), async (tell) => {
          const take = `UPDATE ${DELIVERIES} SET attempt_count=2,claim_owner_id='other',claimed_until=$1`;
          await change("auth", take, [FAR], [native]);
          tell(200);
        });
        note("i-taken-over", named(takenOver), await kept());
        once(sent(), 1);

        // Somebody holds the delivery for as long as its outcome waits to be stored: nothing more is sent.
        await wait({ "i-not-stored": { url: at("held") }, "i-left": { url: ok } });
        await scheduled();
        const row = `SELECT 1 FROM ${DELIVERIES} WHERE delivery_id='i-not-stored' FOR UPDATE`;
        const blocked = probe();
        const notStored = await inTheMiddle(blocked, (tell) =>
          holding(native.auth, row, () => {
            tell(200);
            return blocked;
          }),
        );
        note("i-not-stored", named(notStored), await outcomes());
        once(sent(), 1);
        console.info("i: concurrency, crash, lost lease and lost claim");

        // Either goes on with what the other could not deliver.
        const refused = { url: at("status/503") };
        const revive = () =>
          change("auth", `UPDATE ${DELIVERIES} SET callback_url=$1,next_attempt_at=$2`, [ok, BEFORE]);
        await wait({ "j-native-began": refused });
        await both("j-native-began");
        await revive();
        note("j-incumbent-ended", await ts(native), await ts(inc), await outcomes());
        expect(sent()).toHaveLength(2);
        await parity("j-incumbent-ended");
        await wait({ "j-incumbent-began": refused });
        note("j-incumbent-began", await ts(native), await ts(inc), await outcomes());
        expect(sent()).toHaveLength(2);
        await revive();
        once(await both("j-native-ended"), 1);
        console.info("j: handover and handback");

        const secure = await startReceiver(certificates.serverA);
        try {
          // A certificate that nobody vouches for, or that is another host's, is no receiver.
          const overTls = { url: `https://localhost:${secure.port}/status/200` };
          await wait({ "l-untrusted": overTls });
          await both("l-untrusted");
          const trusting = async (path: string) => probe({ root: await readFile(path, "utf8") });
          await wait({ "l-other-authority": overTls });
          await alone("l-other-authority", () => trusting(certificates.caB));
          await wait({ "l-other-name": { url: `https://127.0.0.1:${secure.port}/status/200` } });
          await alone("l-other-name", () => trusting(certificates.caA));
          expect(secure.got).toEqual([]);
          await wait({ "l-trusted": overTls });
          await alone("l-trusted", () => trusting(certificates.caA));
          once(sent(secure), 1);
          console.info("l: certificates");
        } finally {
          await secure.close();
        }

        expect(
          await all(
            native.control,
            "SELECT runner_name,interval_ms,last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners",
          ),
        ).toEqual([{ runner_name: job, interval_ms: intervalMs, completed: true }]);
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await receiver.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// How many deliveries the native job took up, settled and sent, and which it failed at by why; how many the
// incumbent took up of the same ones; and what became of them, on both.
const RECEIPTS = [
  "a-contended=contended",
  "a-none=ran 0 0 0 | processed 0 | ",
  "a-again=not due",
  "a-shorter=not due",
  "b-sent=ran 11 11 11 | processed 11 | 9 sent 200, 1 sent 204, 1 sent 299",
  "c-answers=ran 24 0 0 | callback-responded-300: c-300 | callback-responded-301: c-to-301 | callback-responded-302: c-to-302 | callback-responded-303: c-to-303 | callback-responded-304: c-304 | callback-responded-307: c-to-307 | callback-responded-308: c-to-308 | callback-responded-400: c-400 | callback-responded-401: c-401 | callback-responded-403: c-403 | callback-responded-404: c-404 | callback-responded-408: c-408 | callback-responded-409: c-409 | callback-responded-410: c-410 | callback-responded-413: c-413 | callback-responded-422: c-422 | callback-responded-425: c-425 | callback-responded-429: c-429 | callback-responded-500: c-500 | callback-responded-502: c-502 | callback-responded-503: c-503 | no-reply: c-hang-up c-garbage | receiver-unreachable: c-closed | processed 24 | 1 pending callback responded 300, 1 pending callback responded 301, 1 pending callback responded 302, 1 pending callback responded 303, 1 pending callback responded 304, 1 pending callback responded 307, 1 pending callback responded 308, 1 pending callback responded 400, 1 pending callback responded 401, 1 pending callback responded 403, 1 pending callback responded 404, 1 pending callback responded 408, 1 pending callback responded 409, 1 pending callback responded 410, 1 pending callback responded 413, 1 pending callback responded 422, 1 pending callback responded 425, 1 pending callback responded 429, 1 pending callback responded 500, 1 pending callback responded 502, 1 pending callback responded 503, 3 pending delivery_transport_unavailable",
  "c-silent=ran 2 1 1 | no-reply: c-silent | processed 2 | 1 pending delivery_transport_unavailable, 1 sent 200",
  "d-never=ran 24 11 0 | destination-refused: d-no-address d-empty-address d-scheme d-credentials d-fragment d-not-public d-mapped d-not-secure | no-secret: d-no-client d-no-secret d-empty-secret | no-usable-address: d-no-host | not-sendable: d-event-type | processed 24 | 11 failed agent_grant_revoked, 8 failed callback_destination_refused, 3 failed signing secret unavailable for client, 1 pending callback_destination_refused, 1 pending delivery_transport_unavailable",
  "e-first=ran 25 25 25 | processed 25 | 1 failed delivery_outcome_unknown, 7 pending, 26 sent 200",
  "e-rest=ran 5 5 5 | processed 5 | 1 failed delivery_outcome_unknown, 2 pending, 31 sent 200",
  "e-none=ran 0 0 0 | processed 0 | 1 failed delivery_outcome_unknown, 2 pending, 31 sent 200",
  "f-retries=ran 12 0 0 | callback-responded-500: f-1 f-3 f-5 f-7 f-9 f-11 | no-reply: f-0 f-2 f-4 f-6 f-8 f-10 | processed 12 | 2 failed callback responded 500, 4 pending callback responded 500, 6 pending delivery_transport_unavailable",
  "g-stranded=ran 5 2 2 | callback-responded-500: g-seventh | outcome-unknown: g-last-too g-last | processed 3 | 1 failed callback responded 500, 2 failed delivery_outcome_unknown, 2 sending, 2 sent 200",
  "h-revoked-then-taken=ran 1 1 1 | processed 1 | 1 sent 200",
  "h-revoked-then-refused=ran 1 0 0 | callback-responded-500: h-revoked-then-refused | processed 1 | 1 pending callback responded 500",
  "h-revoked-then-cut-off=ran 1 0 0 | no-reply: h-revoked-then-cut-off | processed 1 | 1 failed delivery_outcome_unknown",
  "h-no-identity=ran 1 0 0 | grants-unchecked: h-no-identity | processed 1 | 1 pending delivery_admission_unavailable",
  "h-no-identity-alone=ran 1 0 0 | grants-unchecked: h-1 | 2 pending, 1 pending delivery_admission_unavailable",
  "h-locked-grants=ran 1 0 0 | grants-unchecked: h-1 | 2 pending, 1 pending delivery_admission_unavailable",
  "h-malformed-grants=ran 4 4 0 | 4 failed agent_grant_revoked",
  "i-incumbent-beside=processed 19",
  "i-native-first=ran 1 1 1 | 20 sent 200",
  "i-native-beside=ran 5 5 5",
  "i-incumbent-first=processed 25 | 30 sent 200",
  'i-killed=killed | [{"status":"sending","attempt_count":1,"taken":false,"claimed":true}]',
  "i-killed-still-claimed=ran 0 0 0",
  "i-killed-after=ran 1 1 1 | processed 1 | 1 sent 200",
  "i-stolen=lease lost | 1 pending, 1 sent 200",
  'i-taken-over=ran 1 0 0 | claim-lost: i-taken-over | [{"status":"sending","attempt_count":2,"taken":true,"claimed":true}]',
  "i-not-stored=ran 1 0 0 | not-recorded: i-not-stored | 1 pending, 1 sending",
  "j-native-began=ran 1 0 0 | callback-responded-503: j-native-began | processed 1 | 1 pending callback responded 503",
  "j-incumbent-ended=processed 1 | processed 1 | 1 sent 200",
  "j-incumbent-began=processed 1 | processed 1 | 1 pending callback responded 503",
  "j-native-ended=ran 1 1 1 | processed 1 | 1 sent 200",
  "l-untrusted=ran 1 0 0 | receiver-unreachable: l-untrusted | processed 1 | 1 pending delivery_transport_unavailable",
  "l-other-authority=ran 1 0 0 | receiver-unreachable: l-other-authority | 1 pending delivery_transport_unavailable",
  "l-other-name=ran 1 0 0 | receiver-unreachable: l-other-name | 1 pending delivery_transport_unavailable",
  "l-trusted=ran 1 1 1 | 1 sent 200",
];
