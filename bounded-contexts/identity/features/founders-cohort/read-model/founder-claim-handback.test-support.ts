import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";

const key = "identity-founders-cohort-projection:identity:v1";
const type = "identity.founders-cohort.founder-number-claimed";
const owner = "founder-native-fixture";
const fence = "17";
const digests = {
  "read-recovery": "ff23ad48216327bff75b3e0a3096bd8289bffe0aca4a106a324d0415f7c7219e",
  "read-head": "11529ea32f6fe53c45610a4fd198109a11c42c178e1e925e53cebed7ceb8967d",
  "read-page": "8336c56f5225ef6832b14ed96bc23a9ef5606b760440b8ebbd62acec6b3185fd",
  "read-blocked": "243b3b8176dde3db945b696fddcf33c3250c549a258a32db8318965964178800",
  insert: "d616e8f268fa95ae049c71d3d097194b8b8e713142a950bb181259f1cbded288",
  claim: "456b4dca2fb260a1c948c1ce7bd34589d5c842ef0534a537a6dd37e16ef0b7f1",
  clear: "96d4372615d00b9b6aaf3b67cbbbf6bc78bec6751b0a32799939afceacff0d95",
  complete: "cdccc5bb18eeda3fc41ea1350afdea971fc317c2d88bbd82c67f126c866ab82a",
  "lock-checkpoint": "f0a22bda2bd15fc3941fdb77345ee89f96fe82bb48903dc68085101d975c3658",
  "save-checkpoint": "8a8bc033df5698d5120702a0c0af45a2754069f456fb28cc3c3548654c885638",
} as const;

type SyntheticClaim = Readonly<{
  previousCheckpoint: string;
  id: string;
  streamId: string;
  streamVersion: number;
  globalPosition: string;
  accountId: string;
  founderNumber: number;
  qualifyingActId: string;
  claimedAt: string;
}>;

// The caller supplies a client already bound to the marked disposable database
// and private schema. Child output cannot select a statement, binding, or phase.
export async function applyNativeFounderHandback(binary: string, client: PgPoolClient, claim: SyntheticClaim) {
  const {
    previousCheckpoint,
    id,
    streamId,
    streamVersion,
    globalPosition,
    accountId,
    founderNumber,
    qualifyingActId,
    claimedAt,
  } = claim;
  assert.ok(isAbsolute(binary), "Founder hand-back requires an absolute binary path.");
  const claimBindings = [accountId, founderNumber, "listing-created", qualifyingActId, claimedAt, streamVersion];
  const headBindings = ["-8041932795057830931", "event_store_events"];
  const plan = [
    ["read-recovery", [key]],
    ["read-head", headBindings],
    ["read-head", headBindings],
    ["read-page", [previousCheckpoint, globalPosition, [type], "identity", "identity.", 100]],
    ["read-blocked", [key, streamId]],
    ["begin-application", "BEGIN"],
    ["insert", [key, id, streamId, streamVersion, globalPosition, type, owner, fence]],
    ["claim", claimBindings],
    ["clear", [key, id]],
    ["complete", [key, id, "applied", null, fence, null]],
    ["commit-application", "COMMIT"],
    ["begin-checkpoint", "BEGIN"],
    ["lock-checkpoint", [key]],
    ["save-checkpoint", [key, "identity-founders-cohort-projection", "identity", 1, globalPosition, owner, fence]],
    ["commit-checkpoint", "COMMIT"],
  ] as const;
  const child = spawn(binary, ["--hand-back"], {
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
  let index = 0;
  let transactionOpen = false;
  let completed = false;
  try {
    for await (const line of lines) {
      if (line.length > 8_192 || completed) throw new Error("Invalid founder hand-back frame.");
      const step = plan[index];
      if (!step) {
        assert.equal(line, "outcome\tapplied-and-checkpointed");
        assert.ok(!transactionOpen);
        completed = true;
        child.stdin.end();
        continue;
      }
      const [phase, expected] = step;
      if (
        phase === "begin-application" ||
        phase === "commit-application" ||
        phase === "begin-checkpoint" ||
        phase === "commit-checkpoint"
      ) {
        assert.equal(line, `control\t${phase}`);
        if (expected === "BEGIN") {
          assert.ok(!transactionOpen);
          transactionOpen = true;
          await client.query("BEGIN");
          await client.query("SET LOCAL idle_in_transaction_session_timeout = '4s'");
          await client.query("SET LOCAL statement_timeout = '3s'");
        } else {
          assert.ok(transactionOpen);
          await client.query("COMMIT");
          transactionOpen = false;
        }
        child.stdin.write("affected\t0\n");
      } else {
        const [kind, name, sql, ...bindings] = line.split("\t");
        const read =
          phase === "read-recovery" || phase === "read-head" || phase === "read-page" || phase === "read-blocked";
        if (
          transactionOpen === read ||
          kind !== "sql" ||
          name !== phase ||
          !sql ||
          createHash("sha256").update(sql).digest("hex") !== digests[phase]
        ) {
          throw new Error("Founder hand-back refused an unreviewed statement.");
        }
        // The child reports a fixed token in place of the account after checking
        // it against the payload; the statement still binds the expected account.
        const wire = phase === "claim" ? ["account:payload", ...expected.slice(1)] : expected;
        assert.deepEqual(bindings, wire.map(String));
        const result = await client.query<Record<string, unknown>>(sql, expected);
        switch (phase) {
          case "read-recovery":
            assert.deepEqual(result.rows, [
              { last_global_position: previousCheckpoint, recovery_global_position: previousCheckpoint },
            ]);
            child.stdin.write(`recovery\t${JSON.stringify(result.rows[0])}\n`);
            break;
          case "read-head":
            assert.deepEqual(result.rows, [{ head: globalPosition }]);
            child.stdin.write(`head\t${JSON.stringify(result.rows[0]?.head)}\n`);
            break;
          case "read-page": {
            assert.equal(result.rows.length, 1);
            const { event_id, stream_id, stream_version, global_position, event_type, payload } = result.rows[0]!;
            const row = { event_id, stream_id, stream_version, global_position, event_type, payload };
            assert.deepEqual(row, {
              event_id: id,
              stream_id: streamId,
              stream_version: String(streamVersion),
              global_position: globalPosition,
              event_type: type,
              payload: { accountId, founderNumber, qualifyingActType: "listing-created", qualifyingActId, claimedAt },
            });
            child.stdin.write(`event\t${JSON.stringify(row)}\n`);
            break;
          }
          case "read-blocked":
            assert.deepEqual(result.rows, []);
            child.stdin.write("blocked\tnone\n");
            break;
          case "insert":
            assert.deepEqual(result.rows, [{ status: "started" }]);
            child.stdin.write("status\tstarted\n");
            break;
          default:
            child.stdin.write(`affected\t${result.rowCount ?? 0}\n`);
        }
      }
      index += 1;
    }
    assert.ok(completed && index === plan.length && (await exited), "Founder hand-back did not complete.");
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await exited;
    if (transactionOpen) await client.query("ROLLBACK");
  }
}
