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

const name = "identity_founder_number_runner_parity";
const projectionName = "identity-founder-claim-reaction";
const key = projectionName + ":marketplace:v1";
const leaseName = "projection-group:identity." + projectionName;
const eventTypes = ["marketplace.listing.created", "marketplace.offer.submitted"];
const channel = "platform_event_store_commits";
const roles = [
  "identity_founder_number_source_reader",
  "identity_founder_number_target_writer",
  "identity_founder_number_lease_writer",
] as const;
const schemas = [
  "identity_founder_number_events",
  "identity_founder_number_native",
  "identity_founder_number_control",
  "identity_founder_number_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.IDENTITY_FOUNDER_NUMBER_RUNNER_URL,
    marker = process.env.IDENTITY_FOUNDER_NUMBER_RUNNER_MARKER,
    binary = process.env.IDENTITY_FOUNDER_NUMBER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.IDENTITY_FOUNDER_NUMBER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/identity_founder_number_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/identity_founder_number_runner_parity$/u.test(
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
    throw new Error("invalid identity founder number runner fixture");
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
          [name, "identity-founder-number-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO identity_founder_number_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO identity_founder_number_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO identity_founder_number_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO identity_founder_number_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO identity_founder_number_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO identity_founder_number_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO identity_founder_number_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO identity_founder_number_lease_writer",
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
    subscriptionName: "identity.founder-claim-reaction",
    handlerKind: "reaction",
    sourceContextName: "marketplace",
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
  if (!result.acquired) throw new Error("incumbent could not acquire the identity founder number lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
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
// The positions of the events each applied fact appended.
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
  const dir = await mkdtemp(join(tmpdir(), "identity-founder-number-runner-"));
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
        if (!(await done)) throw new Error("identity founder number runner exited without receipt");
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
  "claims a founder's number and badge natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing identity founder number fixture");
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

      const marketplace = createPostgresEventStore({ pool: source });
      const targets = [native, inc].map((pool) => ({ pool, store: createPostgresEventStore({ pool }) }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_founder_number_fixture",
          audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
          ...extra,
        }) as EventStoreContext;
      const ulid = (prefix: string, n: number) => prefix + "_01ARZ3NDEKTSV4RRFFQ69G" + String(n).padStart(4, "0");
      const acc = (n: number) => ulid("acc", n);
      const account = (n: number | string) => "identity.account-" + (typeof n === "number" ? acc(n) : n);
      const listing = (n: number | string) => "marketplace.listing-" + (typeof n === "number" ? ulid("lst", n) : n);
      const acted = async (streamId: string, type: string, payload: object, extra?: object) => {
        await marketplace.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: "marketplace." + type, payload: payload as JsonObject }],
        });
      };
      // An account's first listing, on a stream numbered as the account is.
      const listed = (n: number, data: object = {}, extra?: object) =>
        acted(listing(n), "listing.created", { listingId: ulid("lst", n), accountId: acc(n), ...data }, extra);
      const offered = (n: number, seller: number, extra?: object) =>
        acted(
          "marketplace.offer-" + ulid("ofr", n),
          "offer.submitted",
          { offerId: ulid("ofr", n), buyerAccountId: acc(n), sellerAccountId: acc(seller) },
          extra,
        );
      type Stored = [type: string, payload: object];
      // Stored Identity events, the same on both targets and recorded before
      // anything the reaction appends.
      const stored = async (streamId: string, facts: Stored[], extra?: object) => {
        for (const { pool, store } of targets) {
          const appended = await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(extra),
            events: facts.map(([type, payload]) => ({ eventType: "identity." + type, payload: payload as JsonObject })),
          });
          await pool.query(
            "UPDATE event_store_events SET recorded_at='2026-12-01T00:00:00Z',occurred_at='2026-12-01T00:00:00Z' WHERE event_id=ANY($1::text[])",
            [appended.map(({ eventId }) => eventId)],
          );
        }
      };
      const window: Stored = [
        "account.founders-window-opened",
        { betaAccessStartedAt: "2026-12-01T00:00:00.000Z", foundersWindowEndsAt: "2027-01-30T00:00:00.000Z" },
      ];
      const created = (n: number | string, facts: Stored[] = [], data: object = {}, extra?: object) =>
        stored(
          account(n),
          [
            [
              "account.created",
              {
                accountId: typeof n === "number" ? acc(n) : n,
                accountType: "business",
                name: "Seller " + n,
                displayName: "Shop " + n,
                ...data,
              },
            ],
            ...facts,
          ],
          extra,
        );
      const opened = (n: number | string, facts: Stored[] = [], data?: object, extra?: object) =>
        created(n, [window, ...facts], data, extra);
      const enforced = (type: string, n: number): Stored => [
        "account." + type,
        {
          enforcement: {
            version: 1,
            enforcementActionId: ulid("enf", n),
            reason: "operator-other",
            reference: null,
          },
        },
      ];
      const ts = (db = inc, c = otherControl, owner = "identity-founder-number-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "identity-founder-number-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      // The target's events, and those each applied act appended, by their
      // place in the store. An append that rolls back leaves a gap in the
      // positions, and the two sides roll back at different steps.
      const placed = async (db: PgQueryable) => {
        const appended = await events(db);
        const places = new Map(appended.map((event, place) => [event.global_position, place]));
        return {
          events: appended.map((event, place) => ({ ...event, global_position: place })),
          outputs: (await outputs(db)).map((positions) => positions?.map((position) => places.get(position) ?? "none")),
        };
      };
      async function parity() {
        const appended = await placed(native);
        expect(appended).toEqual(await placed(inc));
        expect(appended.outputs.flat()).not.toContain("none");
        for (const event of appended.events) expect(event).toMatchObject({ minted: true, one_time: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // What the reaction appended so far, in order: a claim by its number,
      // account and act, a badge by its account and number.
      const claimed = async () =>
        (await events(native))
          .filter((event) => event.recorded === "now")
          .map((event) => {
            const data = JSON.parse(event.payload) as Record<string, unknown>;
            if (event.stream_id !== "identity.founders-cohort-global")
              return ["badge", event.stream_id.slice("identity.account-".length).slice(-4), data.founderNumber];
            return ["claim", String(data.accountId).slice(-4), data.founderNumber, data.qualifyingActId];
          });
      const pair = (n: number, number: number, act = ulid("lst", n)) => {
        const account = String(n).padStart(4, "0");
        return [
          ["claim", account, number, act],
          ["badge", account, number],
        ];
      };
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
        // 1 lists, lists again and then makes an offer. 2 makes an offer to 3,
        // which has not acted. 4's window has not opened and 5 does not exist.
        // 6 is suspended, and its listing is traced. 7 was given the badge by
        // an operator. 8 is another tenant's and 9 holds another account. The
        // last account's id is not a generated one.
        for (const n of [1, 2, 3]) await opened(n);
        await created(4);
        await opened(6, [enforced("suspended", 1)]);
        await opened(7, [["account.badge-assigned", { badgeKey: "founding-account", founderNumber: 40 }]]);
        await opened(8, [], {}, { tenantId: "tnt_other_fixture" });
        await opened(9, [], { accountId: acc(1) });
        await opened("legacy_0010");
        await listed(1, { listingId: " " + ulid("lst", 1) + "\n" });
        await acted(listing("again"), "listing.created", { listingId: "lst_again", accountId: acc(1) });
        await offered(1, 3);
        await offered(2, 3);
        for (const n of [4, 5]) await listed(n);
        await listed(
          6,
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
        for (const n of [7, 8, 9]) await listed(n);
        await listed(10, { accountId: "legacy_0010" });
        // Account ids that name no stream, and another type.
        await listed(11, { accountId: null });
        await listed(12, { accountId: 4 });
        await acted(listing(3), "listing.revised", { listingId: ulid("lst", 3), accountId: acc(3) });
        // A claim is made at the act's time in whole milliseconds.
        await source.query("UPDATE event_store_events SET occurred_at='2026-12-02T10:00:00.0019Z' WHERE stream_id=$1", [
          listing(1),
        ]);
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await claimed()).toEqual([
          ...pair(1, 1),
          ...pair(2, 2, ulid("ofr", 2)),
          ...pair(6, 3),
          ...pair(7, 4).slice(0, 1),
          ...pair(8, 5),
          ...pair(9, 6),
          ...pair(10, 7),
        ]);
        const cohort = (await events(native)).filter((event) => event.stream_id === "identity.founders-cohort-global");
        expect(JSON.parse(cohort[0]!.payload)).toMatchObject({ claimedAt: "2026-12-02T10:00:00.001Z" });
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: "identity.founders-cohort-global", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
          { stream_id: account(6), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        const recorded = await outputs(native);
        note("a-outputs", JSON.stringify(recorded.map((positions) => positions?.length)));
        expect(recorded.flat()).toEqual(
          (await events(native)).filter((event) => event.recorded === "now").map((event) => event.global_position),
        );
        console.info("a: claims, badges, repeats, stored shapes and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back. Each side numbers its claim after the other's.
        await opened(14);
        await opened(15);
        await listed(14);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "identity-founder-number-incumbent" });
        await ts();
        await offered(14, 3);
        await listed(15);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "identity-founder-number-native" });
        await ts();
        await parity();
        expect((await claimed()).slice(-4)).toEqual([...pair(14, 8), ...pair(15, 9)]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Identity as a wake context notifies as the incumbent
        // does: once for the number and once for the badge.
        await opened(16);
        await opened(17);
        await listed(16);
        await listed(17, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await listed(16);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["identity.founders-cohort.founder-number-claimed"] },
          },
          { correlationId: "event", payload: { eventTypes: ["identity.account.badge-assigned"] } },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "identity" } },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "identity" } },
        ]);
        expect(nativeWakes).toHaveLength(4);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every act. Each founder holds a
        // number and a badge, so neither side appends anything.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        const syncIncumbent = async () => {
          let settled = "completed";
          await leased(otherControl, "identity-founder-number-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        note("f-incumbent", await syncIncumbent());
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

        // A badge that is not text, which the incumbent sorts, a list for an
        // account id, which it renders, and a stream head its history disagrees
        // with, on which it retries the claim and then gives up, stop the
        // native group and quarantine nothing. Once each is corrected the group
        // goes on.
        const correct = (n: number, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            listing(n),
          ]);
        await opened(18, [["account.badge-assigned", { badgeKey: 4 }]]);
        await opened(19);
        await opened(20);
        await listed(18);
        note("t-badge", await probe());
        for (const { pool } of targets)
          await pool.query(
            `UPDATE event_store_events SET payload='{"badgeKey":"trusted-seller"}' WHERE stream_id=$1 AND stream_version=3`,
            [account(18)],
          );
        note("t-badge-corrected", await probe());
        await listed(19, { accountId: [acc(19)] });
        note("t-list", await probe());
        await correct(19, `jsonb_set(payload,'{accountId}','"${acc(19)}"')`);
        note("t-list-corrected", await probe());
        const moveHead = async (version: number) => {
          for (const { pool } of targets)
            await pool.query("UPDATE event_store_streams SET current_version=$2 WHERE stream_id=$1", [
              account(20),
              version,
            ]);
        };
        await moveHead(3);
        const unmoved = await events(native);
        await listed(20);
        note("t-head", await probe());
        expect(await events(native)).toEqual(unmoved);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        await moveHead(2);
        note("t-head-corrected", await probe());
        await ts();
        await parity();
        expect((await claimed()).slice(-6)).toEqual([...pair(18, 12), ...pair(19, 13), ...pair(20, 14)]);
        console.info("t: what this port does not evaluate stalls without a quarantine");

        // What the claim throws on, each on its own listing: an account event
        // the aggregate does not know (deferring a later act), no listing id, a
        // blank one, a closed account, whose number is not kept, and a held
        // number that is none. 28 keeps moving.
        await opened(21, [["account.archived", {}]]);
        for (const n of [22, 23, 25, 28]) await opened(n);
        await opened(24, [enforced("closed", 2)]);
        await stored("identity.founders-cohort-global", [
          ["founders-cohort.founder-number-claimed", { accountId: acc(25), founderNumber: 0 }],
        ]);
        await listed(21);
        await listed(21);
        await listed(22, { listingId: undefined });
        await listed(23, { listingId: " " });
        for (const n of [24, 25, 28]) await listed(n);
        const unclaimed = (await claimed()).length;
        note("d", await probe());
        await ts();
        await parity();
        expect((await claimed()).slice(unclaimed)).toEqual(pair(28, 16));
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
              await leased(otherControl, "identity-founder-number-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(listing(n), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: listing(24) }));
        note("d-retry-incumbent", await retryIncumbent(24));
        note("d-retry-none", await probe({ retry: listing("none_blocked") }));
        await parity();
        // The history or the act is corrected: a retry claims the number, and
        // settles the act the first had deferred, whose account now holds one.
        for (const [n, version, type] of [
          [21, 3, "founders-window-opened"],
          [24, 3, "suspended"],
        ] as const)
          for (const { pool } of targets)
            await pool.query(
              "UPDATE event_store_events SET event_type='identity.account.'||$3::text WHERE stream_id=$1 AND stream_version=$2",
              [account(n), version, type],
            );
        await correct(22, `payload||'{"listingId":"${ulid("lst", 22)}"}'`);
        for (const n of [21, 24, 22]) {
          note("d-late-" + n, await probe({ retry: listing(n) }));
          note("d-late-incumbent-" + n, await retryIncumbent(n));
        }
        await parity();
        expect((await claimed()).slice(-6)).toEqual([...pair(21, 17), ...pair(24, 18), ...pair(22, 19)]);
        console.info("d: the throws quarantine the same streams and keep no number; a retry claims");

        // The cohort is filled to its last number. It is claimed once, the
        // next founder gets none, and one who holds a number still gets the
        // badge.
        for (const n of [30, 31, 32]) await opened(n);
        await stored(
          "identity.founders-cohort-global",
          Array.from(
            { length: 499 - 19 },
            (_, i): Stored => [
              "founders-cohort.founder-number-claimed",
              { accountId: i === 0 ? acc(32) : "acc_filled_" + i, founderNumber: 20 + i },
            ],
          ),
        );
        for (const n of [30, 31, 32]) await listed(n);
        const filled = (await claimed()).length;
        note("c", await probe());
        await ts();
        await parity();
        expect((await claimed()).slice(filled)).toEqual([...pair(30, 500), ...pair(32, 20).slice(1)]);
        console.info("c: the cohort's cap");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        const appended = await events(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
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
        "a=applied 14 13",
        "a-outputs=[2,0,0,2,0,0,2,1,2,2,2,0,0]",
        "b-incumbent=1",
        "b-native=applied 17 2",
        "w=applied 20 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 20 0",
        "g-steps=reset,completed",
        "g-after=applied 20 0",
        "t-badge=page refused",
        "t-badge-corrected=applied 21 1",
        "t-list=page refused",
        "t-list-corrected=applied 22 1",
        "t-head=page refused",
        "t-head-corrected=applied 23 1",
        "d=applied 30 7",
        "d-blocked=[[21,1],[22,0],[23,0],[24,0],[25,0]]",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-21=resolved",
        "d-late-incumbent-21=resolved",
        "d-late-24=resolved",
        "d-late-incumbent-24=resolved",
        "d-late-22=resolved",
        "d-late-incumbent-22=resolved",
        "c=applied 33 3",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'identity.identity-founder-claim-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
