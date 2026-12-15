import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildInventoryApi, type InventoryApiEnv } from "../../../api";
import { createInventoryServices } from "../../../support/runtime-support/services";

describe("channel SKU form answer through the mounted Inventory router", () => {
  function router(permissions: readonly string[]) {
    const query = vi.fn(async () => {
      throw new Error("The form route must reach persistence only through the channel SKU service.");
    });
    const pool: PgTransactionalPool = { query, connect: async () => ({ query, release: vi.fn() }) };
    const services = createInventoryServices(pool);
    const setFormAssertion = vi.spyOn(services.channelSkuLinks, "setFormAssertion");
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_synthetic", permissions });
      c.set("context", {
        tenantId: "tnt_synthetic",
        audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
      } as unknown as EventStoreContext);
      await next();
    });
    app.route("/api/inventory", buildInventoryApi(services));
    return { app, setFormAssertion };
  }

  function post(app: Hono<InventoryApiEnv>, body: unknown) {
    return app.request("/api/inventory/channel-skus/tcgplayer/form", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("requires inventory.manage before the seller's answer reaches the service", async () => {
    const { app, setFormAssertion } = router(["inventory.view"]);
    const response = await post(app, { assertion: "all-raw", revision: 1 });
    expect(response.status).toBe(403);
    expect(setFormAssertion).not.toHaveBeenCalled();
  });

  it("saves the answer for the signed-in account and refuses a stale revision with 409", async () => {
    const { app, setFormAssertion } = router(["inventory.view", "inventory.manage"]);
    setFormAssertion.mockResolvedValueOnce({ kind: "saved", revision: 2, moved: 3 });
    const saved = await post(app, { assertion: "all-raw", revision: 1 });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ kind: "saved", revision: 2, moved: 3 });
    expect(setFormAssertion).toHaveBeenCalledWith({
      accountId: "acc_synthetic",
      actorId: "usr_synthetic",
      assertion: "all-raw",
      revision: 1,
      seenSince: null,
    });

    setFormAssertion.mockResolvedValueOnce({ kind: "refused", reason: "changed" });
    const stale = await post(app, { assertion: null, revision: 1 });
    expect(stale.status).toBe(409);
    expect(setFormAssertion).toHaveBeenLastCalledWith({
      accountId: "acc_synthetic",
      actorId: "usr_synthetic",
      assertion: null,
      revision: 1,
      seenSince: null,
    });

    // The rest are raw only for what the seller looked through; a newer held SKU is refused.
    setFormAssertion.mockResolvedValueOnce({ kind: "refused", reason: "unseen" });
    const unseen = await post(app, {
      assertion: "raw-except-marked",
      revision: 2,
      seenSince: "2026-12-15T12:00:00.000Z",
    });
    expect(unseen.status).toBe(409);
    expect(await unseen.json()).toMatchObject({ reason: "unseen" });
    expect(setFormAssertion).toHaveBeenLastCalledWith(
      expect.objectContaining({ assertion: "raw-except-marked", seenSince: "2026-12-15T12:00:00.000Z" }),
    );
    expect((await post(app, { assertion: "raw-except-marked", revision: 2, seenSince: 5 })).status).toBe(400);
  });
});
