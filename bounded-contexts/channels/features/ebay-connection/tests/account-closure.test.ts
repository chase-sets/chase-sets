import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as channels } from "../../../index";
import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { testContext } from "../../connections/tests/test-support";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import { createEbayAccountClosure } from "../api/account-closure";

describe("eBay account closure reaction", () => {
  function fixture() {
    const services = createChannelsServicesForTest();
    const close = vi.spyOn(services, "closeEbayConnections").mockResolvedValue(undefined);
    const reaction = channels
      .buildSubscriptions?.(services)
      .find((entry) => entry.projectionName === "channel-ebay-account-closure");
    expect(reaction).toMatchObject({ handlerKind: "reaction", sourceContextName: "identity" });
    expect(reaction?.eventTypes).toEqual(["identity.account.closed"]);
    return { close, deliver: reaction!.handlers["identity.account.closed"]! };
  }

  it("closes the account named by the stream, not the actor or the payload", async () => {
    const { close, deliver } = fixture();
    await deliver(
      buildTransportEvent(
        "identity.account.closed",
        { accountId: "acc_other" },
        {
          streamId: "identity.account-acc_seller",
          audit: { forAccountId: "acc_operator", performedByUserId: "usr_operator" },
        },
      ),
    );
    expect(close.mock.calls).toEqual([["acc_seller"]]);
  });

  it("refuses another stream and passes a failure on to the subscription", async () => {
    const { close, deliver } = fixture();
    await expect(
      deliver(buildTransportEvent("identity.account.closed", {}, { streamId: "identity.user-acc_other" })),
    ).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    close.mockRejectedValueOnce(new Error("retry closure"));
    await expect(
      deliver(buildTransportEvent("identity.account.closed", {}, { streamId: "identity.account-acc_seller" })),
    ).rejects.toThrow("retry closure");
  });
});

describe("eBay account closure delivery", () => {
  function fixture(deferred: boolean) {
    let cleared = false;
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(sql);
      return { rows: sql.includes("AS cleared") ? [{ cleared }] : [] };
    });
    const connect = vi.fn(async () => ({ query, release: () => undefined }));
    const held: { key: string; run: (retrying: boolean) => Promise<void> }[] = [];
    const db = {
      query,
      connect,
      deferUntilBackendReleased: (key: string, run: (retrying: boolean) => Promise<void>) => {
        if (deferred) held.push({ key, run });
        return deferred;
      },
    } as unknown as PgTransactionalPool;
    const transaction = vi.fn(async (_keys: readonly string[], work: (db: PgTransactionalPool) => Promise<unknown>) => {
      await work(db);
      cleared = true;
    });
    const close = createEbayAccountClosure({
      db,
      connectionEpochs: { source: vi.fn(), transaction } as never,
      connectorFeed: { disconnectChannelConnectionInTransaction: vi.fn() },
      context: () => testContext,
    });
    return { close, connect, held, statements, transaction };
  }

  it("waits for the delivering transaction to end, then finds the account clear on redelivery", async () => {
    const f = fixture(true);
    const refused = await f.close("acc_seller").catch((error: unknown) => error);
    expect(isTransientProjectionError(refused)).toBe(true);
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.held.map((entry) => entry.key)).toEqual(["ebay-account-closure:acc_seller"]);

    await f.held[0]!.run(true);
    await expect(f.close("acc_seller")).resolves.toBeUndefined();
    expect(f.held).toHaveLength(1);
    expect(f.transaction).toHaveBeenCalledTimes(1);
  });

  it("refuses new authorizations before it looks for connections to end", async () => {
    const f = fixture(false);
    await f.close("acc_seller");
    const order = [
      "pg_advisory_xact_lock",
      "INSERT INTO channels_ebay_closed_accounts",
      "DELETE FROM channels_ebay_oauth_attempts",
      "COMMIT",
      "SELECT binding_id,current_connection_id",
    ].map((text) => f.statements.findIndex((sql) => sql.includes(text)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it.each([
    ["a pending connection change", new ChannelConnectionError("connection-change-pending"), true],
    [
      "a connection wait past the step limit",
      new ConfigurationEpochError("participation connection timed out; closure remains pending"),
      true,
    ],
    [
      "a lock wait past the step limit",
      new ConfigurationEpochError("participation query timed out; closure remains pending"),
      true,
    ],
    ["another change finishing the shared closure", new ConfigurationEpochError("not CLOSING"), true],
    ["a store that must be repaired", new ChannelConnectionError("connection-change-pending", "no route", true), false],
    ["another connection error", new ChannelConnectionError("credential-not-current"), false],
    ["another epoch error", new ConfigurationEpochError("Channels source incarnation unavailable"), false],
    ["an unexpected error", new Error("unexpected"), false],
  ])("decides whether to ask for another delivery after %s", async (_name, failure, again) => {
    const f = fixture(false);
    f.transaction.mockRejectedValueOnce(failure);
    const error = await f.close("acc_seller").catch((caught: unknown) => caught);
    expect(isTransientProjectionError(error)).toBe(again);
    expect(again ? (error as Error).cause : error).toBe(failure);
    expect((error as Error).message).toContain(failure.message);
  });
});

describe("eBay account closure with a store that must confirm it", () => {
  const consumer = { storeId: "marketplace", incarnation: "marketplace-1" };
  /** Closes against the real connection epochs, with this one consumer still to confirm. */
  async function close(route?: Error) {
    let digest = "0".repeat(64);
    const history = [
      { kind: "CREATED", sourceIncarnation: "channels-1", keyCreationEpoch: 0 },
      { kind: "REGISTERED", consumer },
      { kind: "CLOSING", epoch: 0, topologyRevision: 1 },
    ].map((record, index) => {
      digest = createHash("sha256").update(digest).update(JSON.stringify(record)).digest("hex");
      return { sequence: String(index + 1), record, digest };
    });
    const tables: Record<string, readonly Record<string, unknown>[]> = {
      channels_ebay_closed_accounts: [{ cleared: false }],
      channels_ebay_seller_bindings: [{ binding_id: "binding", current_connection_id: "chn_seller" }],
      event_configuration_store_identity: [{ store_id: "channels", incarnation: "channels-1" }],
      event_configuration_journal_heads: [{ sequence: String(history.length), digest }],
      event_configuration_guard_history: history,
      event_store_streams: [{ stream_id: "channels.connection-chn_seller" }],
    };
    const query = vi.fn(async (sql: string) => ({
      rows: Object.entries(tables).find(([table]) => sql.includes(`FROM ${table}`))?.[1] ?? [],
    }));
    const db = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as PgTransactionalPool;
    const disconnectChannelConnectionInTransaction = vi.fn();
    const error = await createEbayAccountClosure({
      db,
      connectionEpochs: createConnectionEpochs(
        db,
        route ? [{ identity: consumer, pool: { query, connect: () => Promise.reject(route) } as never }] : [],
      ),
      connectorFeed: { disconnectChannelConnectionInTransaction },
      context: () => testContext,
    })("acc_seller").catch((caught: unknown) => caught);
    expect(disconnectChannelConnectionInTransaction).not.toHaveBeenCalled();
    return error as Error;
  }

  it("blocks the account's stream when this release has no route to the store", async () => {
    const error = await close();
    expect(isTransientProjectionError(error)).toBe(false);
    expect(error.message).toContain("unavailable store marketplace");
  });

  it("asks for another delivery while the store is down, naming the cause", async () => {
    const error = await close(new Error("connection terminated unexpectedly"));
    expect(isTransientProjectionError(error)).toBe(true);
    expect(error.message).toContain("connection terminated unexpectedly");
  });
});
