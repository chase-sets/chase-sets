import { describe, expect, it, vi } from "vitest";
import type { CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { MoneyAmount } from "@chase-sets/primitives/money";
import type { ResolveEconomicsRequest } from "../domain/contracts";
import { ECONOMICS_LAUNCH_POLICY_VALUE, toResolvedEconomicsPolicy } from "../domain/policy";
import { TermsNotRecordedError } from "../domain/recorded-terms";
import { createNativeMarketplaceEconomicsProvider } from "../integrations/native-commercial-terms/provider";
import { createRecordedTermsEconomicsProvider } from "./services";

const request: ResolveEconomicsRequest = {
  accountId: "acc_synthetic_owner",
  scope: { kind: "native-marketplace" },
  catalogItemId: "synthetic-catalog-item",
  inventoryItemId: "synthetic-inventory-item",
  marketUnitPrice: { amount: "100.00" as MoneyAmount, currency: "usd" },
  quantity: 1,
  effectiveAt: "2026-09-07T06:00:00Z",
};
const resolvePolicy = async () =>
  toResolvedEconomicsPolicy({
    policyKey: "pricing.economics",
    value: ECONOMICS_LAUNCH_POLICY_VALUE,
    source: "fallback",
    documentId: null,
    effectiveFrom: null,
    effectiveUntil: null,
    resolvedAt: request.effectiveAt,
  });
const terms = {
  accountId: request.accountId,
  accountType: "business" as const,
  basisAmount: request.marketUnitPrice.amount,
  marketplaceSalesFeeUnitAmount: "5.00",
  sellerNetUnitAmount: "95.00",
  marketplaceSalesFeePercentageBps: 500,
  marketplaceSalesFeeFixedAmount: "0.00",
  marketplaceSalesFeeCapAmount: "25.00",
  shippingAllowancePercentageBps: 1_000,
  scheduleId: "synthetic-schedule",
  agreementId: null,
  resolvedAt: request.effectiveAt,
};
type Recorded = CommercialTermsResolver["resolveRecordedListingTerms"];
const provider = (resolveRecordedListingTerms: Recorded) =>
  createRecordedTermsEconomicsProvider({ commercialTermsResolver: { resolveRecordedListingTerms }, resolvePolicy });

describe("marketplace Economics from recorded terms only", () => {
  it("resolves what the other marketplace provider resolves from the same terms", async () => {
    const resolveRecordedListingTerms = vi.fn<Recorded>(async () => ({ kind: "terms", terms }));
    const usual = createNativeMarketplaceEconomicsProvider({
      commercialTermsResolver: { resolveListingTerms: async () => terms },
      resolvePolicy,
    });
    const resolved = await provider(resolveRecordedListingTerms).resolve(request);
    expect(resolved.kind).toBe("resolved");
    expect(resolved).toEqual(await usual.resolve(request));
    expect(resolveRecordedListingTerms.mock.calls).toEqual([
      [{ accountId: request.accountId, amount: "100.00", effectiveAt: request.effectiveAt }],
    ]);
  });

  it.each(["account-terms", "fee-document"] as const)(
    "waits for %s instead of answering without it",
    async (reason) => {
      const waiting = provider(async () => ({ kind: "wait", reason })).resolve(request);
      await expect(waiting).rejects.toBeInstanceOf(TermsNotRecordedError);
      await expect(waiting).rejects.toMatchObject({ reason });
    },
  );

  it("is unavailable for an account that has no terms, which no wait would change", async () => {
    await expect(provider(async () => ({ kind: "none" })).resolve(request)).resolves.toMatchObject({
      kind: "unavailable",
      reason: "terms-unavailable",
    });
  });

  it("passes a failed read on instead of pricing without the terms", async () => {
    const outage = new Error("connection lost");
    const failing = provider(async () => {
      throw outage;
    });
    await expect(failing.resolve(request)).rejects.toBe(outage);
  });
});
