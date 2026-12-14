import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { OperatorAuthorityDecision, ResolvedActor } from "@chase-sets/auth-context";
import {
  withPgTransaction,
  type PgPoolClient,
  type PgQueryResult,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import { createOperatorSessionGrants } from "../api/grants";
import { observationWriteLockId, withOperatorSessionBackend } from "../api/operation";
import { operatorSessionPublicRoutes } from "../api/route";
import { describeDb, useOperatorSessionDatabase } from "./db-fixture";
import { grantBearer, provenance, routePath, setNameEntry, setNamePost } from "./set-name-observation-fixture";

const grantLockId = "84518450";

/**
 * Models a PgBouncer transaction pool over real backends: a statement outside a
 * transaction runs on whichever backend is free next, BEGIN pins one backend
 * until COMMIT or ROLLBACK, and a client released mid-transaction is rolled back.
 * A statement that waits longer than `acquireTimeoutMs` for a backend fails, so
 * a second checkout behind a pinned backend shows up as an error, not a hang.
 */
function transactionPooled(backends: readonly PgPoolClient[], acquireTimeoutMs = 3_000) {
  const free = [...backends];
  const waiting: ((backend: PgPoolClient) => void)[] = [];
  const cleanups: Promise<unknown>[] = [];
  const acquire = () =>
    new Promise<PgPoolClient>((resolve, reject) => {
      const backend = free.shift();
      if (backend) return resolve(backend);
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(handOff), 1);
        reject(new Error("synthetic transaction pool: no backend became free"));
      }, acquireTimeoutMs);
      const handOff = (next: PgPoolClient) => {
        clearTimeout(timer);
        resolve(next);
      };
      waiting.push(handOff);
    });
  const giveBack = (backend: PgPoolClient) => {
    const next = waiting.shift();
    if (next) next(backend);
    else free.push(backend);
  };
  async function once<Row>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
    const backend = await acquire();
    try {
      return await backend.query<Row>(text, values);
    } finally {
      giveBack(backend);
    }
  }
  const pool: PgTransactionalPool = {
    query: once,
    async connect() {
      let pinned: PgPoolClient | null = null;
      return {
        async query<Row>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
          const command = text.trim().toUpperCase();
          if (!pinned && !command.startsWith("BEGIN")) return once<Row>(text, values);
          pinned ??= await acquire();
          const backend = pinned;
          try {
            return await backend.query<Row>(text, values);
          } finally {
            if (command === "COMMIT" || command === "ROLLBACK") {
              pinned = null;
              giveBack(backend);
            }
          }
        },
        release() {
          const backend = pinned;
          pinned = null;
          if (backend) cleanups.push(backend.query("ROLLBACK").finally(() => giveBack(backend)));
        },
      };
    },
  };
  return { pool, settle: () => Promise.allSettled(cleanups) };
}

const actor: ResolvedActor = {
  sessionId: "ses_operator",
  tenantId: "tnt_operator",
  userId: "usr_operator",
  accountId: "acc_operator",
  membershipId: "mbr_operator",
  roleKey: "platform-admin",
  permissions: ["catalog.manage"],
  authenticatedAt: new Date().toISOString(),
};

describeDb("operator session backend lock on a transaction pool", () => {
  const db = useOperatorSessionDatabase("operator_session_backend_lock");
  const backends: PgPoolClient[] = [];
  const settles: (() => Promise<unknown>)[] = [];

  afterEach(async () => {
    for (const settle of settles.splice(0)) await settle();
    for (const backend of backends.splice(0)) backend.release();
  });

  async function pooled(size: number) {
    const own: PgPoolClient[] = [];
    for (let index = 0; index < size; index++) own.push(await db().connect());
    backends.push(...own);
    const model = transactionPooled(own);
    settles.push(model.settle);
    return model.pool;
  }

  async function holders(lockId: string) {
    const result = await db().query<{ pid: number }>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = 0 AND objid = $1::oid AND objsubid = 1`,
      [lockId],
    );
    return result.rows.map((row) => row.pid);
  }

  it("keeps the lock and the work in one transaction on one backend and leaves no lock behind", async () => {
    const pool = await pooled(2);
    const spread = new Set<number>();
    for (let index = 0; index < 4; index++)
      spread.add((await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
    // The model really moves statements outside a transaction between backends.
    expect(spread.size).toBe(2);

    const activity = "SELECT pid, xact_start FROM pg_stat_activity WHERE pid = pg_backend_pid()";
    type Activity = { pid: number; xact_start: Date | null };
    const seen = await withOperatorSessionBackend(pool, async (bound) => {
      const before = (await bound.query<Activity>(activity)).rows[0]!;
      const held = await holders(grantLockId);
      const nested = await withPgTransaction(bound, async (transaction) => {
        return (await transaction.query<Activity>(activity)).rows[0]!;
      });
      const after = (await bound.query<Activity>(activity)).rows[0]!;
      return { before, held, nested, after };
    });

    expect(seen.before.xact_start).not.toBeNull();
    expect(seen.held).toEqual([seen.before.pid]);
    expect(seen.nested).toEqual(seen.before);
    expect(seen.after).toEqual(seen.before);
    expect(await holders(grantLockId)).toEqual([]);
  });

  it.each([1, 2])("serializes concurrent holders on a %i-backend transaction pool", async (size) => {
    const pool = await pooled(size);
    let active = 0;
    let peak = 0;
    const hold = (name: string) =>
      withOperatorSessionBackend(pool, async (bound) => {
        active++;
        peak = Math.max(peak, active);
        await bound.query("SELECT pg_sleep(0.2)");
        active--;
        return name;
      });

    await expect(Promise.all([hold("a"), hold("b"), hold("c")])).resolves.toEqual(["a", "b", "c"]);
    expect(peak).toBe(1);
    expect(await holders(grantLockId)).toEqual([]);
  });

  it("keeps observation writes independent of a held grant lock", async () => {
    const pool = await pooled(2);
    const result = await withOperatorSessionBackend(pool, async () => {
      const write = await withOperatorSessionBackend(pool, async () => "written", observationWriteLockId);
      return { write, held: await holders(observationWriteLockId) };
    });
    expect(result).toEqual({ write: "written", held: [] });
    expect([...(await holders(grantLockId)), ...(await holders(observationWriteLockId))]).toEqual([]);
  });

  it("refuses with custody-unavailable while another session holds the lock and takes nothing", async () => {
    const pool = await pooled(2);
    const other = await db().connect();
    try {
      await other.query("SELECT pg_advisory_lock($1::bigint)", [grantLockId]);
      const otherPid = (await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const work = vi.fn(async () => "never");
      await expect(withOperatorSessionBackend(pool, work)).rejects.toMatchObject({ code: "custody-unavailable" });
      expect(work).not.toHaveBeenCalled();
      expect(await holders(grantLockId)).toEqual([otherPid]);
    } finally {
      await other.query("SELECT pg_advisory_unlock($1::bigint)", [grantLockId]);
      other.release();
    }
  }, 30_000);

  it("serializes concurrent grant mints through the runtime route so exactly one grant stays active", async () => {
    const pool = await pooled(2);
    const granted: OperatorAuthorityDecision = {
      kind: "granted",
      membershipId: "mbr_operator",
      roleKey: "platform-admin",
      rolePermissions: ["catalog.manage"],
    };
    const grants = createOperatorSessionGrants(pool, {
      forActor: async () => {
        // Widen the window in which unserialized mints would overlap.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return granted;
      },
      forGrantCreator: async () => granted,
    });
    const mint = () =>
      grants.execute(
        "mint",
        new Request("https://admin.example/api/catalog/operator-session/grant", { method: "POST" }),
        actor,
      );

    const responses = await Promise.all([mint(), mint(), mint()]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    const active = await db().query("SELECT id FROM catalog_operator_session_grants WHERE revoked_at IS NULL");
    expect(active.rows).toHaveLength(1);
    const replaced = await db().query(
      "SELECT id FROM catalog_operator_session_grants WHERE revoke_reason = 'replaced'",
    );
    expect(replaced.rows).toHaveLength(2);
    expect(await holders(grantLockId)).toEqual([]);
  });

  it("records a set-name post through the real route on a one-backend transaction pool", async () => {
    const pool = await pooled(1);
    await pool.query(
      `INSERT INTO catalog_operator_session_grants
         (id, token_hash, creator_user_id, creator_membership_id, created_at, last_used_at, idle_expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '30 days')`,
      [
        provenance.grantId,
        createHash("sha256").update(grantBearer, "ascii").digest(),
        provenance.creatorUserId,
        provenance.creatorMembershipId,
      ],
    );
    const granted: OperatorAuthorityDecision = {
      kind: "granted",
      membershipId: provenance.creatorMembershipId,
      roleKey: "platform-admin",
      rolePermissions: ["catalog.manage"],
    };
    const services = catalogModule.createServices(pool, {
      catalogOperatorAuthority: { forActor: async () => granted, forGrantCreator: async () => granted },
    });
    const app = operatorSessionPublicRoutes(services.operatorSession);

    // No request header: the recorder runs on the held observation-write backend alone.
    const response = await app.request(routePath, {
      method: "POST",
      headers: { authorization: `Bearer ${grantBearer}`, "content-type": "application/json" },
      body: JSON.stringify(setNamePost(3, [setNameEntry(3, 930001)])),
    });

    expect(response.status).toBe(200);
    // Pokemon set names cover the single-card and sealed-product units.
    expect(await response.json()).toEqual({ observationCount: 2, newObservationCount: 2, mappingsProposed: 2 });
    const observations = await db().query<{ unit_key: string }>(
      "SELECT unit_key FROM catalog_provider_scope_observations ORDER BY unit_key",
    );
    expect(observations.rows).toHaveLength(2);
    const run = await db().query<{ last_run_status: string; last_run_triggered_by: string }>(
      "SELECT last_run_status, last_run_triggered_by FROM catalog_provider_refresh_schedule WHERE provider_key = 'tcgplayer'",
    );
    expect(run.rows).toEqual([
      { last_run_status: "succeeded", last_run_triggered_by: `operator-extension-grant:${provenance.grantId}` },
    ]);
    expect([...(await holders(grantLockId)), ...(await holders(observationWriteLockId))]).toEqual([]);
  });
});
