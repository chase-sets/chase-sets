import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createSupportReferenceLookupCrossContext } from "@chase-sets/platform-operations/server";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const captured = vi.hoisted((): { port?: unknown } => ({}));
vi.mock("@chase-sets/platform-operations/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-operations/server")>();
  return {
    ...actual,
    createSupportReferenceLookupCrossContext: vi.fn(actual.createSupportReferenceLookupCrossContext),
  };
});
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      captured.port = args[2].hostPorts?.supportReferenceLookupCrossContext;
      return actual.createApiHost(...args);
    },
  };
});

function setup(runtimeProfile: "public" | "landing") {
  const factory = vi.mocked(createSupportReferenceLookupCrossContext).mockClear();
  const unexpectedDbCall = async (): Promise<never> => {
    throw new Error("Unexpected pool call");
  };
  const pools: Record<string, PgTransactionalPool> = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((context) => [
      context,
      { query: unexpectedDbCall, connect: unexpectedDbCall },
    ]),
  );
  const runtime = createPlatformApiHost({
    pools,
    runtimeProfile,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const app = buildPlatformApiApp(runtime, {
    runtimeProfile,
    resolveActor: async () => ({
      sessionId: "sess_synthetic",
      tenantId: "tenant_synthetic",
      userId: "user_synthetic",
      accountId: "acc_synthetic",
      membershipId: "member_synthetic",
      roleKey: "platform-user",
      permissions: ["support.platform.manage"],
    }),
  });
  expect(factory).toHaveBeenCalledTimes(1);
  const result = factory.mock.results[0];
  if (result?.type !== "return" || !result.value) throw new Error("Expected the Platform Operations lookup port");
  expect(captured.port).toBe(result.value);
  return {
    sources: result.value.sources,
    query: (context: string) => vi.spyOn(pools[context]!, "query"),
    request: (input: string) => app.request(`/api/platform/support-reference-lookup/${encodeURIComponent(input)}`),
  };
}

describe("Support Reference Lookup API composition", () => {
  it("returns no cross-context port when no lookup pool is supplied", () => {
    const lookup = vi.fn(async () => null);
    const lookups = { lookupByReference: lookup, lookupById: lookup };
    expect(
      createSupportReferenceLookupCrossContext({
        ordering: { db: undefined, ...lookups },
        fulfillment: { db: undefined, ...lookups },
        settlement: { db: undefined, payouts: lookups, walletAdjustments: lookups },
        checkout: { db: undefined, lookupByReference: lookup },
      }),
    ).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("mounts all four sources in order and adapts reference and raw-ID lookups on their owner pools", async () => {
    const { sources, query, request } = setup("public");
    expect(sources.map(({ contextName }) => contextName)).toEqual([
      "ordering",
      "fulfillment",
      "settlement",
      "checkout",
    ]);
    expect(sources.find(({ contextName }) => contextName === "checkout")).not.toHaveProperty("lookupById");

    for (const [context, entityType, summaryLabel, prefix, idKey, table] of [
      ["ordering", "order", "Order", "ORD", "order_id", "ordering_order_pages"],
      ["fulfillment", "shipment", "Shipment", "SHP", "shipment_id", "fulfillment_shipment_pages"],
      ["settlement", "payout", "Payout", "PYO", "payout_id", "settlement_payout_pages"],
      [
        "settlement",
        "wallet-adjustment",
        "Wallet adjustment",
        "WAD",
        "adjustment_id",
        "settlement_wallet_adjustment_pages",
      ],
    ] as const) {
      const read = query(context).mockClear();
      const id = `${prefix.toLowerCase()}_01JZ6DKP7S7Z4AZ5N5E6K7M8N9`;
      const reference = `${prefix}-E6K7M8N9`;
      for (const [input, filter, param, display] of [
        [`  ${prefix.toLowerCase()}e6k7m8n9  `, "display_reference", reference, reference],
        [id.toLowerCase(), idKey, id, ""],
      ] as const) {
        read.mockResolvedValueOnce({ rows: [{ [idKey]: id, display_reference: display, status: "synthetic-status" }] });
        const response = await request(input);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          result: {
            contextName: context,
            entityType,
            displayReference: display || null,
            status: "synthetic-status",
            summary: `${summaryLabel} ${display || id}`,
            adminHref: null,
          },
        });
        expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`FROM ${table}\n WHERE ${filter} = $1`), [
          param,
        ]);
        read.mockClear();
      }
    }

    const checkout = query("checkout");
    checkout.mockResolvedValueOnce({ rows: [{ split_group_handoff: { supportReference: "CSG-SYNTHETIC" } }] });
    const buyResponse = await request("csgsynthetic");
    expect(buyResponse.status).toBe(200);
    expect(await buyResponse.json()).toEqual({
      result: {
        contextName: "checkout",
        entityType: "buy-checkout-session",
        displayReference: "CSG-SYNTHETIC",
        status: "pending",
        summary: "Checkout session CSG-SYNTHETIC",
        adminHref: null,
      },
    });
    checkout
      .mockClear()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ confirmation_id: "slc_synthetic", handoff_summary: { publishedListingCount: 1 } }],
      });
    const sellResponse = await request("cs-sl-synthetic");
    expect(sellResponse.status).toBe(200);
    expect(await sellResponse.json()).toEqual({
      result: {
        contextName: "checkout",
        entityType: "sell-list-confirmation",
        displayReference: "CS-SL-SYNTHETIC",
        status: "committed",
        summary: "Sell list confirmation CS-SL-SYNTHETIC",
        adminHref: null,
      },
    });
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(checkout).toHaveBeenNthCalledWith(1, expect.stringContaining("FROM checkout_session_pages"), [
      "CS-SL-SYNTHETIC",
    ]);
    expect(checkout).toHaveBeenNthCalledWith(2, expect.stringContaining("FROM checkout_sell_list_confirmation_pages"), [
      ["slc_synthetic"],
    ]);
  });

  it("retains the landing sources, excludes Checkout, and keeps misses and failures distinct", async () => {
    const { sources, query, request } = setup("landing");
    expect(sources.map(({ contextName }) => contextName)).toEqual(["ordering", "fulfillment", "settlement"]);
    const read = query("settlement").mockResolvedValueOnce({ rows: [] });
    for (const input of ["CSG-SYNTHETIC", "WAD-MISSING"]) {
      const response = await request(input);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "support_reference_not_found" } });
    }
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("FROM settlement_wallet_adjustment_pages"), [
      "WAD-MISSING",
    ]);

    const settlement = sources.find(({ contextName }) => contextName === "settlement");
    if (!settlement?.lookupById) throw new Error("Expected settlement reference and ID lookups");
    const failure = new Error("Synthetic settlement lookup failure");
    read.mockClear().mockRejectedValueOnce(failure).mockResolvedValueOnce({ rows: [] });
    await expect(settlement.lookupByReference("wad-Missing")).rejects.toBe(failure);
    await expect(settlement.lookupById("Wad_ExactCase")).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenNthCalledWith(1, expect.stringContaining("FROM settlement_wallet_adjustment_pages"), [
      "WAD-MISSING",
    ]);
    expect(read).toHaveBeenNthCalledWith(2, expect.stringContaining("WHERE adjustment_id = $1"), ["Wad_ExactCase"]);
  });
});
