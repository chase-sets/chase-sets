import { describe, expect, it, vi } from "vitest";
import { consumerFixture, owner, context, signal } from "./consumer-db-support";
import { withConfigurationEpochTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createConnectionEpochs, type ConnectionEpochs } from "../../connections/api/owner-epochs";
import { hashOAuthState } from "../../ebay-connection/domain/oauth";
import { createEbayAccountDeletionConsumer } from "../api/consumer";
import { createEbayReceiptExpiryRunner } from "../api/expiry-runner";
import { createEbayReceiptExpiryStore } from "../read-model/expiry";

describe("ebay-account-deletion-consumer-races", () => {
  const f = consumerFixture("races");
  async function expireReceipt(sweep: boolean) {
    await f.db().query(
      `UPDATE channels_ebay_account_deletion_receipts
      SET received_at=statement_timestamp()-interval '31 days',expires_at=statement_timestamp()-interval '1 day'`,
    );
    if (sweep) {
      const runner = createEbayReceiptExpiryRunner(createEbayReceiptExpiryStore(f.db()), {
        info: vi.fn(),
        warn: vi.fn(),
      });
      expect((await runner.runOnce()).processed).toBe(1);
      expect(await f.completions()).toEqual([]);
      expect((await f.db().query("SELECT notification_id FROM channels_ebay_account_deletion_receipts")).rows).toEqual(
        [],
      );
    }
  }
  it.each([
    [owner, "unexpired"],
    [owner, "expired"],
    [owner, "swept"],
    ["acc_second", "unexpired"],
    ["acc_second", "expired"],
    ["acc_second", "swept"],
  ])(
    "invalidates a consumed first-connect attempt across completion/expiry (Account=%s, receipt=%s)",
    async (accountId, retention) => {
      const r = f.runtime();
      await f.connect(r);
      const state = await f.authorize(r, accountId);
      const attempt = (
        await f.db().query<{
          candidate_connection_id: string;
        }>("SELECT candidate_connection_id FROM channels_ebay_oauth_attempts WHERE state_hash=$1", [hashOAuthState(state)])
      ).rows[0]!;
      await f.record();
      const entered = signal(),
        release = signal();
      vi.mocked(r.provider.identity).mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return "synthetic-subject";
      });
      const callback = r.service.callback(accountId, state, "code", context(accountId));
      const rejection = expect(callback).rejects.toMatchObject({ code: "stale-authorization" });
      await entered.promise;
      try {
        expect(
          (
            await f
              .db()
              .query("SELECT consumed_at FROM channels_ebay_oauth_attempts WHERE state_hash=$1", [
                hashOAuthState(state),
              ])
          ).rows[0]!.consumed_at,
        ).not.toBeNull();
        expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
        expect((await f.db().query("SELECT state_hash FROM channels_ebay_oauth_attempts")).rows).toEqual([]);
        if (retention !== "unexpired") await expireReceipt(retention === "swept");
      } finally {
        release.resolve();
      }
      await rejection;
      expect(await f.envelopes()).toEqual([]);
      expect(
        (await f.identities()).every((row) =>
          [
            row.subject_fingerprint,
            row.subject_key_id,
            row.iv,
            row.ciphertext,
            row.tag,
            row.current_connection_id,
          ].every((value) => value === null),
        ),
      ).toBe(true);
      expect(
        await r.eventStore.readStream({ streamId: `channels.connection-${attempt.candidate_connection_id}` }),
      ).toEqual([]);
    },
  );
  it.each([false, true])(
    "admits genuinely fresh consent after completion without restoring the terminal connection or affecting an unrelated seller (expiry cleanup=%s)",
    async (expired) => {
      const r = f.runtime();
      const old = await f.connect(r);
      vi.mocked(r.provider.identity).mockResolvedValue("synthetic-unrelated-subject");
      const unrelated = await f.connect(r, "acc_unrelated");
      const unrelatedEnvelope = (await f.envelopes()).filter((row) => row.connection_id === unrelated.connectionId);
      const unrelatedEvents = await r.eventStore.readStream({
        streamId: `channels.connection-${unrelated.connectionId}`,
      });
      const oldState = await f.authorize(r, "acc_second");
      await f.record();
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
      if (expired) await expireReceipt(true);
      await expect(r.service.callback("acc_second", oldState, "code", context("acc_second"))).rejects.toMatchObject({
        code: "invalid-state",
      });
      vi.mocked(r.provider.identity).mockResolvedValue("synthetic-subject");
      const fresh = await f.connect(r, "acc_second");
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(0);
      expect(fresh.connectionId).not.toBe(old.connectionId);
      expect((await f.envelopes()).filter((row) => row.connection_id === old.connectionId)).toEqual([]);
      expect((await f.envelopes()).filter((row) => row.connection_id === unrelated.connectionId)).toEqual(
        unrelatedEnvelope,
      );
      expect(await r.eventStore.readStream({ streamId: `channels.connection-${unrelated.connectionId}` })).toEqual(
        unrelatedEvents,
      );
      expect(await r.eventStore.readStream({ streamId: `channels.connection-${fresh.connectionId}` })).toMatchObject([
        { eventType: "channels.connection.connected" },
      ]);
      expect(
        (await r.eventStore.readStream({ streamId: `channels.connection-${old.connectionId}` })).at(-1)?.eventType,
      ).toBe("channels.connection.disconnected");
    },
  );
  it.each([false, true])(
    "a deletion closes the grants before it disconnects, and disconnects nothing otherwise (closure omitted=%s)",
    async (omitClosure) => {
      const r = f.runtime(),
        target = await f.connect(r);
      const key = `connection/${target.connectionId}`;
      await createConnectionEpochs(f.db()).source();
      const identity = (
        await f.db().query<{
          store_id: string;
          incarnation: string;
        }>("SELECT store_id,incarnation FROM event_configuration_store_identity WHERE singleton=true")
      ).rows[0]!;
      const consumer = { storeId: identity.store_id, incarnation: identity.incarnation };
      const epochs = createConnectionEpochs(f.db(), [{ identity: consumer, pool: f.db() }]);
      const source = await epochs.source();
      await source.registerConsumer(key, consumer);
      const grant = await source.captureGrant(key, consumer);
      await f.record();
      let refusal: unknown;
      const active: ConnectionEpochs = omitClosure
        ? {
            ...epochs,
            transaction: (_keys, work) =>
              withConfigurationEpochTransaction(f.db(), work).catch((error: unknown) => {
                refusal = error;
                throw error;
              }),
          }
        : epochs;
      const consume = f.consumer(r, active).consume("synthetic-notice");
      if (omitClosure) {
        await expect(consume).rejects.toThrow("storage-unavailable");
        // The consumer hides the cause.
        expect(String(refusal)).toContain(`Append refused: ${key} was not closed first.`);
      } else expect(await consume).toBe(1);
      const refused = await r.eventStore.appendToStreams!([
        {
          streamId: `synthetic.deletion-terminal-${target.connectionId}`,
          expectedVersion: "no_stream",
          context: context(),
          configurationGrants: [grant],
          events: [{ eventType: "synthetic.deletion-terminal", payload: {} }],
        },
      ]).then(
        () => false,
        () => true,
      );
      expect(refused).toBe(!omitClosure);
      expect(await f.completions()).toHaveLength(omitClosure ? 0 : 1);
      expect(
        (await r.eventStore.readStream({ streamId: `channels.connection-${target.connectionId}` })).at(-1)?.eventType,
      ).toBe(omitClosure ? "channels.connection.connected" : "channels.connection.disconnected");
    },
  );
  it("concurrent runners and a restarted consumer act once", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    const entered = signal(),
      release = signal();
    vi.mocked(r.provider.revoke).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return 200;
    });
    const first = f.consumer(r).consume("synthetic-notice");
    await entered.promise;
    try {
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(0);
    } finally {
      release.resolve();
    }
    expect(await first).toBe(1);
    expect(await f.consumer(f.runtime()).consume("synthetic-notice")).toBe(0);
    expect(await f.completions()).toHaveLength(1);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
    expect(await leases()).toEqual([]);
  });
  // Channels' PgBouncer pool has one server backend, where a session advisory lock is reentrant for every caller.
  it("excludes a concurrent consumer on one shared backend without holding it through remote work", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    const client = await f.db().connect();
    try {
      const shared: PgTransactionalPool = {
        query: ((sql: string, values?: readonly unknown[]) =>
          client.query(sql, values)) as PgTransactionalPool["query"],
        connect: async () => {
          throw new Error("The consumer checked out a dedicated session.");
        },
      };
      const consumer = () =>
        createEbayAccountDeletionConsumer({
          db: shared,
          connectionEpochs: createConnectionEpochs(f.db()),
          ebayConnection: r.service,
          connectorFeed: r.feed,
          context,
        });
      const entered = signal(),
        release = signal();
      vi.mocked(r.provider.revoke).mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return 200;
      });
      const first = consumer().consume("synthetic-notice");
      await entered.promise;
      try {
        expect(await leases()).toEqual([{ lease_key: "synthetic-notice" }]);
        expect(await consumer().consume("synthetic-notice")).toBe(0);
      } finally {
        release.resolve();
      }
      expect(await first).toBe(1);
      expect(r.provider.revoke).toHaveBeenCalledTimes(1);
      expect(await f.completions()).toHaveLength(1);
      expect(await leases()).toEqual([]);
    } finally {
      client.release();
    }
  });
  it("waits out the lease of a crashed consumer, then acts once", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    await f.db().query(
      `INSERT INTO channels_ebay_account_deletion_leases (lease_key,holder_id,expires_at)
        VALUES ('synthetic-notice','crashed-consumer',clock_timestamp()+interval '1 hour')`,
    );
    try {
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(0);
      expect(r.provider.revoke).not.toHaveBeenCalled();
      expect(await f.completions()).toEqual([]);
      await f
        .db()
        .query("UPDATE channels_ebay_account_deletion_leases SET expires_at=clock_timestamp()-interval '1 second'");
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
      expect(r.provider.revoke).toHaveBeenCalledTimes(1);
      expect(await leases()).toEqual([]);
    } finally {
      await f.db().query("DELETE FROM channels_ebay_account_deletion_leases");
    }
  });
  it("refuses a paused consumer at its pre-revocation check once another consumer took over", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    const paused = signal(),
      resume = signal();
    let held = false;
    const pausing: PgTransactionalPool = {
      query: (async (sql: string, values?: readonly unknown[]) => {
        if (!held && sql.trimStart().startsWith("UPDATE channels_ebay_account_deletion_leases")) {
          held = true;
          paused.resolve();
          await resume.promise;
        }
        return f.db().query(sql, values);
      }) as PgTransactionalPool["query"],
      connect: () => f.db().connect(),
    };
    const stale = createEbayAccountDeletionConsumer({
      db: pausing,
      connectionEpochs: createConnectionEpochs(f.db()),
      ebayConnection: r.service,
      connectorFeed: r.feed,
      context,
    }).consume("synthetic-notice");
    await paused.promise;
    try {
      await f
        .db()
        .query("UPDATE channels_ebay_account_deletion_leases SET expires_at=clock_timestamp()-interval '1 second'");
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
    } finally {
      resume.resolve();
    }
    expect(await stale).toBe(0);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
    expect(await f.completions()).toHaveLength(1);
    expect(await leases()).toEqual([]);
  });
  it("fences out the local completion of a consumer whose lease was taken over during remote work", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    const entered = signal(),
      release = signal();
    vi.mocked(r.provider.revoke).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return 200;
    });
    const stale = f.consumer(r).consume("synthetic-notice");
    await entered.promise;
    try {
      await f
        .db()
        .query("UPDATE channels_ebay_account_deletion_leases SET expires_at=clock_timestamp()-interval '1 second'");
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
    } finally {
      release.resolve();
    }
    expect(await stale).toBe(0);
    expect(await f.completions()).toHaveLength(1);
    expect(await leases()).toEqual([]);
  });
  it("refuses remote revocation and local completion while a consumer of the previous release holds its session lock", async () => {
    const r = f.runtime();
    await f.connect(r);
    await f.record();
    const legacy = await f.db().connect();
    const lockSql = (fn: string) => `SELECT ${fn}(hashtextextended('ebay-deletion:' || $1::text,0))`;
    try {
      await legacy.query(lockSql("pg_advisory_lock"), ["synthetic-notice"]);
      expect(await f.consumer(r).consume("synthetic-notice")).toBe(0);
      expect(r.provider.revoke).not.toHaveBeenCalled();
      expect(await f.completions()).toEqual([]);
      expect(await leases()).toEqual([]);
      await legacy.query(lockSql("pg_advisory_unlock"), ["synthetic-notice"]);
    } finally {
      legacy.release();
    }
    expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
    expect(await f.completions()).toHaveLength(1);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
  });
  async function leases() {
    return (
      await f
        .db()
        .query<{ lease_key: string }>("SELECT lease_key FROM channels_ebay_account_deletion_leases ORDER BY lease_key")
    ).rows;
  }
  it("rechecks unmatched receipts and catches a later seller before expiry", async () => {
    const r = f.runtime();
    await f.record();
    expect(await f.consumer(r).consume("synthetic-notice")).toBe(0);
    expect(await f.completions()).toEqual([]);
    await f.connect(r);
    expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
  });
  it.each([false, true])(
    "a connect/reauthorization racing deletion cannot restore custody (reauthorize=%s)",
    async (reauthorize) => {
      const r = f.runtime();
      const target = await f.connect(r);
      const state = await f.authorize(r, owner, reauthorize ? target.connectionId : null);
      await f.record();
      const entered = signal(),
        release = signal();
      vi.mocked(r.provider.identity).mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return "synthetic-subject";
      });
      const callback = r.service.callback(owner, state, "code", context());
      const rejection = expect(callback).rejects.toMatchObject({ code: "stale-authorization" });
      await entered.promise;
      try {
        expect(await f.consumer(r).consume("synthetic-notice")).toBe(1);
      } finally {
        release.resolve();
      }
      await rejection;
      expect(await f.envelopes()).toEqual([]);
      expect(await f.completions()).toHaveLength(1);
      expect((await f.identities()).every((row) => row.subject_fingerprint === null)).toBe(true);
    },
  );
  it("reauthorization during remote work is removed by the locked local disconnect", async () => {
    const r = f.runtime();
    const target = await f.connect(r);
    const state = await f.authorize(r, owner, target.connectionId);
    await f.record();
    const entered = signal(),
      release = signal();
    vi.mocked(r.provider.revoke).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return 200;
    });
    const deletion = f.consumer(r).consume("synthetic-notice");
    await entered.promise;
    try {
      await r.service.callback(owner, state, "code", context());
    } finally {
      release.resolve();
    }
    expect(await deletion).toBe(1);
    expect(await f.envelopes()).toEqual([]);
    expect(await f.completions()).toHaveLength(1);
  });
});
