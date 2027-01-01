import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import { createPostgresPlatformControlPlane, platformControlPlaneSchemaSql } from "./control-plane";
import { createSchemaRoles, parityFixture, schemaPool, withNativeProgram } from "./test-support/native-program-parity";

/** Each role has the schema of its name: one for either runtime, and one that both work in. */
const roles = ["operations_incumbent", "operations_native", "operations_shared"] as const;
type Role = (typeof roles)[number];
const channel = "platform_projection_operation_events";
/** So that every time lies in the middle of its twenty seconds, as `around` counts them. */
const limits = { claim: 120_000, firstWait: 40_000, longestWait: 160_000 };

type Claimed = Readonly<{ id: string; token: number }>;
type Asked =
  | Readonly<{ do: "claim" }>
  | Readonly<{ do: "state"; id: string }>
  | (Claimed & Readonly<{ do: "keep" | "end"; value: Record<string, unknown> }>)
  | (Claimed & Readonly<{ do: "fail"; value: Record<string, unknown>; again: boolean; refund: boolean }>);
type Worker = (role: Role, asked: Asked) => Promise<unknown>;

/** The TypeScript worker's own functions, answering as the native store does. */
function incumbent(pools: Readonly<Record<Role, PgTransactionalPool>>): Worker {
  const planes = new Map(roles.map((role) => [role, createPostgresPlatformControlPlane(pools[role])]));
  return async (role, asked) => {
    const plane = planes.get(role)!;
    const ownerId = "worker-a";
    const waits = { retryBackoffBaseMs: limits.firstWait, retryBackoffMaxMs: limits.longestWait };
    switch (asked.do) {
      case "claim": {
        const claimed = await plane.claimProjectionOperation({ ownerId, claimTtlMs: limits.claim, ...waits });
        return (
          claimed && {
            id: claimed.operationId,
            kind: claimed.operationKind,
            context: claimed.contextName,
            projection: claimed.projectionName,
            key: claimed.projectionKey,
            stream: claimed.streamId,
            token: Number(claimed.claimFencingToken),
            attempt: claimed.attemptCount,
            progress: claimed.progress,
          }
        );
      }
      case "state":
        return (await plane.getProjectionOperation(asked.id))?.state ?? null;
      default: {
        const claim = { operationId: asked.id, ownerId, fencingToken: String(asked.token) };
        if (asked.do === "fail")
          return plane.failProjectionOperation({
            ...claim,
            ...waits,
            error: asked.value,
            retryable: asked.again,
            refundAttempt: asked.refund,
          });
        if (asked.do === "end") return plane.completeProjectionOperation({ ...claim, result: asked.value });
        return plane.recordProjectionOperationProgress({ ...claim, claimTtlMs: limits.claim, progress: asked.value });
      }
    }
  };
}
/** One of every kind that a claim tells apart, the first asked for first. */
const seed = `INSERT INTO platform_projection_operations (operation_id, operation_kind, state, context_name, projection_name,
    projection_key, stream_id, requested_by_user_id, requested_by_account_id, claim_owner_id, claim_fencing_token,
    claimed_until, attempt_count, next_eligible_at, progress, error, requested_at, started_at, updated_at)
  SELECT id, kind, state, 'catalog', projection, key, stream, 'usr_1', account, owner, token,
    now() + until, attempts, now() + next, progress, error, now() - (20 - nr) * interval '1 hour', now() + started, now() + started
  FROM (VALUES
    (1, 'spent', 'rebuild-context', 'queued', NULL, NULL, NULL, NULL, NULL, NULL::bigint, NULL::interval, 5, interval '0', '{}'::jsonb, '{"message":"It failed."}'::jsonb, interval '-60 s'),
    (2, 'spent-lost', 'rebuild-context', 'running', NULL, NULL, NULL, NULL, 'gone', 9, '-1 s', 6, '0', '{}', NULL, '-60 s'),
    (3, 'rebuild', 'rebuild-projection-group', 'queued', 'items', NULL, NULL, 'acc_1', NULL, NULL, NULL, 0, '0', '{"state":"queued","share":1.5,"name":"“é”"}', NULL, '-60 s'),
    (4, 'later', 'rebuild-projection-group', 'queued', 'items', NULL, NULL, NULL, NULL, NULL, NULL, 1, '40 s', '{}', NULL, '-60 s'),
    (5, 'held', 'rebuild-projection-group', 'running', 'sets', NULL, NULL, NULL, 'other', 2, '40 s', 1, '0', '{}', NULL, '-60 s'),
    (6, 'context', 'rebuild-context', 'queued', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 2, '0', '[1]', '[2]', '-60 s'),
    (7, 'lost', 'rebuild-projection-group', 'running', 'sets', NULL, NULL, NULL, 'gone', 3, '-1 s', 1, '0', '{"state":"running"}', NULL, '-60 s'),
    (8, 'unclaimed', 'retry-blocked-stream', 'running', NULL, 'items:catalog:v1', 'item-“é”', NULL, NULL, NULL, NULL, 0, '0', '{}', NULL, '-160 s'),
    (9, 'unclaimed-yet', 'retry-blocked-stream', 'running', NULL, 'items:catalog:v1', 'item', NULL, NULL, NULL, NULL, 0, '0', '{}', NULL, '-60 s'),
    (10, 'stream', 'retry-blocked-stream', 'queued', NULL, 'items:catalog:v1', 'item', NULL, NULL, NULL, NULL, 4, '0', '{}', NULL, '-60 s')
  ) AS asked (nr, id, kind, state, projection, key, stream, account, owner, token, until, attempts, next, progress, error, started)`;

const times = ["claimed_until", "next_eligible_at", "requested_at", "started_at", "updated_at", "completed_at"];
const inCamelCase = (name: string) => name.replaceAll(/_(.)/gu, (_, letter: string) => letter.toUpperCase());

/** In twenties of seconds from now. */
const around = (value: unknown) =>
  value === null ? null : Math.round((Date.parse(String(value)) - Date.now()) / 20_000) + 0;

/** Every row and event, with times as they lie around now. */
async function written(db: PgTransactionalPool) {
  const { rows } = await db.query<{ row: Record<string, unknown> }>(
    "SELECT to_jsonb(operation) AS row FROM platform_projection_operations AS operation ORDER BY operation_id",
  );
  const { rows: events } = await db.query<{ event: Record<string, unknown>; snapshot: Record<string, unknown> }>(
    `SELECT to_jsonb(event) - 'snapshot' - 'created_at' AS event, snapshot FROM platform_projection_operation_events AS event
     ORDER BY operation_id, sequence`,
  );
  for (const { snapshot } of events)
    for (const name of times.map(inCamelCase))
      if (snapshot[name] !== null) expect(new Date(String(snapshot[name])).toISOString()).toBe(snapshot[name]);
  return {
    rows: rows.map(({ row }) => ({ ...row, ...Object.fromEntries(times.map((name) => [name, around(row[name])])) })),
    events: events.map(({ event, snapshot }) => ({
      ...event,
      snapshot: {
        ...snapshot,
        ...Object.fromEntries(times.map(inCamelCase).map((name) => [name, around(snapshot[name])])),
      },
    })),
  };
}

const config = parityFixture("PROJECTION_OPERATIONS", "projection_operations_parity");
it.skipIf(!config)(
  "claims, renews and ends an operator's requests as the TypeScript worker does, and beside it",
  async () => {
    if (!config) throw new Error("missing projection operations fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = createPgClient(config.url.href);
    try {
      const passwords = await createSchemaRoles(pools.admin, config, roles);
      const at = Object.fromEntries(roles.map((role) => [role, schemaPool(pools.admin, role)])) as Record<
        Role,
        PgTransactionalPool
      >;
      for (const role of roles) {
        await at[role].query(platformControlPlaneSchemaSql);
        await at[role].query(`GRANT SELECT, INSERT, UPDATE ON platform_projection_operations TO ${role};
          GRANT SELECT, INSERT ON platform_projection_operation_events TO ${role}`);
      }
      let heard: string[] = [];
      listener.on("notification", ({ payload }) => heard.push(payload ?? ""));
      await listener.connect();
      await listener.query(`LISTEN ${channel}`);
      /** What was told since the last time, without the moment. */
      const told = async () => {
        await listener.query("SELECT 1");
        // Those of one transaction have no order among each other.
        const all = heard.sort().map((payload) => JSON.parse(payload) as Record<string, unknown>);
        heard = [];
        return all.map(({ emittedAt, ...rest }) => {
          expect(new Date(String(emittedAt)).toISOString()).toBe(emittedAt);
          return rest;
        });
      };

      await withNativeProgram(config, roles, passwords, async ({ tell, next }, urls) => {
        tell(JSON.stringify({ limits, at: Object.fromEntries(roles.map((role, i) => [role, urls[i]])) }));
        const typescript = incumbent(at);
        const native: Worker = async (role, asked) => {
          tell(JSON.stringify({ role, ...asked }));
          return (await next()).answer;
        };

        for (const role of ["operations_incumbent", "operations_native"] as const) await at[role].query(seed);
        /** Asks both, and holds the answer, the rows, the events and the notices against each other. */
        const both = async (asked: Asked) => {
          const expected = await typescript("operations_incumbent", asked);
          const incumbentTold = await told();
          expect([asked, await native("operations_native", asked)]).toEqual([asked, expected]);
          expect(await told()).toEqual(incumbentTold);
          expect(await written(at.operations_native)).toEqual(await written(at.operations_incumbent));
          return expected;
        };
        const change = async (sql: string) => {
          for (const role of ["operations_incumbent", "operations_native"] as const) await at[role].query(sql);
        };
        const cancel = async (id: string) => {
          for (const role of ["operations_incumbent", "operations_native"] as const)
            await createPostgresPlatformControlPlane(at[role]).cancelProjectionOperation({ operationId: id });
          await told();
        };
        const claimed: Record<string, Claimed> = {};
        for (;;) {
          const next = (await both({ do: "claim" })) as Claimed | null;
          if (!next) break;
          claimed[next.id] = next;
        }
        expect(Object.entries(claimed).map(([id, { token }]) => [id, token])).toEqual([
          ["rebuild", 1],
          ["context", 1],
          ["lost", 4],
          ["unclaimed", 1],
          ["stream", 1],
        ]);
        const { rebuild, context, lost, unclaimed, stream } = claimed as Record<string, Claimed>;

        const value = { state: "running", share: 0.25, name: "“é”", nested: { at: null, list: [1, 2.5] } };
        expect(await both({ do: "keep", ...rebuild!, value })).toBe(true);
        expect(await both({ do: "keep", ...rebuild!, token: 2, value: {} })).toBe(false);
        expect(await both({ do: "keep", id: "nobody", token: 1, value })).toBe(false);
        expect(await both({ do: "state", id: "rebuild" })).toBe("running");
        expect(await both({ do: "state", id: "nobody" })).toBeNull();
        expect(await both({ do: "end", ...rebuild!, value: { state: "completed" } })).toBe(true);
        // It has ended, so nothing more is written of it.
        for (const again of [true, false])
          expect(await both({ do: "fail", ...rebuild!, value, again, refund: false })).toBe(false);

        // Another attempt after a wait, the same one again at once, and none.
        expect(await both({ do: "fail", ...context!, value, again: true, refund: false })).toBe(true);
        expect(await both({ do: "fail", ...lost!, value: { message: "It stopped." }, again: true, refund: true })).toBe(
          true,
        );
        expect(await both({ do: "claim" })).toMatchObject({ id: "lost", token: 5, attempt: 2 });
        expect(await both({ do: "fail", ...stream!, value, again: false, refund: false })).toBe(true);

        // A claim that ran out writes nothing, whoever asks.
        await change(
          "UPDATE platform_projection_operations SET claimed_until = now() WHERE operation_id = 'unclaimed'",
        );
        for (const write of ["keep", "end"] as const)
          expect(await both({ do: write, ...unclaimed!, value })).toBe(false);
        expect(await both({ do: "fail", ...unclaimed!, value, again: true, refund: true })).toBe(false);
        // It is taken up once the wait of its attempt is over too.
        expect(await both({ do: "claim" })).toBeNull();
        await change(
          "UPDATE platform_projection_operations SET next_eligible_at = now() WHERE operation_id = 'unclaimed'",
        );
        expect(await both({ do: "claim" })).toMatchObject({ id: "unclaimed", token: 2, attempt: 2 });

        // Cancelled meanwhile: whatever the worker says, it is not tried again.
        for (const id of ["lost", "unclaimed"]) {
          await cancel(id);
          expect(await both({ do: "state", id })).toBe("cancel_requested");
        }
        expect(await both({ do: "end", id: "lost", token: 5, value: { state: "cancelled" } })).toBe(true);
        expect(await both({ do: "fail", id: "unclaimed", token: 2, value, again: true, refund: false })).toBe(true);
        expect(await both({ do: "state", id: "unclaimed" })).toBe("cancelled");

        // The waits grow up to the longest, and the sixth claim is none.
        await change(`UPDATE platform_projection_operations SET attempt_count = 0 WHERE operation_id = 'context'`);
        for (let attempt = 1; attempt <= 5; attempt++) {
          await change(
            "UPDATE platform_projection_operations SET next_eligible_at = now() WHERE operation_id = 'context'",
          );
          expect(await both({ do: "claim" })).toMatchObject({ id: "context", attempt, token: 1 + attempt });
          const failed = { id: "context", token: 1 + attempt, value: { message: `It failed ${String(attempt)}.` } };
          expect(await both({ do: "fail", ...failed, again: true, refund: false })).toBe(true);
        }
        await change(
          "UPDATE platform_projection_operations SET next_eligible_at = now() WHERE operation_id = 'context'",
        );
        expect(await both({ do: "claim" })).toBeNull();
        expect(await both({ do: "state", id: "context" })).toBe("failed");

        // From here on both work in one database.
        const role = "operations_shared";
        const plane = createPostgresPlatformControlPlane(at[role]);
        const asks = async (projectionName: string) => {
          const { operationId } = await plane.enqueueProjectionOperation({
            operationKind: "rebuild-projection-group",
            contextName: "catalog",
            projectionName,
          });
          return operationId;
        };
        const runsOut = () =>
          at[role].query("UPDATE platform_projection_operations SET claimed_until = now(), next_eligible_at = now()");
        const numbers = async (id: string) =>
          (await plane.listProjectionOperationEvents(id)).map((event) => [event.sequence, event.operation.state]);

        // One request is one worker's.
        for (let i = 0; i < 20; i++) {
          const id = await asks(`race-${String(i)}`);
          const order = i % 2 ? [typescript, native] : [native, typescript];
          const answers = (await Promise.all(
            order.map((worker) => worker(role, { do: "claim" })),
          )) as (Claimed | null)[];
          const won = answers.filter((answer) => answer !== null);
          expect(won.map((answer) => answer.id)).toEqual([id]);
          expect(await order[0]!(role, { do: "end", ...won[0]!, value: {} })).toBe(true);
          expect(await order[1]!(role, { do: "end", ...won[0]!, value: {} })).toBe(false);
          expect(await numbers(id)).toEqual([
            [1, "queued"],
            [2, "running"],
            [3, "succeeded"],
          ]);
        }

        for (const [name, first, second] of [
          ["to-native", typescript, native],
          ["to-typescript", native, typescript],
        ] as const) {
          // The one that has it dies in the middle of a rebuild. The other goes on from what it noted.
          const id = await asks(name);
          const earlier = (await first(role, { do: "claim" })) as Claimed;
          expect(earlier).toMatchObject({ id, token: 1, attempt: 1 });
          const progress = { state: "running", reset: ["a"] };
          expect(await first(role, { do: "keep", ...earlier, value: progress })).toBe(true);
          expect(await second(role, { do: "claim" })).toBeNull();
          await runsOut();
          const later = (await second(role, { do: "claim" })) as Claimed;
          expect(later).toMatchObject({ id, token: 2, attempt: 2, progress });
          // Should it live after all, it can say nothing more.
          expect(await first(role, { do: "keep", ...earlier, value: {} })).toBe(false);
          expect(await first(role, { do: "end", ...earlier, value: {} })).toBe(false);
          expect(await first(role, { do: "fail", ...earlier, value: {}, again: true, refund: true })).toBe(false);
          // One that stops hands it back at once, and the attempt does not count.
          const stopped = { value: { message: "It stopped." }, again: true, refund: true };
          expect(await second(role, { do: "fail", ...later, ...stopped })).toBe(true);
          const last = (await first(role, { do: "claim" })) as Claimed;
          expect(last).toMatchObject({ id, token: 3, attempt: 2, progress });
          await plane.cancelProjectionOperation({ operationId: id });
          expect(await first(role, { do: "state", id })).toBe("cancel_requested");
          expect(await first(role, { do: "end", ...last, value: { state: "cancelled" } })).toBe(true);
          expect(await numbers(id)).toEqual(
            ["queued", "running", "running", "running", "queued", "running", "cancel_requested", "cancelled"].map(
              (state, i) => [i + 1, state],
            ),
          );
        }
      });
    } finally {
      await listener.end().catch(() => undefined);
      await closeMultiContextTestPools(pools);
    }
  },
  90_000,
);
