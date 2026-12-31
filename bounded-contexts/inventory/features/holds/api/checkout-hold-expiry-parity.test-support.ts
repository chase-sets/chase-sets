import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, vi } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
} from "@chase-sets/bounded-context-runtime";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as inventoryModule } from "../../../index";

const name = "inventory_checkout_hold_expiry_runner_parity";
/** Who the native job signs in as, and the one schema each of them may use. */
const logins = {
  target: { role: "hold_expiry_target_writer", schema: "hold_expiry_native" },
  control: { role: "hold_expiry_lease_writer", schema: "hold_expiry_control" },
  // Where a request that reserved an item's stock says how it ended.
  requests: { role: "hold_expiry_request_writer", schema: "hold_expiry_requests" },
} as const;
const schemas = {
  native: logins.target.schema,
  control: logins.control.schema,
  requests: logins.requests.schema,
  inc: "hold_expiry_incumbent",
  otherRequests: "hold_expiry_other_requests",
} as const;
type Passwords = Readonly<Record<keyof typeof logins, string>>;
type Row = Readonly<Record<string, unknown>>;

export function configuration() {
  const url = process.env.INVENTORY_CHECKOUT_HOLD_EXPIRY_RUNNER_URL,
    marker = process.env.INVENTORY_CHECKOUT_HOLD_EXPIRY_RUNNER_MARKER,
    binary = process.env.INVENTORY_CHECKOUT_HOLD_EXPIRY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_CHECKOUT_HOLD_EXPIRY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && new RegExp(`^postgresql://${name}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${name}$`, "u").test(url)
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
    throw new Error("invalid checkout hold expiry runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

export const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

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
    async query<T>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<T>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

export async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const secret = () => randomBytes(32).toString("hex");
  const passwords: Passwords = { target: secret(), control: secret(), requests: secret() };
  await withPgTransaction(raw, async (db) => {
    const fresh = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [
        name,
        "inventory-checkout-hold-expiry-runner-parity:" + marker,
        Object.values(logins).map(({ role }) => role),
        major,
      ],
    );
    expect(fresh.rows).toEqual([{ fresh: true }]);
    for (const schema of Object.values(schemas)) await db.query("CREATE SCHEMA " + schema);
    for (const [login, { role, schema }] of Object.entries(logins)) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[login as keyof Passwords]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const [native, control, requests, inc, otherRequests] = [
    schemaPool(raw, schemas.native),
    schemaPool(raw, schemas.control),
    schemaPool(raw, schemas.requests),
    schemaPool(raw, schemas.inc),
    schemaPool(raw, schemas.otherRequests),
  ];
  for (const db of [native, inc]) await bootstrapContextDatabase(inventoryModule, db);
  await control.query(platformControlPlaneSchemaSql);
  // What Marketplace has of its requests. Migrations create it there, not a schema.
  for (const db of [requests, otherRequests]) {
    await db.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  const { target, control: leases, requests: terminals } = logins;
  await native.query(`GRANT SELECT ON inventory_holds TO ${target.role};
        GRANT SELECT,INSERT ON event_store_events TO ${target.role};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${target.role};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO ${target.role};
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO ${target.role}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${leases.role};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${leases.role}`);
  await requests.query(`GRANT SELECT ON event_configuration_store_identity TO ${terminals.role};
        GRANT SELECT,UPDATE ON event_request_terminals TO ${terminals.role}`);
  return { native, control, requests, inc, otherRequests, passwords };
}

/** One running pass. */
export type Pass = Readonly<{ receipt: () => Promise<string>; crash: () => Promise<void> }>;
export type Start = (owner?: string) => Pass;

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: Passwords,
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "inventory-checkout-hold-expiry-runner-"));
  try {
    const cert = await createCertificates(dir);
    // The file the managed client trusts under RUNNER_TEMP in CI mode.
    const ca = join(dir, "digitalocean-managed-postgres-ca.pem");
    await copyFile(cert.caA, ca);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const login = (of: keyof typeof logins) => {
        const u = new URL(config.url);
        u.username = logins[of].role;
        u.password = passwords[of];
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: ca,
        }).toString();
        return u.href;
      };
      const endpoints = { target: login("target"), control: login("control"), requests: login("requests") };
      await work((owner = "hold-expiry-worker"): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => (result += chunk));
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(JSON.stringify({ ...endpoints, marker: config.marker, interval: 1, owner }));
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("checkout hold expiry runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 400) throw new Error("invalid runner receipt");
            return receipt;
          },
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The incumbent's words for what the native job has a code for. */
const CODES: Readonly<Record<string, string>> = {
  "unhandled variant": "event-unknown",
  "Inventory Item stock account is unavailable.": "stock-owner-unknown",
  "Inventory stock change pending; durable reservation invalidation must settle before application.":
    "stock-change-pending",
};

/** The worker's own job over a copy, told as the native one tells of itself. */
export async function incumbent(db: PgTransactionalPool, requests: PgTransactionalPool) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const inventory = inventoryModule.createServices(createProjectionAwarePool(db), {
    stockReservationConsumerPool: requests,
    draftListingDelivery: { accept: () => Promise.reject(new Error("no draft is delivered here")) },
  });
  const [runner] = inventoryModule.workerJobFactories.createInventoryCheckoutHoldExpiryRunners({
    services: { inventory },
    controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: async () => undefined },
    logger,
  } as never);
  await runner!.runOnce();
  const logged = logger.info.mock.calls[0]?.[1] as
    | { result: { checked: number; expired: number; skipped: number } }
    | undefined;
  const { checked, expired, skipped } = logged?.result ?? { checked: 0, expired: 0, skipped: 0 };
  const problems = logger.warn.mock.calls.map((call) => call[1] as { holdId: string; detail: string });
  const failed = problems.map(({ holdId, detail }) => holdId + "=" + (CODES[detail] ?? detail)).join(" ");
  return `ran ${checked} ${expired + skipped} ${expired} failed ${failed}`;
}

export type Event = readonly [type: string, payload: JsonObject];
type Whose = Readonly<{ tenant?: string; account?: string }>;

export const contextOf = ({ tenant = "tnt_identity", account = "acc_seller" }: Whose = {}) => ({
  tenantId: tenant as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: account as never },
});

export const append = (db: PgTransactionalPool, streamId: string, events: readonly Event[], whose?: Whose) =>
  createPostgresEventStore({ pool: db }).appendToStream({
    streamId,
    expectedVersion: "any",
    context: contextOf(whose),
    events: events.map(([eventType, payload]) => ({ eventType, payload })),
  });

/** Every event of the holds. When one was ended is told from the hold's own time, since the runtimes have clocks of their own. */
export const eventsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,(payload-'expiredAt')::text AS payload,
        performed_by_user_id,for_account_id,trace_id,metadata::text AS metadata,
        CASE WHEN payload ? 'expiredAt' THEN (payload->>'expiredAt')::timestamptz BETWEEN now()-interval '5 minutes' AND recorded_at
          AND payload->>'expiredAt' ~ '^[0-9-]{10}T[0-9:]{8}[.][0-9]{3}Z$' END AS ended_now
      FROM event_store_events WHERE stream_id LIKE 'inventory.hold-%' ORDER BY stream_id COLLATE "C",stream_version`,
  );
/** What was done about the owner keys of the stock, without times. */
export const settledOf = async (db: PgQueryable, requests: PgQueryable) => [
  await all(
    db,
    `SELECT owner_stream_id,status,generation::text,affected_reservation_ids FROM event_owner_stream_invalidations ORDER BY owner_stream_id COLLATE "C"`,
  ),
  await all(
    db,
    "SELECT reservation_id,status,release_status,released_at IS NOT NULL AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
  ),
  await all(requests, "SELECT request_id,status FROM event_request_terminals ORDER BY request_id"),
];
