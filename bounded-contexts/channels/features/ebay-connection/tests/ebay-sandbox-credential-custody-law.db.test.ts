import { describe, expect, it, vi } from "vitest";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { payload } from "../../credentials/tests/fixtures";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import { createConnectorFeedRuntime } from "../../connector-feed/api/runtime";
import { config, fixture, owner, context, keys, signal } from "./db-support";

describe("ebay-sandbox-credential-custody-law", () => {
  const f = fixture("custody");
  it("keeps same-bytes replace inert but supersession installs g+1 in the same row without revoke", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      store = createChannelCredentialRuntime(keys());
    await r.service.withCurrentCredential(target, 1, async (db, before, material) => {
      expect(await store.replace(db, before, material, new Date().toISOString())).toEqual(before);
      // Negative control: ordinary replace cannot satisfy accepted reauthorization's generation law.
      expect((await store.replace(db, before, material, new Date().toISOString())).tokenGeneration).not.toBe(2);
    });
    await expect(
      r.service.withCurrentCredential(target, 1, (db, before, material) =>
        store.create(db, before, material, new Date().toISOString()),
      ),
    ).rejects.toMatchObject({ code: "storage-unavailable" });
    const before = await f.envelopes();
    await r.service.callback(owner, await f.authorize(r, owner, target.connectionId), "code", context());
    expect(await f.envelopes()).toEqual([{ ...before[0], token_generation: "2" }]);
    expect(r.provider.revoke).not.toHaveBeenCalled();
    await expect(r.service.withCurrentCredential(target, 1, async () => {})).rejects.toMatchObject({
      code: "stale-authorization",
    });
  });
  it.each(["pending-setup", "active", "paused"] as const)("preserves %s through supersession", async (status) => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    if (status !== "pending-setup") {
      const row = (await f.envelopes())[0];
      await r.eventStore.appendToStream({
        streamId: `channels.connection-${target.connectionId}`,
        expectedVersion: 1,
        events: [
          {
            eventType: "channels.connection.activated",
            payload: {
              connectionId: target.connectionId,
              credentialReference: row.row_id,
              bindings: [{ storageLocationId: "synthetic-location", revision: 1 }],
            },
          },
        ],
        context: context(),
      });
      if (status === "paused")
        await r.eventStore.appendToStream({
          streamId: `channels.connection-${target.connectionId}`,
          expectedVersion: 2,
          events: [{ eventType: "channels.connection.paused", payload: { connectionId: target.connectionId } }],
          context: context(),
        });
    }
    const before = await r.eventStore.readStream({ streamId: `channels.connection-${target.connectionId}` });
    await r.service.callback(owner, await f.authorize(r, owner, target.connectionId), "code", context());
    expect(await r.eventStore.readStream({ streamId: `channels.connection-${target.connectionId}` })).toEqual(before);
  });
  it("rejects mismatched identity without transfer or candidate revoke", async () => {
    const r = f.runtime(),
      target = await f.connect(r),
      before = await f.envelopes();
    vi.mocked(r.provider.identity).mockResolvedValue("different-synthetic-subject");
    await expect(
      r.service.callback(owner, await f.authorize(r, owner, target.connectionId), "code", context()),
    ).rejects.toMatchObject({ code: "stale-authorization" });
    expect(await f.envelopes()).toEqual(before);
    expect((await f.db().query("SELECT binding_id FROM channels_ebay_seller_bindings")).rows).toHaveLength(1);
    expect(r.provider.revoke).not.toHaveBeenCalled();
  });
  it.each([200, 400, 401, 404, 429, 500, 503])(
    "records S1 and ambiguous response %s only as unconfirmed",
    async (status) => {
      const r = f.runtime(),
        target = { accountId: owner, ...(await f.connect(r)) };
      vi.mocked(r.provider.revoke).mockResolvedValue(status);
      const result = await r.feed.disconnectChannelConnection(target, context());
      expect(result.state).toMatchObject({ status: "disconnected", credentialReference: null });
      expect(await f.envelopes()).toHaveLength(0);
      expect(await r.service.detail(target)).toEqual({
        capabilities: [],
        environment: "sandbox",
        remoteRevocation: "unconfirmed",
        renewalNeeded: false,
        status: "disconnected",
      });
      expect(r.provider.revoke).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 3 : 1);
      expect((await r.feed.disconnectChannelConnection(target, context())).newEvents).toHaveLength(0);
      expect(r.provider.revoke).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 3 : 1);
      const fresh = await f.connect(r);
      expect(fresh.connectionId).not.toBe(target.connectionId);
      expect((await f.envelopes())[0]).toMatchObject({ connection_id: fresh.connectionId, token_generation: "1" });
      await expect(r.service.withCurrentCredential(target, 1, async () => {})).rejects.toMatchObject({
        code: "stale-authorization",
      });
    },
  );
  function slowRevoke(r: ReturnType<typeof f.runtime>, outcome: () => Promise<number> = async () => 200) {
    const entered = signal(),
      release = signal();
    vi.mocked(r.provider.revoke).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return outcome();
    });
    return { entered, release };
  }
  const disconnected = {
    capabilities: [],
    environment: "sandbox",
    remoteRevocation: "unconfirmed",
    renewalNeeded: false,
    status: "disconnected",
  };
  it("commits the disconnect before a slow revoke and holds no transaction or row lock during it", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      { entered, release } = slowRevoke(r);
    const disconnect = r.feed.disconnectChannelConnection(target, context());
    await entered.promise;
    try {
      expect(await r.service.detail(target)).toEqual(disconnected);
      expect(await f.envelopes()).toHaveLength(0);
      await withPgTransaction(f.db(), async (db) => {
        await db.query("SELECT 1 FROM channels_ebay_seller_bindings FOR UPDATE NOWAIT");
        await db.query("SELECT 1 FROM event_store_streams WHERE stream_id=$1 FOR UPDATE NOWAIT", [
          `channels.connection-${target.connectionId}`,
        ]);
      });
      expect(
        (
          await f
            .db()
            .query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'",
            )
        ).rows,
      ).toHaveLength(0);
    } finally {
      release.resolve();
    }
    expect((await disconnect).state.status).toBe("disconnected");
    expect(await r.service.detail(target)).toEqual(disconnected);
  });
  it.each<[string, () => Promise<number>, number | null]>([
    ["eBay cannot be reached", () => Promise.reject(new Error("synthetic-refresh in a message")), null],
    ["eBay refuses", () => Promise.resolve(400), 400],
  ])("keeps the same record and logs no credential when %s", async (_case, answer, status) => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    vi.mocked(r.provider.revoke).mockImplementation(answer);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await r.feed.disconnectChannelConnection(target, context())).state.status).toBe("disconnected");
      expect(warn.mock.calls).toEqual([
        [
          "[channels] an eBay revocation was skipped or failed",
          { connectionId: target.connectionId, reason: "not-accepted", status },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
    expect(await r.service.detail(target)).toEqual(disconnected);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
  });
  it("leaves the final record when the process stops after the commit, and never revokes later", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    // The process that committed never runs the step it was handed.
    const crashed = createConnectorFeedRuntime({
      db: f.db(),
      eventStore: r.eventStore,
      beforeConnectionLock: r.service.beforeConnectionLock,
      disconnectEffect: async (...input) => {
        await r.service.disconnectEffect(...input);
        return undefined;
      },
    });
    await crashed.disconnectChannelConnection(target, context());
    expect(await r.service.detail(target)).toEqual(disconnected);
    expect((await r.feed.disconnectChannelConnection(target, context())).newEvents).toHaveLength(0);
    expect(r.provider.revoke).not.toHaveBeenCalled();
    expect((await f.connect(r)).connectionId).not.toBe(target.connectionId);
  });
  it("revokes once when two disconnects race", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    const results = await Promise.all([
      r.feed.disconnectChannelConnection(target, context()),
      r.feed.disconnectChannelConnection(target, context()),
    ]);
    expect(results.map((result) => result.newEvents.length).sort()).toEqual([0, 1]);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
  });
  it("sends no revoke for a disconnect inside a caller's transaction", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    await createConnectionEpochs(f.db()).transaction([`connection/${target.connectionId}`], (db) =>
      r.feed.disconnectChannelConnectionInTransaction(db, target, context(), "unconfirmed"),
    );
    expect(await r.service.detail(target)).toEqual(disconnected);
    expect(r.provider.revoke).not.toHaveBeenCalled();
  });
  it("refuses consent that began before the disconnect, even while the revoke is running", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    const state = await f.authorize(r, owner, target.connectionId),
      { entered, release } = slowRevoke(r);
    const disconnect = r.feed.disconnectChannelConnection(target, context());
    await entered.promise;
    try {
      await expect(r.service.callback(owner, state, "code", context())).rejects.toMatchObject({
        code: "stale-authorization",
      });
    } finally {
      release.resolve();
    }
    await disconnect;
    expect(await f.envelopes()).toHaveLength(0);
  });
  it("refuses a new authorization that began while the old revoke was running", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      { entered, release } = slowRevoke(r);
    const disconnect = r.feed.disconnectChannelConnection(target, context());
    await entered.promise;
    // One callback arrives during the revoke, the other only after it. eBay may have ended both grants.
    const late = await f.authorize(r);
    try {
      await expect(f.connect(r)).rejects.toMatchObject({ code: "stale-authorization" });
    } finally {
      release.resolve();
    }
    await disconnect;
    await expect(r.service.callback(owner, late, "code", context())).rejects.toMatchObject({
      code: "stale-authorization",
    });
    expect(await f.envelopes()).toHaveLength(0);
    const fresh = await f.connect(r);
    expect(await f.envelopes()).toMatchObject([{ connection_id: fresh.connectionId, token_generation: "1" }]);
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
  });
  /** Holds the revocation back after the disconnect has committed. */
  function delayedRevoke(r: ReturnType<typeof f.runtime>) {
    const committed = signal(),
      proceed = signal();
    const feed = createConnectorFeedRuntime({
      db: f.db(),
      eventStore: r.eventStore,
      beforeConnectionLock: r.service.beforeConnectionLock,
      disconnectEffect: async (...input) => {
        const revoke = await r.service.disconnectEffect(...input);
        return async () => {
          committed.resolve();
          await proceed.promise;
          await revoke?.();
        };
      },
    });
    return { feed, committed, proceed };
  }
  it("refuses a new authorization that eBay issued before the old revoke was sent", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      { feed, committed, proceed } = delayedRevoke(r),
      identified = signal();
    const disconnect = feed.disconnectChannelConnection(target, context());
    await committed.promise;
    vi.mocked(r.provider.identity).mockImplementationOnce(async () => {
      await identified.promise;
      return "synthetic-subject";
    });
    const reconnect = expect(f.connect(r)).rejects.toMatchObject({ code: "stale-authorization" });
    await vi.waitFor(() => expect(r.provider.identity).toHaveBeenCalledTimes(2));
    proceed.resolve();
    await disconnect;
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
    identified.resolve();
    await reconnect;
    expect(await f.envelopes()).toHaveLength(0);
  });
  it("abandons the old revoke when a new authorization is already current", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      { feed, committed, proceed } = delayedRevoke(r);
    const disconnect = feed.disconnectChannelConnection(target, context());
    await committed.promise;
    const fresh = await f.connect(r);
    proceed.resolve();
    await disconnect;
    expect(r.provider.revoke).not.toHaveBeenCalled();
    expect(await f.envelopes()).toMatchObject([{ connection_id: fresh.connectionId }]);
  });
  it("refresh work drains before supersession; stale refresh cannot write after supersession or disconnect", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      store = createChannelCredentialRuntime(keys());
    const state = await f.authorize(r, owner, target.connectionId),
      entered = signal(),
      release = signal();
    let old: Awaited<ReturnType<typeof store.readMetadata>> = null;
    const refresh = r.service.withCurrentCredential(target, 1, async (db, envelope, material) => {
      old = envelope;
      entered.resolve();
      await release.promise;
      return store.replace(db, envelope, material, new Date().toISOString());
    });
    await entered.promise;
    const callback = r.service.callback(owner, state, "code", context());
    try {
      await vi.waitFor(async () =>
        expect(
          (
            await f
              .db()
              .query(
                "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%channels_ebay_seller_bindings%' AND pid<>pg_backend_pid()",
              )
          ).rows.length,
        ).toBeGreaterThan(0),
      );
    } finally {
      release.resolve();
    }
    await refresh;
    await callback;
    await expect(
      withPgTransaction(f.db(), (db) => store.replace(db, old!, payload, new Date().toISOString())),
    ).rejects.toMatchObject({ code: "conflict" });
    await r.feed.disconnectChannelConnection(target, context());
    await expect(
      withPgTransaction(f.db(), (db) => store.replace(db, old!, payload, new Date().toISOString())),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await f.envelopes()).toHaveLength(0);
  });
  it("failed local commit acknowledges no disconnect and rolls custody and terminal record back", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) },
      before = await f.envelopes();
    const failing = f.runtime({
      retireWork: async () => {
        throw new Error("synthetic-local-failure");
      },
    });
    await expect(failing.feed.disconnectChannelConnection(target, context())).rejects.toThrow(
      "synthetic-local-failure",
    );
    expect(failing.provider.revoke).not.toHaveBeenCalled();
    expect(await f.envelopes()).toEqual(before);
    expect(await r.service.detail(target)).toEqual({
      capabilities: ["connection", "sellerSetup"],
      environment: "sandbox",
      remoteRevocation: null,
      renewalNeeded: false,
      status: "pending-setup",
    });
    expect(
      (await r.eventStore.readStream({ streamId: `channels.connection-${target.connectionId}` })).at(-1)?.eventType,
    ).toBe("channels.connection.connected");
    await r.service.callback(owner, await f.authorize(r, owner, target.connectionId), "code", context());
    expect((await f.envelopes())[0].token_generation).toBe("2");
  });
  it("removes unusable custody even when deployment credentials and encryption keys are unavailable", async () => {
    const r = f.runtime(),
      target = { accountId: owner, ...(await f.connect(r)) };
    const unavailable = f.runtime({ keyring: null, configuration: null });
    const result = await unavailable.feed.disconnectChannelConnection(target, context());
    expect(result.state.status).toBe("disconnected");
    expect(await f.envelopes()).toHaveLength(0);
    expect(unavailable.provider.revoke).not.toHaveBeenCalled();
    expect(await r.service.detail(target)).toMatchObject({ remoteRevocation: "unconfirmed", status: "disconnected" });
  });
  it("records only consented capabilities and retires prior work during supersession and disconnect", async () => {
    const retireWork = vi.fn(async (_db: PgQueryable, _connectionId: string) => {}),
      r = f.runtime({ retireWork });
    const target = { accountId: owner, ...(await f.connect(r)) };
    const { authorizationUrl } = await r.service.start(owner, true, target.connectionId);
    await r.service.callback(owner, new URL(authorizationUrl).searchParams.get("state")!, "code", context());
    expect(await r.service.detail(target)).toMatchObject({
      capabilities: ["connection", "sellerSetup", "inventoryPublication", "listingCensus", "orders"],
    });
    await r.service.callback(owner, await f.authorize(r, owner, target.connectionId), "code", context());
    expect(await r.service.detail(target)).toMatchObject({ capabilities: ["connection", "sellerSetup"] });
    await r.feed.disconnectChannelConnection(target, context());
    expect(retireWork).toHaveBeenCalledTimes(3);
    expect(retireWork.mock.calls.every((call) => call[1] === target.connectionId)).toBe(true);
  });
  it("connects a real account on eBay's production hosts and keeps it there", async () => {
    const r = f.runtime({ configuration: { ...config, environment: "production" } });
    const { authorizationUrl } = await r.service.start(owner, false);
    expect(new URL(authorizationUrl).origin).toBe("https://auth.ebay.com");
    const target = {
      accountId: owner,
      ...(await r.service.callback(owner, new URL(authorizationUrl).searchParams.get("state")!, "code", context())),
    };
    expect(await r.service.detail(target)).toMatchObject({ environment: "production", status: "pending-setup" });
    await r.service.withSellerSetupCredential(target, async (_db, envelope) =>
      expect(envelope.environment).toBe("production"),
    );
    await r.feed.disconnectChannelConnection(target, context());
    expect(r.provider.revoke).toHaveBeenCalledTimes(1);
  });
  it("never uses or revokes a grant from the other environment, and still removes it on disconnect", async () => {
    const target = { accountId: owner, ...(await f.connect(f.runtime())) };
    const other = f.runtime({ configuration: { ...config, environment: "production" } });
    const work = vi.fn(async () => {});
    await expect(other.service.withCurrentCredential(target, 1, work)).rejects.toMatchObject({
      code: "stale-authorization",
    });
    await expect(other.service.withSellerSetupCredential(target, work)).rejects.toMatchObject({
      code: "credential-not-current",
    });
    await f.db().query("DELETE FROM channels_ebay_credential_refresh WHERE connection_id=$1", [target.connectionId]);
    await other.service.credentialRefresh.sweep();
    expect(
      (
        await f
          .db()
          .query("SELECT 1 FROM channels_ebay_credential_refresh WHERE connection_id=$1", [target.connectionId])
      ).rows,
    ).toHaveLength(0);
    expect(work).not.toHaveBeenCalled();
    expect(other.provider.refresh).not.toHaveBeenCalled();
    await other.feed.disconnectChannelConnection(target, context());
    expect(other.provider.revoke).not.toHaveBeenCalled();
    expect(await f.envelopes()).toHaveLength(0);
  });
});
