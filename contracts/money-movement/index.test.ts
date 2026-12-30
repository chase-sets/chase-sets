import { describe, expect, it } from "vitest";
import { ProviderAccountOwnerError } from "./index";
import { createFakeMoneyMovementGateway } from "./test-support";
import type {
  CreatedPayoutAccountManagementSession,
  CreatedPayoutSetupLink,
  CreatedPayoutSetupSession,
  ProviderPayoutReadiness,
} from "./index";

describe("money movement contract", () => {
  it("represents a ready payout provider state", () => {
    const readiness = {
      providerReference: "acct_test",
      ownerAccountId: "acc_seller",
      onboardingStatus: "complete",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "ready",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: [],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    } satisfies ProviderPayoutReadiness;

    expect(readiness).toMatchObject({
      onboardingStatus: "complete",
      payoutDestinationStatus: "ready",
    });
  });

  it("represents embedded payout setup and account management sessions without provider component names", () => {
    const readiness = {
      providerReference: "acct_test",
      ownerAccountId: "acc_seller",
      onboardingStatus: "pending",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "express",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "stripe",
      blockingRequirements: ["external_account"],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    } satisfies ProviderPayoutReadiness;
    const setupSession = {
      providerReference: "acct_test",
      clientSecret: "sess_secret_setup",
      expiresAt: "2026-06-01T15:00:00.000Z",
      components: ["payout-setup"],
      readiness,
    } satisfies CreatedPayoutSetupSession;
    const managementSession = {
      providerReference: "acct_test",
      clientSecret: "sess_secret_manage",
      expiresAt: null,
      components: ["payout-account-management"],
    } satisfies CreatedPayoutAccountManagementSession;

    expect(setupSession.components).toEqual(["payout-setup"]);
    expect(setupSession.readiness.blockingRequirements).toEqual(["external_account"]);
    expect(setupSession.readiness.payoutAccountDashboard).toBe("express");
    expect(managementSession.components).toEqual(["payout-account-management"]);
  });

  it("represents hosted payout setup links without exposing provider secrets", () => {
    const readiness = {
      providerReference: "acct_test",
      ownerAccountId: "acc_seller",
      onboardingStatus: "pending",
      transferCapabilityStatus: "pending",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: ["provider-onboarding"],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    } satisfies ProviderPayoutReadiness;
    const setupLink = {
      providerReference: "acct_test",
      url: "https://connect.stripe.com/setup/c/acct_test/link_test",
      expiresAt: "2026-06-01T15:00:00.000Z",
      readiness,
    } satisfies CreatedPayoutSetupLink;

    expect(setupLink.url).toMatch(/^https:\/\//);
    expect("clientSecret" in setupLink).toBe(false);
    expect(setupLink.readiness.onboardingStatus).toBe("pending");
  });

  it("keeps a provider account to the account it was created for", async () => {
    const gateway = createFakeMoneyMovementGateway();
    const created = await gateway.ensurePayoutAccount({
      accountId: "acc_seller" as never,
      currencyCode: "usd",
      idempotencyKey: "create",
    });
    expect(created.ownerAccountId).toBe("acc_seller");
    const other = {
      accountId: "acc_other" as never,
      providerReference: created.providerReference,
      idempotencyKey: "open",
    };

    await expect(gateway.createPayoutSetupSession(other)).rejects.toThrow(ProviderAccountOwnerError);
    await expect(gateway.createPayoutAccountManagementSession(other)).rejects.toThrow(ProviderAccountOwnerError);
    await expect(gateway.createPayoutNotificationBannerSession(other)).rejects.toThrow(ProviderAccountOwnerError);
    await expect(
      gateway.createPayoutSetupLink({ ...other, returnUrl: "https://a.test", refreshUrl: "https://a.test" }),
    ).rejects.toThrow(ProviderAccountOwnerError);
    await expect(gateway.refreshPayoutReadiness(other)).resolves.toMatchObject({ ownerAccountId: "acc_seller" });
  });
});
