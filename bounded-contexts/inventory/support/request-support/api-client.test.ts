import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getResponseMetadata, CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { createInventoryRequestApiClient } from "./api-client";

const API = "https://api.internal.test/api/inventory";
const ATTEMPT = "3f0c9a6e-5d1b-4c7a-9f2e-1a2b3c4d5e6f";
const reservation = { holdId: "hld_1", checkoutSessionId: "chk_1", lineKey: "cli_1" };

function answering(response: () => Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function client() {
  const request = new Request("https://app.test/checkout/chk_1", { headers: { cookie: "chase_sets_session=tok_1" } });
  return createInventoryRequestApiClient(request, { mutationAttemptId: ATTEMPT });
}

function sent(fetch: ReturnType<typeof answering>) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  const headers = new Headers(init?.headers);
  expect(headers.get("cookie")).toBe("chase_sets_session=tok_1");
  expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("inventory");
  return {
    url: String(url),
    method: init?.method,
    body: init?.body ? JSON.parse(String(init.body)) : null,
    attempt: headers.get("Inventory-Mutation-Attempt"),
  };
}

beforeEach(() => {
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the stock client Checkout calls", () => {
  it("reserves stock under the caller's attempt and keeps the write's receipt", async () => {
    const body = { checkoutSessionId: "chk_1", lineKey: "cli_1", quantity: 1 };
    const fetch = answering(() =>
      Response.json(reservation, {
        headers: { "Chase-Sets-Consistency": "eventual", "Chase-Sets-Commit-Position": "42" },
      }),
    );

    const result = await client().createCheckoutReservation(body);

    expect(result).toEqual(reservation);
    expect(getResponseMetadata(result as object)).toMatchObject({ consistency: { commitPosition: "42" } });
    expect(sent(fetch)).toEqual({ url: `${API}/checkout-reservations`, method: "POST", body, attempt: ATTEMPT });
  });

  it("releases a reservation under the caller's attempt", async () => {
    const body = { checkoutSessionId: "chk_1", lineKey: "cli_1" };
    const fetch = answering(() => Response.json({ ...reservation, status: "released" }));

    await expect(client().releaseCheckoutReservation("hld_1", body)).resolves.toMatchObject({ status: "released" });

    expect(sent(fetch)).toEqual({
      url: `${API}/checkout-reservations/hld_1/release`,
      method: "POST",
      body,
      attempt: ATTEMPT,
    });
  });

  it("reads what an attempt did without starting another, and nothing when there is none", async () => {
    const receipt = { version: 1, family: "hold-create", targetId: "inv_1", result: reservation };
    const fetch = answering(() => Response.json(receipt));
    await expect(client().getMutationAttempt(ATTEMPT)).resolves.toEqual(receipt);
    expect(sent(fetch)).toEqual({
      url: `${API}/mutation-attempts/${ATTEMPT}`,
      method: "GET",
      body: null,
      attempt: null,
    });

    answering(() => Response.json({ error: { code: "not_found" } }, { status: 404 }));
    await expect(client().getMutationAttempt(ATTEMPT)).resolves.toBeNull();
  });

  it("hands the caller Inventory's status and code when it refuses, and no body it cannot read", async () => {
    const refusal = { error: { code: "insufficient_stock", message: "Not enough stock." } };
    answering(() => Response.json(refusal, { status: 409 }));
    await expect(client().createCheckoutReservation({})).rejects.toMatchObject({
      status: 409,
      body: refusal,
      message: "Not enough stock.",
    });

    answering(() => new Response("Bad gateway", { status: 502 }));
    await expect(client().createCheckoutReservation({})).rejects.toMatchObject({ status: 502, body: null });
  });
});
