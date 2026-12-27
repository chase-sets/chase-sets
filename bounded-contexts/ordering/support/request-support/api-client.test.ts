import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER, getMutationResultCommandReceipt } from "@chase-sets/http/responses";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import type { CreateCheckoutOrdersRequest } from "../../features/orders/api/contracts";
import { createOrderingRequestApiClient } from "./api-client";

const API = "https://api.internal.test/api/marketplace";
const checkout: CreateCheckoutOrdersRequest = {
  checkoutSessionId: "chk_1",
  sourceType: "buy-now",
  shippingOption: "standard",
  shippingAddress: { name: "Pat", line1: "1 Main St", city: "Reno", state: "NV", postalCode: "89501", country: "US" },
  lines: [
    {
      listingId: "lst_1",
      cartLineId: null,
      catalogItemId: "cat_1",
      productId: "prd_1",
      itemTitle: "Charizard",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      quantity: 1,
    },
  ],
};

function request() {
  return new Request("https://app.test/checkout/chk_1", { headers: { cookie: "chase_sets_session=tok_1" } });
}

function answering(answer: () => Response) {
  return vi.fn<typeof globalThis.fetch>(async () => answer());
}

/** The one request the client made, which must carry the caller's session and name Ordering as its target. */
function sent(fetch: ReturnType<typeof answering>) {
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0]!;
  const headers = new Headers(init?.headers);
  expect(headers.get("cookie")).toBe("chase_sets_session=tok_1");
  expect(headers.get("content-type")).toBe(init?.body ? "application/json" : null);
  expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("ordering");
  expect(init?.credentials).toBe("include");
  return { url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null };
}

beforeEach(() => {
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("what Checkout asks of Ordering", () => {
  it("previews a cart's fulfillment through the fetch the caller hands over", async () => {
    const preview = { revision: "rev_1", readyLineKeys: ["lst_1"] };
    const fetch = answering(() => Response.json(preview));
    const other = answering(() => Response.json({}));
    vi.stubGlobal("fetch", other);

    await expect(
      createOrderingRequestApiClient(request(), { fetch }).previewCheckoutFulfillment(checkout),
    ).resolves.toEqual(preview);

    expect(sent(fetch)).toEqual({ url: `${API}/account/purchases/checkout/preview`, method: "POST", body: checkout });
    expect(other).not.toHaveBeenCalled();
  });

  it("creates the orders and keeps the write's receipt for the read that follows", async () => {
    const fetch = answering(() =>
      Response.json(
        { orderIds: ["ord_1"] },
        { headers: { "Chase-Sets-Consistency": "eventual", "Chase-Sets-Commit-Position": "42" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);

    const created = await createOrderingRequestApiClient(request()).createCheckoutOrders(checkout);

    expect(created).toEqual({ orderIds: ["ord_1"] });
    expect(getMutationResultCommandReceipt(created)).toMatchObject({ commitPosition: "42" });
    expect(sent(fetch)).toEqual({ url: `${API}/account/purchases/checkout`, method: "POST", body: checkout });
  });

  it("asks which orders a checkout already became", async () => {
    const fetch = answering(() => Response.json({ orderIds: ["ord_1"] }));

    await expect(
      createOrderingRequestApiClient(request(), { fetch }).findCheckoutOrders({
        checkoutSessionId: "chk_1",
        sourceType: "buy-now",
      }),
    ).resolves.toEqual({ orderIds: ["ord_1"] });

    expect(sent(fetch)).toEqual({
      url: `${API}/account/purchases/checkout/orders?checkoutSessionId=chk_1&sourceType=buy-now`,
      method: "GET",
      body: null,
    });
  });

  it("hands the caller Ordering's status, body and sentence when it refuses", async () => {
    const refused = (answer: () => Response) =>
      createOrderingRequestApiClient(request(), { fetch: answering(answer) }).createCheckoutOrders(checkout);
    const body = { error: { code: "conflict", message: "The listing changed." } };

    await expect(refused(() => Response.json(body, { status: 409 }))).rejects.toMatchObject({
      status: 409,
      body,
      message: "The listing changed.",
    });
    await expect(refused(() => new Response("Bad gateway", { status: 502 }))).rejects.toMatchObject({
      status: 502,
      body: null,
      message: "API error 502",
    });
  });
});
