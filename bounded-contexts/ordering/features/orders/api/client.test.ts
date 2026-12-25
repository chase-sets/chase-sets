import { getMutationResultCommandReceipt, getResponseMetadata } from "@chase-sets/http/responses";
import { describe, expect, it, vi } from "vitest";
import { createOrderingApiClient, OrderingApiError, type ObserveOrderCleanupAuthorityRequest } from "../../../client";

describe("Orders requests through the Ordering client", () => {
  it("keeps the last duplicate query value, encodes it, and attaches response metadata", async () => {
    const body = {
      items: [],
      total: 0,
      count: 0,
      limit: 25,
      offset: 5,
      summary: { total_quantity: 0, pending_count: 0 },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json(body, {
        headers: {
          "Chase-Sets-Consistency": "eventual",
          "Chase-Sets-Commit-Position": "42",
          "Chase-Sets-Commit-Event-Ids": "evt_fixture_a, evt_fixture_b",
        },
      }),
    );
    const client = createOrderingApiClient({ fetch, headers: { "X-Fixture-Header": "fixture" } });

    const result = await client.listPurchases("limit=10&offset=5&limit=25&status=paid%2Fheld%2B+ready");

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/marketplace/account/purchases?limit=25&offset=5&status=paid%2Fheld%2B+ready");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get("X-Fixture-Header")).toBe("fixture");
    expect(result).toEqual(body);
    const metadata = getResponseMetadata(result);
    expect(metadata).toEqual({
      consistency: {
        mode: "eventual",
        commitPosition: "42",
        commitEventIds: ["evt_fixture_a", "evt_fixture_b"],
        commitPositions: [],
      },
    });
    expect(getMutationResultCommandReceipt(result)).toBe(metadata?.consistency);
  });

  it("asks which purchase each accepted offer became", async () => {
    const body = { items: [{ offer_id: "off_1", order_id: "ord_1" }], count: 1 };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(body));
    const client = createOrderingApiClient({ fetch });

    expect(await client.listAcceptedOfferOrders(["off_1", "off_2"])).toEqual(body);

    expect(fetch.mock.calls[0]?.[0]).toBe("/api/marketplace/account/purchases/accepted-offers?offerIds=off_1%2Coff_2");
  });

  it("posts the cleanup observation body without double-encoding its path or changing the normal error", async () => {
    const body: ObserveOrderCleanupAuthorityRequest = { windowOpenedAt: "2026-01-01T00:00:00.000Z" };
    const error = { error: { code: "not_found", message: "Purchase not found." } };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(error, { status: 404 }));
    const headers = vi.fn(() => ({ "X-Fixture-Header": "fixture" }));
    const client = createOrderingApiClient({
      baseUrl: "https://ordering.test/api",
      fetch,
      headers,
      credentials: "omit",
    });

    const observation = client.observeCleanupAuthority("purchase%2F1%20%2B%3F", body);

    await expect(observation).rejects.toBeInstanceOf(OrderingApiError);
    await expect(observation).rejects.toMatchObject({ status: 404, body: error, message: "Purchase not found." });
    expect(headers).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://ordering.test/api/account/purchases/purchase%2F1%20%2B%3F/cleanup-authority");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify(body));
    expect(init?.credentials).toBe("omit");
    const sentHeaders = new Headers(init?.headers);
    expect(sentHeaders.get("X-Fixture-Header")).toBe("fixture");
    expect(sentHeaders.get("Content-Type")).toBe("application/json");
  });
});
