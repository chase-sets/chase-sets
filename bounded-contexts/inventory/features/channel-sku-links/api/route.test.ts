import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InventoryApiEnv } from "../../../api";
import { inventoryChannelSkuLinkRoutes } from "./route";
import type { InventoryChannelSkuLinkServices } from "./runtime";

function app(services: Partial<InventoryChannelSkuLinkServices>) {
  const root = new Hono<InventoryApiEnv>();
  root.use("*", async (c, next) => {
    c.set("actor", { accountId: "account-synthetic", permissions: ["inventory.view", "inventory.manage"] });
    c.set("context", {
      tenantId: "tnt-synthetic",
      audit: { performedByUserId: "usr-synthetic" },
    } as unknown as InventoryApiEnv["Variables"]["context"]);
    await next();
  });
  root.route("/channel-skus", inventoryChannelSkuLinkRoutes(services as InventoryChannelSkuLinkServices));
  return root;
}

function post(body: unknown) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

describe("channel SKU review HTTP route", () => {
  it("returns the committed revision so the screen can act again without trusting a stale read", async () => {
    const answer = vi.fn(async () => ({ kind: "answered" as const, state: "matched" as const, revision: 4 }));
    const setIgnored = vi.fn(async () => ({ kind: "saved" as const, ignored: true, revision: 7 }));
    const routes = app({ answer, setIgnored } as never);

    const answered = await routes.request(
      "/channel-skus/tcgplayer/7001002/answer",
      post({ optionId: "opt_holo", revision: 3 }),
    );
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ kind: "answered", state: "matched", revision: 4 });
    expect(answer).toHaveBeenCalledWith({
      accountId: "account-synthetic",
      skuId: "7001002",
      revision: 3,
      optionId: "opt_holo",
    });

    const ignored = await routes.request(
      "/channel-skus/tcgplayer/7001003/ignore",
      post({ ignored: true, revision: 6 }),
    );
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ kind: "saved", ignored: true, revision: 7 });
  });

  it("starts a listing over at the revision sent, and refuses a stale or malformed request", async () => {
    const startOver = vi.fn(async ({ revision }: { revision: number }) =>
      revision === 3
        ? { kind: "answered" as const, state: "matched" as const, revision: 4 }
        : { kind: "refused" as const, reason: "changed" as const },
    );
    const routes = app({ startOver } as never);
    const path = "/channel-skus/tcgplayer/7001002/start-over";
    const started = await routes.request(path, post({ revision: 3 }));
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ kind: "answered", state: "matched", revision: 4 });
    expect(startOver).toHaveBeenCalledWith({ accountId: "account-synthetic", skuId: "7001002", revision: 3 });
    const stale = await routes.request(path, post({ revision: 2 }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: { code: "channel_sku_refused" }, reason: "changed" });
    for (const wrong of [null, {}, { revision: "3" }])
      expect((await routes.request(path, post(wrong))).status).toBe(400);
    expect(startOver).toHaveBeenCalledTimes(2);
  });

  it("says what became of each listing in one answer for many, and refuses a malformed one", async () => {
    const told = {
      kind: "confirmed" as const,
      confirmed: 1,
      changed: 0,
      needsLook: 1,
      skus: [
        { skuId: "7001001", outcome: "confirmed" as const },
        { skuId: "7001002", outcome: "another-printing" as const },
      ],
    };
    const confirmPrintings = vi.fn(async ({ skus }: { skus: readonly unknown[] }) =>
      skus.length > 0 ? told : { kind: "refused" as const, reason: "invalid" as const },
    );
    const routes = app({ confirmPrintings } as never);
    const path = "/channel-skus/tcgplayer/confirm-printings";
    const skus = [
      { skuId: "7001001", revision: 3 },
      { skuId: "7001002", revision: 4 },
    ];
    const answered = await routes.request(path, post({ skus }));
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual(told);
    expect(confirmPrintings).toHaveBeenCalledWith({ accountId: "account-synthetic", skus });

    for (const wrong of [null, {}, { skus: "7001001" }, { skus: [null] }, { skus: [{ skuId: 7001001, revision: 3 }] }])
      expect((await routes.request(path, post(wrong))).status).toBe(400);
    expect(confirmPrintings).toHaveBeenCalledTimes(1);
    const none = await routes.request(path, post({ skus: [] }));
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: { code: "channel_sku_refused" }, reason: "invalid" });
  });

  it("says why a single answer cannot put a second printing on a card", async () => {
    const answer = vi.fn(async () => ({ kind: "refused" as const, reason: "another-printing" as const }));
    const response = await app({ answer } as never).request(
      "/channel-skus/tcgplayer/7001002/answer",
      post({ optionId: "printing:unlimited", revision: 1 }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "channel_sku_another_printing" },
      reason: "another-printing",
    });
  });

  it("refuses stale or malformed commands without exposing internal states", async () => {
    const answer = vi.fn(async () => ({ kind: "refused" as const, reason: "changed" as const }));
    const routes = app({ answer } as never);

    const stale = await routes.request("/channel-skus/tcgplayer/7001002/answer", post({ optionId: "o", revision: 1 }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "channel_sku_refused" }, reason: "changed" });

    const malformed = await routes.request("/channel-skus/tcgplayer/7001002/answer", post({ optionId: 1 }));
    expect(malformed.status).toBe(400);
    expect(answer).toHaveBeenCalledTimes(1);

    const badGroup = await routes.request("/channel-skus/items?group=matching");
    expect(badGroup.status).toBe(400);
  });

  it("records the seller's account-level form answer with who gave it, and refuses a stale or unknown one", async () => {
    const setFormAssertion = vi.fn(async (input: { assertion: string | null }) =>
      input.assertion === "all-raw"
        ? { kind: "saved" as const, revision: 2, moved: 40 }
        : { kind: "refused" as const, reason: "changed" as const },
    );
    const routes = app({ setFormAssertion } as never);
    const saved = await routes.request("/channel-skus/tcgplayer/form", post({ assertion: "all-raw", revision: 0 }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ kind: "saved", revision: 2, moved: 40 });
    expect(setFormAssertion).toHaveBeenCalledWith({
      accountId: "account-synthetic",
      actorId: "usr-synthetic",
      assertion: "all-raw",
      revision: 0,
      look: null,
    });
    // Revoking is the same command with no assertion.
    const revoked = await routes.request("/channel-skus/tcgplayer/form", post({ assertion: null, revision: 2 }));
    expect(revoked.status).toBe(409);
    expect((await routes.request("/channel-skus/tcgplayer/form", post({ assertion: 3, revision: 2 }))).status).toBe(
      400,
    );
  });

  it("reads the summary and pages a group for the signed-in account only", async () => {
    const readReview = vi.fn(async () => ({ status: "all-set" }));
    const readReviewItems = vi.fn(async () => ({ items: [], nextCursor: null }));
    const routes = app({ readReview, readReviewItems } as never);

    expect(await (await routes.request("/channel-skus")).json()).toEqual({ review: { status: "all-set" } });
    expect(readReview).toHaveBeenCalledWith({ accountId: "account-synthetic" });
    await routes.request("/channel-skus/items?group=excluded&cursor=7001003&limit=5");
    expect(readReviewItems).toHaveBeenCalledWith({
      accountId: "account-synthetic",
      group: "excluded",
      cursor: "7001003",
      limit: 5,
      actorId: "usr-synthetic",
    });
    // The awaiting list carries the reviewer, whose own look it records; an address naming a look,
    // well formed or not, names nothing.
    for (const look of ["4f1c2b9e-0a3d-4c5e-8f7a-1b2c3d4e5f60", "not-a-look"]) {
      const read = await routes.request(`/channel-skus/items?group=awaiting-form&cursor=7002002&look=${look}`);
      expect(read.status).toBe(200);
      expect(readReviewItems).toHaveBeenLastCalledWith({
        accountId: "account-synthetic",
        group: "awaiting-form",
        cursor: "7002002",
        actorId: "usr-synthetic",
      });
    }
  });
});
