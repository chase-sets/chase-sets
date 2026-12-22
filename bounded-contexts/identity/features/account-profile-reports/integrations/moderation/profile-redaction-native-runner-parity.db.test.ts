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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as identityModule } from "../../../../index";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../../account-capabilities/api/authority";

const name = "identity_profile_redaction_runner_parity";
const projectionName = "identity-profile-redaction-reaction";
const key = projectionName + ":platform-operations:v1";
const leaseName = "projection-group:identity." + projectionName;
const eventTypes = ["platform-operations.reported-content.action-recorded"];
const channel = "platform_event_store_commits";
const roles = [
  "identity_profile_redaction_source_reader",
  "identity_profile_redaction_target_writer",
  "identity_profile_redaction_lease_writer",
] as const;
const schemas = [
  "identity_profile_redaction_events",
  "identity_profile_redaction_native",
  "identity_profile_redaction_control",
  "identity_profile_redaction_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.IDENTITY_PROFILE_REDACTION_RUNNER_URL,
    marker = process.env.IDENTITY_PROFILE_REDACTION_RUNNER_MARKER,
    binary = process.env.IDENTITY_PROFILE_REDACTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.IDENTITY_PROFILE_REDACTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/identity_profile_redaction_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/identity_profile_redaction_runner_parity$/u.test(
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
    throw new Error("invalid identity profile redaction runner fixture");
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
          [name, "identity-profile-redaction-runner-parity:" + marker, roles, major],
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
  // Identity's full schema, its event store among it: the reaction reads and
  // appends to account streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(identityModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO identity_profile_redaction_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO identity_profile_redaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO identity_profile_redaction_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO identity_profile_redaction_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO identity_profile_redaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO identity_profile_redaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO identity_profile_redaction_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO identity_profile_redaction_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Identity's manifest and its mutation
// persistence; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = identityModule.createServices(createProjectionAwarePool(target), {
    capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  });
  const matches = identityModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "identity.profile-redaction-reaction",
    handlerKind: "reaction",
    sourceContextName: "platform-operations",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("identity", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  // Identity declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in identityModule).toBe(false);
  const groups = (identityModule.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "identity",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...identityModule,
          eventSubscriptions: [],
          eventReactions: identityModule.eventReactions?.filter((r) => r.reactionName === projectionName),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the identity profile redaction lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids, which are the appender's own
// and must have the store's shape. A time is masked where it is the appender's:
// one time for the event, just before now.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      global_position: string;
      stream_id: string;
      stream_version: string;
      event_type: string;
      payload: string;
      recorded: string;
      trace_id: string | null;
    }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        CASE WHEN recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' THEN 'now' ELSE recorded_at::text END AS recorded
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
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// The positions of the events each applied fact appended. The incumbent
// appends in a transaction of its own, which its runner does not see, so its
// ledger records none for any fact.
async function outputs(db: PgQueryable) {
  return (
    await db.query<{ output_global_positions: string[] | null }>(
      "SELECT output_global_positions FROM event_subscription_applications WHERE status='applied' ORDER BY global_position",
    )
  ).rows.map((row) => row.output_global_positions);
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
  const dir = await mkdtemp(join(tmpdir(), "identity-profile-redaction-runner-"));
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
        if (!(await done)) throw new Error("identity profile redaction runner exited without receipt");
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
  "redacts a reported account's display name natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing identity profile redaction fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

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
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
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

      const operations = createPostgresEventStore({ pool: source });
      const targets = [native, inc].map((pool) => ({ pool, store: createPostgresEventStore({ pool }) }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_profile_redaction_fixture",
          audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
          ...extra,
        }) as EventStoreContext;
      const ulid = (prefix: string, n: number) => prefix + "_01ARZ3NDEKTSV4RRFFQ69G" + String(n).padStart(4, "0");
      const acc = (n: number) => ulid("acc", n);
      const content = (n: number | string, type = "account-profile") =>
        `platform-operations.reported-content-${type}-${typeof n === "number" ? acc(n) : n}`;
      const account = (n: number) => "identity.account-" + acc(n);
      let actions = 0;
      // An operator's recorded redaction of an account's display name, with
      // members replaced.
      const acted = async (n: number, data: Record<string, unknown> = {}, extra?: object) => {
        const payload = {
          actionId: ulid("rca", ++actions),
          targetType: "account-profile",
          targetId: acc(n),
          action: "redact-profile-display-name",
          note: "Names a person",
          operatorUserId: "usr_operator",
          recordedAt: "2026-12-02T10:00:00.000Z",
          ...data,
        };
        await operations.appendToStream({
          streamId: content(payload.targetId, payload.targetType),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: eventTypes[0]!, payload: payload as JsonObject }],
        });
        return payload.actionId;
      };
      type Stored = [type: string, payload: Record<string, unknown>, at?: string];
      const early = "2026-12-01T00:00:00Z";
      // More of one account's history, the same on both targets, each event
      // recorded when it says. The redaction compares that time.
      const changed = async (n: number, facts: Stored[], extra?: object) => {
        for (const { pool, store } of targets) {
          const stored = await store.appendToStream({
            streamId: account(n),
            expectedVersion: "any",
            context: context(extra),
            events: facts.map(([type, payload]) => ({
              eventType: "identity.account." + type,
              payload: payload as JsonObject,
            })),
          });
          for (const [i, [, , at]] of facts.entries())
            await pool.query("UPDATE event_store_events SET recorded_at=$2,occurred_at=$2 WHERE event_id=$1", [
              stored[i]!.eventId,
              at ?? early,
            ]);
        }
      };
      const opened = (n: number, facts: Stored[] = [], data: object = {}, at = early, extra?: object) =>
        changed(
          n,
          [
            [
              "created",
              { accountId: acc(n), accountType: "business", name: "Seller " + n, displayName: "Shop " + n, ...data },
              at,
            ],
            ...facts,
          ],
          extra,
        );
      const profile = (name: string, displayName: string, at?: string): Stored => [
        "profile-updated",
        { name, displayName },
        at,
      ];
      const enforced = (type: string, n: number, data: object = {}): Stored => [
        type,
        {
          enforcement: {
            version: 1,
            enforcementActionId: ulid("enf", n),
            reason: "operator-other",
            reference: null,
            ...data,
          },
        },
      ];
      // One stored event corrected on both targets.
      const corrected = async (n: number, version: number, expression: string) => {
        for (const { pool } of targets)
          await pool.query(
            `UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=$2`,
            [account(n), version],
          );
      };
      const ts = (db = inc, c = otherControl, owner = "identity-profile-redaction-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "identity-profile-redaction-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // What the reaction appended so far: account, type and payload.
      const redacted = async () =>
        (await events(native))
          .filter((event) => event.recorded === "now")
          .map((event) => [
            Number(event.stream_id.slice(-4)),
            event.event_type.slice("identity.account.".length),
            JSON.parse(event.payload) as Record<string, unknown>,
          ]);
      const pair = (n: number, actionId: string, name: object = { name: "Seller " + n }) => [
        [n, "display-name-redacted", { actionId, operatorUserId: "usr_operator" }],
        [n, "profile-updated", { ...name, displayName: "Name removed" }],
      ];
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
        note("empty", await probe());
        // 1 is redacted once for an action recorded twice. 2 took a new name
        // after the action, and 4 took its name in the same millisecond. 3
        // changed only its legal name since. 5's name is a fraction of a
        // millisecond older than the action. 6 has been suspended, badged and
        // traced. 7 is closed, 9 does not exist, 10 is another tenant's and 11
        // holds another account. 12 was stored without a legal name. 13 has
        // already been redacted for another action.
        await opened(1);
        await opened(2, [profile("Seller 2", "New", "2026-12-02T10:00:00.001Z")]);
        await opened(3, [profile("Seller Three", "Shop 3", "2026-12-03T00:00:00Z")]);
        await opened(4, [], {}, "2026-12-02T10:00:00.0004Z");
        await opened(5, [], {}, "2026-12-02T09:59:59.9996Z");
        await opened(6, [
          enforced("suspended", 1),
          enforced("suspended", 1),
          enforced("reactivated", 2, {
            reason: "appeal-upheld",
            reference: { kind: "support-request", supportRequestId: ulid("sup", 1) },
          }),
          ["suspended", {}],
          ["badge-assigned", { badgeKey: "trusted-seller" }],
          ["badge-assigned", { badgeKey: "founding-account", founderNumber: 4 }],
          ["badge-removed", { badgeKey: "trusted-seller" }],
          [
            "founders-window-opened",
            { betaAccessStartedAt: "2026-12-01T00:00:00.000Z", foundersWindowEndsAt: "2027-01-30T00:00:00.000Z" },
          ],
        ]);
        await opened(7, [enforced("closed", 3)]);
        await opened(8);
        await opened(10, [], {}, early, { tenantId: "tnt_other_fixture" });
        await opened(11, [], { accountId: acc(1) });
        await opened(12, [], { name: undefined });
        await opened(13, [
          ["display-name-redacted", { actionId: ulid("rca", 9000), operatorUserId: "usr_operator" }],
          profile("Seller 13", "Name removed"),
        ]);
        const first = await acted(1);
        await acted(1, { actionId: first });
        await acted(2);
        const third = await acted(3);
        await acted(4);
        const fifth = await acted(5);
        const sixth = await acted(
          6,
          { recordedAt: "2026-12-02T12:00:00+02:00" },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        await acted(7);
        // Neither no operator nor one who did not record the action redacts.
        await acted(8, { operatorUserId: null });
        await acted(8, { operatorUserId: "usr_other" });
        for (const n of [9, 10, 11]) await acted(n);
        const twelfth = await acted(12);
        const thirteenth = await acted(13);
        // Actions that redact no name, other targets and another type.
        for (const action of ["dismiss", "contact-account", "escalate-account-suspension"]) await acted(8, { action });
        await acted(8, { targetType: "listing", targetId: "lst_1", action: "unlist" });
        await acted(8, { targetType: "review", targetId: "rvw_1", action: "withdraw-review" });
        await operations.appendToStream({
          streamId: content(8),
          expectedVersion: "any",
          context: context(),
          events: [{ eventType: "platform-operations.reported-content.reported", payload: { targetId: acc(8) } }],
        });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await redacted()).toEqual([
          ...pair(1, first),
          ...pair(3, third, { name: "Seller Three" }),
          ...pair(5, fifth),
          ...pair(6, sixth),
          ...pair(12, twelfth, {}),
          ...pair(13, thirteenth),
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: account(6), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
          { stream_id: account(6), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        const recorded = await outputs(native);
        note("a-outputs", JSON.stringify(recorded.map((positions) => positions?.length)));
        expect(recorded.flat()).toEqual(
          (await events(native)).filter((event) => event.recorded === "now").map((event) => event.global_position),
        );
        expect((await outputs(inc)).flat()).toEqual([]);
        console.info("a: redactions, names set since, stored shapes and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back. The owner takes a new name in between, which a later action
        // redacts and the first one, asked for again, does not.
        await opened(14);
        const fourteenth = await acted(14);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "identity-profile-redaction-incumbent" });
        await ts();
        await changed(14, [profile("Seller 14", "Renamed", "2026-12-03T00:00:00Z")]);
        await acted(14, { actionId: fourteenth });
        const again = await acted(14, { recordedAt: "2026-12-04T00:00:00.000Z" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "identity-profile-redaction-native" });
        await ts();
        await parity();
        expect((await redacted()).slice(-4)).toEqual([...pair(14, fourteenth), ...pair(14, again)]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Identity as a wake context notifies as the incumbent
        // does: once for each redaction's two events.
        await opened(15);
        await opened(16);
        await acted(15);
        await acted(16, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await acted(16);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["identity.account.display-name-redacted", "identity.account.profile-updated"] },
          },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "identity" } },
        ]);
        expect(nativeWakes).toHaveLength(2);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every action. Each redaction is found
        // and each name set since is kept, so neither side appends anything.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "identity-profile-redaction-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A time this port does not evaluate stops the native group and
        // quarantines nothing, as does a badge that is not text, which the
        // incumbent sorts. Once each holds what it does, the group goes on.
        const correct = (n: number, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            content(n),
          ]);
        await opened(17);
        await opened(18, [["badge-assigned", { badgeKey: 4 }]]);
        await acted(17, { recordedAt: "0999-12-31T00:00:00Z" });
        const unread = await events(native);
        note("t-stalled", await probe());
        await correct(17, `payload||'{"recordedAt":"2026-12-02T10:00:00Z"}'`);
        note("t-corrected", await probe());
        const afterTime = await events(native);
        expect(afterTime).toHaveLength(unread.length + 2);
        await acted(18);
        note("t-badge", await probe());
        expect((await quarantineDetail(native)).poison).toEqual([]);
        expect(await events(native)).toEqual(afterTime);
        await corrected(18, 2, `'{"badgeKey":"trusted-seller"}'`);
        note("t-badge-corrected", await probe());
        await ts();
        await parity();
        console.info("t: what this port does not evaluate stalls without a quarantine");

        // A history of 10,000 events is read whole and one event more is
        // refused, on both sides.
        const long = async (n: number, length: number) => {
          await opened(n, [profile("Seller " + n, "Shop " + n)]);
          for (const { pool } of targets) {
            await pool.query(
              `INSERT INTO event_store_events SELECT r.* FROM event_store_events e, generate_series(3,$2::int) v,
                LATERAL jsonb_populate_record(e,jsonb_build_object('stream_version',v,
                  'event_id','evt_01ARZ3NDEKTSV4RRFF'||$3::text||lpad(v::text,6,'0'),
                  'global_position',nextval('event_store_events_global_position_seq'))) r
                WHERE e.stream_id=$1 AND e.stream_version=2`,
              [account(n), length, String(n)],
            );
            await pool.query("UPDATE event_store_streams SET current_version=$2 WHERE stream_id=$1", [
              account(n),
              length,
            ]);
          }
        };
        await long(19, 10_000);
        await long(20, 10_001);
        const nineteenth = await acted(19);
        await acted(20);
        note("h", await probe());
        await ts();
        await parity();
        expect((await redacted()).slice(-2)).toEqual(pair(19, nineteenth));
        console.info("h: the bound on an account's history");

        // What the reader and the redaction throw on, each on its own account:
        // an event the aggregate does not know (deferring a later action), an
        // enforcement record outside its contract, an enforcement the status
        // does not allow, no legal name, a stored list, a head its history
        // disagrees with and a record with another member. 28 keeps moving.
        await opened(21, [["archived", {}]]);
        await opened(22, [enforced("suspended", 4, { reason: "bored" })]);
        await opened(23, [enforced("reactivated", 5)]);
        await opened(24, [], { name: null });
        await opened(25, [["badge-removed", {}]]);
        await corrected(25, 2, "'[]'");
        await opened(26);
        for (const { pool } of targets)
          await pool.query("UPDATE event_store_streams SET current_version=2 WHERE stream_id=$1", [account(26)]);
        await opened(27);
        await opened(28);
        const deferred = [await acted(21), await acted(21, { recordedAt: "2026-12-05T00:00:00.000Z" })];
        for (const n of [22, 23, 24, 25, 26]) await acted(n);
        const last = await acted(27, { severity: "high" });
        const moving = await acted(28);
        note("d", await probe());
        await ts();
        await parity();
        expect((await redacted()).slice(-2)).toEqual(pair(28, moving));
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              Number((b.stream_id as string).slice(-4)),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (n: number) =>
          String(
            (
              await leased(otherControl, "identity-profile-redaction-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(content(n), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: content(22) }));
        note("d-retry-incumbent", await retryIncumbent(22));
        note("d-retry-none", await probe({ retry: content("none_blocked") }));
        await parity();
        // The history and the record are corrected: a retry redacts each name,
        // and settles the action the first had deferred, for which the name
        // was already removed.
        for (const { pool } of targets)
          await pool.query(
            "UPDATE event_store_events SET event_type='identity.account.founders-window-opened' WHERE stream_id=$1 AND stream_version=2",
            [account(21)],
          );
        await correct(27, "payload-'severity'");
        for (const n of [21, 27]) {
          note("d-late-" + n, await probe({ retry: content(n) }));
          note("d-late-incumbent-" + n, await retryIncumbent(n));
        }
        await parity();
        expect((await redacted()).slice(-4)).toEqual([...pair(21, deferred[0]!), ...pair(27, last)]);
        console.info("d: the throws quarantine the same streams; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        const appended = await events(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "identity-profile-redaction-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await events(native)).toEqual(appended);
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 21 20",
        "a-outputs=[2,0,0,2,0,2,2,0,0,0,0,0,0,2,2,0,0,0,0,0]",
        "b-incumbent=1",
        "b-native=applied 24 2",
        "w=applied 27 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 27 0",
        "g-steps=reset,completed",
        "g-after=applied 27 0",
        "t-stalled=page refused",
        "t-corrected=applied 28 1",
        "t-badge=page refused",
        "t-badge-corrected=applied 29 1",
        "h=applied 31 2",
        "d=applied 40 9",
        "d-blocked=[[20,0],[21,1],[22,0],[23,0],[24,0],[25,0],[26,0],[27,0]]",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-21=resolved",
        "d-late-incumbent-21=resolved",
        "d-late-27=resolved",
        "d-late-incumbent-27=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'identity.identity-profile-redaction-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
