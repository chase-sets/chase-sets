import { request as httpRequest } from "node:http";
import type { JsonValue } from "@chase-sets/primitives/json";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Door } from "./compare";
import { forgotten, terms } from "./customer-feedback-exports";
import { owners } from "./customer-feedback-fixtures";
import {
  answered,
  context,
  count,
  everywhere,
  holds,
  maker,
  post,
  redactions,
  refused,
  runs,
  stored,
  streamOf,
  why,
  type Data,
} from "./customer-feedback-privacy";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day, hour, minute } from "./times";

type Run = Readonly<{
  scannedCount: number;
  eligibleCount: number;
  redactedCount: number;
  heldCount: number;
  errorCount: number;
  state: string;
}>;

const leases = "customer_feedback_retention_leases";
const noted = "customer_feedback_retention_runs";
const none = "0 and 0";

/** What was written long ago is taken away, some at a time. */
export async function retained(bench: Bench) {
  const { compare } = bench;
  const year = 400 * day;
  const old = [await answered(bench, year), await answered(bench, year), await answered(bench, year)];
  const kept = await answered(bench, year);
  await answered(bench, 364 * day);
  await bench.sync();
  await compare.same("a hold on what is old", 201, post(bench, holds(kept.one), { ...why, holdId: "old" }));
  await bench.sync();
  const step = async (name: string, status: number, body: Data, right: readonly unknown[], door: Door = "front") => {
    const { native } = await compare.same(name, status, post(bench, runs, body), { door });
    const told = () => {
      const { scannedCount, eligibleCount, redactedCount, heldCount, errorCount, state } = native.json<Run>();
      return [scannedCount, eligibleCount, redactedCount, heldCount, errorCount, state];
    };
    expected(bench, name, native, told, right);
    compare.note(`${name}: the lease`, (await count(bench, leases)) === none ? null : "is left");
  };
  const before = await stored(bench);
  const two = { mode: "preview", batchLimit: 2, runId: "look_1" } as const;
  await step("a look at two", 202, two, [2, 2, 0, 0, 0, "running"]);
  await step("the next two", 202, two, [2, 1, 0, 1, 0, "running"], "back");
  await step("no more", 200, two, [0, 0, 0, 0, 0, "completed"]);
  await step("no more again", 200, { mode: "preview", runId: "look_1" }, [0, 0, 0, 0, 0, "completed"]);
  await step("a look at all", 200, { mode: "preview", batchLimit: null, runId: null }, [4, 3, 0, 1, 0, "completed"]);
  compare.note("a look", (await stored(bench)) === before ? null : "stores events");
  const mismatch = "retention_run_mismatch";
  await refused(bench, "a look that is to take", 409, post(bench, runs, { ...two, mode: "execute" }), mismatch);
  await everywhere(bench, `UPDATE ${noted} SET policy_version = 'v0' WHERE run_id = 'look_1'`);
  await refused(bench, "a run of before", 409, post(bench, runs, two), mismatch);

  // One is held by now, which its page does not say yet.
  await compare.same("a hold just now", 201, post(bench, holds(old[1]!.one), { ...why, holdId: "new" }));
  const take = { mode: "execute", runId: "take-1" } as const;
  await step("one is taken", 202, { ...take, batchLimit: 1 }, [1, 1, 1, 0, 0, "running"], "back");
  await step("all that may be", 200, { ...take, batchLimit: 1_000 }, [3, 2, 1, 1, 1, "completed"]);
  await step("before the pages know", 200, { mode: "execute" }, [4, 3, 2, 1, 1, "completed"]);
  compare.note("what was taken", (await stored(bench)) === before + 3 ? null : "is not two and a hold");
  await bench.sync();
  await step("when they know", 200, { mode: "execute", batchLimit: 500 }, [2, 0, 0, 2, 0, "completed"]);

  // By a policy that says less, pages without a history are due as well.
  const put = (days: JsonValue) =>
    everywhere(
      bench,
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value, effective_from, created_at, updated_at)
        VALUES ('poldoc_privacy', 'customer-feedback.retention-schedule', $1, 'x', 'active', $2, $3, $3, $3)
        ON CONFLICT (document_id) DO UPDATE SET value = EXCLUDED.value`,
      [context, JSON.stringify({ ...terms, responseContentDays: days }), ago(hour)],
    );
  await put("30");
  await forgotten();
  const shorter = post(bench, runs, { mode: "execute", batchLimit: 7 });
  const { native: short } = await compare.same("a shorter time", 202, shorter);
  expected(bench, "a shorter time", short, () => short.json<Run>().errorCount > 0, true);
  await bench.sync();
  await put(0);
  await forgotten();
  const unread = { mode: "preview", runId: "unread" } as const;
  await compare.same("a policy nobody can read", 500, post(bench, runs, unread));
  await everywhere(bench, "DELETE FROM platform_policy_documents");
  await forgotten();
  await step("the run of that policy, later", 200, unread, [2, 0, 0, 2, 0, "completed"]);
}

/** Staff took a part of three of them away before. One key is what the retention itself once used. */
export async function partly(bench: Bench) {
  const { compare } = bench;
  const parts = ["response-content", "direct-identifiers", "response-content"] as const;
  for (const [n, scope] of parts.entries()) {
    const { one } = await answered(bench, 400 * day);
    await bench.sync();
    const idempotencyKey = n === 2 ? `customer-feedback-privacy.v1:${one}` : "staff";
    const body = { ...why, scope, idempotencyKey };
    await compare.same(`${scope} is gone already, ${n}`, 200, post(bench, redactions(one), body));
  }
  await bench.sync();
  const before = await stored(bench);
  const step = async (name: string, mode: string, right: readonly unknown[]) => {
    const { native } = await compare.same(name, 200, post(bench, runs, { mode }));
    const told = () => {
      const { scannedCount, redactedCount, heldCount, errorCount } = native.json<Run>();
      return [scannedCount, redactedCount, heldCount, errorCount];
    };
    expected(bench, name, native, told, right);
  };
  await step("a look at what is left", "preview", [5, 0, 2, 0]);
  await step("what is left goes", "execute", [5, 3, 2, 0]);
  await step("what is left goes, before the pages know", "execute", [5, 3, 2, 0]);
  compare.note("what was left", (await stored(bench)) === before + 3 ? null : "did not go once each");
  await bench.sync();
  await step("nothing is left", "execute", [2, 0, 2, 0]);
}

/** As many as one step may take, each with the longest answer there is. */
export async function crowded(bench: Bench) {
  const comment = "é".repeat(2_000);
  // One by one, so that both sides store them in one order.
  for (let n = 0; n < 510; n += 1) await answered(bench, 400 * day, { comment });
  await bench.sync();
  const step = post(bench, runs, { mode: "execute", batchLimit: 500 });
  const { native } = await bench.compare.same("a full step", 202, step);
  const told = () => {
    const { scannedCount, redactedCount, heldCount, errorCount } = native.json<Run>();
    return [scannedCount, redactedCount + heldCount, errorCount];
  };
  expected(bench, "a full step", native, told, [500, 500, 0]);
}

/** One run at a time, whoever has it. */
export async function alone(bench: Bench) {
  const { compare, databases } = bench;
  const ask = post(bench, runs, { mode: "preview" });
  const put = (key: string, before: number) =>
    everywhere(bench, `INSERT INTO ${leases} (lease_key, holder_id, expires_at) VALUES ($1, 'somebody', $2)`, [
      key,
      ago(before),
    ]);
  await put("response-retention", -minute * 10);
  await refused(bench, "a run beside another", 409, ask, "retention_already_running");
  await everywhere(bench, `UPDATE ${leases} SET expires_at = $1`, [ago(1)]);
  await put("long over", 2 * hour);
  await put("just over", minute);
  await compare.same("a run after one that died", 200, ask);
  for (const rows of await everywhere(bench, `SELECT lease_key FROM ${leases}`)) {
    const left = rows.map((row) => row.lease_key).join(" and ");
    compare.note("the leases of others", left === "just over" ? null : `are ${left}`);
  }
  await everywhere(bench, `DELETE FROM ${leases}`);

  // The lock of a release before the lease.
  const lock = "(hashtextextended('customer-feedback:response-retention', 0))";
  const clients = await Promise.all(sides.map((side) => databases.on(side, context).connect()));
  for (const client of clients) await client.query(`SELECT pg_advisory_lock${lock}`);
  await compare.same("a run beside one of a release before", 500, ask);
  for (const client of clients) {
    await client.query(`SELECT pg_advisory_unlock${lock}`);
    client.release();
  }
  compare.note("the lease of a run that failed", (await count(bench, leases)) === none ? null : "is left");

  const native = databases.on("native", context);
  const before = (await native.query<{ id: string }>(`SELECT run_id AS id FROM ${noted}`)).rows.map(({ id }) => id);
  const answers = await atOnce(
    bench,
    "many runs at once",
    [200, 409],
    Array.from({ length: 10 }, () => ask),
  );
  const done = answers.filter(({ status }) => status === 200).length;
  // Only the native side was asked these.
  const made = await native.query(`DELETE FROM ${noted} WHERE run_id <> ALL($1) RETURNING run_id`, [before]);
  compare.note("many runs at once", done > 0 && done === made.rows.length ? null : `${done} made ${made.rows.length}`);
}

const taking: Caught = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: "NEW.event_type = 'customer-feedback.response.redacted'",
};

/** Somebody else is first, a caller leaves, and the host dies between two redactions. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const raced = await answered(bench);
  await bench.sync();
  const ask = post(bench, redactions(raced.one), { ...why, scope: "all-sensitive", idempotencyKey: "raced" });
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(raced.n),
        expectedVersion: raced.version,
        context: maker,
        events: [
          {
            eventType: "customer-feedback.response.privacy-hold-placed",
            payload: {
              eventSchemaVersion: 1,
              invitationId: raced.one,
              holdId: "first",
              reason: "legal-case",
              actorId: owners.one,
              placedAt: ago(hour),
            },
          },
        ],
      },
    ]);
  await held.blocking(
    bench,
    beside,
    async (go) => {
      const answer = compare.same("a redaction behind somebody's hold", 409, ask);
      await held.waiting(bench, context);
      await go();
      await answer;
    },
    context,
  );
  await held.align(bench, context);
  await refused(bench, "the redaction again", 409, ask, "privacy_hold_active");

  for (const [name, runId, leaves] of [
    ["a run whose caller leaves", "left", true],
    ["a run whose host dies", "died", false],
  ] as const) {
    await answered(bench, 500 * day);
    const second = await answered(bench, 500 * day);
    await bench.sync();
    const body = { mode: "execute", runId };
    const run = post(bench, runs, body);
    const before = await stored(bench);
    // The second of them waits until it is looked at.
    const when = `${taking.when} AND NEW.payload->>'invitationId' = '${second.one}'`;
    const undo = await trap(native, !leaves, { ...taking, when });
    await holding(native, async (caught) => {
      const text = JSON.stringify(body);
      const left = httpRequest({
        host: "127.0.0.1",
        port: bench.native().port,
        agent: false,
        method: "POST",
        path: run.path,
        headers: {
          ...run.headers,
          host: publicHost,
          "content-type": "application/json",
          "content-length": text.length,
        },
      });
      left.on("error", () => {});
      left.end(text);
      await caught();
      if (!leaves)
        return bench
          .native()
          .stop("SIGKILL")
          .then(() => undefined);
      left.destroy();
      // Long enough for the host to see it.
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    if (leaves) {
      await until(name, async () => {
        const sql = `SELECT FROM ${noted} WHERE run_id = $1 AND state = 'completed'`;
        return (await native.query(sql, [runId])).rows.length === 1;
      });
      await undo();
    } else {
      await until("the end of the write", async () => {
        const busy = await native.query<{ busy: boolean }>(
          "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
        );
        return busy.rows[0]?.busy === false;
      });
      await undo();
      // The write that ended with its host took a position, which the other side never does.
      await native.query(
        "SELECT setval('event_store_events_global_position_seq', (SELECT max(global_position) FROM event_store_events))",
      );
      await bench.restart();
      // Its lease holds for a minute. Then the same run goes on where it was.
      await compare.alone(name, "native", run, "front", 409);
      await native.query(`UPDATE ${leases} SET expires_at = $1`, [ago(1)]);
      const again = await send(bench.native().port, run);
      const isDone = again.status === 200 && again.json<Run>().errorCount === 0;
      compare.note(name, isDone ? null : `goes on with ${again.status}`);
    }
    const more = (await stored(bench)) - before;
    compare.note(name, more === 2 ? null : `stores ${more} events`);
    await compare.alone(name, "typescript", run, "front", 200);
    await held.align(bench, context);
    await bench.sync();
  }
  compare.note("the leases at the end", (await count(bench, leases)) === none ? null : "are left");
}
