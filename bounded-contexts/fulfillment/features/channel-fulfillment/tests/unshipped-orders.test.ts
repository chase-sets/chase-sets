import type { ResolvedActor } from "@chase-sets/auth-context";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { FulfillmentApiEnv } from "../../../api";
import { createUnshippedOrderRoutes } from "../api/unshipped-orders-route";
import { channelFulfillmentRecordId } from "../domain/record";
import { readUnshippedOrders } from "../read-model/unshipped-orders";

const order = (providerKey: "tcgplayer" | "ebay", externalOrderReference: string) => ({
  providerKey,
  connectionId: `con_${providerKey}`,
  externalOrderReference,
});
const streamOf = (sale: ReturnType<typeof order>) =>
  `fulfillment.channel-fulfillment-record-${channelFulfillmentRecordId({ ...sale, accountId: "acc_seller" })}`;

/** A database where `dispatched` streams have left and the seller has `shipments` open. */
function database(dispatched: readonly string[], shipments: number) {
  return {
    query: vi.fn(async (sql: string, values: readonly unknown[]) => ({
      rows: sql.includes("event_store_events")
        ? dispatched
            .filter((stream) => (values[0] as readonly string[]).includes(stream))
            .map((stream_id) => ({ stream_id }))
        : [{ shipments }],
    })),
  };
}
const read = (db: ReturnType<typeof database>, orders: readonly ReturnType<typeof order>[]) =>
  readUnshippedOrders(db as never, { channelUnshippedOrderResolver: async () => orders }, "acc_seller");

describe("orders a seller still has to ship", () => {
  it("counts each channel's orders and leaves out one marked shipped here", async () => {
    const shipped = order("tcgplayer", "shipped");
    const db = database([streamOf(shipped)], 3);
    expect(await read(db, [order("tcgplayer", "a"), shipped, order("ebay", "b"), order("tcgplayer", "c")])).toEqual({
      channels: [
        { providerKey: "ebay", orders: 1 },
        { providerKey: "tcgplayer", orders: 2 },
      ],
      shipments: 3,
    });
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual(["acc_seller"]);
  });

  it("answers no orders when there are none", async () => {
    expect(await read(database([], 0), [])).toEqual({ channels: [], shipments: 0 });
  });

  it("leaves out a channel whose every order has left", async () => {
    const shipped = order("ebay", "shipped");
    expect(await read(database([streamOf(shipped)], 0), [shipped])).toEqual({ channels: [], shipments: 0 });
  });

  it("never answers no orders when the channels cannot be read", async () => {
    expect(await readUnshippedOrders(database([], 0) as never, {}, "acc_seller")).toBeNull();
    const failed = { channelUnshippedOrderResolver: () => Promise.reject(new Error("unavailable")) };
    await expect(readUnshippedOrders(database([], 0) as never, failed, "acc_seller")).rejects.toThrow("unavailable");
  });
});

describe("unshipped order route", () => {
  const counted = { channels: [{ providerKey: "ebay", orders: 1 }], shipments: 2 };
  function app(
    actor: Pick<ResolvedActor, "roleKey" | "permissions" | "agentGrant"> | null,
    orders: typeof counted | null = counted,
  ) {
    const unshippedOrders = vi.fn(async () => orders);
    const host = new Hono<FulfillmentApiEnv>();
    host.use("*", async (c, next) => {
      if (actor)
        c.set("actor", {
          sessionId: "ses_1",
          tenantId: "tnt_1",
          userId: "usr_1",
          accountId: "acc_operator",
          membershipId: "mbr_1",
          ...actor,
        });
      await next();
    });
    host.route("/", createUnshippedOrderRoutes({ unshippedOrders }));
    return { unshippedOrders, get: () => host.request("/acc_seller/unshipped-orders") };
  }

  it.each([
    ["signed out", null, 401],
    ["an account's owner", { roleKey: "owner", permissions: ["accounts.manage"] }, 403],
    ["an admin without the permission", { roleKey: "platform-admin", permissions: ["accounts.view"] }, 403],
    [
      "an admin's agent",
      {
        roleKey: "platform-admin",
        permissions: ["accounts.manage"],
        agentGrant: {
          grantId: "agr_1",
          platformProfileUrl: "https://agent.example/profile",
          scopes: ["account:manage"] as const,
          rolePermissions: [],
        },
      },
      403,
    ],
  ])("refuses %s before counting", async (_, actor, status) => {
    const { get, unshippedOrders } = app(actor);
    expect((await get()).status).toBe(status);
    expect(unshippedOrders).not.toHaveBeenCalled();
  });

  it("answers an admin with the named account's counts", async () => {
    const { get, unshippedOrders } = app({ roleKey: "platform-admin", permissions: ["accounts.manage"] });
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(counted);
    expect(unshippedOrders).toHaveBeenCalledWith("acc_seller");
  });

  it("says when the orders cannot be counted", async () => {
    const response = await app({ roleKey: "platform-admin", permissions: ["accounts.manage"] }, null).get();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: "unshipped_orders_unavailable" } });
  });
});
