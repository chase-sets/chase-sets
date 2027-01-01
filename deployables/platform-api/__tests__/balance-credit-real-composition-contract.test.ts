import { afterAll, afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { createIdentityTermsAcceptanceResolver } from "@chase-sets/identity/server";
import { module as paymentsModule } from "@chase-sets/payments";
import type { BalanceCreditResolver } from "@chase-sets/payments/server";
import * as platformRuntime from "@chase-sets/platform-runtime/api";
import type { createSettlementCheckoutBalanceCreditResolver } from "@chase-sets/settlement/server";
import { createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

function createTestPools() {
  return createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: "postgresql://localhost/synthetic_never_connected",
    contextDatabaseUrls: {
      identity: "postgresql://localhost/synthetic_identity_never_connected",
      settlement: "postgresql://localhost/synthetic_settlement_never_connected",
    },
    port: 6182,
  });
}

const buyerAccountId = "acc_synthetic_wallet_buyer";
const credit = {
  buyerAccountId,
  buyerUserId: "usr_synthetic_wallet",
  currencyCode: "usd",
  requestedAmount: "20.00",
  orderTotalAmount: "50.00",
} as const;
const context: EventStoreContext = {
  tenantId: "tnt_synthetic_wallet",
  audit: { performedByUserId: "usr_synthetic_wallet", forAccountId: buyerAccountId },
};
const streamId = `settlement.wallet-${buyerAccountId}`;
const openedAt = "2026-01-01T00:00:00.000Z";
const hostPorts = { capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" } } as const;

describe("Settlement balance credit production API binding", () => {
  const pools = createTestPools();

  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(() => closePlatformApiPools(pools));

  it("gives Payments the terms-guarded resolver and its authoritative Settlement wallet writer", async () => {
    const settlementQuery = vi.spyOn(pools.settlement, "query").mockImplementation(async (sql) => {
      if (sql.includes("FROM settlement_wallet_pages")) return { rows: [{ available_balance_amount: "30.00" }] };
      if (sql.includes("FROM event_store_events")) {
        return {
          rows: [
            {
              event_id: "evt_synthetic_wallet_opened",
              stream_id: streamId,
              stream_version: 1,
              global_position: "1",
              event_type: "settlement.wallet.opened",
              payload: { accountId: buyerAccountId, currencyCode: "usd", openedAt },
              occurred_at: openedAt,
              recorded_at: openedAt,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const settlementConnect = vi.spyOn(pools.settlement, "connect").mockRejectedValue(new Error("unexpected DB write"));
    const identityQuery = vi.spyOn(pools.identity, "query").mockResolvedValue({ rows: [] });
    const createPayments = vi.spyOn(paymentsModule, "createServices");
    const host = createPlatformApiHost({ pools, hostPorts });
    expect(host.services.payments).toBeDefined();
    expect(createPayments).toHaveBeenCalledTimes(1);
    const resolver = createPayments.mock.calls[0]?.[1]?.balanceCreditResolver;
    if (!resolver) throw new Error("Payments did not receive Settlement balance credit");

    expectTypeOf(resolver).toEqualTypeOf<BalanceCreditResolver>();
    expectTypeOf<
      ReturnType<typeof createSettlementCheckoutBalanceCreditResolver>
    >().toMatchTypeOf<BalanceCreditResolver>();
    expectTypeOf<ReturnType<typeof createIdentityTermsAcceptanceResolver>>().toMatchTypeOf<
      NonNullable<Parameters<typeof createSettlementCheckoutBalanceCreditResolver>[1]>
    >();
    await expect(resolver.resolveBalanceCredit(credit)).resolves.toEqual({
      requestedAmount: "20.00",
      appliedAmount: "0.00",
      remainingExternalAmount: "50.00",
      blockedReason: "wallet-terms-not-accepted",
    });
    expect(settlementQuery).toHaveBeenCalledWith(expect.stringContaining("FROM settlement_wallet_pages"), [
      buyerAccountId,
    ]);
    expect(identityQuery).toHaveBeenCalledWith(expect.stringContaining("FROM identity_consents"), [
      "terms-of-service",
      credit.buyerUserId,
      buyerAccountId,
    ]);

    // Independently probe hold authority: the projection has credit, but the wallet stream has none.
    await expect(resolver.placeSpendHold?.({ ...credit, paymentId: "pay_synthetic_wallet" }, context)).resolves.toEqual(
      {
        heldAmount: "0.00",
      },
    );
    expect(settlementQuery).toHaveBeenCalledWith(
      expect.stringContaining("FROM event_store_events"),
      expect.arrayContaining([streamId]),
    );
    expect(settlementConnect).not.toHaveBeenCalled();
  });

  it("omits the binding without a Settlement pool", () => {
    const createPayments = vi.spyOn(paymentsModule, "createServices");
    const createApiHost = platformRuntime.createApiHost;
    vi.spyOn(platformRuntime, "createApiHost").mockImplementationOnce((registry, name, options) => {
      expect(options.pools.settlement).toBeUndefined();
      expect(options.hostPorts).not.toHaveProperty("balanceCreditResolver");
      // Restore the fixture pool only for the public runtime's mounted contexts, after host port selection.
      return createApiHost(registry, name, { ...options, pools });
    });
    const host = createPlatformApiHost({ pools: { ...pools, settlement: undefined }, hostPorts });
    expect(host.services.payments).toBeDefined();
    expect(createPayments).toHaveBeenCalledTimes(1);
    expect(createPayments.mock.calls[0]?.[1]?.balanceCreditResolver).toBeUndefined();
  });
});
