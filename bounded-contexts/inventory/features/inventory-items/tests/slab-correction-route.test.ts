import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InventoryApiEnv } from "../../../api";
import type { SlabCorrectionServices } from "../api/slab-correction";
import { inventorySlabCorrectionRoutes } from "../api/slab-correction-route";

const details = { companyOptionId: "cgc", gradeOptionId: "10", certificationNumber: "12345678" };
const path = "/inv_1/slab-correction";

function serve(permissions: readonly string[], present = true) {
  const services = {
    readSlabCorrection: vi.fn(async () => null),
    correctSlab: vi.fn(async () => ({ outcome: "refused" as const, reason: "ebay-managed" as const })),
    remakeSlabDraft: vi.fn(async () => ({ listingId: "lst_1", unfinished: false })),
  } satisfies SlabCorrectionServices;
  const app = new Hono<InventoryApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { accountId: "acc_1", permissions } as never);
    c.set("context", {} as never);
    await next();
  });
  app.route("/", inventorySlabCorrectionRoutes(present ? services : undefined));
  const post = (to: string, body: unknown = {}) => app.request(to, { method: "POST", body: JSON.stringify(body) });
  return { app, post, services };
}

describe("slab correction routes", () => {
  it("corrects the account's card with exactly the three details", async () => {
    const { app, post, services } = serve(["listings.manage"]);
    expect(await (await post(path, details)).json()).toEqual({ outcome: "refused", reason: "ebay-managed" });
    expect(services.correctSlab).toHaveBeenCalledWith({ accountId: "acc_1", itemId: "inv_1", ...details }, {});
    expect(await (await post(path + "/draft")).json()).toEqual({ listingId: "lst_1", unfinished: false });
    expect((await app.request(path)).status).toBe(404);
  });

  it.each([
    null,
    {},
    { ...details, gradeOptionId: 10 },
    { ...details, certificationNumber: "1".repeat(201) },
    { ...details, totalQuantity: 2 },
  ])("refuses a body it does not know: %j", async (body) => {
    const { post, services } = serve(["listings.manage"]);
    expect((await post(path, body)).status).toBe(400);
    expect(services.correctSlab).not.toHaveBeenCalled();
  });

  it("needs the permission to manage listings, and the other contexts", async () => {
    const { post, services } = serve(["inventory.manage"]);
    for (const to of [path, path + "/draft"]) expect((await post(to, details)).status).toBe(403);
    expect(services.correctSlab).not.toHaveBeenCalled();
    const absent = serve(["listings.manage"], false);
    for (const to of [path, path + "/draft"]) expect((await absent.post(to, details)).status).toBe(503);
    expect((await absent.app.request(path)).status).toBe(503);
  });
});
