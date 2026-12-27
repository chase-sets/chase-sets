import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ConfigurationConsumer, ConfigurationEpochGrant } from "@chase-sets/event-core/configuration-epoch";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  initializeConfigurationConsumer,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres/schema";
import { module as identityModule } from "@chase-sets/identity";
import {
  createActiveAgentGrantFence,
  createAgentGrantRevocations,
  createIdentityOwnerEpochs,
  createLinkedPlatformAuthorizationStore,
  type RevocationActivationProof,
  type RevocationBinding,
} from "@chase-sets/identity/server";
import { module as paymentsModule } from "@chase-sets/payments";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as authModule } from "../../../index";
import { createAgentWebhookDispatchRunners } from "../../../support/runtime-support/worker-jobs";
import { createPostgresAgentWebhookOutbox } from "../../../support/ucp-support/agent-webhooks";
import { resumeAgentGrantRevocation } from "./revocation";

const name = "auth_revocation_recovery_runner_parity";
const job = "auth.agent-grant-revocation-recovery";
const channel = "platform_event_store_commits";
const intervalMs = 3_600_000;
const contexts = ["identity", "auth", "marketplace", "payments", "control"] as const;
type ContextName = (typeof contexts)[number];
type Side = Record<ContextName, PgTransactionalPool>;
const roles = contexts.map((context) => "revocation_recovery_" + context);
/** The one store that can be asked to close a key. */
const MARKETPLACE: ConfigurationConsumer = { storeId: "marketplace", incarnation: "marketplace-1" };
/** When everything happened that a pass finds. */
const BEFORE = "2026-12-20T10:00:00.000Z";
const RELEASE = "identity.agent-grant-revocation-release-v1";
const CLEANED = "payments.agent-grant-cleanup.completed";
const READS_ORDERS = "dev.ucp.shopping.order:read";
const LEASE_MS = 30_000;
const PHASES = ["admitted", "identity-terminal", "payments-terminal", "webhook-excluded", "completed"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function configuration() {
  const url = process.env.REVOCATION_RECOVERY_RUNNER_URL,
    marker = process.env.REVOCATION_RECOVERY_RUNNER_MARKER,
    binary = process.env.REVOCATION_RECOVERY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.REVOCATION_RECOVERY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_revocation_recovery_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_revocation_recovery_runner_parity$/u.test(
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
    throw new Error("invalid revocation recovery runner fixture");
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
          [name, "revocation-recovery-runner-parity:" + marker, roles, major],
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
  for (const { identity, auth, marketplace, payments, control } of [native, inc]) {
    // Each context's whole deployed schema, its migrations included.
    await bootstrapContextDatabase(identityModule, identity);
    await bootstrapContextDatabase(authModule, auth);
    await bootstrapContextDatabase(paymentsModule, payments);
    // Of Marketplace the job needs the journals that every store keeps, and what the store calls itself.
    await marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(marketplace, MARKETPLACE);
    await control.query(platformControlPlaneSchemaSql);
  }
  await native.identity
    .query(`GRANT SELECT,UPDATE ON identity_agent_grant_revocation_work,identity_linked_platform_authorizations TO revocation_recovery_identity;
        GRANT SELECT,INSERT ON event_store_events,event_configuration_store_identity,event_configuration_guard_history TO revocation_recovery_identity;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_configuration_journal_heads TO revocation_recovery_identity;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO revocation_recovery_identity`);
  await native.auth.query("GRANT SELECT,UPDATE ON identity_agent_webhook_deliveries TO revocation_recovery_auth");
  await native.marketplace.query(`GRANT SELECT ON event_configuration_store_identity TO revocation_recovery_marketplace;
        GRANT SELECT,INSERT ON event_configuration_guard_history TO revocation_recovery_marketplace;
        GRANT SELECT,INSERT,UPDATE ON event_configuration_journal_heads TO revocation_recovery_marketplace`);
  await native.payments
    .query(`GRANT SELECT,INSERT,UPDATE ON payments_revoked_agent_grants,event_store_streams TO revocation_recovery_payments;
        GRANT SELECT,UPDATE ON payments_saved_checkout_instruments TO revocation_recovery_payments;
        GRANT SELECT ON payments_saved_checkout_setup_sessions TO revocation_recovery_payments;
        GRANT SELECT,INSERT ON payments_saved_checkout_instrument_audit,event_store_events TO revocation_recovery_payments;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO revocation_recovery_payments`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO revocation_recovery_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO revocation_recovery_control`);
  return { native, inc, passwords };
}

/** The contexts a host cannot reach. It loses the one it asks something like `cut` once that is answered. */
type Reach = Readonly<{ without: Set<ContextName>; cut?: RegExp }>;

function within(pool: PgTransactionalPool, context: ContextName, { without, cut }: Reach): PgTransactionalPool {
  const reach = () => {
    if (without.has(context)) throw new Error("fixture context out of reach");
  };
  const ask = async <Row>(db: PgQueryable, sql: string, values?: readonly unknown[]) => {
    if (sql !== "ROLLBACK") reach();
    const result = await db.query<Row>(sql, values);
    if (cut?.test(sql)) without.add(context);
    return result;
  };
  return {
    query: <Row>(sql: string, values?: readonly unknown[]) => ask<Row>(pool, sql, values),
    async connect() {
      reach();
      const client = await pool.connect();
      return {
        query: <Row>(sql: string, values?: readonly unknown[]) => ask<Row>(client, sql, values),
        release: (error?: unknown) => client.release(error),
      };
    },
  };
}

/** What a worker and an API of the incumbent have of the four contexts. */
function hostOf(side: Side, reach: Reach = { without: new Set() }) {
  const of = Object.fromEntries(contexts.map((context) => [context, within(side[context], context, reach)])) as Side;
  const store = createPostgresEventStore({
    pool: of.identity,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "identity" }),
  });
  const epochs = createIdentityOwnerEpochs(of.identity, [{ identity: MARKETPLACE, pool: of.marketplace }]);
  const revocations = createAgentGrantRevocations(of.identity, store, undefined, epochs);
  const { payments } = paymentsModule.createServices(of.payments, {});
  const cleanup = payments.revokeSavedCheckoutInstrumentsForAgentGrant.bind(payments);
  const outbox = createPostgresAgentWebhookOutbox({
    db: of.auth,
    withActiveGrants: createActiveAgentGrantFence(of.identity),
  });
  const runners = createAgentWebhookDispatchRunners({
    runtime: {
      mountedContexts: [
        { contextName: "identity", pool: of.identity },
        { contextName: "auth", pool: of.auth },
      ],
      services: { identity: { agentGrantRevocations: revocations } },
    } as never,
    ports: { revokeAgentGrantPaymentInstruments: cleanup },
    config: { workerId: "recovery-incumbent" },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: "auth.agent-webhook-dispatcher", kind: "job", leaseName: undefined },
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return {
    store,
    epochs,
    revocations,
    linked: createLinkedPlatformAuthorizationStore(of.identity, epochs),
    effects: { advance: revocations.advance, cleanup, exclude: outbox.excludeRevokedGrant },
    recover: runners[1]!.runOnce,
  };
}
type Host = ReturnType<typeof hostOf>;

async function leased<T>(control: PgQueryable, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async <Row = Record<string, unknown>>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

const journals = [
  "event_configuration_store_identity",
  "event_configuration_journal_heads",
  "event_configuration_guard_history",
];
const log = ["event_store_events", "event_store_streams"];
/** The tables of each context that the job reads or writes. */
const tables = {
  identity: [
    ...log,
    ...journals,
    "identity_linked_platform_authorizations",
    "identity_agent_grant_revocation_work",
    "identity_agent_grant_dormant_requests",
  ],
  auth: ["identity_agent_webhook_deliveries"],
  marketplace: [...log, ...journals],
  payments: [
    ...log,
    "payments_revoked_agent_grants",
    "payments_saved_checkout_instruments",
    "payments_saved_checkout_instrument_audit",
    "payments_saved_checkout_setup_sessions",
  ],
} satisfies Partial<Record<ContextName, string[]>>;

/** When a pass ran. */
type Span = Readonly<{ from: number; to: number }>;

/** A row without what differs between two passes over the same rows: new ids, and what the clock said. */
function plain(row: Record<string, unknown>, spans: readonly Span[]) {
  const seen = (column: string, value: string) => {
    if (column === "event_id") return /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(value) ? "minted" : value;
    if (column === "incarnation") return UUID.test(value) ? "minted" : value;
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/u.test(value)) return value;
    const time = Date.parse(value);
    if (column !== "next_attempt_at") return Math.abs(Date.now() - time) < 3_600_000 ? "run" : value;
    const after = (ms: number) => spans.some(({ from, to }) => from + ms <= time && time <= to + ms);
    return after(LEASE_MS) ? "leased" : after(0) ? "due" : value;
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

/** Every row of the four contexts' tables. The order in which grants were taken up is no part of it. */
async function rowsOf(side: Side, spans: readonly Span[]) {
  // The job gives a revocation it adopts a new id, which names it in Payments too.
  const adopted = new Map<string, string>();
  const found: Record<string, string[]> = {};
  for (const [context, names] of Object.entries(tables) as [keyof typeof tables, string[]][]) {
    for (const table of names) {
      const rows = await all<{ row: Record<string, unknown> }>(
        side[context],
        `SELECT to_jsonb(t)-'global_position' AS row FROM ${table} t`,
      );
      if (context === "identity" && table === "event_store_events")
        for (const { row } of rows) {
          const { provenance, operationId, grantId } = row.payload as Record<string, string>;
          if (provenance === "adoption") adopted.set(operationId!, "adopted:" + grantId);
        }
      found[`${context}.${table}`] = rows.map(({ row }) => JSON.stringify(plain(row, spans)));
    }
    found[context + " counts"] = (await counts(side[context])).map((row) => JSON.stringify(row));
  }
  for (const id of adopted.keys()) expect(id).toMatch(/^[0-9a-f-]{36}$/u);
  const rename = (row: string) => [...adopted].reduce((text, [id, as]) => text.replaceAll(id, as), row);
  return Object.fromEntries(
    Object.entries(found).map(([table, rows]) => [
      table,
      rows
        .map(rename)
        .sort()
        .map((row) => JSON.parse(row) as unknown),
    ]),
  );
}

/** Times JavaScript could not have written, and streams that do not end with their last event. */
async function oddities({ identity, payments, auth }: Side) {
  const odd = `SELECT stream_id FROM event_store_events WHERE date_trunc('milliseconds',recorded_at)<>recorded_at OR occurred_at<>recorded_at
        UNION ALL SELECT s.stream_id FROM event_store_streams s LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version
        WHERE s.updated_at IS DISTINCT FROM e.recorded_at`;
  const deliveries = `SELECT delivery_id FROM identity_agent_webhook_deliveries WHERE date_trunc('milliseconds',updated_at)<>updated_at`;
  return [...(await all(identity, odd)), ...(await all(payments, odd)), ...(await all(auth, deliveries))];
}

type ProbeInput = Readonly<{ without?: readonly ContextName[]; interval?: number }>;
type Pass = Readonly<{ receipt: Promise<string>; kill: () => void }>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "revocation-recovery-runner-"));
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
      const start = ({ without = [], interval = intervalMs }: ProbeInput = {}): Pass => {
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
            // As every host names itself: another worker, not the one before.
            owner: "recovery-native-" + ++started,
          }),
        );
        const receipt = done.then((ended) => {
          if (!ended) throw new Error("revocation recovery runner exited without receipt");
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
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Row = Readonly<Record<string, unknown>>;
type GrantOptions = Readonly<{ account?: string; client?: string; scopes?: string[] }>;

const WORK = "identity_agent_grant_revocation_work";
const GRANTS = "identity_linked_platform_authorizations";
const DELIVERIES = "identity_agent_webhook_deliveries";
const METHODS = "payments_saved_checkout_instruments";
const FAR = "2099-01-01T00:00:00.000Z";

const digestOf = (account: string, id: string) =>
  createHash("sha256")
    .update(JSON.stringify([account, id]))
    .digest("hex");
const accountOf = (id: string) => "acc_" + id;
const revocationOf = (id: string) => "identity.agent-grant-revocation-" + digestOf(accountOf(id), id);
const cleanupOf = (id: string) => "payments.agent-grant-cleanup-" + digestOf(accountOf(id), id);
const keyOf = (id: string) => "delegation/" + id;
const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, n) => prefix + String(n + 1).padStart(String(count).length, "0"));
const acting = (tenantId: string, user: string, account: string) =>
  ({ tenantId, audit: { performedByUserId: user, forAccountId: account } }) as EventStoreContext;

/** What an operator captured before recovery was turned on. */
const replica = (role: "platform-api" | "platform-worker") => ({
  id: "fixture-" + role,
  uid: role + "-uid",
  role,
  commit: "a".repeat(40),
  digest: "sha256:" + "b".repeat(64),
  supportVersion: 1,
});
const proof: RevocationActivationProof = {
  environment: "staging",
  namespace: "fixture",
  releaseCommit: "a".repeat(40),
  imageDigest: "sha256:" + "b".repeat(64),
  evidenceId: "fixture-run",
  fenceId: "fixture-fence",
  capturedAt: BEFORE,
  expectedReplicas: ["fixture-platform-api", "fixture-platform-worker"],
  replicas: [replica("platform-api"), replica("platform-worker")],
};

/** A payment method saved under a grant, or without one. */
const method = (id: string, account: string, grant: string | null, own: Row = {}): Row => ({
  instrument_id: id,
  account_id: account,
  agent_grant_id: grant,
  payment_method_category: "card",
  provider: "stripe",
  provider_customer_reference: "cus_" + account,
  provider_reference: "pm_" + id,
  provider_fingerprint: null,
  display_label: "Card " + id,
  confirmation_experience: "off-session-token",
  readiness: "ready",
  is_default: false,
  removed_at: null,
  created_at: BEFORE,
  updated_at: BEFORE,
  ...own,
});
/** An order update that waits to be sent under any of `grants`. */
const delivery = (id: string, account: string, grants: string[] | null, own: Row = {}): Row => ({
  delivery_id: id,
  idempotency_key: id,
  client_id: "client_a",
  account_id: account,
  callback_url: "https://agent.example.test/hooks",
  source_event_id: "evt_" + id,
  event_type: "ordering.order.created",
  order_id: "ord_" + id,
  order_status: "created",
  payload_json: "{}",
  status: "pending",
  next_attempt_at: BEFORE,
  created_at: BEFORE,
  updated_at: BEFORE,
  grant_ids: grants,
  ...own,
});

const config = configuration();
it.skipIf(!config)(
  "finishes agent grant revocations natively as the incumbent does, whatever cut them short, through closures, refusals, lost leases and handback",
  async () => {
    if (!config) throw new Error("missing revocation recovery fixture");
    const { href } = config.url;
    const pools: Pools = createMultiContextTestPools(Object.fromEntries(poolNames.map((of) => [of, href])));
    const listener = (await pools.admin!.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc];
      const hosts = new Map(sides.map((side) => [side, hostOf(side)]));

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: string[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      /** A wake without positions, times and new ids: grants are not taken up in one order. */
      const wakeOf = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(wakeOf);
        if (typeof value === "string" && value.startsWith("evt_")) return "minted";
        if (!value || typeof value !== "object") return value;
        const kept = Object.entries(value).filter(([member]) => !/position|emittedAt/iu.test(member));
        return Object.fromEntries(kept.sort().map(([member, own]) => [member, wakeOf(own)]));
      };
      listener.on("notification", (message) => {
        const wake = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if (!("drain" in wake)) wakes.push(JSON.stringify(wakeOf(wake)));
        else if (wake.drain === pending?.id) pending?.resolve();
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin!.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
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

      /** Has the incumbent do something on both sides, days before the passes. */
      const before = async (work: (side: Side, host: Host) => Promise<unknown>) => {
        vi.useFakeTimers({ toFake: ["Date"], now: new Date(BEFORE) });
        try {
          for (const side of sides) await work(side, hosts.get(side)!);
        } finally {
          vi.useRealTimers();
        }
      };
      const change = async (context: ContextName, sql: string, values: unknown[] = []) => {
        for (const side of sides) await side[context].query(sql, values);
      };
      /** Rows as they are, with the table's defaults for the columns they leave out. */
      const put = (context: ContextName, table: string, rows: Row[]) => {
        const columns = Object.keys(rows[0]!).join();
        const sql = `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`;
        return change(context, sql, [JSON.stringify(rows)]);
      };
      /** Events that no command recorded. */
      const forge = (context: ContextName, streamId: string, expectedVersion: number, events: [string, object][]) =>
        before((side) =>
          createPostgresEventStore({ pool: side[context] }).appendToStream({
            streamId,
            expectedVersion,
            context: acting("tnt_identity", "usr_a", accountOf(streamId)),
            events: events.map(([eventType, payload]) => ({ eventType, payload })) as never,
          }),
        );

      /** The grant that a digest in a receipt or in the name of a stream stands for. */
      const known = new Map<string, string>();
      const work = async (id: string) => {
        known.set(digestOf(accountOf(id), id), id);
        await put("identity", WORK, [{ account_id: accountOf(id), grant_id: id }]);
      };
      const grant = async (id: string, options: GrantOptions = {}) => {
        const { account = accountOf(id), client = "client_a", scopes = [READS_ORDERS] } = options;
        known.set(digestOf(account, id), id);
        await before((_, { linked }) =>
          linked.grant({
            authorizationId: id,
            platformProfileUrl: "https://agent.example.test/profile",
            clientId: client,
            userId: "usr_a",
            accountId: account,
            scopes,
            accessTokenHash: "access-" + id,
            refreshTokenHash: "refresh-" + id,
            accessTokenExpiresAt: FAR,
            refreshTokenExpiresAt: FAR,
            grantedAt: BEFORE,
          }),
        );
        await regrant(id, "updated_at=$2", [BEFORE]);
      };
      /** Changes a grant's row, which only a command may do. */
      const regrant = (id: string, set: string, values: unknown[] = []) =>
        change("identity", `UPDATE ${GRANTS} SET ${set} WHERE authorization_id=$1`, [id, ...values]);
      /** A grant with two payment methods saved under it and two deliveries that wait for it alone. */
      const furnished = async (id: string) => {
        const account = accountOf(id);
        await grant(id);
        await put("payments", METHODS, [
          method(id + "-default", account, id, { is_default: true }),
          method(id + "-other", account, id),
        ]);
        await put("auth", DELIVERIES, [delivery(id + "-one", account, [id]), delivery(id + "-two", account, [id])]);
      };

      const bindings = new Map<string, RevocationBinding>();
      let attempts = 0;
      /** Asks for a revocation as a session or a token does, without going further. */
      const admit = async (id: string, provenance: "session" | "token" = "session") => {
        const session = provenance === "session";
        const binding: RevocationBinding = {
          attemptId: "00000000-0000-4000-8000-" + String(++attempts).padStart(12, "0"),
          tenantId: session ? "tnt_identity" : "tnt_token",
          accountId: accountOf(id),
          grantId: id,
          userId: session ? "usr_a" : "usr_identity_system",
          sessionId: "sess_" + id,
          provenance,
          reason: session ? "account_consent_revoked" : "token_revocation",
          intent: "revoke",
          contractVersion: 1,
        };
        bindings.set(id, binding);
        await before(async (_, { revocations }) => {
          const context = acting(binding.tenantId, binding.userId, binding.accountId);
          expect(await revocations.admit(binding, context), id).not.toBeNull();
        });
      };
      /** The first `steps` of what follows an admission: the phases, and before two of them what they stand for. */
      const walk = (id: string, steps: number) =>
        before(async (_, { revocations, effects }) => {
          let state = (await revocations.read(bindings.get(id)!))!;
          const { accountId, grantId, revokedAt, operationId } = state;
          const advance = async () => {
            state = await effects.advance(state, state.effectContext);
          };
          const clean = () =>
            effects.cleanup(
              { accountId: accountId as never, agentGrantId: grantId, revokedAt, operationId },
              state.effectContext,
            );
          const exclude = () => effects.exclude({ accountId, grantId });
          for (const step of [advance, clean, advance, exclude, advance, advance].slice(0, steps)) await step();
        });
      /** Goes on with a revocation until a context is out of reach, once it answered `cut`. */
      const stop = (id: string, cut: RegExp) =>
        before(async (side) => {
          const { revocations, effects } = hostOf(side, { without: new Set(), cut });
          const state = (await revocations.read(bindings.get(id)!))!;
          await expect(resumeAgentGrantRevocation(effects, state, state.effectContext), id).rejects.toThrow();
        });
      /** Names the stores that read a grant, which must close its key before Identity may change it. */
      const register = (id: string, consumers: ConfigurationConsumer[]) =>
        before(async (side) => {
          const routes = consumers.map((identity) => ({ identity, pool: side.marketplace }));
          const source = await createIdentityOwnerEpochs(side.identity, routes).source();
          for (const consumer of consumers) await source.registerConsumer(keyOf(id), consumer);
        });

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      /** A native receipt with the names of the grants it failed at, or how many. */
      const named = (receipt: string) => {
        const [pass, ...failed] = receipt.split(/ (?=[0-9a-f]{64}:)/u);
        const codes = new Map<string, string[]>();
        for (const [digest, code] of failed.map((one) => one.split(":") as [string, string]))
          codes.set(code, [...(codes.get(code) ?? []), known.get(digest) ?? "unknown"]);
        const listed = (ids: string[]) => (ids.length > 12 ? String(ids.length) : ids.sort().join(" "));
        return [pass, ...[...codes].sort().map(([code, ids]) => `${code}: ${listed(ids)}`)].join(" | ");
      };
      /** How far the revocations of a phase have come. */
      const reached = async (phase: string, side = native) => {
        const streams = [...known].filter(([, id]) => id.startsWith(phase + "-")).map(([digest]) => digest);
        const last = await all<{ kind: string; count: number }>(
          side.identity,
          `SELECT kind,count(*)::int AS count FROM (SELECT DISTINCT ON (stream_id) split_part(event_type,'agent-grant-revocation.',2) AS kind
            FROM event_store_events WHERE stream_id=ANY($1) ORDER BY stream_id,stream_version DESC) last GROUP BY 1`,
          [streams.map((digest) => "identity.agent-grant-revocation-" + digest)],
        );
        const order = ({ kind }: { kind: string }) => PHASES.indexOf(kind);
        return last
          .sort((a, b) => order(a) - order(b))
          .map(({ kind, count }) => `${kind} ${count}`)
          .join(", ");
      };

      const spans: Span[] = [];
      const timed = async <T>(pass: () => Promise<T>) => {
        const from = Date.now();
        try {
          return await pass();
        } finally {
          spans.push({ from, to: Date.now() });
        }
      };
      const parity = async (tag: string) => {
        expect(await rowsOf(native, spans), tag).toEqual(await rowsOf(inc, spans));
        for (const side of sides) expect(await oddities(side), tag).toEqual([]);
      };
      /** Makes every open revocation due, in the order they were admitted. */
      const comeDue = async () => {
        await change(
          "identity",
          `UPDATE ${WORK} SET next_attempt_at=$1::timestamptz+position*interval '1 second' WHERE completed=false`,
          [BEFORE],
        );
      };
      const scheduled = () => native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      /** Nothing more is to come of what is left. */
      const settle = () => change("identity", `UPDATE ${WORK} SET completed=true WHERE completed=false`);
      const ts = async (side = inc, without: readonly ContextName[] = []) => {
        const { recover } = hostOf(side, { without: new Set(without) });
        try {
          const { processed } = await timed(() =>
            leased(side.control, "recovery-incumbent", () => recover({} as never)),
          );
          return "processed " + processed;
        } catch (error) {
          const said = error instanceof Error ? error.message : "";
          return said === "agent_grant_revocation_recovery_pending" ? "pending" : "failed";
        }
      };

      await withProbe(config, passwords, async (start) => {
        const probe = (input?: ProbeInput) => timed(() => start(input).receipt);
        /** The native job and the incumbent's over the same revocations. */
        const both = async (tag: string, { without = [] as ContextName[], due = true } = {}) => {
          if (due) await comeDue();
          await scheduled();
          await drainWakes();
          const ran = named(await probe({ without }));
          const woke = await drainWakes();
          const processed = await ts(inc, without);
          expect(woke, tag).toEqual(await drainWakes());
          note(tag, ran, processed, await reached(tag[0]!));
          await parity(tag);
        };

        // One worker runs the job at a time, at most once in its interval, and only once recovery is turned on.
        note("a-contended", await leased(native.control, "another-worker", () => probe()));
        for (const id of ["a-reasonless", "a-precise"]) await furnished(id);
        await regrant("a-reasonless", "status='revoked',revoked_at='2026-12-19T08:00:00Z'");
        await regrant(
          "a-precise",
          "status='revoked',revoked_at='2026-12-19T08:00:00.123456Z',revocation_reason='token_revocation'",
        );
        await work("a-reasonless");
        // A grant may hold any text as its reason, and a record may not.
        const held = {
          empty: "",
          blank: " \n\t\u00a0",
          long: "r".repeat(300),
          pair: "r".repeat(127) + "\u{1f600}rest",
        };
        for (const [id, reason] of Object.entries(held)) {
          await furnished("a-reason-" + id);
          await regrant("a-reason-" + id, "status='revoked',revoked_at='2026-12-19T08:00:00Z',revocation_reason=$2", [
            reason,
          ]);
          await work("a-reason-" + id);
        }
        await both("a-dormant");
        note("a-again", await probe());
        note("a-shorter", await probe({ interval: 60_000 }));
        await put("identity", "identity_agent_grant_dormant_requests", [
          { request_id: "00000000-0000-4000-9000-000000000001", instance_id: "an-older-release" },
        ]);
        const deployment = acting("tnt_identity", "usr_identity_deployment", "acc_identity_deployment");
        await before((_, { revocations }) =>
          revocations.activate(proof, deployment, { revalidate: () => Promise.resolve(proof) }),
        );
        const support = (version: number) =>
          change(
            "identity",
            "UPDATE event_store_events SET payload=jsonb_set(payload,'{supportVersion}',to_jsonb($1::int)) WHERE stream_id=$2",
            [version, RELEASE],
          );
        await support(2);
        await both("a-tampered");
        await support(1);
        // The first change of a grant names the store that owns it.
        await change("identity", "DELETE FROM event_configuration_store_identity");
        await both("a-adopted");
        await change("identity", "UPDATE event_configuration_store_identity SET incarnation='identity-1'");
        await both("a-none");
        console.info("a: schedule, activation and adoption");

        // However it was asked for, and whatever the grant had.
        for (const id of ["b-session", "b-token", "b-revoked", "b-twice", "b-marked-early", "b-marked-late"])
          await furnished(id);
        await regrant(
          "b-revoked",
          "status='revoked',revoked_at='2026-12-19T08:00:00Z',revocation_reason='account_consent_revoked'",
        );
        await put("payments", "payments_revoked_agent_grants", [
          {
            account_id: accountOf("b-marked-early"),
            agent_grant_id: "b-marked-early",
            revoked_at: "2026-12-01T00:00:00Z",
          },
          {
            account_id: accountOf("b-marked-late"),
            agent_grant_id: "b-marked-late",
            revoked_at: "2026-12-21T00:00:00Z",
          },
        ]);
        await grant("b-bare");
        for (const id of ["b-session", "b-revoked", "b-marked-early", "b-marked-late", "b-bare"]) await admit(id);
        await admit("b-token", "token");
        await admit("b-twice", "token");
        await admit("b-twice");

        await grant("b-cards");
        const cards = accountOf("b-cards");
        await grant("b-cards-sibling", { account: cards });
        const card = (id: string, own: Row = {}, of: string | null = "b-cards") => method("card-" + id, cards, of, own);
        await put("payments", METHODS, [
          card("default", { is_default: true, provider_fingerprint: "fp_1" }),
          card("unready", { readiness: "setup-required", provider_customer_reference: null }),
          card("odd", {
            display_label: 'Visa "\u00e9\u{1f4b3}" <b>\\',
            provider_fingerprint: "",
            confirmation_experience: "trusted-payment-step",
          }),
          card("credit", { payment_method_category: "platform-credit", provider_fingerprint: "fp_2" }),
          // Removed at the very time of this revocation, as by a pass that was cut short.
          card("removed-now", { readiness: "removed", removed_at: BEFORE, updated_at: "2026-12-01T00:00:00Z" }),
          card("removed-half", { readiness: "removed", is_default: true, updated_at: "2026-12-01T00:00:00Z" }),
          card("removed-untimed", { readiness: "removed", updated_at: "2026-12-01T00:00:00Z" }),
          card("removed-earlier", { readiness: "removed", removed_at: "2026-12-01T00:00:00Z" }),
          card("timed", { removed_at: "2026-12-01T00:00:00Z" }),
          card("blank-customer", { provider_customer_reference: " \u00a0" }, null),
          card("own-bank", { payment_method_category: "bank-account", provider_fingerprint: "fp_3" }, null),
          card(
            "sibling",
            { created_at: "2026-12-01T00:00:00.123456Z", updated_at: "2026-12-02T00:00:00.654321Z" },
            "b-cards-sibling",
          ),
          method("card-elsewhere", "acc_elsewhere", "b-cards"),
        ]);
        await put("payments", "payments_saved_checkout_instrument_audit", [
          {
            audit_id: "audit_agent_grant_revoked_b-cards_card-removed-now",
            instrument_id: "card-removed-now",
            account_id: cards,
            action: "agent-grant-revoked",
            reason: "b-cards",
            created_at: "2026-12-01T00:00:00Z",
          },
        ]);
        await admit("b-cards");

        // A method whose row names no grant belongs to the one that asked for its latest setup.
        await grant("b-setup");
        const setups = accountOf("b-setup");
        await grant("b-setup-sibling", { account: setups });
        const setupOf = (consent: string, grant: string | null, own: Row = {}): Row => ({
          setup_reference_id: "setup-" + consent,
          account_id: setups,
          agent_grant_id: grant,
          provider: "stripe",
          provider_customer_reference: "cus_" + setups,
          processor_setup_reference: "seti_" + consent,
          processor_status: "succeeded",
          consent_id: consent,
          consent_text: "Agreed.",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          completed_at: "2026-12-02T00:00:00Z",
          ...own,
        });
        await put("payments", "payments_saved_checkout_setup_sessions", [
          setupOf("own", "b-setup"),
          setupOf("audited", "b-setup"),
          setupOf("elsewhere", "b-setup", { account_id: "acc_elsewhere" }),
          setupOf("sibling", "b-setup-sibling"),
          setupOf("person", null),
          setupOf("again-own", "b-setup"),
          setupOf("again-sibling", "b-setup-sibling", { completed_at: "2026-12-03T00:00:00Z" }),
          setupOf("open-own", "b-setup", { completed_at: null, created_at: "2026-12-04T00:00:00Z" }),
          setupOf("open-sibling", "b-setup-sibling"),
          setupOf("newer-own", "b-setup", { created_at: "2026-12-01T12:00:00Z" }),
          setupOf("newer-sibling", "b-setup-sibling"),
        ]);
        const byConsent = (consent: string, own: Row = {}) =>
          method("setup-" + consent, setups, null, { consent_id: consent, ...own });
        await put("payments", METHODS, [
          byConsent("own", { is_default: true }),
          byConsent("audited", { consent_id: null }),
          byConsent("only-default-audit", { consent_id: null }),
          byConsent("elsewhere"),
          byConsent("sibling"),
          byConsent("person"),
          byConsent("again-own"),
          byConsent("open-own"),
          byConsent("newer-own"),
          byConsent("unknown"),
          method("setup-removed", setups, null, {
            consent_id: "own",
            readiness: "removed",
            removed_at: "2026-12-05T00:00:00Z",
          }),
        ]);
        const audited = (id: string, instrument: string, action: string, reason: string): Row => ({
          audit_id: "audit-" + id,
          instrument_id: "setup-" + instrument,
          account_id: setups,
          action,
          reason,
          created_at: "2026-12-02T00:00:00Z",
        });
        await put("payments", "payments_saved_checkout_instrument_audit", [
          audited("audited", "audited", "setup-webhook-saved", "audited"),
          audited("default", "only-default-audit", "default-changed", "audited"),
          audited("again", "again-own", "setup-completed", "again-sibling"),
          audited("open", "open-own", "setup-completed", "open-sibling"),
          audited("newer", "newer-own", "setup-completed", "newer-sibling"),
        ]);
        await admit("b-setup");

        // More methods than one event can tell of.
        await furnished("b-wallet");
        const wallet = accountOf("b-wallet");
        const gone = { readiness: "removed", removed_at: "2026-12-01T00:00:00Z" };
        await put("payments", METHODS, [
          ...numbered("wallet-kept-", 150).map((id) => method(id, wallet, null, { provider_fingerprint: id })),
          ...numbered("wallet-gone-", 150).map((id) =>
            method(id, wallet, null, { ...gone, display_label: '\u00e9\u{1f4b3}"'.repeat(8) }),
          ),
        ]);
        await admit("b-wallet");

        await grant("b-mail");
        const mail = accountOf("b-mail");
        await grant("b-mail-sibling", { account: mail });
        await grant("b-mail-other-client", { account: mail, client: "client_b" });
        await grant("b-mail-no-orders", { account: mail, scopes: ["dev.ucp.shopping.checkout"] });
        await grant("b-mail-ended", { account: mail });
        await regrant("b-mail-ended", "status='revoked',revoked_at='2026-12-19T08:00:00Z'");
        const many = ["b-mail", ...numbered("absent-", 498), "b-mail-sibling"];
        await put("auth", DELIVERIES, [
          delivery("mail-own", mail, ["b-mail"]),
          delivery("mail-shared", mail, ["b-mail", "b-mail-sibling"]),
          delivery("mail-sibling", mail, ["b-mail-sibling"]),
          delivery("mail-other-client", mail, ["b-mail", "b-mail-other-client"]),
          delivery("mail-to-other-client", mail, ["b-mail", "b-mail-other-client"], { client_id: "client_b" }),
          delivery("mail-no-orders", mail, ["b-mail", "b-mail-no-orders"]),
          delivery("mail-ended", mail, ["b-mail", "b-mail-ended"]),
          delivery("mail-unnamed", mail, null),
          delivery("mail-nobody", mail, []),
          delivery("mail-repeated", mail, ["b-mail", "b-mail-sibling", "b-mail-sibling"]),
          delivery("mail-500", mail, many),
          delivery("mail-501", mail, [...many, "absent-last"]),
          delivery("mail-sending", mail, ["b-mail"], { status: "sending" }),
          delivery("mail-sent", mail, ["b-mail"], { status: "sent" }),
          delivery("mail-failed", mail, ["b-mail"], { status: "failed" }),
          delivery("mail-retried", mail, ["b-mail"], { next_attempt_at: FAR }),
          delivery("mail-elsewhere", "acc_elsewhere", ["b-mail"]),
        ]);
        await admit("b-mail");
        await both("b-effects");
        const told = "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id=$1";
        const lists = await all<{ count: number }>(native.payments, told, ["payments.checkout-affordances-" + wallet]);
        note("b-wallet", "events " + lists[0]!.count);
        const taken = await all<{ id: string }>(
          native.payments,
          `SELECT instrument_id AS id FROM ${METHODS} WHERE account_id=$1 AND agent_grant_id='b-setup' ORDER BY 1`,
          [setups],
        );
        note("b-setup", taken.map(({ id }) => id).join(", "));
        console.info("b: admissions, payment methods and deliveries");

        // Cut short after any step, or in the middle of one.
        for (const [step, id] of [
          "c-admitted",
          "c-identity",
          "c-cleaned",
          "c-payments",
          "c-excluded",
          "c-webhook",
          "c-over",
        ].entries()) {
          await furnished(id);
          await admit(id);
          await walk(id, step);
        }
        await change("identity", `UPDATE ${WORK} SET completed=false WHERE grant_id='c-over'`);
        for (const [id, cut] of [
          ["c-marked", /INTO payments_revoked_agent_grants/u],
          ["c-one-removed", /UPDATE payments_saved_checkout_instruments/u],
          ["c-unpublished", /ORDER BY is_default DESC/u],
          ["c-one-ended", /UPDATE identity_agent_webhook_deliveries/u],
        ] as const) {
          await furnished(id);
          await admit(id);
          await stop(id, cut);
        }
        note("c-before", await reached("c"));
        await both("c-resumed");
        await settle();
        console.info("c: every point a revocation can stop at");

        // What neither may go on with, beside one that ends: nothing is recorded for it, and it is tried again.
        const refused: Record<string, (id: string) => Promise<unknown>> = {
          "d-other-cleanup": async (id) => {
            await walk(id, 1);
            const other = { accountId: accountOf(id), agentGrantId: id, revokedAt: BEFORE };
            await forge("payments", cleanupOf(id), 0, [
              [CLEANED, { ...other, operationId: "00000000-0000-4000-8000-999999999999" }],
            ]);
          },
          "d-two-cleanups": async (id) => {
            await walk(id, 1);
            const own = {
              accountId: accountOf(id),
              agentGrantId: id,
              revokedAt: BEFORE,
              operationId: bindings.get(id)!.attemptId,
            };
            await forge("payments", cleanupOf(id), 0, [
              [CLEANED, own],
              [CLEANED, own],
            ]);
          },
          "d-history": (id) =>
            forge("identity", revocationOf(id), 1, [["identity.agent-grant-revocation.unknown", {}]]),
          "d-tenant": async (id) => {
            await walk(id, 1);
            await change(
              "identity",
              "UPDATE event_store_events SET tenant_id='tnt_other' WHERE stream_id=$1 AND stream_version=2",
              [revocationOf(id)],
            );
          },
          "d-no-grant": (id) => change("identity", `DELETE FROM ${GRANTS} WHERE authorization_id=$1`, [id]),
          "d-other-time": (id) => regrant(id, "status='revoked',revoked_at='2026-12-18T00:00:00Z'"),
          "d-suspended": (id) => regrant(id, "status='suspended'"),
          "d-active-again": async (id) => {
            await walk(id, 1);
            await regrant(id, "status='active',revoked_at=NULL");
          },
        };
        for (const [id, spoil] of Object.entries(refused)) {
          await furnished(id);
          await admit(id);
          await spoil(id);
        }
        // Work that no admission stands behind.
        for (const id of ["d-active", "d-untimed"]) {
          await grant(id);
          await work(id);
        }
        await regrant("d-untimed", "status='revoked'");
        await work("d-unknown");
        await furnished("d-healthy");
        await admit("d-healthy");
        note("d-before", await reached("d"));
        await both("d-refused");
        await settle();
        console.info("d: refusals");

        // Fifty that cannot be read keep nobody else waiting for longer than a lease.
        const poisoned = numbered("e-", 50);
        for (const id of [...poisoned, "e-healthy"]) {
          await grant(id);
          await admit(id);
        }
        for (const id of poisoned)
          await forge("identity", revocationOf(id), 1, [["identity.agent-grant-revocation.unknown", {}]]);
        await both("e-poisoned");
        await both("e-next", { due: false });
        await settle();
        console.info("e: isolation");

        // More deliveries than are read at a time.
        await furnished("f-many");
        await grant("f-many-sibling", { account: accountOf("f-many") });
        await put(
          "auth",
          DELIVERIES,
          numbered("f-", 1200).map((id, n) =>
            delivery(id, accountOf("f-many"), [["f-many"], ["f-many", "f-many-sibling"]][n % 3] ?? null),
          ),
        );
        await admit("f-many");
        await both("f-many");
        await change("auth", `DELETE FROM ${DELIVERIES} WHERE delivery_id LIKE 'f-%'`);
        console.info("f: pages of deliveries");

        // A store that read a grant closes its key first.
        const elsewhere: ConfigurationConsumer = { storeId: "elsewhere", incarnation: "elsewhere-1" };
        const replaced: ConfigurationConsumer = { ...MARKETPLACE, incarnation: "marketplace-0" };
        const readers: Record<string, ConfigurationConsumer[]> = {
          "g-read": [MARKETPLACE],
          "g-rotated": [MARKETPLACE],
          "g-unreceipted": [MARKETPLACE],
          "g-receipted": [MARKETPLACE],
          "g-elsewhere": [elsewhere],
          "g-first": [MARKETPLACE, elsewhere],
          "g-last": [elsewhere, MARKETPLACE],
          "g-replaced": [replaced],
        };
        for (const [id, consumers] of Object.entries(readers)) {
          await furnished(id);
          await register(id, consumers);
        }
        await before((_, { linked }) =>
          linked.rotateRefreshToken({
            refreshTokenHash: "refresh-g-rotated",
            newAccessTokenHash: "access-g-rotated-2",
            newRefreshTokenHash: "refresh-g-rotated-2",
            accessTokenExpiresAt: FAR,
            refreshTokenExpiresAt: FAR,
            refreshedAt: BEFORE,
          }),
        );
        await regrant("g-rotated", "updated_at=$2", [BEFORE]);
        for (const id of ["g-unreceipted", "g-receipted"])
          await before(async (_, { epochs }) => {
            const source = await epochs.source();
            await source.beginClosure(keyOf(id));
            expect((await source.driveClosure(keyOf(id))).pendingConsumers).toEqual([]);
          });
        // Marketplace closed the key, and Identity was never told.
        const own = "role='source' AND key='delegation/g-unreceipted'";
        await change("identity", `DELETE FROM event_configuration_guard_history WHERE ${own} AND sequence=3`);
        await change(
          "identity",
          `UPDATE event_configuration_journal_heads SET sequence=2,digest=(SELECT digest FROM event_configuration_guard_history WHERE ${own} AND sequence=2) WHERE ${own}`,
        );
        const captured = new Map<Side, ConfigurationEpochGrant>();
        await before(async (side, { epochs }) => {
          captured.set(side, await (await epochs.source()).captureGrant(keyOf("g-read"), MARKETPLACE));
        });
        /** What Marketplace decides on the strength of the grant it read. */
        const relyOnGrant = (side: Side, streamId: string) =>
          createPostgresEventStore({ pool: side.marketplace }).appendToStreams!([
            {
              streamId,
              expectedVersion: 0,
              context: acting("tnt_identity", "usr_a", accountOf("g-read")),
              events: [{ eventType: "marketplace.fixture.decided", payload: {} }],
              configurationGrants: [captured.get(side)!],
            },
          ]);
        await before((side) => relyOnGrant(side, "marketplace.fixture-while-active"));
        for (const id of Object.keys(readers)) await admit(id);
        await both("g-closures");
        for (const side of sides)
          await expect(relyOnGrant(side, "marketplace.fixture-once-revoked")).rejects.toMatchObject({
            code: "concurrency_conflict",
          });
        // Asked once more, the native job adds nothing about a key that is still closing.
        await comeDue();
        await scheduled();
        note("g-again", named(await probe()));
        await comeDue();
        await settle();
        await parity("g-again");
        // Marketplace without a name of its own could be any store.
        await furnished("g-unnamed");
        await register("g-unnamed", [MARKETPLACE]);
        await admit("g-unnamed");
        await change("marketplace", "DELETE FROM event_configuration_store_identity");
        await both("g-unnamed");
        await put("marketplace", "event_configuration_store_identity", [
          { singleton: true, store_id: MARKETPLACE.storeId, incarnation: MARKETPLACE.incarnation },
        ]);
        await both("g-named");
        console.info("g: closures");

        // A context out of reach stops only what needs it.
        for (const id of ["h-start", "h-paid", "h-read"]) await furnished(id);
        await register("h-read", [MARKETPLACE]);
        for (const id of ["h-start", "h-paid", "h-read"]) await admit(id);
        await walk("h-paid", 3);
        await both("h-no-marketplace-no-payments", { without: ["marketplace", "payments"] });
        await both("h-no-auth", { without: ["auth"] });
        await both("h-all");
        console.info("h: contexts out of reach");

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
        /** Waits until so many sessions of the native job, and of the fixture, wait for a lock. */
        const waiting = (count: number, others = 0) =>
          vi.waitFor(
            async () => {
              const rows = await all(
                pools.admin!,
                `SELECT count(*) FILTER (WHERE usename LIKE 'revocation_recovery_%')::int AS native,count(*) FILTER (WHERE usename=current_user)::int AS others
                  FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`,
              );
              expect(rows).toEqual([{ native: count, others }]);
            },
            { timeout: 4_000, interval: 25 },
          );
        /** What came of a native pass that waited in Payments, in its first grant's transaction, for `meanwhile`. */
        const heldUp = (
          meanwhile: (pass: Pass) => Promise<unknown>,
          lock = "LOCK TABLE payments_revoked_agent_grants IN EXCLUSIVE MODE",
        ) =>
          timed(async () => {
            await comeDue();
            await scheduled();
            const { receipt } = await holding(native.payments, lock, async () => {
              const pass = start();
              const receipt = pass.receipt.catch(() => "killed");
              await waiting(1);
              await meanwhile(pass);
              return { receipt };
            });
            return receipt;
          });

        // The API goes on with six revocations while the job does.
        const together = numbered("i-together-", 6);
        for (const id of together) {
          await furnished(id);
          await admit(id);
        }
        const asked: Promise<unknown>[] = [];
        const raced = await heldUp(async () => {
          const { revocations, effects } = hosts.get(native)!;
          asked.push(
            Promise.allSettled(
              together.map(async (id) => {
                const state = (await revocations.read(bindings.get(id)!))!;
                return resumeAgentGrantRevocation(effects, state, state.effectContext);
              }),
            ),
          );
          await waiting(1, 6);
          note("i-second", await start().receipt);
        });
        await Promise.all(asked);
        // Which of them recorded a step is a matter of chance, and what is recorded is not.
        expect(named(raced)).toMatch(/^ran 6 \d \d(?: \| record-(?:refused|unavailable): .*)?$/u);
        await comeDue();
        await scheduled();
        expect(await probe()).toMatch(/^ran (\d) \1 \d$/u);
        note("i-together", await ts(), await reached("i"));
        await parity("i-together");

        // Killed, or without its lease, in the middle of a transaction: that one is undone.
        const cutOff = async (id: string, end: (pass: Pass) => Promise<unknown>) => {
          await furnished(id);
          await admit(id);
          const ended = await heldUp(end);
          await vi.waitFor(async () => {
            const left = "SELECT 1 FROM pg_stat_activity WHERE usename LIKE 'revocation_recovery_%'";
            expect(await all(pools.admin!, left)).toEqual([]);
          });
          await native.control.query("DELETE FROM platform_control_leases");
          note(id, ended, await ts(inc, ["payments"]), await reached("i"));
          await parity(id);
          await both(id + "-after");
        };
        await cutOff("i-killed", async (pass) => pass.kill());
        await cutOff("i-stolen", async () => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        });

        // Somebody holds every grant: the pass gives up in time, and what it had no time for is due at once.
        for (const id of numbered("i-locked-", 7)) {
          await furnished(id);
          await admit(id);
        }
        await comeDue();
        await scheduled();
        const everyGrant = `SELECT 1 FROM ${GRANTS} WHERE authorization_id LIKE 'i-locked-%' FOR UPDATE`;
        const ran = named(await holding(native.identity, everyGrant, () => probe()));
        const due = await all<{ grant_id: string }>(
          native.identity,
          `SELECT grant_id FROM ${WORK} WHERE completed=false AND next_attempt_at<=now() ORDER BY 1`,
        );
        note("i-locked", ran, "due: " + due.map(({ grant_id }) => grant_id).join(" "));
        await both("i-unlocked");
        console.info("i: concurrency, crash and lost lease");

        // Either finishes what the other began, on the same rows.
        for (const id of ["j-1-paid", "j-1-read", "j-2-paid", "j-2-read"]) {
          await furnished(id);
          if (id.endsWith("read")) await register(id, [MARKETPLACE]);
        }
        const unreachable = ["payments", "marketplace"] as const;
        for (const id of ["j-1-paid", "j-1-read"]) await admit(id);
        await comeDue();
        note("j-incumbent-began", await ts(native, unreachable), await ts(inc, unreachable), await reached("j"));
        await parity("j-incumbent-began");
        await both("j-native-ended");
        for (const id of ["j-2-paid", "j-2-read"]) await admit(id);
        await both("j-native-began", { without: [...unreachable] });
        await comeDue();
        note("j-incumbent-ended", await ts(native), await ts(inc), await reached("j"));
        await parity("j-incumbent-ended");
        // The incumbent's API reads what the native job recorded.
        for (const id of ["j-1-read", "j-2-read"]) {
          const { revocations, epochs, linked } = hosts.get(native)!;
          expect(await revocations.readProgress(accountOf(id), id)).toBe("completed");
          expect(await revocations.read(bindings.get(id)!)).toMatchObject({
            grantId: id,
            phase: "completed",
            version: 5,
          });
          expect(await (await epochs.source()).status(keyOf(id))).toMatchObject({ status: "OPEN", epoch: 1 });
          expect(await linked.resolveAccessToken("access-" + id)).toBeNull();
          expect(await linked.resolveToken("refresh-" + id)).toBeNull();
        }
        console.info("j: handover and handback");

        // Payments holds an account's lock while it changes its methods, and so does the job.
        const accountLock = (id: string) =>
          `SELECT pg_advisory_xact_lock(hashtextextended('payments:account:${accountOf(id)}',0))`;
        // One that is being saved as the pass begins is removed with the others.
        await furnished("k-saved");
        await admit("k-saved");
        const late = method("k-saved-late", accountOf("k-saved"), "k-saved");
        const columns = Object.keys(late).join();
        const save = `INSERT INTO ${METHODS} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${METHODS},$1::jsonb)`;
        await inc.payments.query(save, [JSON.stringify(late)]);
        await comeDue();
        await scheduled();
        const saver = await native.payments.connect();
        try {
          await saver.query("BEGIN");
          await saver.query(accountLock("k-saved"));
          await saver.query(save, [JSON.stringify(late)]);
          const pass = probe();
          await waiting(1);
          await saver.query("COMMIT");
          note("k-saved", named(await pass), await ts(), await reached("k"));
        } finally {
          await saver.query("ROLLBACK");
          saver.release();
        }
        await parity("k-saved");
        // Whoever would tell of the methods next waits until this list is told.
        await furnished("k-told");
        const list = "payments.checkout-affordances-" + accountOf("k-told");
        await forge("payments", list, 0, [["payments.checkout-affordances-published", { fixture: "earlier" }]]);
        await admit("k-told");
        const published = async (db: PgQueryable) => (await all<{ count: number }>(db, told, [list]))[0]!.count;
        let next: Promise<number> | undefined;
        const telling = await heldUp(async () => {
          expect(await published(native.payments)).toBe(1);
          next = withPgTransaction(native.payments, async (db) => {
            await db.query(accountLock("k-told"));
            return published(db);
          });
          await waiting(1, 1);
        }, `SELECT 1 FROM event_store_streams WHERE stream_id='${list}' FOR UPDATE`);
        note("k-told", named(telling), "next saw " + (await next), await ts(), await reached("k"));
        await parity("k-told");
        // Held for longer than the job waits, an account is left for a later pass.
        for (const id of ["k-held", "k-other"]) {
          await furnished(id);
          await admit(id);
        }
        await comeDue();
        await scheduled();
        note("k-held", named(await holding(native.payments, accountLock("k-held"), () => probe())), await reached("k"));
        await comeDue();
        await scheduled();
        note("k-released", named(await probe()), await ts(), await reached("k"));
        await parity("k-released");
        // It holds the account while it removes the methods too.
        await furnished("k-removed");
        await admit("k-removed");
        const removing = await heldUp(
          async () => {
            const free = accountLock("k-removed").replace("pg_advisory", "pg_try_advisory") + " AS free";
            expect(await all(native.payments, free)).toEqual([{ free: false }]);
          },
          `SELECT 1 FROM ${METHODS} WHERE account_id='${accountOf("k-removed")}' FOR UPDATE`,
        );
        note("k-removed", named(removing), await ts(), await reached("k"));
        await parity("k-removed");
        console.info("k: an account's payment methods");

        // Every revocation recorded as complete is: no access, no payment method, no delivery left to it alone.
        for (const of of ["native", "incumbent"])
          expect(
            await all(
              pools.admin!,
              `WITH ended AS (SELECT payload->>'accountId' AS account,payload->>'grantId' AS id FROM ${of}_identity.event_store_events
                  WHERE event_type='identity.agent-grant-revocation.completed')
                SELECT id FROM ended LEFT JOIN ${of}_identity.${GRANTS} g ON g.account_id=account AND g.authorization_id=id
                WHERE g.status IS DISTINCT FROM 'revoked' OR g.revoked_at IS NULL
                  OR NOT EXISTS (SELECT FROM ${of}_payments.payments_revoked_agent_grants r WHERE r.account_id=account AND r.agent_grant_id=id)
                  OR EXISTS (SELECT FROM ${of}_payments.${METHODS} m WHERE m.account_id=account AND m.agent_grant_id=id AND m.readiness<>'removed')
                  OR EXISTS (SELECT FROM ${of}_auth.${DELIVERIES} d WHERE d.account_id=account AND d.status='pending' AND (d.grant_ids IS NULL OR d.grant_ids ? id)
                    AND NOT EXISTS (SELECT FROM ${of}_identity.${GRANTS} s WHERE s.account_id=account AND s.client_id=d.client_id AND s.status='active'
                      AND s.scopes ? $1 AND d.grant_ids ? s.authorization_id))`,
              [READS_ORDERS],
            ),
          ).toEqual([]);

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
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// How many revocations the native job leased, ended and took further, and which it failed at by why; what the
// incumbent made of the same ones; and how far the phase's revocations came, on both.
const RECEIPTS = [
  "a-contended=contended",
  "a-dormant=ran 0 0 0 | processed 0 | ",
  "a-again=not due",
  "a-shorter=not due",
  "a-tampered=item refused | failed | ",
  "a-adopted=ran 6 6 6 | processed 6 | completed 6",
  "a-none=ran 0 0 0 | processed 0 | completed 6",
  "b-effects=ran 11 11 11 | processed 11 | completed 11",
  "b-wallet=events 5",
  "b-setup=setup-audited, setup-newer-own, setup-own",
  "c-before=admitted 1, identity-terminal 5, payments-terminal 3, webhook-excluded 1, completed 1",
  "c-resumed=ran 11 11 10 | processed 11 | completed 11",
  "d-before=unknown 1, admitted 4, identity-terminal 4",
  "d-refused=ran 12 1 1 | record-refused: d-active d-active-again d-history d-no-grant d-other-cleanup d-other-time d-suspended d-tenant d-two-cleanups d-unknown d-untimed | pending | unknown 1, admitted 3, identity-terminal 4, completed 1",
  "e-poisoned=ran 50 0 0 | record-refused: 50 | pending | unknown 50, admitted 1",
  "e-next=ran 1 1 1 | processed 1 | unknown 50, completed 1",
  "f-many=ran 1 1 1 | processed 1 | completed 1",
  "g-closures=ran 8 4 4 | closure-pending: g-elsewhere g-first g-last g-replaced | pending | admitted 4, completed 4",
  "g-again=ran 4 0 0 | closure-pending: g-elsewhere g-first g-last g-replaced",
  "g-unnamed=ran 1 0 0 | closure-pending: g-unnamed | pending | admitted 5, completed 4",
  "g-named=ran 1 1 1 | processed 1 | admitted 4, completed 5",
  "h-no-marketplace-no-payments=ran 3 1 1 | closure-pending: h-read | record-unavailable: h-start | pending | admitted 1, identity-terminal 1, completed 1",
  "h-no-auth=ran 2 0 0 | record-unavailable: h-read h-start | pending | payments-terminal 2, completed 1",
  "h-all=ran 2 2 2 | processed 2 | completed 3",
  "i-second=contended",
  "i-together=processed 6 | completed 6",
  "i-killed=killed | pending | identity-terminal 1, completed 6",
  "i-killed-after=ran 1 1 1 | processed 1 | completed 7",
  "i-stolen=lease lost | pending | identity-terminal 1, completed 7",
  "i-stolen-after=ran 1 1 1 | processed 1 | completed 8",
  "i-locked=ran 7 0 0 | record-unavailable: i-locked-1 i-locked-2 i-locked-3 i-locked-4 i-locked-5 | due: i-locked-6 i-locked-7",
  "i-unlocked=ran 7 7 7 | processed 7 | completed 15",
  "j-incumbent-began=pending | pending | admitted 1, identity-terminal 1",
  "j-native-ended=ran 2 2 2 | processed 2 | completed 2",
  "j-native-began=ran 2 0 0 | closure-pending: j-2-read | record-unavailable: j-2-paid | pending | admitted 1, identity-terminal 1, completed 2",
  "j-incumbent-ended=processed 2 | processed 2 | completed 4",
  "k-saved=ran 1 1 1 | processed 1 | completed 1",
  "k-told=ran 1 1 1 | next saw 2 | processed 1 | completed 2",
  "k-held=ran 2 1 1 | record-unavailable: k-held | identity-terminal 1, completed 3",
  "k-released=ran 1 1 1 | processed 2 | completed 4",
  "k-removed=ran 1 1 1 | processed 1 | completed 5",
];
