import { describe, expect, it } from "vitest";
import {
  createProjectionAwarePool,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "@chase-sets/bounded-context-runtime";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { isPgRetryableTransientError, withPgTransaction } from "@chase-sets/event-core-postgres";
import { hashOAuthState } from "../domain/oauth";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import { loadOwned } from "../../connections/api/runtime";
import { createAccountClosure } from "../../account-closure/api/account-closure";
import { createEbayAccountClosure } from "../api/account-closure";
import { ebayAccountCleared } from "../read-model/closed-account";
import { claimCheck, finishCheck, saveProgress } from "../read-model/listing-checks";
import { config, context, owner, signal } from "./db-support";
import { refreshFixture } from "./refresh-test-support";

const other = "acc_other";
const closedAt = new Date("2026-12-25T08:00:00.000Z");

describe("Chase Sets closure of eBay connections", () => {
  const f = refreshFixture("closure");
  function runtime() {
    const r = f.runtime();
    const closure = (db = f.db(), connectionEpochs = createConnectionEpochs(db)) => {
      const ebay = createEbayAccountClosure({ db, connectorFeed: r.feed, context, connectionEpochs });
      const close = createAccountClosure({ db, parts: [ebay] });
      return (accountId: string) => close(accountId, closedAt);
    };
    return { ...r, closure, close: closure() };
  }
  const rows = async (sql: string, values: readonly unknown[] = []) => (await f.db().query(sql, values)).rows;
  const startChecks = () =>
    f.db().query(
      `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state,request,checkpoint,skus)
       SELECT binding_id,account_id,current_connection_id,'fence','checking',
         '{"action":{"intent":"scan"}}','{"private":true}','{"listing":"private"}'
       FROM channels_ebay_seller_bindings`,
    );
  const seller = (accountId: string) =>
    rows(
      `SELECT subject_fingerprint,subject_key_id,iv,ciphertext,tag,current_connection_id,credential_reference,capabilities
       FROM channels_ebay_seller_bindings WHERE account_id=$1`,
      [accountId],
    );
  const emptied = {
    subject_fingerprint: null,
    subject_key_id: null,
    iv: null,
    ciphertext: null,
    tag: null,
    current_connection_id: null,
    credential_reference: null,
    capabilities: [],
  };

  it("clears one account once, without calling eBay or touching another seller", async () => {
    const r = runtime();
    const { connectionId } = await f.connect(r);
    r.provider.identity.mockResolvedValue("second-synthetic-seller");
    const kept = await f.connect(r, other);
    const pending = await f.authorize(r);
    const keptPending = await f.authorize(r, other);
    await startChecks();
    await f.db().query(
      `INSERT INTO channels_ebay_seller_setup (connection_id,account_id,setup_generation,selection,selected_at)
       SELECT current_connection_id,account_id,1,
         jsonb_build_object('connectionId',current_connection_id,'setupGeneration',1),now()
       FROM channels_ebay_seller_bindings`,
    );
    const before = await seller(other);

    await r.close(owner);
    await r.close(owner);

    expect(r.provider.revoke).not.toHaveBeenCalled();
    expect(await seller(owner)).toEqual([emptied]);
    expect(await seller(other)).toEqual(before);
    expect(await f.envelopes()).toMatchObject([{ connection_id: kept.connectionId }]);
    expect(await f.rows()).toMatchObject([{ connection_id: kept.connectionId }]);
    for (const table of ["channels_ebay_listing_checks", "channels_ebay_seller_setup", "channels_ebay_oauth_attempts"])
      expect(await rows(`SELECT DISTINCT account_id FROM ${table}`), table).toEqual([{ account_id: other }]);
    expect(await rows("SELECT account_id FROM channels_ebay_closed_accounts")).toEqual([{ account_id: owner }]);
    expect(await rows("SELECT connection_id,remote_revocation FROM channels_ebay_disconnect_records")).toEqual([
      { connection_id: connectionId, remote_revocation: "unconfirmed" },
    ]);
    // Closing a Chase Sets account is not an eBay account deletion.
    expect(await rows("SELECT 1 FROM channels_ebay_account_deletion_completions")).toEqual([]);
    const closed = await loadOwned(r.eventStore, owner, connectionId);
    expect(closed.events.filter((event) => event.type === "channels.connection.disconnected")).toHaveLength(1);
    expect((await loadOwned(r.eventStore, other, kept.connectionId)).state.status).toBe("pending-setup");

    await expect(r.service.start(owner, false)).rejects.toThrow("stale-authorization");
    await expect(r.service.callback(owner, pending, "synthetic-code", context())).rejects.toThrow("invalid-state");
    await expect(r.service.consume(other, keptPending)).resolves.toMatchObject({ account_id: other });
  });

  it("clears the policies and locations the setup checks named, also in cycles that are over", async () => {
    const r = runtime();
    await f.connect(r);
    r.provider.identity.mockResolvedValue("second-synthetic-seller");
    await f.connect(r, other);
    await f.db().query(
      `WITH started AS (INSERT INTO channels_ebay_setup_lifecycle (connection_id)
         SELECT current_connection_id FROM channels_ebay_seller_bindings RETURNING connection_id)
       INSERT INTO channels_ebay_setup_cycles
         (connection_id,setup_generation,account_id,selected_at,policy_revision,retired,eligibility)
       SELECT current_connection_id,generation,account_id,now(),'fallback',generation=1,'{"problems":["private"]}'
       FROM channels_ebay_seller_bindings JOIN started ON connection_id=current_connection_id,generate_series(1,2) generation`,
    );
    const named = () =>
      rows(
        "SELECT account_id,count(*)::int AS cycles FROM channels_ebay_setup_cycles WHERE eligibility IS NOT NULL GROUP BY 1",
      );
    await r.close(owner);
    expect(await named()).toEqual([{ account_id: other, cycles: 2 }]);
    expect(await ebayAccountCleared(f.db(), owner)).toBe(true);
    // One closed by the previous release, which left them, is finished by the next delivery.
    await f
      .db()
      .query("UPDATE channels_ebay_setup_cycles SET eligibility='{}' WHERE account_id=$1 AND setup_generation=1", [
        owner,
      ]);
    expect(await ebayAccountCleared(f.db(), owner)).toBe(false);
    await r.close(owner);
    expect(await named()).toEqual([{ account_id: other, cycles: 2 }]);
  });

  it("clears an account that already disconnected, keeping its first disconnect record", async () => {
    const r = runtime();
    const target = await f.connect(r);
    await r.feed.disconnectChannelConnection({ accountId: owner, connectionId: target.connectionId }, context());
    const records = () => rows("SELECT * FROM channels_ebay_disconnect_records");
    const first = await records();
    expect(first).toMatchObject([{ connection_id: target.connectionId, remote_revocation: "unconfirmed" }]);
    await r.close(owner);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
    expect(await seller(owner)).toEqual([emptied]);
    expect(await records()).toEqual(first);
  });

  it("refuses eBay to an account that closed before it ever connected", async () => {
    const r = runtime();
    await r.close(owner);
    await expect(r.service.start(owner, false)).rejects.toThrow("stale-authorization");
    expect(await seller(owner)).toEqual([]);
  });

  it("closes from inside the event delivery, after that delivery releases its transaction", async () => {
    const r = runtime();
    await f.connect(r);
    const pool = createProjectionAwarePool(f.db());
    const close = r.closure(pool);
    let deliveries = 0;
    await withProjectionTransaction(pool, undefined, (client) =>
      runInProjectionDbContext(client, async () => {
        deliveries++;
        await close(owner);
      }),
    );
    expect(deliveries).toBe(2);
    expect(await seller(owner)).toEqual([emptied]);
    expect(await f.envelopes()).toEqual([]);
  });

  it("drops an authorization that was talking to eBay when the account closed", async () => {
    const r = runtime();
    const arrived = signal();
    const release = signal();
    r.provider.identity.mockImplementationOnce(async () => {
      arrived.resolve();
      await release.promise;
      return "late-subject";
    });
    const pending = r.service.callback(owner, await f.authorize(r), "synthetic-code", context());
    await arrived.promise;
    try {
      await r.close(owner);
    } finally {
      release.resolve();
    }
    await expect(pending).rejects.toThrow("stale-authorization");
    expect(await f.envelopes()).toEqual([]);
    expect(await seller(owner)).toEqual([]);
  });

  it("refuses a callback whose attempt an older release added after closure", async () => {
    const r = runtime();
    await r.close(owner);
    const state = "s".repeat(43);
    await f.db().query(
      `INSERT INTO channels_ebay_oauth_attempts
       (state_hash,account_id,candidate_connection_id,environment,ru_name,capabilities,scopes,created_at,expires_at)
       VALUES ($1,$2,'chn_late',$3,$4,'[]','[]',$5::timestamptz,$5::timestamptz + interval '10 minutes')`,
      [hashOAuthState(state), owner, config.environment, config.ruName, r.now()],
    );
    await expect(r.service.callback(owner, state, "synthetic-code", context())).rejects.toThrow("stale-authorization");
    expect(await seller(owner)).toEqual([]);
    expect(await f.envelopes()).toEqual([]);
    expect(await rows("SELECT 1 FROM event_store_streams WHERE stream_id='channels.connection-chn_late'")).toEqual([]);
  });

  it("asks for another delivery while other work holds the seller binding, then clears it", async () => {
    const r = runtime();
    await f.connect(r);
    const held = signal();
    const release = signal();
    const holder = withPgTransaction(f.db(), async (db) => {
      await db.query("SELECT 1 FROM channels_ebay_seller_bindings WHERE account_id=$1 FOR UPDATE", [owner]);
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      // The step limit and the lock limit are both 5 s, so either can end the wait first.
      const error = await r.close(owner).catch((caught: unknown) => caught);
      expect(isTransientProjectionError(error) || isPgRetryableTransientError(error)).toBe(true);
      expect(await f.envelopes()).toHaveLength(1);
    } finally {
      release.resolve();
      await holder;
    }
    await r.close(owner);
    expect(await seller(owner)).toEqual([emptied]);
    expect(await f.envelopes()).toEqual([]);
  }, 30_000);

  it("blocks only the account whose connection needs a store this release cannot reach", async () => {
    const r = runtime();
    const { connectionId } = await f.connect(r);
    r.provider.identity.mockResolvedValue("second-synthetic-seller");
    await f.connect(r, other);
    // The Channels store stands in for another context's store; its consumer history is separate.
    await createConnectionEpochs(f.db()).source();
    const [store] = await rows("SELECT store_id,incarnation FROM event_configuration_store_identity");
    const identity = { storeId: String(store!.store_id), incarnation: String(store!.incarnation) };
    const routed = createConnectionEpochs(f.db(), [{ identity, pool: f.db() }]);
    await (await routed.source()).registerConsumer(`connection/${connectionId}`, identity);

    for (let delivery = 0; delivery < 2; delivery++) {
      const error = await r.close(owner).catch((caught: unknown) => caught);
      expect(isTransientProjectionError(error)).toBe(false);
      expect((error as Error).message).toContain(`unavailable store ${identity.storeId}`);
    }
    expect(await rows("SELECT 1 FROM event_configuration_guard_history WHERE record->>'kind'='BLOCKED'")).toHaveLength(
      1,
    );
    await r.close(other);
    expect(await seller(other)).toEqual([emptied]);
    expect(await f.envelopes()).toMatchObject([{ connection_id: connectionId }]);

    await r.closure(f.db(), routed)(owner);
    expect(await seller(owner)).toEqual([emptied]);
    expect(await f.envelopes()).toEqual([]);
  });

  it("drops a credential refresh that was in flight", async () => {
    const r = runtime();
    await f.connect(r);
    f.advance(5400);
    const arrived = signal();
    const release = signal();
    r.provider.refresh.mockImplementationOnce(async (tokens) => {
      arrived.resolve();
      await release.promise;
      return tokens;
    });
    const pending = r.maintenance.process((await r.maintenance.claim())!);
    await arrived.promise;
    try {
      await r.close(owner);
    } finally {
      release.resolve();
    }
    expect(await pending).toBe(false);
    expect(await f.envelopes()).toEqual([]);
    expect(await f.rows()).toEqual([]);
  });

  it("gives a claimed listing check nothing to write back to", async () => {
    const r = runtime();
    await f.connect(r);
    await startChecks();
    const job = (await claimCheck(f.db()))!;
    await r.close(owner);
    await expect(saveProgress(f.db(), job, { checked: 1, total: 1 } as never)).rejects.toThrow("generation-conflict");
    await expect(finishCheck(f.db(), job, "fence", {} as never, null)).rejects.toThrow("generation-conflict");
    expect(await rows("SELECT 1 FROM channels_ebay_listing_checks")).toEqual([]);
  });
});
