import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { createPgPool, type PgPoolClient } from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { composeModuleSchemaSql } from "./schema";
import { saveCascadeCursor } from "./subscription-store";

const binary = process.env.SUBSCRIPTION_APPLICATION_PARITY_BINARY;
const key = "items:catalog:v3";
const id = "evt_fixture";
const position = "9007199254740995";
const output = "9007199254740996";
const poisonId = "evt_poison";
const poisonPosition = "9007199254740997";
const poisonMessage = "fixture poison";
const blockRefusal = "fixture_refuse_first_block";
const initialFence = "9007199254740993";
const nextFence = "9007199254740994";
const staleFence = "9007199254740992";
const sqlDigests = {
  insert: "d616e8f268fa95ae049c71d3d097194b8b8e713142a950bb181259f1cbded288",
  lock: "716d2f241f7663a0bfac9b0e9b2d11061cabc96c559281d9adcc770296e99b97",
  reclaim: "33f8c6afa4d2244438ab4aaf98c58151e38a8edb7b06f8eb336246b4a198a5ec",
  complete: "cdccc5bb18eeda3fc41ea1350afdea971fc317c2d88bbd82c67f126c866ab82a",
  clear: "96d4372615d00b9b6aaf3b67cbbbf6bc78bec6751b0a32799939afceacff0d95",
  poison: "e2c1deeb1c484fed83a89e09ed7ed0a9553d66a5f9f9cc52021195956098f1f0",
  block: "0fc1fd8aeb1483232513b7fea319ab87a2eaf3ad11706f07c73ec5c36b46511c",
} as const;
const plans = {
  fail: ["begin", "insert", "effect", "rollback"],
  partial: ["begin", "insert", "effect", "commit"],
  stale: ["begin", "insert", "lock", "reclaim", "rollback"],
  finish: ["begin", "insert", "lock", "reclaim", "effect", "clear", "complete", "commit"],
  repeat: ["begin", "insert", "lock", "commit"],
  "poison-denied": ["begin", "insert", "complete", "commit", "poison", "block"],
  "poison-retry": ["begin", "insert", "lock", "reclaim", "complete", "commit", "poison", "block"],
} as const;
type Scenario = keyof typeof plans;
type Step = (typeof plans)[Scenario][number];

async function runApplication(binary: string, client: PgPoolClient, scenario: Scenario) {
  const child = spawn(binary, [`db-${scenario}`], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 7_000,
  });
  const exited = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const plan: readonly Step[] = plans[scenario];
  const poisoned = scenario === "poison-denied" || scenario === "poison-retry";
  const eventId = poisoned ? poisonId : id;
  const eventPosition = poisoned ? poisonPosition : position;
  const version = poisoned ? 4 : 3;
  const token =
    scenario === "stale"
      ? staleFence
      : scenario === "finish" || scenario === "repeat" || scenario === "poison-retry"
        ? nextFence
        : initialFence;
  let stepIndex = 0;
  let open = false;
  let outcome: string | undefined;
  try {
    for await (const line of lines) {
      if (line.length > 8_192 || outcome !== undefined) throw new Error("Invalid application fixture frame.");
      const [kind, command, ...params] = line.split("\t");
      const step = plan[stepIndex];
      if (!step && kind === "outcome" && command && params.length === 0 && !open) {
        outcome = command;
        child.stdin.end();
        continue;
      }
      if (!step || !command) throw new Error("Unexpected application phase.");
      stepIndex += 1;
      if (step === "begin" || step === "commit" || step === "rollback" || step === "effect") {
        expect([kind, command, ...params]).toEqual(["control", step]);
        if (step === "effect") {
          await client.query("INSERT INTO subscription_fixture_effects (chunk) VALUES ($1)", [
            scenario === "finish" ? 2 : 1,
          ]);
          if (scenario === "partial" || scenario === "fail") {
            await saveCascadeCursor(client, key, id, 0, "chunk-1", false);
          }
        } else if (step === "begin") {
          await client.query("BEGIN");
          open = true;
          await client.query("SET LOCAL idle_in_transaction_session_timeout = '4s'");
          await client.query("SET LOCAL statement_timeout = '3s'");
        } else {
          await client.query(step === "commit" ? "COMMIT" : "ROLLBACK");
          open = false;
        }
        child.stdin.write("affected\t0\n");
        continue;
      }
      const outsideTransaction = step === "poison" || step === "block";
      if (
        open === outsideTransaction ||
        kind !== "sql" ||
        createHash("sha256").update(command).digest("hex") !== sqlDigests[step]
      ) {
        throw new Error("Application fixture refused an unreviewed statement.");
      }
      let bindings: readonly unknown[];
      switch (step) {
        case "insert":
          expect(params).toEqual([
            key,
            eventId,
            "catalog.items-1",
            String(version),
            eventPosition,
            "ItemPublished",
            "worker",
            token,
          ]);
          bindings = [key, eventId, "catalog.items-1", version, eventPosition, "ItemPublished", "worker", token];
          break;
        case "lock":
        case "clear":
          expect(params).toEqual([key, eventId]);
          bindings = [key, eventId];
          break;
        case "reclaim":
          expect(params).toEqual([key, eventId, "worker", token]);
          bindings = [key, eventId, "worker", token];
          break;
        case "complete":
          if (poisoned) {
            expect(params).toEqual([key, eventId, "poison", poisonMessage, token, "null"]);
            bindings = [key, eventId, "poison", poisonMessage, token, null];
          } else {
            expect(params).toEqual([key, eventId, "applied", "null", token, `[${output}]`]);
            bindings = [key, eventId, "applied", null, token, [output]];
          }
          break;
        case "poison":
          expect(params).toEqual([
            key,
            eventId,
            "items",
            "discovery",
            "catalog",
            "3",
            "catalog.items-1",
            "4",
            "ItemPublished",
            poisonPosition,
            poisonMessage,
            "null",
          ]);
          bindings = [
            key,
            eventId,
            "items",
            "discovery",
            "catalog",
            3,
            "catalog.items-1",
            4,
            "ItemPublished",
            poisonPosition,
            poisonMessage,
            null,
          ];
          break;
        case "block":
          expect(params).toEqual([key, "catalog.items-1", poisonPosition, "4"]);
          bindings = [key, "catalog.items-1", poisonPosition, 4];
          break;
      }
      if (step === "block" && scenario === "poison-denied") {
        await expect(client.query(command, bindings)).rejects.toMatchObject({
          code: "23514",
          constraint: blockRefusal,
        });
        child.stdin.write("affected\t0\n");
        continue;
      }
      const result = await client.query<{ status: string }>(command, bindings);
      if (step === "insert" || step === "lock") {
        expect(result.rows.length).toBeLessThanOrEqual(1);
        const status = result.rows[0]?.status ?? "-";
        expect(["-", "started", "applied", "poison"]).toContain(status);
        child.stdin.write(`status\t${status}\n`);
      } else {
        child.stdin.write(`affected\t${result.rowCount ?? 0}\n`);
      }
    }
    if (!(await exited) || !outcome || open || stepIndex !== plan.length) {
      throw new Error("Application fixture did not complete the declared transaction.");
    }
    return outcome;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await exited;
    if (open) await client.query("ROLLBACK");
  }
}

describe.skipIf(binary === undefined)("native subscription application against disposable PostgreSQL", () => {
  it("preserves application, cascade, and interrupted quarantine recovery semantics", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Application parity requires an absolute binary path.");
    const executable = binary;
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 1,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    try {
      const client = await pool.connect();
      let created = false;
      try {
        await assertDisposableWorkerParityDatabase(client, token);
        await client.query("CREATE SCHEMA subscription_application_parity");
        created = true;
        await client.query("SET search_path TO subscription_application_parity, pg_catalog");
        await client.query(composeModuleSchemaSql({ schemaSql: "" }));
        await client.query("CREATE TABLE subscription_fixture_effects (chunk integer PRIMARY KEY)");
        const run = (scenario: Scenario) => runApplication(executable, client, scenario);
        const snapshot = async () => ({
          effects: (await client.query("SELECT chunk FROM subscription_fixture_effects ORDER BY chunk")).rows,
          cursors: (
            await client.query(
              "SELECT cursor_id, completed FROM event_projection_cascade_progress ORDER BY cascade_ordinal",
            )
          ).rows,
          ledger: (
            await client.query(
              `SELECT status, lease_fencing_token::text AS fence, output_global_positions::text[] AS outputs
               FROM event_subscription_applications WHERE projection_key = $1 AND event_id = $2`,
              [key, id],
            )
          ).rows,
        });
        expect(await run("fail")).toBe("handler-error");
        expect(await snapshot()).toEqual({ effects: [], cursors: [], ledger: [] });

        expect(await run("partial")).toBe("incomplete");
        const partial = {
          effects: [{ chunk: 1 }],
          cursors: [{ cursor_id: "chunk-1", completed: false }],
          ledger: [{ status: "started", fence: initialFence, outputs: null }],
        };
        expect(await snapshot()).toEqual(partial);
        expect(await run("stale")).toBe("stale");
        expect(await snapshot()).toEqual(partial);

        expect(await run("finish")).toBe("applied");
        const complete = {
          effects: [{ chunk: 1 }, { chunk: 2 }],
          cursors: [],
          ledger: [{ status: "applied", fence: nextFence, outputs: [output] }],
        };
        expect(await snapshot()).toEqual(complete);
        expect(await run("repeat")).toBe("already-applied");
        expect(await snapshot()).toEqual(complete);

        await client.query(`ALTER TABLE event_projection_blocked_streams
          ADD CONSTRAINT fixture_refuse_first_block CHECK (first_blocked_global_position <> 9007199254740997)`);
        const quarantineSnapshot = async () => ({
          receipts: (
            await client.query(
              `SELECT status, error_message, lease_fencing_token::text AS fence,
                       output_global_positions::text[] AS outputs FROM event_subscription_applications
               WHERE projection_key = $1 AND event_id = $2`,
              [key, poisonId],
            )
          ).rows,
          poison: (
            await client.query(
              `SELECT state, error_message, error_stack, retry_count,
                       global_position::text AS position, first_seen_at::text AS first_seen
               FROM event_projection_poison_events WHERE projection_key = $1 AND event_id = $2`,
              [key, poisonId],
            )
          ).rows,
          blocked: (
            await client.query(
              `SELECT stream_id, state, first_blocked_global_position::text AS first_position,
                       first_blocked_stream_version::text AS first_version,
                       last_seen_global_position::text AS last_position, deferred_event_count
               FROM event_projection_blocked_streams WHERE projection_key = $1`,
              [key],
            )
          ).rows,
        });
        expect(await run("poison-denied")).toBe("blocked-write-denied");
        const interrupted = await quarantineSnapshot();
        const receipt = { status: "poison", error_message: poisonMessage, fence: initialFence, outputs: null };
        expect(interrupted).toEqual({
          receipts: [receipt],
          poison: [
            {
              state: "blocked",
              error_message: poisonMessage,
              error_stack: null,
              retry_count: 0,
              position: poisonPosition,
              first_seen: expect.any(String) as unknown,
            },
          ],
          blocked: [],
        });
        await client.query("ALTER TABLE event_projection_blocked_streams DROP CONSTRAINT fixture_refuse_first_block");
        expect(await run("poison-retry")).toBe("quarantined");
        expect(await quarantineSnapshot()).toEqual({
          receipts: [{ ...receipt, fence: nextFence }],
          poison: interrupted.poison,
          blocked: [
            {
              stream_id: "catalog.items-1",
              state: "blocked",
              first_position: poisonPosition,
              first_version: "4",
              last_position: poisonPosition,
              deferred_event_count: 0,
            },
          ],
        });
        expect(await snapshot()).toEqual(complete);
      } finally {
        try {
          if (created) await client.query("DROP SCHEMA subscription_application_parity CASCADE");
        } finally {
          client.release();
        }
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);
});
