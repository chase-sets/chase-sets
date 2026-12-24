import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as channels } from "../../../index";
import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { testContext } from "../../connections/tests/test-support";
import { ChannelConnectionError } from "../../connections/domain/contracts";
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
    const at = (text: string) => f.statements.findIndex((sql) => sql.includes(text));
    expect(at("INSERT INTO channels_ebay_closed_accounts")).toBeGreaterThan(at("pg_advisory_xact_lock"));
    expect(at("DELETE FROM channels_ebay_oauth_attempts")).toBeLessThan(at("COMMIT"));
    expect(at("COMMIT")).toBeLessThan(at("SELECT binding_id,current_connection_id"));
  });

  it("asks for another delivery while a connection change is pending", async () => {
    const f = fixture(false);
    f.transaction.mockRejectedValueOnce(new ChannelConnectionError("connection-change-pending"));
    expect(isTransientProjectionError(await f.close("acc_seller").catch((error: unknown) => error))).toBe(true);
    f.transaction.mockRejectedValueOnce(new Error("unexpected"));
    expect(isTransientProjectionError(await f.close("acc_seller").catch((error: unknown) => error))).toBe(false);
  });
});
