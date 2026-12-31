import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as fulfillmentModule } from "../../../index";
import { createFulfillmentCarrierEventRetryRunners } from "../../../support/runtime-support/worker-jobs";
import type { CarrierEventRetryProblem, CarrierEventRetryResult } from "../read-model/carrier-event-retry";

const name = "fulfillment_carrier_event_retry_runner_parity";
/** Who the native job signs in as, and the one schema each of them may use. */
const logins = {
  target: { role: "carrier_event_target_writer", schema: "carrier_event_native" },
  control: { role: "carrier_event_lease_writer", schema: "carrier_event_control" },
} as const;
const schemas = {
  native: logins.target.schema,
  control: logins.control.schema,
  inc: "carrier_event_incumbent",
} as const;
type Passwords = Readonly<Record<keyof typeof logins, string>>;
type Row = Readonly<Record<string, unknown>>;

export function configuration() {
  const url = process.env.FULFILLMENT_CARRIER_EVENT_RETRY_RUNNER_URL,
    marker = process.env.FULFILLMENT_CARRIER_EVENT_RETRY_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_CARRIER_EVENT_RETRY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_CARRIER_EVENT_RETRY_RUNNER_PG_MAJOR ?? "18";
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
    throw new Error("invalid carrier event retry runner fixture");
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
  const passwords: Passwords = { target: secret(), control: secret() };
  await withPgTransaction(raw, async (db) => {
    const fresh = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [
        name,
        "fulfillment-carrier-event-retry-runner-parity:" + marker,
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
  const [native, control, inc] = [
    schemaPool(raw, schemas.native),
    schemaPool(raw, schemas.control),
    schemaPool(raw, schemas.inc),
  ];
  for (const db of [native, inc]) await bootstrapContextDatabase(fulfillmentModule, db);
  await control.query(platformControlPlaneSchemaSql);
  const { target, control: leases } = logins;
  await native.query(`GRANT SELECT ON fulfillment_shipment_pages,fulfillment_channel_fulfillment_record_tenant_resolutions,
          fulfillment_return_shipment_operator_pages TO ${target.role};
        GRANT SELECT,UPDATE ON fulfillment_postage_provider_events,fulfillment_postage_label_operations,
          fulfillment_shipment_tenant_resolutions TO ${target.role};
        GRANT SELECT,INSERT,UPDATE ON fulfillment_return_shipment_provider_events TO ${target.role};
        GRANT SELECT,INSERT ON event_store_events TO ${target.role};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${target.role};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ${target.role}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${leases.role};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${leases.role}`);
  return { native, control, inc, passwords };
}

/** One running pass. */
export type Pass = Readonly<{ receipt: () => Promise<string>; crash: () => Promise<void> }>;
export type Start = (owner?: string) => Pass;

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: Passwords,
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-carrier-event-retry-runner-"));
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
      const endpoints = { target: login("target"), control: login("control") };
      await work((owner = "carrier-event-worker"): Pass => {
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
            if (!(await done)) throw new Error("carrier event retry runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 4000) throw new Error("invalid runner receipt");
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

/** The name of the incumbent's error for what the native job has a code for. */
const CODES: Readonly<Record<string, string>> = {
  "shipment-refuses-event": "FulfillmentDomainError",
  "shipment-held-by-its-order-group": "ShipmentAdmissionBusyError",
  "return-refuses-event": "FulfillmentDomainError",
  "event-unreadable": "TypeError",
  "not-stored": "error",
};
/** A native receipt in the incumbent's words. */
export const translated = (receipt: string) =>
  receipt.replace(
    /=(given-up-)?([a-z-]+)/gu,
    (_, last: string | undefined, code: string) => `=${last ?? ""}${CODES[code] ?? code}`,
  );

/** The worker's own job over a copy, told as the native one tells of itself. */
export async function incumbent(db: PgTransactionalPool) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const fulfillment = fulfillmentModule.createServices(createProjectionAwarePool(db));
  const [runner] = createFulfillmentCarrierEventRetryRunners({
    services: { fulfillment },
    controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: async () => undefined },
    logger,
  } as never);
  await runner!.runOnce();
  const logged = logger.info.mock.calls[0]?.[1] as { result: CarrierEventRetryResult };
  const { checked, settled, waiting } = logged.result;
  const problems = logger.warn.mock.calls.map((call) => call[1] as CarrierEventRetryProblem);
  const failed = problems.map(
    ({ providerEventId, problem, lastTry, detail }) =>
      `${providerEventId}=${lastTry ? "given-up-" : ""}${detail ?? problem}`,
  );
  return `ran ${checked} ${settled + waiting} ${settled} failed ${failed.join(" ")}`;
}

export type Event = readonly [type: string, payload: JsonObject];

export const append = (db: PgTransactionalPool, streamId: string, events: readonly Event[], tenant = "tnt_1") =>
  createPostgresEventStore({ pool: db }).appendToStream({
    streamId,
    expectedVersion: "any",
    context: {
      tenantId: tenant as never,
      audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
    },
    events: events.map(([eventType, payload]) => ({ eventType, payload })),
  });

/** Everything the job may have changed, without the times and tokens each runtime makes of its own. */
export const storedIn = async (db: PgQueryable) => ({
  facts: await all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        performed_by_user_id,for_account_id,trace_id,metadata::text AS metadata
      FROM event_store_events ORDER BY stream_id COLLATE "C",stream_version`,
  ),
  events: await all(
    db,
    `SELECT provider_event_id,subject_kind,subject_id,tracking_identifier,status,status_detail,processing_result,handoff_state,
        receipt_version,claim_generation,payload_hash,payload_json::text AS payload,event_json::text AS event,
        claim_token IS NOT NULL AS claimed,claim_expires_at>now()-interval '10 minutes' AS claimed_now
      FROM fulfillment_postage_provider_events ORDER BY provider_event_id COLLATE "C"`,
  ),
  returned: await all(
    db,
    `SELECT provider_event_id,provider_name,provider_mode,event_kind,provider_object_reference,return_shipment_id,tracking_identifier,
        status,status_detail,semantic_milestone,occurred_at::text AS occurred_at,processing_result,payload_json::text AS payload,
        payload_hash,handoff_state,claim_generation,claim_token IS NOT NULL AS claimed
      FROM fulfillment_return_shipment_provider_events ORDER BY provider_event_id COLLATE "C"`,
  ),
  operations: await all(
    db,
    `SELECT operation_id,status,provider_result_json::text AS result,closed_reason,completed_at::text AS completed_at,updated_at::text AS updated_at
      FROM fulfillment_postage_label_operations ORDER BY operation_id COLLATE "C"`,
  ),
  bindings: await all(
    db,
    `SELECT shipment_id,tenant_id,seller_account_id,status,reason_code
      FROM fulfillment_shipment_tenant_resolutions ORDER BY shipment_id COLLATE "C"`,
  ),
});
