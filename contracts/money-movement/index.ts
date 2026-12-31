import type { AccountId, PayoutId } from "@chase-sets/primitives/typed-ids";

export type CurrencyCode = "usd";
export type PayoutAccountCountryCode = "US";
export type ProviderSetupStatus = "not-started" | "pending" | "complete";
export type ProviderCapabilityStatus = "inactive" | "pending" | "active";
export type ProviderPayoutDestinationStatus = "missing" | "pending" | "ready";
export type ProviderPayoutAccountDashboard = "none" | "express" | "full" | "unknown";
export type ProviderPayoutAccountResponsibility = "application" | "stripe" | "unknown";
export type ProviderPayoutAccountSessionComponent =
  | "payout-setup"
  | "payout-account-management"
  | "notification-banner";

/**
 * The provider account belongs to another account, or names none when it is about to be recorded for the first time.
 * With `provider_account_owner_unclear`, the provider may already have an account for this owner, and which one it is
 * can't be told. Nothing was created, opened or recorded.
 */
export class ProviderAccountOwnerError extends Error {
  public constructor(
    public readonly code:
      | "provider_account_owner_mismatch"
      | "provider_account_owner_unclear" = "provider_account_owner_mismatch",
  ) {
    super(
      code === "provider_account_owner_mismatch"
        ? "The provider account does not belong to this account."
        : "The provider account of this account can't be told.",
    );
    this.name = "ProviderAccountOwnerError";
  }
}

export type ProviderPayoutReadiness = Readonly<{
  providerReference: string;
  /** The account this provider account was created for, as the provider has it. Null when the provider names none. */
  ownerAccountId: string | null;
  contactEmail?: string | null;
  onboardingStatus: ProviderSetupStatus;
  transferCapabilityStatus: ProviderCapabilityStatus;
  payoutCapabilityStatus: ProviderCapabilityStatus;
  payoutDestinationStatus: ProviderPayoutDestinationStatus;
  payoutDestinationFingerprint?: string | null;
  payoutAccountDashboard: ProviderPayoutAccountDashboard;
  lossesCollector: ProviderPayoutAccountResponsibility;
  feesCollector: ProviderPayoutAccountResponsibility;
  requirementsCollector: ProviderPayoutAccountResponsibility;
  blockingRequirements: readonly string[];
  advisoryRequirements: readonly string[];
  disabledReason: string | null;
  requirementsDeadline: string | null;
}>;

export type ProviderPlatformBalance = Readonly<{
  currencyCode: CurrencyCode;
  availableAmount: string;
}>;

export type CreatedPayoutSetupSession = Readonly<{
  providerReference: string;
  clientSecret: string;
  expiresAt: string | null;
  components: readonly ["payout-setup"];
  readiness: ProviderPayoutReadiness;
}>;

export type CreatedPayoutAccountManagementSession = Readonly<{
  providerReference: string;
  clientSecret: string;
  expiresAt: string | null;
  components: readonly ["payout-account-management"];
}>;

export type CreatedPayoutNotificationBannerSession = Readonly<{
  providerReference: string;
  clientSecret: string;
  expiresAt: string | null;
  components: readonly ["notification-banner"];
}>;

export type CreatedPayoutSetupLink = Readonly<{
  providerReference: string;
  url: string;
  expiresAt: string | null;
  readiness: ProviderPayoutReadiness;
}>;

export type CreatedProviderTransfer = Readonly<{
  providerTransferReference: string;
  providerStatus: string;
}>;

export type ReversedProviderTransfer = Readonly<{
  providerReversalReference: string;
}>;

export type CreatedProviderPayout = Readonly<{
  providerPayoutReference: string;
  providerStatus: string;
}>;

/**
 * What the provider holds for a creation whose answer was never recorded. `unclear` means its records do not
 * settle the question, so nothing more may be created for that payout until someone has looked.
 */
export type ProviderCreationLookup<Found> =
  | Readonly<{ outcome: "none" }>
  | (Readonly<{ outcome: "found" }> & Found)
  | Readonly<{ outcome: "unclear"; reason: string }>;

/** A payout as the provider has it. What the provider does not say is null; `currencyCode` is in lower case. */
export type RetrievedProviderPayout = Readonly<{
  providerPayoutReference: string;
  providerStatus: string;
  amount: string | null;
  currencyCode: string | null;
  /** The payout marker every provider payout is created with. */
  payoutId: string | null;
  failureCode: string | null;
  failureMessage: string | null;
}>;

/** What the provider reports by itself. An amount or currency it does not say is null; `currencyCode` is in lower case. */
export type MoneyMovementWebhookEvent =
  | Readonly<{
      kind: "payout-completed";
      providerEventId: string;
      payoutId: PayoutId | null;
      providerPayoutReference: string;
      providerStatus: string;
      amount: string | null;
      currencyCode: string | null;
      occurredAt: string;
    }>
  | Readonly<{
      kind: "payout-failed";
      providerEventId: string;
      payoutId: PayoutId | null;
      providerPayoutReference: string;
      providerStatus: string;
      amount: string | null;
      currencyCode: string | null;
      failureCode: string | null;
      failureMessage: string | null;
      occurredAt: string;
    }>
  | Readonly<{
      kind: "payout-readiness-updated";
      providerEventId: string;
      providerReference: string;
      readiness: ProviderPayoutReadiness;
      occurredAt: string;
    }>;

/**
 * The calls that open or link to a provider account (setup, management, banner and hosted link) refuse with
 * `ProviderAccountOwnerError` when the provider names another account as its owner. `refreshPayoutReadiness` answers
 * with the owner, and the caller decides.
 */
export type MoneyMovementGateway = Readonly<{
  providerName: string;
  /**
   * The provider account of an account that has none on record: the one the provider already has for it, or a new one.
   * Refuses with `ProviderAccountOwnerError` when the provider has several for it, or lists them unreadably.
   */
  ensurePayoutAccount: (
    input: Readonly<{
      accountId: AccountId;
      currencyCode: CurrencyCode;
      contactEmail?: string | null;
      countryCode?: PayoutAccountCountryCode | null;
      idempotencyKey: string;
      /** Runs before a new account is made although the provider's accounts could not all be read in time. */
      onAccountLookupIncomplete?: () => void | Promise<void>;
    }>,
  ) => Promise<ProviderPayoutReadiness>;
  createPayoutSetupSession: (
    input: Readonly<{
      evidenceWindow?: import("@chase-sets/evidence-window-provider-write").ProviderWriteWindow;
      evidenceWindowSlot?: 1;
      accountId: AccountId;
      providerReference: string;
      contactEmail?: string | null;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedPayoutSetupSession>;
  createPayoutAccountManagementSession: (
    input: Readonly<{
      evidenceWindow?: import("@chase-sets/evidence-window-provider-write").ProviderWriteWindow;
      evidenceWindowSlot?: 2;
      accountId: AccountId;
      providerReference: string;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedPayoutAccountManagementSession>;
  createPayoutNotificationBannerSession: (
    input: Readonly<{
      evidenceWindow?: import("@chase-sets/evidence-window-provider-write").ProviderWriteWindow;
      evidenceWindowSlot?: 3;
      accountId: AccountId;
      providerReference: string;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedPayoutNotificationBannerSession>;
  createPayoutSetupLink: (
    input: Readonly<{
      accountId: AccountId;
      providerReference: string;
      contactEmail?: string | null;
      returnUrl: string;
      refreshUrl: string;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedPayoutSetupLink>;
  refreshPayoutReadiness: (
    input: Readonly<{
      accountId: AccountId;
      providerReference: string;
    }>,
  ) => Promise<ProviderPayoutReadiness>;
  retrievePlatformBalance: (input: Readonly<{ currencyCode: CurrencyCode }>) => Promise<ProviderPlatformBalance>;
  transferPlatformBalanceToConnectedAccount: (
    input: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      providerReference: string;
      amount: string;
      currencyCode: CurrencyCode;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedProviderTransfer>;
  /** Looks for the transfer a payout already has, by the payout marker every transfer is created with. */
  findPlatformTransferForPayout: (
    input: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      providerReference: string;
      amount: string;
      currencyCode: CurrencyCode;
    }>,
  ) => Promise<ProviderCreationLookup<CreatedProviderTransfer>>;
  /** Returns a transfer's full amount to the platform balance. A transfer that was already returned succeeds. */
  reversePlatformTransfer: (
    input: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      providerTransferReference: string;
      amount: string;
      idempotencyKey: string;
    }>,
  ) => Promise<ReversedProviderTransfer>;
  createConnectedAccountPayout: (
    input: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      providerReference: string;
      amount: string;
      currencyCode: CurrencyCode;
      idempotencyKey: string;
    }>,
  ) => Promise<CreatedProviderPayout>;
  /**
   * Looks for the connected-account payout a payout already has, by the payout marker every one is created with.
   * `createdSince` is no later than the first attempt to create it.
   */
  findConnectedAccountPayoutForPayout: (
    input: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      providerReference: string;
      amount: string;
      currencyCode: CurrencyCode;
      createdSince: string;
    }>,
  ) => Promise<ProviderCreationLookup<CreatedProviderPayout>>;
  retrieveConnectedAccountPayout: (
    input: Readonly<{
      providerReference: string;
      providerPayoutReference: string;
    }>,
    options?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<RetrievedProviderPayout>;
  parseMoneyMovementWebhook: (
    input: Readonly<{ rawBody: string; signatureHeader: string | null }>,
  ) => Promise<MoneyMovementWebhookEvent | null>;
}>;
