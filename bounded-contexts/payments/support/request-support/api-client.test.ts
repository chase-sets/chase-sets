import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeFreshWriteReceipt,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { createPaymentsApiClient } from "../../client";
import {
  createPaymentsRequestApiHeaders,
  createPaymentsRequestApiClient,
  hasPaymentsFreshReadAfterWriteSource,
} from "../../features/payments/api/request-client";

describe("payments request API client support", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("sends each of Checkout's requests with the caller's session, to Payments", async () => {
    vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ state: "recorded", paymentId: "pay_1" }));
    const client = createPaymentsRequestApiClient(
      new Request("https://app.test/checkout/chk_1", { headers: { cookie: "chase_sets_session=tok_1" } }),
      { fetch },
    );

    await expect(client.getCheckoutPaymentStart("chk_1")).resolves.toEqual({ state: "recorded", paymentId: "pay_1" });
    // These three decode what comes back, which payments-client-decoding.test.ts covers.
    await client.getCheckoutStatus({ orderIds: ["ord_1", "ord_2"], paymentMethodCategory: "card" }).catch(() => null);
    await client.previewCheckoutStatus({ amount: "24.99", requestedBalanceCreditAmount: "5.00" }).catch(() => null);
    await client.createAccountPayment({ orderIds: ["ord_1"], sourceContext: "checkout" }).catch(() => null);

    const api = "https://api.internal.test/api/marketplace/account";
    expect(fetch.mock.calls.map(([url, init]) => [init?.method, String(url), init?.body])).toEqual([
      ["GET", `${api}/checkout/payment-start/chk_1`, undefined],
      ["GET", `${api}/checkout/status?orderIds=ord_1%2Cord_2&currencyCode=usd&paymentMethodCategory=card`, undefined],
      [
        "GET",
        `${api}/checkout/preview-status?amount=24.99&currencyCode=usd&requestedBalanceCreditAmount=5.00`,
        undefined,
      ],
      ["POST", `${api}/payments`, JSON.stringify({ orderIds: ["ord_1"], sourceContext: "checkout" })],
    ]);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("cookie")).toBe("chase_sets_session=tok_1");
      expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("payments");
      expect(init?.credentials).toBe("include");
    }
  });

  it("sends the receipt of the write it follows on the request itself", async () => {
    vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ state: "not-started" }));
    const client = createPaymentsRequestApiClient(new Request("https://app.test/checkout/chk_1"), {
      fetch,
      afterWriteSource: {
        commandReceipt: {
          mode: "eventual",
          commitPosition: "42",
          commitEventIds: ["evt_order_created"],
          commitPositions: [
            { sourceContextName: "ordering", maxGlobalPosition: "42", eventIds: ["evt_order_created"] },
          ],
        },
      },
    });

    await client.getCheckoutPaymentStart("chk_1");

    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("payments");
    expect(decodeFreshWriteReceipt(headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER))).toMatchObject({
      commitPosition: "42",
      sources: [{ sourceContextName: "ordering", maxGlobalPosition: "42", eventIds: ["evt_order_created"] }],
    });
  });

  it.each([
    ["a record", { "X-Probe": "yes" }],
    ["a Headers instance", new Headers({ "X-Probe": "yes" })],
    ["a list of pairs", [["X-Probe", "yes"]] as [string, string][]],
  ] satisfies [string, HeadersInit][])("payments client sends headers given as %s", async (_form, headers) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ state: "not-started" }));
    const client = createPaymentsApiClient({ baseUrl: "https://api.internal.test/api/marketplace", fetch, headers });

    await client.getCheckoutPaymentStart("chk_1");

    const sent = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(sent.get("x-probe")).toBe("yes");
    expect(sent.has("0")).toBe(false);
  });

  it("encodes after-write source metadata as Payments fresh-read headers", () => {
    const observedAtMs = Date.parse("2026-06-24T07:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(observedAtMs);
    const afterWriteSource = {
      commandReceipt: {
        mode: "eventual",
        commitPosition: "42",
        commitEventIds: ["evt_order_created"],
        commitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
    };

    const headers = new Headers(createPaymentsRequestApiHeaders({ afterWriteSource }));

    expect(hasPaymentsFreshReadAfterWriteSource(afterWriteSource)).toBe(true);
    expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("payments");
    expect(decodeFreshWriteReceipt(headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER), observedAtMs)).toEqual({
      observedAtMs,
      commitPosition: "42",
      sources: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
  });

  it("preserves explicit freshness headers over after-write source defaults", () => {
    const observedAtMs = Date.parse("2026-06-24T07:00:00.000Z");
    const explicitReceipt = encodeFreshWriteReceipt({
      observedAtMs,
      sources: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "9",
          eventIds: ["evt_checkout"],
        },
      ],
    });
    const afterWriteSource = {
      commandReceipt: {
        mode: "eventual",
        commitPosition: "42",
        commitEventIds: ["evt_order_created"],
        commitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
    };

    const headers = new Headers(
      createPaymentsRequestApiHeaders({
        headers: {
          [CHASE_SETS_READ_AFTER_WRITE_HEADER]: explicitReceipt,
          [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "checkout",
        },
        afterWriteSource,
        nowMs: observedAtMs,
      }),
    );

    expect(headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER)).toBe(explicitReceipt);
    expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("checkout");
  });

  it("does not claim freshness for sources without mutation metadata", () => {
    expect(hasPaymentsFreshReadAfterWriteSource({ orderIds: ["ord_1"] })).toBe(false);
    expect(createPaymentsRequestApiHeaders({ afterWriteSource: { orderIds: ["ord_1"] } })).toBeUndefined();
  });
});
