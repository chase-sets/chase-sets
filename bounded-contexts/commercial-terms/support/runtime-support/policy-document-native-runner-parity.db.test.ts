import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  localProjectionCheckpointKey,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as commercialTermsModule } from "../../index";

const name = "commercial_terms_policy_document_runner_parity";
const projectionName = "platform-policy-document-projection";
const key = projectionName + ":commercial-terms:v1";
const leaseName = "projection-group:commercial-terms." + projectionName;
const streamPrefixes = ["platform-policy.document-", "commercial-terms.schedule-", "commercial-terms.agreement-"];
const eventTypes = [
  "commercial-terms.agreement.created",
  "commercial-terms.agreement.revised",
  "commercial-terms.schedule.created",
  "commercial-terms.schedule.revised",
  "platform-policy.document.created",
  "platform-policy.document.revised",
];
const roles = ["terms_policy_source_reader", "terms_policy_target_writer", "terms_policy_lease_writer"] as const;
const schemas = [
  "terms_policy_events",
  "terms_policy_native",
  "terms_policy_control",
  "terms_policy_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.COMMERCIAL_TERMS_POLICY_DOCUMENT_RUNNER_URL,
    marker = process.env.COMMERCIAL_TERMS_POLICY_DOCUMENT_RUNNER_MARKER,
    binary = process.env.COMMERCIAL_TERMS_POLICY_DOCUMENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COMMERCIAL_TERMS_POLICY_DOCUMENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/commercial_terms_policy_document_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/commercial_terms_policy_document_runner_parity$/u.test(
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
    throw new Error("invalid commercial terms policy document runner fixture");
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
          [name, "commercial-terms-policy-document-runner-parity:" + marker, roles, major],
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
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(commercialTermsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO terms_policy_source_reader",
  );
  // The replay-only group never deletes a document or history row.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_policy_documents,platform_policy_document_history TO terms_policy_target_writer;
        GRANT USAGE ON SEQUENCE platform_policy_document_history_history_id_seq TO terms_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO terms_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO terms_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO terms_policy_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO terms_policy_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the context's own handler set into a local subscription;
// the runner reads its source from a separate schema here so the native side
// can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = commercialTermsModule.createServices(createProjectionAwarePool(target));
  const sets = commercialTermsModule.projectionHandlerSets!(services).filter(
    (s) => s.projectionName === projectionName,
  );
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(set).toMatchObject({
    eventTypes,
    streamPrefixes,
    errorPolicy: "strict-per-stream",
    batchSize: 100,
    checkpointBatchSize: 100,
    inlineApply: false,
  });
  const runner = createSubscriptionRunner("commercial-terms", target, source, {
    subscriptionName: "commercial-terms." + projectionName,
    handlerKind: "projection",
    sourceContextName: "commercial-terms",
    projectionName,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner.checkpointKey).toBe(key);
  expect(runner.checkpointKey).toBe(localProjectionCheckpointKey("commercial-terms", projectionName));
  const groups = (commercialTermsModule.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "commercial-terms",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: {
          ...commercialTermsModule,
          eventSubscriptions: [],
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the policy document lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const token = async (db: PgQueryable) =>
  BigInt(
    String(
      (
        await all(db, "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1", [
          leaseName,
        ])
      )[0]?.fencing_token,
    ),
  );
const checkpoint = async (db: PgQueryable) =>
  (
    await all(
      db,
      `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='commercial-terms' AND subscription_version=1`,
      [key, projectionName],
    )
  )[0]!;
// Timestamps as the server renders them and values as stored jsonb text.
const documents = (db: PgQueryable) =>
  all(
    db,
    `SELECT document_id,policy_key,context_name,schema_summary,status,value::text AS value,effective_from::text AS effective_from,
        effective_until::text AS effective_until,created_at::text AS created_at,updated_at::text AS updated_at,stream_version
        FROM platform_policy_documents ORDER BY document_id`,
  );
// history_id is a sequence value, which a replay over deleted rows advances.
const history = (db: PgQueryable) =>
  all(
    db,
    `SELECT event_id,document_id,policy_key,event_type,actor_user_id,status,value::text AS value,effective_from::text AS effective_from,
        effective_until::text AS effective_until,recorded_at::text AS recorded_at
        FROM platform_policy_document_history ORDER BY event_id`,
  );
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
  );
// The row count of every table: a handler that wrote anywhere else would show.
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
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent the message of its error.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
    [key],
  ),
  poison: await all(
    db,
    "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
    [key],
  ),
});
const generations = (db: PgQueryable) =>
  all(
    db,
    "SELECT g.projection_name,g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) ORDER BY g.projection_name",
  );

type ProbeInput = {
  step?: "recover" | "rebuild";
  retry?: string;
  /** Another worker's pass. */
  second?: true;
};
/** `killed` ends the process where it stands. */
type Probe = (input?: ProbeInput, killed?: AbortSignal) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "commercial-terms-policy-document-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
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
      const probe: Probe = async (input = {}, killed) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
          killSignal: "SIGKILL",
          ...(killed ? { signal: killed } : {}),
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) {
          if (killed?.aborted) return "killed";
          throw new Error("commercial terms policy document runner exited without receipt");
        }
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
  "projects schedules, agreements and policy documents natively with the incumbent's rows, history, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing commercial terms policy fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl, passwords } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_terms_policy_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      /** Appends a fact without the members given as undefined, and tells its position. */
      const append = async (streamId: string, eventType: string, data: object) => {
        const payload = JSON.parse(JSON.stringify(data)) as JsonObject;
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      };

      // Schedules and agreements as their own events recorded them, and the
      // shared policy facts that follow them on the same streams.
      const fees = {
        label: "Standard",
        marketplaceSalesFeePercentageBps: 900,
        marketplaceSalesFeeFixedAmount: "0.15",
        shippingAllowancePercentageBps: 450,
      };
      const window = { status: "active", effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: null };
      const scheduleOf = (id: string) => "commercial-terms.schedule-" + id;
      const agreementOf = (id: string) => "commercial-terms.agreement-" + id;
      const documentOf = (id: string) => "platform-policy.document-" + id;
      const schedule = (id: string, data: object = {}) =>
        append(scheduleOf(id), "commercial-terms.schedule.created", {
          ...{ scheduleId: id, accountType: "personal", ...fees, ...window, createdByUserId: "usr_author" },
          ...data,
        });
      const reschedule = (id: string, data: object = {}) =>
        append(scheduleOf(id), "commercial-terms.schedule.revised", {
          ...{ scheduleId: id, ...fees, ...window, revisedByUserId: "usr_reviser" },
          ...data,
        });
      const agree = (id: string, accountId: string, data: object = {}) =>
        append(agreementOf(id), "commercial-terms.agreement.created", {
          ...{ agreementId: id, accountId, ...fees, ...window, createdByUserId: "usr_author" },
          ...data,
        });
      const renegotiate = (id: string, data: object = {}) =>
        append(agreementOf(id), "commercial-terms.agreement.revised", {
          ...{ agreementId: id, ...fees, ...window, revisedByUserId: "usr_reviser" },
          ...data,
        });
      const shared = (streamId: string, change: "created" | "revised", documentId: string, data: object = {}) =>
        append(streamId, "platform-policy.document." + change, {
          ...{ documentId, policyKey: "commercial-terms.fixture", value: { accountType: "personal", ...fees } },
          ...(change === "created" ? { contextName: "commercial-terms", schemaSummary: "fixture" } : {}),
          ...{ ...window, actorUserId: "usr_shared", ...data },
        });

      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "terms-policy-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "terms-policy-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      // TypeScript keeps an account type that is a number as one. Without it the
      // source was mended, and what the native side stores is the text.
      const mendedType = (rows: Record<string, unknown>[]) =>
        recorded.alone
          ? rows.map((row) => ({
              ...row,
              value: String(row.value).replace('"accountType": 5,', '"accountType": "5",'),
            }))
          : rows;
      async function parity() {
        expect(await documents(native)).toEqual(mendedType(await documents(inc)));
        expect(await history(native)).toEqual(mendedType(await history(inc)));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        const reached = async (db: PgQueryable) => {
          const { owner: _, ...row } = await checkpoint(db);
          return row;
        };
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await generations(native)).toEqual(await generations(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];

      await withProbe(config, passwords, async (probe) => {
        const both = async (tag: string) => {
          note(tag, await probe());
          await ts(tag);
          await parity();
        };
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = (label: string) =>
          recorded
            .ran(label, () =>
              leased(otherControl, "terms-policy-incumbent", async (ctx) => {
                await syncProjectionGroup(incumbent(inc, source).group, ctx);
                return "completed";
              }),
            )
            .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
        const lost = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        };
        const rows = async () => ({ documents: await documents(native), history: await history(native) });
        const documentRow = async (id: string) => (await documents(native)).find((row) => row.document_id === id)!;
        const historyOf = async (id: string) => {
          const events = await all(source, "SELECT event_id,global_position FROM event_store_events");
          const at = (row: Record<string, unknown>) =>
            Number(events.find((event) => event.event_id === row.event_id)!.global_position);
          return (await history(native)).filter((row) => row.document_id === id).sort((a, b) => at(a) - at(b));
        };
        const valueOf = (row: Record<string, unknown>) => JSON.parse(String(row.value)) as unknown;

        if (recorded.alone) expect(await recoverUntilSettled()).toMatch(/completed$/u);
        await both("empty");

        // A schedule becomes a document keyed by its account type and an
        // agreement one keyed by its account, whose stored id is kept as it is. A
        // revision keeps both. Terms created without an allowance get the default
        // one, a revision without one has none, and a change that names nobody is
        // its appender's. Shared facts apply on each kind of stream.
        await schedule("cts_a");
        await reschedule("cts_a", { label: "Reduced", effectiveUntil: "2027-01-01 00:00:00+05:30" });
        await shared(scheduleOf("cts_a"), "revised", "cts_a", {
          policyKey: "commercial-terms.schedule.personal",
          value: { accountType: "personal", ...fees, label: "Shared" },
        });
        await schedule("cts_b", {
          accountType: "business",
          shippingAllowancePercentageBps: undefined,
          createdByUserId: undefined,
          status: "draft",
        });
        await schedule("cts_c", {
          accountType: "enterprise",
          shippingAllowancePercentageBps: null,
          createdByUserId: null,
        });
        await reschedule("cts_c", {
          shippingAllowancePercentageBps: undefined,
          revisedByUserId: undefined,
          effectiveUntil: undefined,
        });
        await reschedule("cts_c", { shippingAllowancePercentageBps: null, revisedByUserId: null });
        await agree("cag_a", " acc_01ABC_x\n");
        await renegotiate("cag_a", { label: "Negotiated", status: "retired" });
        await shared(agreementOf("cag_b"), "created", "cag_b", {
          policyKey: "commercial-terms.agreement.acc-2",
          value: { accountId: "acc_2", ...fees },
          actorUserId: undefined,
        });
        await renegotiate("cag_b");
        await shared(documentOf("pol_a"), "created", "pol_a");
        await shared(documentOf("pol_a"), "revised", "pol_a", {
          actorUserId: null,
          value: [9007199254740993, 0.9259338926496359, 'q"\u00e9\n'],
        });
        // Fees are stored as the JSON they are, and a document whose value names
        // no account type has none to keep.
        await schedule("cts_loose", {
          label: 1e21,
          marketplaceSalesFeePercentageBps: "9 %",
          marketplaceSalesFeeFixedAmount: { amount: [0.15, null] },
          shippingAllowancePercentageBps: false,
        });
        await shared(scheduleOf("cts_loose"), "revised", "cts_loose", { value: "plain" });
        await reschedule("cts_loose");
        // Near stream names and other types are not read.
        await append("commercial-terms.schedules-x", "commercial-terms.schedule.created", { scheduleId: "cts_x" });
        await shared("commercial-terms.policy-window-x", "created", "pol_x");
        await shared("platform-policy.documentary-x", "created", "pol_y");
        await append(scheduleOf("cts_a"), "commercial-terms.schedule.archived", { scheduleId: "cts_a" });
        await both("a");
        expect((await documents(native)).map((row) => [row.document_id, row.policy_key, row.status])).toEqual([
          ["cag_a", "commercial-terms.agreement.acc-01abc-x", "retired"],
          ["cag_b", "commercial-terms.agreement.acc-2", "active"],
          ["cts_a", "commercial-terms.schedule.personal", "active"],
          ["cts_b", "commercial-terms.schedule.business", "draft"],
          ["cts_c", "commercial-terms.schedule.enterprise", "active"],
          ["cts_loose", "commercial-terms.schedule.personal", "active"],
          ["pol_a", "commercial-terms.fixture", "active"],
        ]);
        expect(valueOf(await documentRow("cag_a"))).toEqual({
          ...fees,
          label: "Negotiated",
          accountId: " acc_01ABC_x\n",
        });
        expect((await historyOf("cts_a")).map((row) => [row.event_type, valueOf(row)])).toEqual([
          ["created", { ...fees, accountType: "personal" }],
          ["revised", { ...fees, label: "Reduced", accountType: "personal" }],
          ["revised", { ...fees, label: "Shared", accountType: "personal" }],
        ]);
        expect(valueOf(await documentRow("cts_b"))).toMatchObject({ shippingAllowancePercentageBps: 500 });
        const { shippingAllowancePercentageBps: _, ...unstated } = { ...fees, accountType: "enterprise" };
        expect((await historyOf("cts_c")).map((row) => [row.actor_user_id, valueOf(row)])).toEqual([
          ["usr_audit", { ...unstated, shippingAllowancePercentageBps: 500 }],
          ["usr_audit", unstated],
          ["usr_audit", { ...unstated, shippingAllowancePercentageBps: null }],
        ]);
        expect((await historyOf("cag_b")).map((row) => row.actor_user_id)).toEqual(["usr_audit", "usr_reviser"]);
        expect(valueOf(await documentRow("cts_loose"))).toEqual(fees);
        console.info("a: older terms and shared facts on the three kinds of stream");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await reschedule("cts_b", { label: "By the incumbent" });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "terms-policy-incumbent" });
        }
        await ts("b-incumbent");
        expect(await token(control)).toBeGreaterThan(before);
        await parity();
        await reschedule("cts_b", { label: "Natively" });
        const handedBack = await token(control);
        await both("b");
        expect(await token(control)).toBeGreaterThan(handedBack);
        expect(await checkpoint(native)).toMatchObject({ owner: "terms-policy-native" });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // Another worker's lease keeps a pass away, and of two workers at once one applies.
        await reschedule("cts_b", { label: "By one worker" });
        await leased(control, "terms-policy-other", async () => {
          note("x", await probe());
        });
        const pair = await Promise.all([probe(), probe({ second: true })]);
        expect(pair.filter((receipt) => /^applied \d+ 1$/u.test(receipt))).toHaveLength(1);
        expect(pair.filter((receipt) => /^contended$|^applied \d+ 0$/u.test(receipt))).toHaveLength(1);
        await ts("x");
        await parity();
        console.info("x: one worker at a time");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows();
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        await both("r");
        expect(await rows()).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker replays every fact over the rows that are left,
        // and an operator's rebuild does so for a current group.
        const settled = await rows();
        for (const db of [native, inc]) {
          await db.query("DELETE FROM platform_policy_document_history WHERE document_id='cts_a'");
          await db.query("DELETE FROM platform_policy_documents WHERE document_id IN ('cag_a','cts_a')");
        }
        await lost();
        note("c-steps", await recoverUntilSettled());
        note("c-incumbent", await incumbentSync("c"));
        await parity();
        expect(await rows()).toEqual(settled);
        note("c-generations", JSON.stringify((await generations(native)).map((g) => [g.state, g.projection_revision])));
        note("c-current", await probe({ step: "recover" }));
        note("c-rebuild", await recoverUntilSettled(await probe({ step: "rebuild" })));
        note("c-after", await probe());
        expect(await rows()).toEqual(settled);
        console.info("c: a replay restores deleted rows and leaves the others as they are");

        const until = async (what: string, reached: () => Promise<boolean>) => {
          for (let waited = 0; !(await reached()); waited++) {
            if (waited > 1500) throw new Error(what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const sessions = (state: string) =>
          all(pools.admin, `SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND ${state}`, [roles[1]]);
        const unapplied = async () => ({ ...(await rows()), reached: (await checkpoint(native)).pos });

        // A pass that dies before it could store a revision leaves the document
        // it found. The next one waits until the lease of the dead pass runs out.
        await reschedule("cts_b", { label: "Once" });
        const found = await unapplied();
        const held = await native.connect();
        try {
          await held.query("BEGIN");
          await held.query("SELECT FROM platform_policy_documents WHERE document_id='cts_b' FOR UPDATE");
          const killed = new AbortController();
          const pass = probe({}, killed.signal);
          await until(
            "the native pass never waited",
            async () => (await sessions("wait_event_type='Lock'")).length > 0,
          );
          killed.abort();
          note("k-killed", await pass);
        } finally {
          await held.query("ROLLBACK");
          held.release();
        }
        await until("the killed pass kept its session", async () => (await sessions("true")).length === 0);
        expect(await unapplied()).toEqual(found);
        note("k-leased", await probe({ second: true }));
        await control.query(
          "UPDATE platform_control_leases SET expires_at=now()-interval '1 second' WHERE lease_name=$1",
          [leaseName],
        );
        await both("k");
        expect(valueOf(await documentRow("cts_b"))).toMatchObject({ label: "Once" });
        console.info("k: a pass that dies leaves nothing behind");

        // The ledger write after the rows fails: the document, its history and
        // the checkpoint all roll back with it.
        await renegotiate("cag_a", { label: "With its ledger row" });
        const kept = await unapplied();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await unapplied()).toEqual(kept);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await both("j");
        console.info("j: a document changes only with its ledger row");

        /** Writes a member of a stored fact as the text TypeScript makes of it. */
        const asText = (position: number, member: string) =>
          source.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,ARRAY[$2],to_jsonb(payload->>$2)) WHERE global_position=$1",
            [position, member],
          );
        // A value that is no text where the group stores one stops it before the
        // fact, and quarantines nothing. An operator hands it to the incumbent.
        // Without one the source has to be mended.
        const left: [number, string][] = [];
        const handedOver = async (tag: string, member: string, write: () => Promise<number>) => {
          const applied = await ledger(native);
          const position = await write();
          left.push([position, member]);
          recorded.mended(position);
          note(tag, await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, applied.length)).toEqual(applied);
          expect(stalled.slice(applied.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          expect((await quarantine(native)).blocked).toEqual([]);
          if (recorded.alone) {
            await asText(position, member);
            await probe();
          } else note(tag + "-incumbent", String(await pass(native, control)));
          note(tag + "-after", await probe());
          await ts(tag);
          await parity();
        };
        await handedOver("d-status", "status", () => schedule("cts_d", { status: 5 }));
        await handedOver("d-type", "accountType", () => schedule("cts_e", { accountType: 5 }));
        await handedOver("d-id", "scheduleId", () => schedule("cts_f", { scheduleId: 5 }));
        await handedOver("d-revised-id", "scheduleId", () => reschedule("cts_f", { scheduleId: 5 }));
        console.info("d: what the native group leaves to the incumbent");

        // A payload that is no object stalls either side before the fact until
        // the source is mended.
        const spoiled = await reschedule("cts_b", { label: "Mended" });
        const storeAs = (payload: string) =>
          source.query(`UPDATE event_store_events SET payload=${payload} WHERE global_position=$1`, [spoiled]);
        await storeAs("to_jsonb(payload::text)");
        note("s", await probe());
        note(
          "s-incumbent",
          await ts("s").then(
            () => "applied",
            () => "stalled",
          ),
        );
        await storeAs("(payload#>>'{}')::jsonb");
        await both("s-mended");
        console.info("s: a payload that is no object stalls both");

        // What the handlers and PostgreSQL refuse, each on its own stream: a
        // revision of a document that is not there, an agreement of no account
        // (deferring its revision), a text that is no time, no status, a revision
        // of a document that holds no value and one that names no document.
        // Another schedule still moves.
        await append(scheduleOf("cts_q1"), "commercial-terms.schedule.archived", { scheduleId: "cts_q1" });
        await reschedule("cts_q1", { label: "Late" });
        await agree("cag_q2", "usr_1");
        await renegotiate("cag_q2", { label: "Deferred" });
        await schedule("cts_q3", { effectiveFrom: "soon" });
        await schedule("cts_q4", { status: undefined });
        await shared(scheduleOf("cts_q5"), "created", "cts_q5", { value: null });
        await reschedule("cts_q5");
        await reschedule("cts_q6", { scheduleId: undefined });
        await reschedule("cts_b", { label: "Still moving" });
        await both("e");
        expect((await quarantine(native)).blocked.map((row) => [row.stream_id, row.deferred_event_count])).toEqual([
          [agreementOf("cag_q2"), 1],
          ...["cts_q1", "cts_q3", "cts_q4", "cts_q5", "cts_q6"].map((id) => [scheduleOf(id), 0]),
        ]);
        expect(valueOf(await documentRow("cts_b"))).toMatchObject({ label: "Still moving" });

        const retried = async (tag: string, streamId: string) => {
          note(tag, await probe({ retry: streamId }));
          note(
            tag + "-incumbent",
            await recorded.ran(tag, () =>
              leased(otherControl, "terms-policy-incumbent", async (ctx) =>
                String((await incumbent(inc, source).runner.retryBlockedStream(streamId, ctx)).state),
              ),
            ),
          );
          await parity();
        };
        await retried("e-retry", scheduleOf("cts_q3"));
        await retried("e-retry-none", scheduleOf("cts_b"));
        // The document arrives from another stream: a retry applies the revision.
        await shared(documentOf("cts_q1"), "created", "cts_q1", { value: { accountType: "business" } });
        await both("e-created");
        await retried("e-retry-late", scheduleOf("cts_q1"));
        expect(valueOf(await documentRow("cts_q1"))).toEqual({ ...fees, label: "Late", accountType: "business" });
        // The account is corrected: a retry applies the agreement and the
        // revision that waited behind it.
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{accountId}','\"acc_q2\"') WHERE stream_id=$1 AND stream_version=1",
          [agreementOf("cag_q2")],
        );
        await retried("e-retry-corrected", agreementOf("cag_q2"));
        expect(valueOf(await documentRow("cag_q2"))).toEqual({ ...fees, label: "Deferred", accountId: "acc_q2" });
        await both("e-after");
        console.info("e: refused facts quarantine the same streams; a retry applies what waited");

        // A lost recovery marker with blocked streams. The replay stops at the
        // first value the native group leaves to the incumbent, and goes on from
        // there once the source holds its text.
        await lost();
        if (!recorded.alone) note("h-stalled", await recoverUntilSettled());
        for (const [position, member] of left) await asText(position, member);
        note("h-steps", await recoverUntilSettled());
        note("h-incumbent", await incumbentSync("h"));
        note("h-generations", JSON.stringify((await generations(native)).map((g) => [g.state, g.rebuilding])));
        await parity();
        console.info("h: a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // An applied receipt is the checkpoint reached and the facts processed.
      const expected = [
        "empty=applied 0 0",
        "a=applied 20 16",
        "b-incumbent=1",
        "b=applied 22 1",
        "x=contended",
        "r=applied 23 19",
        "c-steps=reset,completed",
        "c-incumbent=completed",
        'c-generations=[["active",1]]',
        "c-current=current",
        "c-rebuild=reset,completed",
        "c-after=applied 23 0",
        "k-killed=killed",
        "k-leased=contended",
        "k=applied 24 1",
        "j-refused=page refused",
        "j=applied 25 1",
        "d-status=page refused",
        "d-status-incumbent=1",
        "d-status-after=applied 26 0",
        "d-type=page refused",
        "d-type-incumbent=1",
        "d-type-after=applied 27 0",
        "d-id=page refused",
        "d-id-incumbent=1",
        "d-id-after=applied 28 0",
        "d-revised-id=page refused",
        "d-revised-id-incumbent=1",
        "d-revised-id-after=applied 29 0",
        "s=source refused",
        "s-incumbent=stalled",
        "s-mended=applied 30 1",
        "e=applied 40 9",
        "e-retry=still blocked",
        "e-retry-incumbent=still-blocked",
        "e-retry-none=already resolved",
        "e-retry-none-incumbent=already-resolved",
        "e-created=applied 41 1",
        "e-retry-late=resolved",
        "e-retry-late-incumbent=resolved",
        "e-retry-corrected=resolved",
        "e-retry-corrected-incumbent=resolved",
        "e-after=applied 41 0",
        "h-stalled=reset,recovery database error",
        "h-steps=recovery stalled",
        `h-incumbent=Projection group 'commercial-terms.${projectionName}' cannot complete rebuild with blocked streams.`,
        'h-generations=[["rebuilding",true]]',
      ];
      // Without TypeScript nothing is handed to it, and the replay starts from a mended source.
      const handed = /^(b-incumbent|d-(status|type|id|revised-id)-incumbent|h-stalled)=/u;
      expect(receipts).toEqual(
        recorded.alone
          ? expected
              .filter((receipt) => !handed.test(receipt))
              .map((receipt) => receipt.replace(/^h-steps=/u, "h-steps=reset,"))
          : expected,
      );
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
