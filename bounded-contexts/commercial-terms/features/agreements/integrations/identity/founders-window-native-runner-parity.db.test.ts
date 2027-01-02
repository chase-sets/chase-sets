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
import { module as commercialTermsModule } from "../../../../index";

const name = "commercial_terms_founders_window_runner_parity";
const projectionName = "commercial-terms-founders-window-reaction";
const key = projectionName + ":identity:v1";
const leaseName = "projection-group:commercial-terms." + projectionName;
const eventTypes = ["identity.account.founders-window-opened"];
/** The group that writes the account pages the command reads. */
const accountsKey = "commercial-terms-account-projection:identity:v1";
const channel = "platform_event_store_commits";
const roles = [
  "founders_window_source_reader",
  "founders_window_target_writer",
  "founders_window_lease_writer",
] as const;
const schemas = [
  "founders_window_events",
  "founders_window_native",
  "founders_window_control",
  "founders_window_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.COMMERCIAL_TERMS_FOUNDERS_WINDOW_RUNNER_URL,
    marker = process.env.COMMERCIAL_TERMS_FOUNDERS_WINDOW_RUNNER_MARKER,
    binary = process.env.COMMERCIAL_TERMS_FOUNDERS_WINDOW_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COMMERCIAL_TERMS_FOUNDERS_WINDOW_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/commercial_terms_founders_window_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/commercial_terms_founders_window_runner_parity$/u.test(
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
    throw new Error("invalid founders window runner fixture");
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
          [name, "founders-window-runner-parity:" + marker, roles, major],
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
  // Commercial Terms' full schema, its event store among it: the command reads
  // and appends to agreement and policy window streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(commercialTermsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO founders_window_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO founders_window_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO founders_window_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO founders_window_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO founders_window_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO founders_window_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO founders_window_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO founders_window_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO founders_window_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Commercial Terms' manifest and its
// agreement services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = commercialTermsModule.createServices(createProjectionAwarePool(target));
  const matches = commercialTermsModule.buildSubscriptions!(services).filter(
    (s) => s.projectionName === projectionName,
  );
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "commercial-terms.founders-window-reaction",
    handlerKind: "reaction",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("commercial-terms", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (commercialTermsModule.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "commercial-terms",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...commercialTermsModule,
          eventSubscriptions: [],
          eventReactions: commercialTermsModule.eventReactions?.filter((r) => r.reactionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the founders window lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='identity' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1`,
    [key],
  );
  return { checkpoint: rows, generation: await generation(db) };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "founders-window-runner-"));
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
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("founders window runner exited without receipt");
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
  "opens a founders agreement natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing founders window fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: Record<string, unknown>[] = [];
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
      // An untraced append's correlation is its first event's id, which each
      // side mints: the event it names stands in for it.
      const drainWakes = async (db: PgQueryable) => {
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
        const drained: Record<string, unknown>[] = [];
        for (const wake of wakes.splice(0)) {
          const named = await db.query<{ at: string }>(
            "SELECT stream_id||'@'||stream_version AS at FROM event_store_events WHERE event_id=$1",
            [wake.correlationId],
          );
          drained.push({ ...wake, correlationId: named.rows[0]?.at ?? wake.correlationId });
        }
        return drained;
      };

      const identity = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const terms = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_founders_window_fixture",
          audit: { performedByUserId: "usr_founder", forAccountId: "acc_founder" },
          ...extra,
        }) as EventStoreContext;
      const from = "2026-07-01T00:00:00.000Z";
      const until = "2026-08-30T00:00:00.000Z";
      const account = (id: string) => "identity.account-acc_" + id;
      const agreement = (id: string) => "commercial-terms.agreement-cag_fnd_" + id;
      const policyKey = (id: string) => "commercial-terms.agreement.acc-" + id.toLowerCase();
      const windows = (id: string) => "commercial-terms.policy-window-" + policyKey(id);
      const appendFact = async (streamId: string, type: string, payload: JsonObject, extra?: object) => {
        await identity.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: "identity.account." + type, payload }],
        });
      };
      const opened = (id: string, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          account(id),
          "founders-window-opened",
          { betaAccessStartedAt: from, foundersWindowEndsAt: until, ...data } as JsonObject,
          extra,
        );
      // Commercial Terms' own state, the same on both targets.
      const page = async (...ids: string[]) => {
        for (const db of [native, inc])
          for (const id of ids)
            await db.query(
              "INSERT INTO commercial_terms_account_pages (account_id,name,display_name,account_type,status,updated_at) VALUES ($1,'A','A','personal','active','2026-07-01T00:00:00Z')",
              ["acc_" + id],
            );
      };
      const stored = async (streamId: string, facts: [string, Record<string, unknown>][]) => {
        for (const store of terms)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(),
            events: facts.map(([eventType, payload]) => ({ eventType, payload: payload as JsonObject })),
          });
      };
      const windowRecorded = (documentId: string, status: string, start: string, end: string | null) =>
        [
          "commercial-terms.policy-window.recorded",
          { documentId, status, effectiveFrom: start, effectiveUntil: end },
        ] as [string, Record<string, unknown>];
      const document = async (documentId: string, id: string, start: string, end: string | null) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ($1,$2,'commercial-terms','x','active','{}',$3,$4,now(),now())`,
            [documentId, policyKey(id), start, end],
          );
      };
      const accountsReached = (db: PgQueryable, position: number) =>
        db.query(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
            VALUES ($1,'commercial-terms-account-projection','identity',1,$2,now())
            ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
          [accountsKey, position],
        );
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "founders-window-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "founders-window-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      for (const db of [inc, native]) await accountsReached(db, 1_000_000);
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "founders-window-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await reached(native)).toEqual(await reached(inc));
      }
      // The founders agreements appended so far: account, dates and actor.
      const founders = async () =>
        (await events(native))
          .filter((event) => event.event_type === "platform-policy.document.created")
          .map((event) => JSON.parse(event.payload) as Record<string, unknown> & { value: Record<string, unknown> })
          .filter(({ value }) => value.label === "Founders window")
          .map((data) => [data.documentId, data.value.accountId, data.effectiveFrom, data.effectiveUntil]);
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // acc_a is a plain window. acc_B2x is traced, and its policy key is
        // lowered. acc_c already has its agreement, revised since, and acc_m has
        // one in the shape from before the shared policy documents: neither
        // appends. acc_d has an agreement that ended as this one starts, and
        // another that is inactive. acc_e never ends. Another type passes by.
        await page("a", "B2x", "c", "d", "e", "m");
        const agreed = {
          documentId: "cag_fnd_c",
          policyKey: policyKey("c"),
          contextName: "commercial-terms",
          schemaSummary: "x",
          status: "active",
          value: { label: "Kept", accountId: "acc_c" },
          effectiveFrom: from,
          effectiveUntil: until,
          actorUserId: "usr_operator",
        };
        await stored(agreement("c"), [
          ["platform-policy.document.created", agreed],
          ["platform-policy.document.revised", { ...agreed, status: "inactive" }],
        ]);
        await stored(agreement("m"), [
          [
            "commercial-terms.agreement.created",
            {
              agreementId: "cag_fnd_m",
              accountId: "acc_m",
              label: "Old",
              marketplaceSalesFeePercentageBps: 0,
              marketplaceSalesFeeFixedAmount: "0.00",
              shippingAllowancePercentageBps: 0,
              status: "active",
              effectiveFrom: from,
              effectiveUntil: until,
              createdByUserId: "usr_operator",
            },
          ],
        ]);
        await document("cag_ended", "d", "2026-01-01T00:00:00Z", from);
        await stored(windows("d"), [
          windowRecorded("cag_ended", "active", "2026-01-01T00:00:00Z", from),
          windowRecorded("cag_off", "active", from, null),
          windowRecorded("cag_off", "inactive", from, null),
        ]);
        await opened("a");
        await opened(
          "B2x",
          {},
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        await opened("c");
        await opened("d");
        await opened("e", { foundersWindowEndsAt: null });
        await opened("m");
        await appendFact(account("a"), "closed", { accountId: "acc_a" });
        await drainWakes(native);
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes(native)).toEqual([]);
        await ts("a");
        await parity();
        expect(await founders()).toEqual([
          ["cag_fnd_a", "acc_a", from, until],
          ["cag_fnd_B2x", "acc_B2x", from, until],
          ["cag_fnd_d", "acc_d", from, until],
          ["cag_fnd_e", "acc_e", from, null],
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: windows("B2x"), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
          { stream_id: agreement("B2x"), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        note(
          "a-outputs",
          JSON.stringify((await ledger(native)).map((row) => (row.output_global_positions as string[] | null)?.length)),
        );
        console.info("a: windows, agreements already held, a touching window and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each opens the next agreement beside the one the other left.
        await page("f", "g");
        await opened("f");
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "founders-window-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await opened("g");
        // The incumbent's agreement, opened again, is found natively.
        await opened("f");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "founders-window-native" });
        await ts("b");
        await parity();

        // A checkpoint set back delivers every window again. The ledger has them, so nothing is appended.
        const delivered = await events(native);
        for (const db of [native, inc]) {
          await db.query("UPDATE event_subscription_checkpoints SET last_global_position=0 WHERE checkpoint_key=$1", [
            key,
          ]);
          await db.query(
            "UPDATE event_projection_recovery_markers SET last_global_position=0 WHERE projection_key=$1",
            [key],
          );
        }
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await events(native)).toEqual(delivered);
        console.info("r: windows delivered again are not applied again");
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Commercial Terms as a wake context notifies as the
        // incumbent does, once for each stream.
        await page("h", "i");
        await opened("h");
        await opened("i", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await opened("h");
        await drainWakes(native);
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes(native);
        expect(nativeWakes).toEqual(
          await recorded.ran("w", async () => {
            await pass(inc, otherControl);
            return drainWakes(inc);
          }),
        );
        note("w-correlations", JSON.stringify(nativeWakes.map((wake) => wake.correlationId)));
        for (const wake of nativeWakes)
          expect(wake).toMatchObject({ emitted: "string", payload: { sourceContextName: "commercial-terms" } });
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every window. The agreements are
        // there, so neither side appends anything again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The policy's window stream moves between the command's read and its
        // append. That page rolls back and quarantines nothing, and the same
        // pass applies the window again by itself, at the moved version.
        await page("j");
        await stored(windows("j"), [windowRecorded("cag_off", "inactive", from, null)]);
        await opened("j");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','commercial-terms','commercial-terms.policy-window-commercial-terms.agreement.acc',$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [
              windows("j"),
              "commercial-terms.policy-window.recorded",
              JSON.stringify(windowRecorded("cag_off", "inactive", from, until)[1]),
            ],
          );
        const held = await native.connect();
        let raced: Promise<string>;
        try {
          await held.query("BEGIN");
          await move(held);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the window stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await held.query("COMMIT");
        } catch (error) {
          await held.query("ROLLBACK");
          throw error;
        } finally {
          held.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts("i");
        await parity();
        expect((await founders()).at(-1)?.[0]).toBe("cag_fnd_j");
        console.info("i: a stream that moved under the command is decided again");

        // The ledger write after the appends fails: both events, both heads and
        // the checkpoint all roll back with it.
        await page("k");
        await opened("k");
        const unapplied = { events: await events(native), heads: await heads(native), at: await checkpoint(native) };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused appends spent positions, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("j-again", await probe());
        await ts("j");
        await parity();
        console.info("j: the appends commit only with their ledger row");

        // The window is read before the accounts group has written the page.
        // The native group waits for it and quarantines nothing.
        await accountsReached(native, 0);
        await opened("l");
        const waiting = { events: await events(native), at: await checkpoint(native) };
        note("p-waiting", await probe());
        expect(await quarantineDetail(native)).toEqual({ blocked: [], poison: [] });
        expect(await events(native)).toEqual(waiting.events);
        expect((await checkpoint(native))?.pos).toEqual(waiting.at?.pos);
        await page("l");
        note("p-written", await probe());
        await ts("p");
        await accountsReached(native, 1_000_000);
        await parity();
        expect((await founders()).at(-1)?.[0]).toBe("cag_fnd_l");
        console.info("p: a page not yet written is waited for");

        // The command's rejections, each on its own account: no page though the
        // accounts group has passed it (deferring a later window), an end at its
        // start, no start, a start PostgreSQL cannot read, an overlap in the
        // policy documents, one in the window stream alone, a stored event the
        // aggregate does not know, one whose payload is a list, and an account
        // no id allows. acc_z keeps moving.
        await page("q2", "q3", "q4", "q5", "q6", "q7", "q8", "z");
        await document("cag_open", "q5", "2026-08-29T23:59:59.999Z", null);
        await stored(windows("q6"), [windowRecorded("cag_open", "active", "2026-01-01T00:00:00Z", null)]);
        await stored(agreement("q7"), [["commercial-terms.agreement.archived", {}]]);
        await stored(agreement("q8"), [
          ["platform-policy.document.created", { ...agreed, documentId: "cag_fnd_q8" }],
          ["platform-policy.document.revised", { ...agreed, documentId: "cag_fnd_q8" }],
        ]);
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1 AND stream_version=2", [
            agreement("q8"),
          ]);
        await opened("q1");
        await opened("q1");
        await opened("q2", { foundersWindowEndsAt: from });
        await opened("q3", { betaAccessStartedAt: null });
        await opened("q4", { betaAccessStartedAt: "not a time" });
        for (const id of ["q5", "q6", "q7", "q8"]) await opened(id);
        await appendFact("identity.account-org_q9", "founders-window-opened", {
          betaAccessStartedAt: from,
          foundersWindowEndsAt: until,
        });
        await opened("z");
        note("d", await probe());
        await ts("d");
        await parity();
        expect((await founders()).at(-1)?.[0]).toBe("cag_fnd_z");
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        const retryIncumbent = (id: string) =>
          recorded.ran("d-retry-" + id, () =>
            leased(otherControl, "founders-window-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(account(id), ctx)).state),
            ),
          );
        note("d-retry", await probe({ retry: account("q2") }));
        note("d-retry-incumbent", await retryIncumbent("q2"));
        note("d-retry-none", await probe({ retry: account("none_blocked") }));
        await parity();
        // The page arrives: a retry opens the agreement and settles the
        // deferred window, which finds it there.
        await page("q1");
        note("d-late", await probe({ retry: account("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        expect((await founders()).at(-1)?.[0]).toBe("cag_fnd_q1");
        console.info("d: the command's throws quarantine the same accounts; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 7 6",
        "a-outputs=[2,2,0,2,2,0]",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 10 2",
        "r=applied 10 9",
        "w=applied 13 3",
        'w-correlations=["commercial-terms.policy-window-commercial-terms.agreement.acc-h@1","commercial-terms.agreement-cag_fnd_h@1","0af7651916cd43dd8448eb211c80319c","0af7651916cd43dd8448eb211c80319c"]',
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13 0",
        "g-steps=reset,completed",
        "g-after=applied 13 0",
        "i-raced=applied 14 1",
        "i-again=applied 14 0",
        "j-refused=page refused",
        "j-again=applied 15 1",
        "p-waiting=page refused",
        "p-written=applied 16 1",
        "d=applied 27 11",
        'd-blocked=[["identity.account-acc_q1",1],["identity.account-acc_q2",0],["identity.account-acc_q3",0],["identity.account-acc_q4",0],["identity.account-acc_q5",0],["identity.account-acc_q6",0],["identity.account-acc_q7",0],["identity.account-acc_q8",0],["identity.account-org_q9",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'commercial-terms.commercial-terms-founders-window-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
