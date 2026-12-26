import { describe, expect, it, vi } from "vitest";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { createTransientProjectionError, isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as channels } from "../../../index";
import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import { createAccountClosure } from "../api/account-closure";

const closedAt = new Date("2026-12-25T08:00:00.000Z");

describe("account closure reaction", () => {
  function fixture() {
    const services = createChannelsServicesForTest();
    const close = vi.spyOn(services, "closeAccountConnections").mockResolvedValue(undefined);
    const reactions = (channels.buildSubscriptions?.(services) ?? []).filter((entry) =>
      entry.eventTypes?.includes("identity.account.closed"),
    );
    // Evidence erasure keeps its own reaction because it also runs natively.
    expect(reactions.map((entry) => entry.projectionName)).toEqual([
      "channel-seller-market-evidence-erasure",
      "channel-account-closure",
    ]);
    const reaction = reactions[1]!;
    expect(reaction).toMatchObject({ handlerKind: "reaction", sourceContextName: "identity" });
    return { close, deliver: reaction.handlers["identity.account.closed"]! };
  }

  it("closes the account named by the stream, not the actor or the payload", async () => {
    const { close, deliver } = fixture();
    const event = buildTransportEvent(
      "identity.account.closed",
      { accountId: "acc_other" },
      {
        streamId: "identity.account-acc_seller",
        audit: { forAccountId: "acc_operator", performedByUserId: "usr_operator" },
      },
    );
    await deliver(event);
    expect(close.mock.calls).toEqual([["acc_seller", new Date(event.timing.recordedAt)]]);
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

describe("account closure delivery", () => {
  function fixture(deferred = false) {
    const steps: string[] = [];
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") steps.push(sql);
      return { rows: [] };
    });
    const held: { key: string; run: (retrying: boolean) => Promise<void> }[] = [];
    const db = {
      query,
      connect: async () => ({ query, release: () => undefined }),
      deferUntilBackendReleased: (key: string, run: (retrying: boolean) => Promise<void>) => {
        if (deferred) held.push({ key, run });
        return deferred;
      },
    } as unknown as PgTransactionalPool;
    const part = (name: string) => {
      let done = false;
      return {
        refuse: vi.fn(async () => void steps.push(`refuse ${name}`)),
        clear: vi.fn(async () => {
          steps.push(`clear ${name}`);
          done = true;
        }),
        cleared: vi.fn(async () => done),
      };
    };
    const first = part("first");
    const second = part("second");
    const close = createAccountClosure({ db, parts: [first, second] });
    return { close: () => close("acc_seller", closedAt), first, second, held, steps };
  }

  it("commits every refusal before it clears anything, then has nothing left to do", async () => {
    const f = fixture();
    await f.close();
    const once = ["BEGIN", "refuse first", "refuse second", "COMMIT", "clear first", "clear second"];
    expect(f.steps).toEqual(once);
    expect(f.first.refuse).toHaveBeenCalledWith(expect.anything(), "acc_seller", closedAt);
    await f.close();
    expect(f.steps).toEqual(once);
  });

  it("waits for the delivering transaction to end, then finds the account clear on redelivery", async () => {
    const f = fixture(true);
    expect(isTransientProjectionError(await f.close().catch((error: unknown) => error))).toBe(true);
    expect(f.steps).toEqual([]);
    expect(f.held.map((entry) => entry.key)).toEqual(["account-closure:acc_seller"]);

    await f.held[0]!.run(true);
    await expect(f.close()).resolves.toBeUndefined();
    expect(f.held).toHaveLength(1);
    expect(f.second.clear).toHaveBeenCalledTimes(1);
  });

  it("clears the other connections when one kind fails, and only repeats the one that is left", async () => {
    const f = fixture();
    f.first.clear.mockRejectedValueOnce(new Error("needs repair"));
    await expect(f.close()).rejects.toThrow("needs repair");
    expect(f.second.clear).toHaveBeenCalledTimes(1);
    await f.close();
    expect(f.first.clear).toHaveBeenCalledTimes(2);
    expect(f.second.clear).toHaveBeenCalledTimes(1);
  });

  it("reports the fault that needs repair rather than the one that ends by itself", async () => {
    const f = fixture();
    f.first.clear.mockRejectedValueOnce(new ChannelConnectionError("connection-change-pending"));
    f.second.clear.mockRejectedValueOnce(new Error("needs repair"));
    const error = await f.close().catch((caught: unknown) => caught);
    expect(isTransientProjectionError(error)).toBe(false);
    expect((error as Error).message).toBe("needs repair");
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
    const f = fixture();
    f.first.clear.mockRejectedValueOnce(failure);
    const error = await f.close().catch((caught: unknown) => caught);
    expect(isTransientProjectionError(error)).toBe(again);
    expect(again ? (error as Error).cause : error).toBe(failure);
    expect((error as Error).message).toContain(failure.message);
  });

  it("passes on a request for another delivery as it is", async () => {
    const f = fixture();
    const more = createTransientProjectionError("more to delete");
    f.second.clear.mockRejectedValueOnce(more);
    await expect(f.close()).rejects.toBe(more);
  });
});
