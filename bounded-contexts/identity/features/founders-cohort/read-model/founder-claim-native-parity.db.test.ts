import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  drainLocalProjectionHandlerSets,
  loadSubscriptionCheckpoint,
} from "@chase-sets/bounded-context-runtime";
import { createAccountUserTestRequestContext } from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
  createPgPool,
  createPostgresEventStore,
  type PgPoolClient,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { createIdentityServices } from "../../../support/runtime-support/services";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";
import { applyNativeFounderHandback } from "./founder-claim-handback.test-support";
import { buildFoundersCohortProjectionHandlers } from "./projection";
import { identityFoundersCohortSchemaSql } from "./schema";

const binary = process.env.IDENTITY_FOUNDER_PROJECTION_PARITY_BINARY;
const exec = promisify(execFile);
const eventType = "identity.founders-cohort.founder-number-claimed";
const claimSqlDigest = "456b4dca2fb260a1c948c1ce7bd34589d5c842ef0534a537a6dd37e16ef0b7f1";
const claimedAt = "2026-01-01T12:00:00.000Z";
const schemas = ["founder_claim_parity_ts", "founder_claim_parity_rust"] as const;
const runnerCheckpointKey = "identity-founders-cohort-projection:identity:v1";
type FixtureSchema = (typeof schemas)[number];

function claim(
  streamVersion: number,
  accountId: string,
  founderNumber: number,
  qualifyingActType: "offer-submitted" | "listing-created",
  tenantId: string,
) {
  const data = { accountId, founderNumber, qualifyingActType, qualifyingActId: `act_${streamVersion}`, claimedAt };
  return {
    data,
    event: buildTransportEvent(eventType, data, {
      id: `evt_founder_${streamVersion}`,
      streamId: "identity.founders-cohort-global",
      streamVersion,
      globalPosition: String(9_007_199_254_740_992n + BigInt(streamVersion)),
      tenantId,
    }),
  };
}

type Claim = ReturnType<typeof claim>;

async function pid(client: PgPoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const value = rows[0]?.pid;
  if (rows.length !== 1 || value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Expected a disposable PostgreSQL backend PID.");
  }
  return value;
}

async function appendAcrossRustHeadFence<T>(
  appender: PgPoolClient,
  source: PgPoolClient,
  append: () => Promise<T>,
  replay: (event: T) => Promise<void>,
): Promise<T> {
  const appenderPid = await pid(appender);
  const sourcePid = await pid(source);
  if (appenderPid === sourcePid) throw new Error("Founder append and source must use different sessions.");

  let open = false;
  let replayRun: Promise<void> | undefined;
  let replayFinished = false;
  try {
    await appender.query("BEGIN");
    open = true;
    await appender.query("SET LOCAL idle_in_transaction_session_timeout = '6s'");
    const event = await append();
    replayRun = replay(event).finally(() => {
      replayFinished = true;
    });
    // Observe the actual error below, but don't leave a rejected child promise
    // unhandled while polling the database for its wait.
    void replayRun.catch(() => {});
    let blocked = false;
    for (let attempt = 0; attempt < 40 && !replayFinished; attempt++) {
      const { rows } = await appender.query<{ blocked: boolean }>(
        `SELECT $1::integer = ANY(pg_blocking_pids($2::integer))
                AND EXISTS (
                  SELECT 1 FROM pg_catalog.pg_locks
                  WHERE pid = $2::integer AND locktype = 'advisory'
                    AND mode = 'ExclusiveLock' AND NOT granted AND objsubid = 1
                    AND classid::bigint = (($3::bigint >> 32) & 4294967295)
                    AND objid::bigint = ($3::bigint & 4294967295)
                ) AS blocked`,
        [appenderPid, sourcePid, EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY],
      );
      if (rows[0]?.blocked === true) {
        blocked = true;
        break;
      }
      await delay(50);
    }
    if (replayFinished) await replayRun;
    expect(blocked, "Rust must wait on the incumbent's in-flight global append before reading the head").toBe(true);
    await appender.query("COMMIT");
    open = false;
    await replayRun;
    return event;
  } finally {
    try {
      if (open) await appender.query("ROLLBACK");
    } finally {
      // Unblock and drain the already-submitted child before either session is
      // released, including on assertion or transaction failure.
      await replayRun?.catch(() => {});
    }
  }
}

async function applyNative(executable: string, client: PgPoolClient, { event, data }: Claim) {
  const { stdout } = await exec(
    executable,
    [
      event.id,
      event.streamId,
      String(event.streamVersion),
      event.globalPosition,
      event.type,
      data.accountId,
      String(data.founderNumber),
      data.qualifyingActType,
      data.qualifyingActId,
      data.claimedAt,
    ],
    { env: {}, timeout: 3_000, maxBuffer: 4_096 },
  );
  const line = stdout.replace(/\r?\n$/, "");
  const [sql, ...bindings] = line.split("\t");
  if (!sql || /[\r\n]/.test(line) || createHash("sha256").update(sql).digest("hex") !== claimSqlDigest) {
    throw new Error("Founder fixture refused an unreviewed statement.");
  }
  // The probe reports a fixed token after checking the account binding, so the
  // identifier never reaches its output; the statement binds the known account.
  expect(bindings).toEqual([
    "account:input",
    String(data.founderNumber),
    data.qualifyingActType,
    data.qualifyingActId,
    data.claimedAt,
    String(event.streamVersion),
  ]);
  const [, number, actType, act, at, version] = bindings;
  await client.query(sql, [data.accountId, Number(number), actType, act, at, Number(version)]);
}

describe.skipIf(binary === undefined)("native founders-cohort projection against disposable PostgreSQL", () => {
  it("matches the incumbent claim rows and can hand the read model back without duplicate founder numbers", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Founder parity requires an absolute binary path.");
    const executable = binary;
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 1,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    try {
      const client = await pool.connect();
      const created: FixtureSchema[] = [];
      try {
        await assertDisposableWorkerParityDatabase(client, token);
        await client.query("SET TIME ZONE 'UTC'");
        const select = (schema: FixtureSchema) => client.query(`SET search_path TO "${schema}", pg_catalog`);
        for (const schema of schemas) {
          await client.query(`CREATE SCHEMA "${schema}"`);
          created.push(schema);
          await select(schema);
          await client.query(identityFoundersCohortSchemaSql);
        }
        const incumbent = buildFoundersCohortProjectionHandlers(client)[eventType]!;
        const rows = async () =>
          (
            await client.query(
              `SELECT account_id, founder_number, qualifying_act_type, qualifying_act_id,
                      claimed_at::text, last_stream_version::text
               FROM identity_founder_claims ORDER BY founder_number`,
            )
          ).rows;
        const first = claim(1, "acc_first", 1, "listing-created", "tnt_first");
        const next = claim(4, "acc_first", 1, "offer-submitted", "tnt_first");
        const second = claim(7, "acc_second", 2, "listing-created", "tnt_second");
        const stale = claim(2, "acc_first", 3, "listing-created", "tnt_first");
        const duplicateNumber = claim(8, "acc_conflict", 2, "offer-submitted", "tnt_third");
        const third = claim(9, "acc_third", 3, "offer-submitted", "tnt_third");
        const replay = [first, next, second, next, stale];
        await select(schemas[0]);
        for (const entry of replay) await incumbent(entry.event);
        const expected = await rows();
        expect(expected).toMatchObject([
          {
            account_id: "acc_first",
            founder_number: 1,
            qualifying_act_type: "offer-submitted",
            last_stream_version: "4",
          },
          {
            account_id: "acc_second",
            founder_number: 2,
            qualifying_act_type: "listing-created",
            last_stream_version: "7",
          },
        ]);
        await expect(incumbent(duplicateNumber.event)).rejects.toMatchObject({ code: "23505" });
        expect(await rows()).toEqual(expected);

        await select(schemas[1]);
        for (const entry of replay) await applyNative(executable, client, entry);
        expect(await rows()).toEqual(expected);
        await expect(applyNative(executable, client, duplicateNumber)).rejects.toMatchObject({ code: "23505" });
        expect(await rows()).toEqual(expected);
        await incumbent(third.event);
        const handedBack = await rows();
        await select(schemas[0]);
        await incumbent(third.event);
        expect(handedBack).toEqual(await rows());
        expect(handedBack).toHaveLength(3);
      } finally {
        try {
          for (const schema of created) await client.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          client.release();
        }
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);

  it("preserves incumbent quarantine and resumes from the Rust receipt and checkpoint", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Founder parity requires an absolute binary path.");
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 2,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    const sourcePageCursors: unknown[] = [];
    const connect = async () => {
      const client = await pool.connect();
      try {
        await assertDisposableWorkerParityDatabase(client, token);
        await client.query("SET search_path TO founder_worker_baseline_ts, pg_catalog");
        return client;
      } catch (error) {
        client.release(error);
        throw error;
      }
    };
    const scoped: PgTransactionalPool = {
      connect,
      async query<Row>(sql: string, parameters?: readonly unknown[]) {
        const client = await connect();
        try {
          if (sql.includes("WHERE events.global_position > $1::bigint")) sourcePageCursors.push(parameters?.[0]);
          return await client.query<Row>(sql, parameters);
        } finally {
          client.release();
        }
      },
    };
    try {
      const setup = await pool.connect();
      try {
        await assertDisposableWorkerParityDatabase(setup, token);
        await setup.query("CREATE SCHEMA founder_worker_baseline_ts");
      } finally {
        setup.release();
      }
      try {
        await scoped.query(composeModuleSchemaSql({ schemaSql: identityFoundersCohortSchemaSql }));
        const services = createIdentityServices(createProjectionAwarePool(scoped), {
          capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
        });
        const projectors = services.projectors.filter(
          ({ projectionName }) => projectionName === "identity-founders-cohort-projection",
        );
        expect(projectors).toHaveLength(1);
        const store = createPostgresEventStore({ pool: scoped });
        const context = createAccountUserTestRequestContext().context!;
        const claimed = (accountId: string, founderNumber: number) => ({
          eventType,
          payload: {
            accountId,
            founderNumber,
            qualifyingActType: "listing-created",
            qualifyingActId: `act_${accountId}`,
            claimedAt,
          },
        });
        const append = (streamId: string, events: readonly ReturnType<typeof claimed>[]) =>
          store.appendToStream({ streamId, expectedVersion: "no_stream", events, context });
        const [applied, poisoned, deferred] = await append("identity.founders-cohort-global", [
          claimed("acc_first", 1),
          claimed("acc_conflict", 1),
          claimed("acc_deferred", 2),
        ]);
        await append("other.identity-founder-fixture", [claimed("acc_excluded", 3)]);
        const [continued] = await append("identity.founder-fixture", [claimed("acc_continued", 2)]);
        const drain = () => drainLocalProjectionHandlerSets("identity", scoped, projectors);
        const capture = async () => ({
          checkpoint: await loadSubscriptionCheckpoint(scoped, runnerCheckpointKey),
          claims: (
            await scoped.query("SELECT account_id, founder_number FROM identity_founder_claims ORDER BY founder_number")
          ).rows,
          receipts: (
            await scoped.query(
              "SELECT event_id, status FROM event_subscription_applications WHERE projection_key = $1 ORDER BY global_position",
              [runnerCheckpointKey],
            )
          ).rows,
          poison: (
            await scoped.query(
              "SELECT event_id, failure_kind, state FROM event_projection_poison_events WHERE projection_key = $1",
              [runnerCheckpointKey],
            )
          ).rows,
          blocked: (
            await scoped.query(
              `SELECT stream_id, last_seen_global_position::text, deferred_event_count::text
             FROM event_projection_blocked_streams WHERE projection_key = $1`,
              [runnerCheckpointKey],
            )
          ).rows,
        });
        await drain();
        const expected = {
          checkpoint: continued!.globalPosition,
          claims: [
            { account_id: "acc_first", founder_number: 1 },
            { account_id: "acc_continued", founder_number: 2 },
          ],
          receipts: [
            { event_id: String(applied!.eventId), status: "applied" },
            { event_id: String(poisoned!.eventId), status: "poison" },
            { event_id: String(continued!.eventId), status: "applied" },
          ],
          poison: [{ event_id: String(poisoned!.eventId), failure_kind: "poison", state: "blocked" }],
          blocked: [
            {
              stream_id: "identity.founders-cohort-global",
              last_seen_global_position: deferred!.globalPosition,
              deferred_event_count: "1",
            },
          ],
        };
        expect(await capture()).toEqual(expected);
        await drain();
        expect(await capture()).toEqual(expected);

        const nativeStream = "identity.founder-native-fixture";
        const nativeClaim = claimed("acc_native", 3);
        const native = await (async () => {
          const appender = await scoped.connect();
          try {
            const nativeClient = await scoped.connect();
            try {
              return await appendAcrossRustHeadFence(
                appender,
                nativeClient,
                async () => {
                  const [event] = await store.appendToStreamInTransaction(appender, {
                    streamId: nativeStream,
                    expectedVersion: "no_stream",
                    events: [nativeClaim],
                    context,
                  });
                  if (!event) throw new Error("The disposable transaction did not append the Founder claim.");
                  return event;
                },
                (event) =>
                  applyNativeFounderHandback(binary, nativeClient, {
                    previousCheckpoint: continued!.globalPosition,
                    id: String(event.eventId),
                    streamId: nativeStream,
                    streamVersion: event.streamVersion,
                    globalPosition: event.globalPosition,
                    ...nativeClaim.payload,
                  }),
              );
            } finally {
              nativeClient.release();
            }
          } finally {
            appender.release();
          }
        })();
        const checkpointIdentity = async () =>
          (
            await scoped.query(
              `SELECT checkpoint.lease_owner_id, checkpoint.lease_fencing_token::text, recovery.last_global_position::text
               FROM event_subscription_checkpoints AS checkpoint
               JOIN event_projection_recovery_markers AS recovery
                 ON recovery.projection_kind = 'subscription' AND recovery.projection_key = checkpoint.checkpoint_key
               WHERE checkpoint.checkpoint_key = $1`,
              [runnerCheckpointKey],
            )
          ).rows;
        expect(await checkpointIdentity()).toEqual([
          {
            lease_owner_id: "founder-native-fixture",
            lease_fencing_token: "17",
            last_global_position: native.globalPosition,
          },
        ]);
        const [resumed] = await store.appendToStream({
          streamId: nativeStream,
          expectedVersion: native.streamVersion,
          events: [claimed("acc_resumed", 4)],
          context,
        });
        const handBack = () =>
          drainLocalProjectionHandlerSets("identity", scoped, projectors, {
            ownerId: "founder-incumbent-fixture",
            fencingToken: "18",
          });
        const nativeReceipt = async () =>
          (
            await scoped.query(
              `SELECT lease_owner_id, lease_fencing_token::text, status FROM event_subscription_applications
               WHERE projection_key = $1 AND event_id = $2`,
              [runnerCheckpointKey, String(native.eventId)],
            )
          ).rows;
        const expectedReceipt = [
          { lease_owner_id: "founder-native-fixture", lease_fencing_token: "17", status: "applied" },
        ];
        expect(await nativeReceipt()).toEqual(expectedReceipt);
        sourcePageCursors.length = 0;
        await handBack();
        expect(sourcePageCursors).toEqual([native.globalPosition, resumed!.globalPosition]);
        const settled = {
          ...expected,
          checkpoint: resumed!.globalPosition,
          claims: [
            ...expected.claims,
            { account_id: "acc_native", founder_number: 3 },
            { account_id: "acc_resumed", founder_number: 4 },
          ],
          receipts: [
            ...expected.receipts,
            { event_id: String(native.eventId), status: "applied" },
            { event_id: String(resumed!.eventId), status: "applied" },
          ],
        };
        expect(await capture()).toEqual(settled);
        expect(await checkpointIdentity()).toEqual([
          {
            lease_owner_id: "founder-incumbent-fixture",
            lease_fencing_token: "18",
            last_global_position: resumed!.globalPosition,
          },
        ]);
        await handBack();
        expect(await capture()).toEqual(settled);
        expect(await nativeReceipt()).toEqual(expectedReceipt);
      } finally {
        await scoped.query("DROP SCHEMA founder_worker_baseline_ts CASCADE");
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);
});
