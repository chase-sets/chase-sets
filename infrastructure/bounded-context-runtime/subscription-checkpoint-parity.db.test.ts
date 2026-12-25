import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { parseGlobalPosition } from "@chase-sets/event-core/storage";
import { createPgPool, type PgPoolClient } from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { composeModuleSchemaSql } from "./schema";
import { loadSubscriptionCheckpointRecoveryState, saveSubscriptionCheckpoint } from "./subscription-store";

// Opt-in only. Record this source revision, the digest of the compiled
// subscription_checkpoint_parity binary, and a passed (not skipped) DB case.
const binary = process.env.SUBSCRIPTION_CHECKPOINT_PARITY_BINARY;
const key = "catalog.items:catalog:v3";
const subscription = { projectionName: "catalog.items", sourceContextName: "catalog", subscriptionVersion: 3 };
const lockHash = "f0a22bda2bd15fc3941fdb77345ee89f96fe82bb48903dc68085101d975c3658";
const saveHash = "8a8bc033df5698d5120702a0c0af45a2754069f456fb28cc3c3548654c885638";
async function runCheckpoint(
  executable: string,
  client: PgPoolClient,
  position: string,
  token: string,
  mode: "db" | "db-lost-after-save" = "db",
) {
  const child = spawn(executable, [mode, position, token], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 8_000,
  });
  const exited = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => {
    child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const steps: string[] = [];
  let outcome: string | undefined;
  let savedRows: number | undefined;
  let transactionOpen = false;
  const errors: string[] = [];
  try {
    for await (const line of lines) {
      if (line.length > 8_192 || outcome !== undefined) throw new Error("Invalid checkpoint fixture frame.");
      const [kind, statement, ...params] = line.split("\t");
      if (kind === "outcome" && statement && params.length === 0) {
        outcome = statement;
        child.stdin.end();
        continue;
      }
      if (kind !== "sql" || !statement || steps.length >= 5) throw new Error("Invalid checkpoint statement frame.");
      const hash = createHash("sha256").update(statement).digest("hex");
      let step: string;
      let bindings: readonly (string | number)[];
      if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
        expect(params).toEqual([]);
        step = statement;
        bindings = [];
      } else if (hash === lockHash) {
        expect(params).toEqual([key]);
        step = "LOCK";
        bindings = [key];
      } else if (hash === saveHash) {
        expect(params).toEqual([key, "catalog.items", "catalog", "3", position, "worker-fixture", token]);
        step = "SAVE";
        bindings = [key, "catalog.items", "catalog", 3, position, "worker-fixture", token];
      } else {
        throw new Error("Checkpoint parity refused an unreviewed SQL statement.");
      }
      if (step === "BEGIN") transactionOpen = true;
      steps.push(step);
      try {
        const result = await client.query(statement, bindings);
        if (step === "COMMIT" || step === "ROLLBACK") transactionOpen = false;
        if (step === "SAVE") savedRows = result.rowCount ?? 0;
        child.stdin.write(`${result.rowCount ?? 0}\n`);
      } catch (error) {
        errors.push((error as { code?: string }).code ?? "unknown");
        child.stdin.write("error\n");
      }
    }
    if (!(await exited) || !outcome || transactionOpen)
      throw new Error("Checkpoint parity did not complete its transaction.");
    return { steps, outcome, savedRows, errors };
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await exited;
    if (transactionOpen) await client.query("ROLLBACK");
  }
}

describe.skipIf(binary === undefined)("native leased subscription checkpoint against disposable Postgres", () => {
  it("keeps checkpoint and marker atomic across lease loss, stale fencing, and recovery", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Checkpoint parity requires an absolute binary path.");
    const executable = binary;
    const databaseToken = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 1,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    try {
      const client = await pool.connect();
      let createdSchema = false;
      try {
        await assertDisposableWorkerParityDatabase(client, databaseToken);
        await client.query("CREATE SCHEMA subscription_checkpoint_parity");
        createdSchema = true;
        await client.query("SET search_path TO subscription_checkpoint_parity, pg_catalog");
        await client.query(composeModuleSchemaSql({ schemaSql: "" }));
        await saveSubscriptionCheckpoint(
          {
            query: client.query.bind(client),
            connect: async () => ({ query: client.query.bind(client), release: () => {} }),
          },
          subscription,
          parseGlobalPosition("100"),
          { ownerId: "incumbent", fencingToken: "9007199254740993" },
        );
        const check = async (position: string, owner: string, token: string, recovery: boolean) => {
          expect(await loadSubscriptionCheckpointRecoveryState(client, key)).toEqual({
            checkpoint: position,
            recoveryRequired: recovery,
            missingZeroMarker: false,
          });
          const { rows } = await client.query(
            `SELECT checkpoint.lease_owner_id AS owner, checkpoint.lease_fencing_token::text AS token,
                    recovery.last_global_position::text AS marker
               FROM event_subscription_checkpoints AS checkpoint
              LEFT JOIN event_projection_recovery_markers AS recovery
                ON recovery.projection_kind = 'subscription' AND recovery.projection_key = checkpoint.checkpoint_key
              WHERE checkpoint.checkpoint_key = $1`,
            [key],
          );
          expect(rows).toEqual([{ owner, token, marker: recovery ? null : position }]);
        };
        const a = "9007199254740993";
        const b = "9007199254740994";
        const c = "9007199254740995";
        const run = (position: string, token: string, mode?: "db" | "db-lost-after-save") =>
          runCheckpoint(executable, client, position, token, mode);
        const committed = {
          steps: ["BEGIN", "LOCK", "SAVE", "COMMIT"],
          outcome: "committed",
          savedRows: 1,
          errors: [],
        };
        const rolledBack = ["BEGIN", "LOCK", "SAVE", "ROLLBACK"];

        await check("100", "incumbent", a, false);
        expect(await run("200", b)).toEqual(committed);
        await check("200", "worker-fixture", b, false);
        expect(await run("300", a)).toEqual({ steps: rolledBack, outcome: "stale", savedRows: 0, errors: [] });
        await check("200", "worker-fixture", b, false);
        expect(await run("300", c, "db-lost-after-save")).toEqual({
          steps: rolledBack,
          outcome: "lease-lost",
          savedRows: 1,
          errors: [],
        });
        await check("200", "worker-fixture", b, false);
        await client.query("ALTER TABLE event_projection_recovery_markers ADD CHECK (last_global_position <> 300)");
        expect(await run("300", c)).toEqual({
          steps: rolledBack,
          outcome: "database-execution-error",
          savedRows: undefined,
          errors: ["23514"],
        });
        await check("200", "worker-fixture", b, false);

        expect(await run("195", c)).toEqual(committed);
        await check("200", "worker-fixture", c, false);
        // Simulate just the loss of this unlogged recovery marker. Ordinary
        // lower positions above did not rewind the durable checkpoint.
        await client.query(
          "DELETE FROM event_projection_recovery_markers WHERE projection_kind = 'subscription' AND projection_key = $1",
          [key],
        );
        await check("200", "worker-fixture", c, true);
        expect(await run("150", c)).toEqual(committed);
        await check("150", "worker-fixture", c, false);
      } finally {
        try {
          if (createdSchema) await client.query("DROP SCHEMA subscription_checkpoint_parity CASCADE");
        } finally {
          client.release();
        }
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);
});
