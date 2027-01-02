import {
  ProviderAccountOwnerError,
  type MoneyMovementGateway,
  type MoneyMovementWebhookEvent,
  type ProviderPayoutReadiness,
} from "@chase-sets/money-movement";
import { STRIPE_API_VERSION, STRIPE_REQUEST_TIMEOUT_MS } from "@chase-sets/stripe-config";
import {
  isDefinitiveStripeFailure,
  moneyToMinorUnits,
  readStripeWebhookEvent,
  stripeAuthorization,
  stripeEventOccurredAt,
} from "@chase-sets/stripe-config/wire";
import {
  executeGovernedProviderWrite,
  type GovernedProviderWriteOptions,
} from "@chase-sets/platform-runtime/evidence-window-provider-write-executor";
import {
  ProviderWriteRefused,
  providerWriteIdempotencyKey,
  type ProviderWriteWindow,
} from "@chase-sets/evidence-window-provider-write";
import {
  ProviderAdapterError,
  providerFailureCategory,
  ProviderWebhookError,
  requestProviderJson,
} from "@chase-sets/http/provider-errors";

export type StripeConnectMoneyMovementOptions = GovernedProviderWriteOptions &
  Readonly<{
    secretKey: string;
    webhookSecret: string;
    previousWebhookSecrets?: readonly string[];
    accountsApi?: StripeConnectAccountsApi;
    apiBaseUrl?: string;
    webhookToleranceSeconds?: number;
  }>;

export type StripeConnectAccountsApi = "v1" | "v2";

type StripeConnectAccountApiStrategy = Readonly<{
  retrieveAccount: (providerReference: string) => Promise<StripeAccountResponse>;
  ensurePayoutAccount: (
    input: Parameters<MoneyMovementGateway["ensurePayoutAccount"]>[0],
  ) => Promise<ProviderPayoutReadiness>;
  updateAccountContactEmail: (
    providerReference: string,
    contactEmail: string | null | undefined,
    idempotencyKey: string,
  ) => Promise<void>;
  handlesReadinessWebhook: (eventType: string) => boolean;
}>;

type StripeExternalAccount = Readonly<{
  id?: string | null;
  object?: string | null;
  bank_name?: string | null;
  last4?: string | null;
  currency?: string | null;
  country?: string | null;
  default_for_currency?: boolean | null;
  status?: string | null;
}>;

type StripeAccountResponse = Readonly<{
  id?: string;
  closed?: boolean | null;
  metadata?: Readonly<Record<string, string>> | null;
  dashboard?: string | null;
  /** A v1 account calls it `email`, a v2 account `contact_email`. */
  email?: string | null;
  contact_email?: string | null;
  payouts_enabled?: boolean | null;
  external_accounts?: Readonly<{
    data?: readonly StripeExternalAccount[] | null;
  }> | null;
  capabilities?: Readonly<{
    payouts?: string | null;
    transfers?: string | null;
  }> | null;
  controller?: Readonly<{
    fees?: Readonly<{
      payer?: string | null;
    }> | null;
    losses?: Readonly<{
      payments?: string | null;
    }> | null;
    requirement_collection?: string | null;
    stripe_dashboard?: Readonly<{
      type?: string | null;
    }> | null;
  }> | null;
  defaults?: Readonly<{
    responsibilities?: Readonly<{
      losses_collector?: string | null;
      fees_collector?: string | null;
      requirements_collector?: string | null;
    }> | null;
  }> | null;
  requirements?: Readonly<{
    currently_due?: readonly string[];
    eventually_due?: readonly string[];
    past_due?: readonly string[];
    current_deadline?: number | string | null;
    disabled_reason?: string | null;
    entries?: readonly StripeRequirementEntry[];
    summary?: Readonly<{
      minimum_deadline?: Readonly<{
        status?: string | null;
        time?: string | null;
      }> | null;
    }> | null;
  }> | null;
  configuration?: Readonly<{
    recipient?: Readonly<{
      capabilities?: Readonly<{
        stripe_balance?: Readonly<{
          stripe_transfers?: Readonly<{
            status?: string | null;
            status_details?: StripeCapabilityStatusDetail | readonly StripeCapabilityStatusDetail[] | null;
          }> | null;
          payouts?: Readonly<{
            status?: string | null;
            status_details?: StripeCapabilityStatusDetail | readonly StripeCapabilityStatusDetail[] | null;
          }> | null;
        }> | null;
      }> | null;
    }> | null;
  }> | null;
  launchPostureRequirements?: readonly string[];
}>;

type StripeRequirementDeadline = Readonly<{
  status?: string | null;
}>;

type StripeRequirementEntry = Readonly<{
  errors?: readonly Readonly<{ code?: string | null; description?: string | null }>[];
  impact?: Readonly<{
    restricts_capabilities?: readonly Readonly<{
      capability?: string | null;
      configuration?: string | null;
      deadline?: StripeRequirementDeadline | null;
    }>[];
  }> | null;
  minimum_deadline?: StripeRequirementDeadline | null;
  reference?: Readonly<{
    inquiry?: string | null;
    resource?: string | null;
    type?: string | null;
  }> | null;
  requested_reasons?: readonly Readonly<{ code?: string | null }>[];
}>;

type StripeCapabilityStatusDetail = Readonly<{
  code?: string | null;
  resolution?: string | null;
}>;

type StripeAccountSessionResponse = Readonly<{
  client_secret?: string | null;
  expires_at?: number | string | null;
}>;

type StripeAccountLinkResponse = Readonly<{
  url?: string | null;
  expires_at?: number | string | null;
}>;

type StripeErrorResponse = Readonly<{
  error?: Readonly<{
    code?: string | null;
    message?: string | null;
  }> | null;
}>;

type StripeBalanceResponse = Readonly<{
  available?: readonly Readonly<{ amount?: number; currency?: string }>[];
}>;

type StripeTransferResponse = Readonly<{
  id?: string;
  status?: string | null;
}>;

type StripeReversibleTransferResponse = Readonly<{
  id?: string;
  amount?: number;
  amount_reversed?: number;
  reversals?: Readonly<{ data?: readonly Readonly<{ id?: string }>[] }> | null;
}>;

type StripeTransferReversalResponse = Readonly<{
  id?: string;
}>;

type StripePayoutResponse = Readonly<{
  id?: string;
  status?: string | null;
  failure_code?: string | null;
  failure_message?: string | null;
}>;

type StripeEventEnvelope = Readonly<{
  id?: string;
  type?: string;
  created?: number | string;
  data?: Readonly<{
    object?: Record<string, unknown>;
  }>;
  account?: string;
  related_object?: Readonly<{
    id?: string;
  }>;
}>;

function toFormBody(entries: Record<string, string | readonly string[] | null | undefined>) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(entries)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (typeof value === "string") {
      params.set(key, value);
      continue;
    }
    for (const item of value) {
      params.append(key, item);
    }
  }

  return params;
}

function moneyFromMinorUnits(amount: number) {
  return (amount / 100).toFixed(2);
}

/** Written once, when the account is created, and never changed. Accounts v2 answers with metadata unasked. */
const OWNER_METADATA_KEY = "chase_sets_account_id";

function metadataValue(object: Record<string, unknown>, key: string) {
  const metadata = object.metadata;
  if (!metadata || typeof metadata !== "object") {
    return null;
  }
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function statusToCapabilityStatus(status: string | null | undefined) {
  switch (status) {
    case "active":
    case "enabled":
      return "active";
    case "pending":
      return "pending";
    case "restricted":
    case "disabled":
    case "inactive":
    case "rejected":
    case "revoked":
      return "inactive";
    default:
      return "inactive";
  }
}

function dashboardToPayoutAccountDashboard(status: string | null | undefined) {
  switch (status) {
    case "none":
    case "express":
    case "full":
      return status;
    default:
      return "unknown";
  }
}

function collectorToPayoutAccountResponsibility(status: string | null | undefined) {
  switch (status) {
    case "application":
    case "stripe":
      return status;
    default:
      return "unknown";
  }
}

function normalizedRequirementStatus(value: string | null | undefined) {
  const normalized = value?.trim();
  return normalized === "currently_due" || normalized === "past_due" || normalized === "eventually_due"
    ? normalized
    : null;
}

function requirementEntryStatuses(entry: StripeRequirementEntry) {
  return [
    normalizedRequirementStatus(entry.minimum_deadline?.status),
    ...(entry.impact?.restricts_capabilities ?? []).map((restriction) =>
      normalizedRequirementStatus(restriction.deadline?.status),
    ),
  ].filter((status): status is NonNullable<ReturnType<typeof normalizedRequirementStatus>> => Boolean(status));
}

function requirementEntryIsBlocking(entry: StripeRequirementEntry) {
  const statuses = requirementEntryStatuses(entry);
  return statuses.length === 0 || statuses.some((status) => status === "currently_due" || status === "past_due");
}

function requirementEntryIsAdvisory(entry: StripeRequirementEntry) {
  const statuses = requirementEntryStatuses(entry);
  return statuses.length > 0 && statuses.every((status) => status === "eventually_due");
}

function requirementEntryKey(entry: StripeRequirementEntry) {
  const text = [
    entry.reference?.type,
    entry.reference?.resource,
    entry.reference?.inquiry,
    ...(entry.impact?.restricts_capabilities ?? []).flatMap((restriction) => [
      restriction.configuration,
      restriction.capability,
    ]),
    ...(entry.requested_reasons ?? []).map((reason) => reason.code),
    ...(entry.errors ?? []).flatMap((error) => [error.code, error.description]),
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ")
    .toLowerCase();

  if (
    text.includes("external_account") ||
    text.includes("payment_method") ||
    text.includes("bank_account") ||
    text.includes("payout") ||
    text.includes("stripe_balance.payouts")
  ) {
    return "payout_account";
  }

  if (text.includes("tos") || text.includes("terms") || text.includes("agreement")) {
    return "account_terms";
  }

  if (
    text.includes("individual") ||
    text.includes("representative") ||
    text.includes("owner") ||
    text.includes("person") ||
    text.includes("identity") ||
    text.includes("business") ||
    text.includes("company") ||
    text.includes("profile") ||
    text.includes("mcc") ||
    text.includes("url")
  ) {
    return "identity_and_business";
  }

  return "verification_review";
}

function collectRequirementEntries(
  account: StripeAccountResponse,
  predicate: (entry: StripeRequirementEntry) => boolean,
) {
  return (account.requirements?.entries ?? []).filter(predicate).map(requirementEntryKey);
}

function statusDetailsArray(
  statusDetails: StripeCapabilityStatusDetail | readonly StripeCapabilityStatusDetail[] | null | undefined,
) {
  if (!statusDetails) {
    return [];
  }

  return Array.isArray(statusDetails) ? statusDetails : [statusDetails];
}

function collectCapabilityRequirements(
  capability: "stripe_balance.stripe_transfers" | "stripe_balance.payouts",
  statusDetails: StripeCapabilityStatusDetail | readonly StripeCapabilityStatusDetail[] | null | undefined,
) {
  return statusDetailsArray(statusDetails).flatMap((detail) => {
    const resolution = detail.resolution?.trim();
    const code = detail.code?.trim();
    if (code === "rejected" || code?.startsWith("rejected_")) {
      return [];
    }
    if (resolution !== "provide_info" && code !== "requirements_past_due") {
      return [];
    }

    return capability === "stripe_balance.payouts" ? ["payout_account"] : ["identity_and_business"];
  });
}

function collectBlockingRequirements(account: StripeAccountResponse) {
  return [
    ...(account.requirements?.currently_due ?? []),
    ...(account.requirements?.past_due ?? []),
    ...collectRequirementEntries(account, requirementEntryIsBlocking),
    ...(account.launchPostureRequirements ?? []),
    ...collectCapabilityRequirements(
      "stripe_balance.stripe_transfers",
      account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status_details,
    ),
    ...collectCapabilityRequirements(
      "stripe_balance.payouts",
      account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status_details,
    ),
  ]
    .map((item) => item.trim())
    .filter(Boolean);
}

function collectAdvisoryRequirements(account: StripeAccountResponse) {
  return [
    ...(account.requirements?.eventually_due ?? []),
    ...collectRequirementEntries(account, requirementEntryIsAdvisory),
  ]
    .map((item) => item.trim())
    .filter(Boolean);
}

function requirementDeadline(account: StripeAccountResponse) {
  const deadline =
    account.requirements?.summary?.minimum_deadline?.time ?? account.requirements?.current_deadline ?? null;
  if (deadline === null || deadline === undefined || deadline === "") {
    return null;
  }
  const date =
    typeof deadline === "number" || /^\d+$/.test(String(deadline))
      ? new Date(Number(deadline) * 1000)
      : new Date(String(deadline));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function mapAccountReadiness(account: StripeAccountResponse): ProviderPayoutReadiness {
  const providerReference = account.id?.trim();
  if (!providerReference) {
    throw new Error("Stripe account response did not include an id.");
  }

  const stripeBalance = account.configuration?.recipient?.capabilities?.stripe_balance;
  // A closed account is never paid, whatever else the answer still says of it.
  const capabilityStatus = (status: string | null | undefined) =>
    account.closed === true ? "inactive" : statusToCapabilityStatus(status);
  const transferCapabilityStatus = capabilityStatus(
    stripeBalance?.stripe_transfers?.status ?? account.capabilities?.transfers,
  );
  const payoutCapabilityStatus = capabilityStatus(
    stripeBalance?.payouts?.status ??
      account.capabilities?.payouts ??
      (account.payouts_enabled === true ? "active" : account.payouts_enabled === false ? "inactive" : undefined),
  );
  // Payouts that Stripe calls active need a destination we can see: without one, a change of it goes unnoticed.
  const lacksDestination =
    payoutCapabilityStatus === "active" &&
    Array.isArray(account.external_accounts?.data) &&
    payoutDestinations(account).length === 0;
  const blockingRequirements = [
    ...new Set([...collectBlockingRequirements(account), ...(lacksDestination ? ["external_account"] : [])]),
  ].sort((left, right) => left.localeCompare(right));
  const advisoryRequirements = [...new Set(collectAdvisoryRequirements(account))]
    .filter((requirement) => !blockingRequirements.includes(requirement))
    .sort((left, right) => left.localeCompare(right));
  const payoutDestinationStatus =
    payoutCapabilityStatus === "active" && blockingRequirements.length === 0
      ? "ready"
      : blockingRequirements.some(
            (requirement) => requirement.includes("external_account") || requirement.includes("payout"),
          )
        ? "missing"
        : "pending";

  return {
    providerReference,
    ownerAccountId: metadataValue(account, OWNER_METADATA_KEY),
    contactEmail: normalizeContactEmail(account.contact_email ?? account.email),
    onboardingStatus: blockingRequirements.length === 0 ? "complete" : "pending",
    transferCapabilityStatus,
    payoutCapabilityStatus,
    payoutDestinationStatus,
    payoutDestinationFingerprint: payoutDestinationFingerprint(account),
    payoutAccountDashboard: dashboardToPayoutAccountDashboard(
      account.dashboard ?? account.controller?.stripe_dashboard?.type,
    ),
    lossesCollector: collectorToPayoutAccountResponsibility(
      account.defaults?.responsibilities?.losses_collector ?? account.controller?.losses?.payments,
    ),
    feesCollector: collectorToPayoutAccountResponsibility(
      account.defaults?.responsibilities?.fees_collector ?? account.controller?.fees?.payer,
    ),
    requirementsCollector: collectorToPayoutAccountResponsibility(
      account.defaults?.responsibilities?.requirements_collector ?? account.controller?.requirement_collection,
    ),
    blockingRequirements,
    advisoryRequirements,
    disabledReason: account.requirements?.disabled_reason?.trim() || null,
    requirementsDeadline: requirementDeadline(account),
  };
}

/** Five pages of 100. An account with more bank accounts and cards than that is not one a seller made by hand. */
const MAX_EXTERNAL_ACCOUNT_PAGES = 5;

/** Payouts are in US dollars, so they go to the default for that currency. */
function isPayoutDefault(destination: StripeExternalAccount) {
  return destination.default_for_currency === true && destination.currency?.toLowerCase() === "usd";
}

/**
 * Whether Stripe named everything that tells one bank account or card from another. The status is not asked for: Stripe
 * moves it by itself, and Settlement leaves it out when it compares. A card's country may be null.
 */
function isWholeDestination(destination: StripeExternalAccount) {
  const named = (value: string | null | undefined) => typeof value === "string" && value.trim() !== "";
  if (!named(destination.id) || !named(destination.object)) {
    return false;
  }
  if (destination.object !== "bank_account" && destination.object !== "card") {
    return true;
  }
  return (
    named(destination.currency) &&
    named(destination.last4) &&
    (named(destination.country) || (destination.object === "card" && destination.country === null))
  );
}

function payoutDestinations(account: StripeAccountResponse) {
  return [...(account.external_accounts?.data ?? [])]
    .filter((destination) => destination.object === "bank_account" || destination.object === "card")
    .sort((left, right) => {
      const rank = (destination: StripeExternalAccount) =>
        isPayoutDefault(destination) ? 0 : destination.default_for_currency === true ? 1 : 2;
      return rank(left) - rank(right) || String(left.id ?? "").localeCompare(String(right.id ?? ""));
    });
}

function payoutDestinationFingerprint(account: StripeAccountResponse) {
  const destination = payoutDestinations(account)[0];
  const id = destination?.id?.trim();
  if (!destination || !id) {
    return null;
  }

  return [
    id,
    destination.object ?? "unknown",
    destination.country ?? "unknown",
    destination.currency ?? "unknown",
    destination.last4 ?? "unknown",
    destination.status ?? "unknown",
  ].join(":");
}

function expiresAtFromStripeTimestamp(value: number | string | null | undefined) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const timestamp =
    typeof value === "number"
      ? value * 1000
      : /^\d+$/.test(value)
        ? Number.parseInt(value, 10) * 1000
        : Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  return new Date(timestamp).toISOString();
}

function providerEventIdFromEvent(event: StripeEventEnvelope, fallbackReference: string) {
  return event.id?.trim() || `stripe:${event.type ?? "event"}:${fallbackReference}`;
}

/** What Stripe tells the endpoint for connected accounts, whichever Accounts API an account was made with. */
function isConnectedAccountEvent(eventType: string) {
  return (
    eventType === "account.updated" ||
    eventType === "account.external_account.created" ||
    eventType === "account.external_account.updated" ||
    eventType === "account.external_account.deleted"
  );
}

function accountReferenceFromReadinessWebhook(
  event: StripeEventEnvelope,
  object: Record<string, unknown> | null | undefined,
) {
  // An event about a bank account or card has that as its object, and names the account it belongs to beside it.
  const isAboutDestination = event.type?.startsWith("account.external_account.") === true;
  const references = isAboutDestination ? [event.account] : [object?.id, event.related_object?.id, event.account];

  for (const reference of references) {
    const normalized = typeof reference === "string" ? reference.trim() : "";
    if (normalized) {
      return normalized;
    }
  }

  return null;
}

function providerFailureCategoryFromStripeError(message: string, status: number, code?: string | null) {
  const classifiedText = [code, message].filter(Boolean).join(" ");
  if (classifiedText.toLowerCase().includes("rejected")) {
    return "provider_declined";
  }

  return providerFailureCategory(classifiedText, status);
}

function normalizeContactEmail(value: string | null | undefined) {
  const contactEmail = value?.trim();
  return contactEmail ? contactEmail : null;
}

function v1AccountLaunchPostureRequirements(account: StripeAccountResponse) {
  const requirements: string[] = [];
  if (dashboardToPayoutAccountDashboard(account.controller?.stripe_dashboard?.type) !== "none") {
    requirements.push("provider_dashboard_posture");
  }
  if (collectorToPayoutAccountResponsibility(account.controller?.losses?.payments) !== "application") {
    requirements.push("provider_loss_liability_posture");
  }
  if (collectorToPayoutAccountResponsibility(account.controller?.fees?.payer) !== "application") {
    requirements.push("provider_fee_payer_posture");
  }
  if (collectorToPayoutAccountResponsibility(account.controller?.requirement_collection) !== "application") {
    requirements.push("provider_requirement_collection_posture");
  }

  return requirements;
}

function normalizeV1Account(account: StripeAccountResponse): StripeAccountResponse {
  return {
    ...account,
    launchPostureRequirements: v1AccountLaunchPostureRequirements(account),
  };
}

export function createStripeConnectMoneyMovementGateway(
  options: StripeConnectMoneyMovementOptions,
): MoneyMovementGateway {
  const apiBaseUrl = options.apiBaseUrl?.trim() || "https://api.stripe.com";
  const accountsApi = options.accountsApi ?? "v2";
  const authorization = stripeAuthorization(options.secretKey);
  const webhookToleranceSeconds = options.webhookToleranceSeconds ?? 300;
  const webhookSecrets = [options.webhookSecret, ...(options.previousWebhookSecrets ?? [])];

  async function stripeRequest<T>(
    path: string,
    init: RequestInit & Readonly<{ idempotencyKey?: string; stripeAccount?: string }> = {},
  ) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", authorization);
    headers.set("Stripe-Version", STRIPE_API_VERSION);
    if (init.idempotencyKey) {
      headers.set("Idempotency-Key", init.idempotencyKey);
    }
    if (init.stripeAccount) {
      headers.set("Stripe-Account", init.stripeAccount);
    }

    // Every Stripe Connect request goes through here, so none can wait without a limit.
    const { response, body } = await requestProviderJson(STRIPE_REQUEST_TIMEOUT_MS, `${apiBaseUrl}${path}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      const stripeError =
        typeof body === "object" && body !== null && "error" in body ? (body as StripeErrorResponse).error : null;
      const message =
        stripeError && typeof stripeError.message === "string"
          ? stripeError.message
          : `Stripe request failed with status ${response.status}.`;

      throw stripeAdapterError(
        providerFailureCategoryFromStripeError(message, response.status, stripeError?.code),
        message,
        { status: response.status, body },
      );
    }

    return body as T;
  }

  function createAccountsV1Strategy(): StripeConnectAccountApiStrategy {
    async function retrieveAccount(providerReference: string) {
      const account = await stripeRequest<StripeAccountResponse>(
        `/v1/accounts/${encodeURIComponent(providerReference)}`,
        {
          method: "GET",
        },
      );
      return normalizeV1Account(account);
    }

    return {
      retrieveAccount,
      async ensurePayoutAccount(input) {
        const contactEmail = normalizeContactEmail(input.contactEmail);
        const createdAccount = await stripeRequest<StripeAccountResponse>("/v1/accounts", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: toFormBody({
            country: input.countryCode ?? "US",
            email: contactEmail,
            "capabilities[transfers][requested]": "true",
            "controller[stripe_dashboard][type]": "none",
            "controller[losses][payments]": "application",
            "controller[fees][payer]": "application",
            "controller[requirement_collection]": "application",
            [`metadata[${OWNER_METADATA_KEY}]`]: input.accountId,
            "metadata[funds_strategy]": "platform-held-on-demand-payout",
          }),
          idempotencyKey: input.idempotencyKey,
        });

        const providerReference = createdAccount.id?.trim();
        if (!providerReference) {
          throw new Error("Stripe account response did not include an id.");
        }

        return mapAccountReadiness(await retrieveAccount(providerReference));
      },
      async updateAccountContactEmail(providerReference, contactEmail, idempotencyKey) {
        const normalizedContactEmail = normalizeContactEmail(contactEmail);
        if (!normalizedContactEmail) {
          return;
        }

        await stripeRequest<StripeAccountResponse>(`/v1/accounts/${encodeURIComponent(providerReference)}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: toFormBody({
            email: normalizedContactEmail,
          }),
          idempotencyKey,
        });
      },
      handlesReadinessWebhook: isConnectedAccountEvent,
    };
  }

  function createAccountsV2Strategy(): StripeConnectAccountApiStrategy {
    async function retrieveAccount(providerReference: string) {
      const include = new URLSearchParams();
      include.set("include[0]", "configuration.recipient");
      include.set("include[1]", "requirements");
      include.set("include[2]", "defaults");

      const account = await stripeRequest<StripeAccountResponse>(
        `/v2/core/accounts/${encodeURIComponent(providerReference)}?${include.toString()}`,
        {
          method: "GET",
        },
      );
      // A closed account is paid out to no more, so what Stripe says of its bank accounts must not get in the way.
      return account.closed === true
        ? account
        : { ...account, external_accounts: await listExternalAccounts(providerReference) };
    }

    /**
     * The bank accounts and cards an account can be paid out to. A v2 account doesn't carry them; Stripe's v1 list has
     * them for accounts of both APIs. An answer that can't be read is an error, never an account without a
     * destination, so the caller records nothing and asks again.
     */
    async function listExternalAccounts(providerReference: string) {
      const path = `/v1/accounts/${encodeURIComponent(providerReference)}/external_accounts?limit=100`;
      const data: StripeExternalAccount[] = [];
      let after = "";
      for (let page = 1; page <= MAX_EXTERNAL_ACCOUNT_PAGES; page += 1) {
        const listed: StripeListResponse<StripeExternalAccount> | null = await stripeRequest<
          StripeListResponse<StripeExternalAccount>
        >(`${path}${after}`, { method: "GET" });
        if (!Array.isArray(listed?.data) || typeof listed.has_more !== "boolean") {
          break;
        }
        const listedDestinations = listed.data as readonly (StripeExternalAccount | null)[];
        const whole = listedDestinations.filter(
          (destination) => destination !== null && isWholeDestination(destination),
        );
        if (whole.length !== listedDestinations.length) {
          break;
        }
        data.push(...(whole as readonly StripeExternalAccount[]));
        // The default for US dollars is the one compared, so nothing after it matters.
        if (data.some(isPayoutDefault)) {
          return { data };
        }
        if (!listed.has_more) {
          // Without that default the others are ranked by whether they are a default, which Stripe must have said.
          if (data.length > 1 && data.some((destination) => destination.default_for_currency === undefined)) {
            break;
          }
          return { data };
        }
        const last = data.at(-1)?.id?.trim();
        if (listedDestinations.length === 0 || !last) {
          break;
        }
        after = `&starting_after=${encodeURIComponent(last)}`;
      }
      throw new ProviderAdapterError(
        "provider_unavailable",
        "Stripe did not say which payout destinations the account has.",
      );
    }

    async function updateAccountContactEmail(
      providerReference: string,
      contactEmail: string | null | undefined,
      idempotencyKey: string,
    ) {
      const normalizedContactEmail = normalizeContactEmail(contactEmail);
      if (!normalizedContactEmail) {
        return;
      }

      await stripeRequest<StripeAccountResponse>(`/v2/core/accounts/${encodeURIComponent(providerReference)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ contact_email: normalizedContactEmail }),
        idempotencyKey,
      });
    }

    return {
      retrieveAccount,
      async ensurePayoutAccount(input) {
        const contactEmail = normalizeContactEmail(input.contactEmail);
        const createdAccount = await stripeRequest<StripeAccountResponse>("/v2/core/accounts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...(contactEmail ? { contact_email: contactEmail } : {}),
            identity: {
              country: input.countryCode ?? "US",
            },
            metadata: {
              [OWNER_METADATA_KEY]: input.accountId,
            },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: {
                      requested: true,
                    },
                  },
                },
              },
            },
            defaults: {
              responsibilities: {
                losses_collector: "application",
                fees_collector: "application",
              },
            },
            dashboard: "none",
          }),
          idempotencyKey: input.idempotencyKey,
        });

        const providerReference = createdAccount.id?.trim();
        if (!providerReference) {
          throw new Error("Stripe account response did not include an id.");
        }

        return mapAccountReadiness(await retrieveAccount(providerReference));
      },
      updateAccountContactEmail,
      handlesReadinessWebhook: (eventType) =>
        eventType === "v2.core.account[requirements].updated" ||
        eventType === "v2.core.account.updated" ||
        isConnectedAccountEvent(eventType),
    };
  }

  const accountStrategy = accountsApi === "v1" ? createAccountsV1Strategy() : createAccountsV2Strategy();

  /** Reads the account and refuses when Stripe names another owner. The caller has it on record, so no owner is fine. */
  async function retrieveOwnReadiness(input: Readonly<{ accountId: string; providerReference: string }>) {
    const readiness = mapAccountReadiness(await accountStrategy.retrieveAccount(input.providerReference));
    if (readiness.ownerAccountId && readiness.ownerAccountId !== input.accountId) {
      throw new ProviderAccountOwnerError();
    }
    return readiness;
  }

  async function configureOnDemandPayouts(providerReference: string, idempotencyKey: string) {
    await stripeRequest<unknown>("/v1/balance_settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: toFormBody({
        "payments[payouts][schedule][interval]": "manual",
      }),
      idempotencyKey,
      stripeAccount: providerReference,
    });
  }

  async function createEmbeddedAccountSession(
    providerReference: string,
    component: "account_onboarding" | "account_management" | "notification_banner",
    idempotencyKey: string,
    governance: Readonly<{ accountId: string; window?: ProviderWriteWindow | undefined; slot: 1 | 2 | 3 }>,
    readiness?: ProviderPayoutReadiness,
  ) {
    const disableStripeUserAuthentication = readiness?.requirementsCollector === "application";
    const componentFeatures =
      component === "notification_banner"
        ? {
            [`components[${component}][features][disable_stripe_user_authentication]`]: disableStripeUserAuthentication
              ? "true"
              : "false",
          }
        : {
            [`components[${component}][features][external_account_collection]`]: "true",
            [`components[${component}][features][disable_stripe_user_authentication]`]: disableStripeUserAuthentication
              ? "true"
              : "false",
          };
    const notificationBannerComponent =
      component === "notification_banner"
        ? {}
        : {
            "components[notification_banner][enabled]": "true",
            "components[notification_banner][features][disable_stripe_user_authentication]":
              disableStripeUserAuthentication ? "true" : "false",
          };
    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: toFormBody({
        account: providerReference,
        [`components[${component}][enabled]`]: "true",
        ...notificationBannerComponent,
        ...componentFeatures,
      }),
      idempotencyKey,
    };
    const accountSession = governance.window
      ? await executeGovernedProviderWrite(options, {
          window: governance.window,
          binding: {
            writerKind:
              governance.slot === 1
                ? "connect-setup"
                : governance.slot === 2
                  ? "connect-manage"
                  : "connect-notification",
            ownerAccountId: governance.accountId,
            logicalOperationId: governance.accountId,
          },
          envelope: {
            bodyKind: "form",
            bodyText: request.body.toString(),
            method: "POST",
            endpoint: "/v1/account_sessions",
            target: null,
            accountScope: "platform",
            connectedAccountReference: null,
            apiVersion: STRIPE_API_VERSION,
          },
          send: (envelope, key) =>
            stripeRequest<StripeAccountSessionResponse>(envelope.endpoint, {
              method: envelope.method,
              headers: request.headers,
              body: envelope.bodyText!,
              idempotencyKey: key,
            }),
          retrieve: async () => {
            throw new ProviderWriteRefused("response-unqualified");
          },
          response: (response) => ({ reference: null, expiresAt: expiresAtFromStripeTimestamp(response.expires_at) }),
          definitiveFailure: isDefinitiveStripeFailure,
        })
      : await stripeRequest<StripeAccountSessionResponse>("/v1/account_sessions", request);

    if (!accountSession.client_secret?.trim()) {
      throw new Error("Stripe did not return an account session client secret.");
    }

    return {
      clientSecret: accountSession.client_secret,
      expiresAt: expiresAtFromStripeTimestamp(accountSession.expires_at),
    };
  }

  return {
    providerName: "stripe",
    // An account that was made but never recorded is found again here. The schedule is set for a found account too,
    // because setting it may be what failed. The caller must record the reference and refresh it from then on.
    async ensurePayoutAccount(input) {
      const readiness = await ensureOneAccount(input, accountsApi, accountStrategy, stripeRequest);
      await configureOnDemandPayouts(readiness.providerReference, `${input.idempotencyKey}:manual-payouts`);

      return readiness;
    },
    async createPayoutSetupSession(input) {
      const window =
        input.evidenceWindow ?? (await options.evidenceWindowCorrelation?.currentOpenWindow()) ?? undefined;
      if (window && input.evidenceWindowSlot !== 1) throw new ProviderWriteRefused("invalid-identity");
      const key = window
        ? providerWriteIdempotencyKey({
            windowId: window.windowId,
            objectClass: 6,
            creationOrdinal: 1,
            operation: "create",
          })
        : input.idempotencyKey;
      await accountStrategy.updateAccountContactEmail(
        input.providerReference,
        input.contactEmail,
        `${key}:contact-email`,
      );
      const readiness = await retrieveOwnReadiness(input);
      const session = await createEmbeddedAccountSession(
        input.providerReference,
        "account_onboarding",
        input.idempotencyKey,
        { accountId: input.accountId, window, slot: 1 },
        readiness,
      );

      return {
        providerReference: input.providerReference,
        clientSecret: session.clientSecret,
        expiresAt: session.expiresAt,
        components: ["payout-setup"],
        readiness,
      };
    },
    async createPayoutAccountManagementSession(input) {
      const window =
        input.evidenceWindow ?? (await options.evidenceWindowCorrelation?.currentOpenWindow()) ?? undefined;
      if (window && input.evidenceWindowSlot !== 2) throw new ProviderWriteRefused("invalid-identity");
      const readiness = await retrieveOwnReadiness(input);
      const session = await createEmbeddedAccountSession(
        input.providerReference,
        "account_management",
        input.idempotencyKey,
        { accountId: input.accountId, window, slot: 2 },
        readiness,
      );

      return {
        providerReference: input.providerReference,
        clientSecret: session.clientSecret,
        expiresAt: session.expiresAt,
        components: ["payout-account-management"],
      };
    },
    async createPayoutNotificationBannerSession(input) {
      const window =
        input.evidenceWindow ?? (await options.evidenceWindowCorrelation?.currentOpenWindow()) ?? undefined;
      if (window && input.evidenceWindowSlot !== 3) throw new ProviderWriteRefused("invalid-identity");
      await retrieveOwnReadiness(input);
      const session = await createEmbeddedAccountSession(
        input.providerReference,
        "notification_banner",
        input.idempotencyKey,
        { accountId: input.accountId, window, slot: 3 },
      );

      return {
        providerReference: input.providerReference,
        clientSecret: session.clientSecret,
        expiresAt: session.expiresAt,
        components: ["notification-banner"],
      };
    },
    async createPayoutSetupLink(input) {
      await accountStrategy.updateAccountContactEmail(
        input.providerReference,
        input.contactEmail,
        `${input.idempotencyKey}:contact-email`,
      );
      const readiness = await retrieveOwnReadiness(input);
      const accountLink = await stripeRequest<StripeAccountLinkResponse>("/v1/account_links", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          account: input.providerReference,
          type: "account_onboarding",
          return_url: input.returnUrl,
          refresh_url: input.refreshUrl,
        }),
        idempotencyKey: input.idempotencyKey,
      });
      const url = accountLink.url?.trim();
      if (!url) {
        throw new Error("Stripe did not return an account link URL.");
      }

      return {
        providerReference: input.providerReference,
        url,
        expiresAt: expiresAtFromStripeTimestamp(accountLink.expires_at),
        readiness,
      };
    },
    async refreshPayoutReadiness(input) {
      return mapAccountReadiness(await accountStrategy.retrieveAccount(input.providerReference));
    },
    async retrievePlatformBalance(input) {
      const balance = await stripeRequest<StripeBalanceResponse>("/v1/balance", {
        method: "GET",
      });
      const availableAmount = (balance.available ?? [])
        .filter((entry) => entry.currency === input.currencyCode)
        .reduce((sum, entry) => sum + (entry.amount ?? 0), 0);

      return {
        currencyCode: input.currencyCode,
        availableAmount: moneyFromMinorUnits(availableAmount),
      };
    },
    async transferPlatformBalanceToConnectedAccount(input) {
      const amountMinorUnits = moneyToMinorUnits(input.amount);
      const transfer = await stripeRequest<StripeTransferResponse>("/v1/transfers", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          currency: input.currencyCode,
          destination: input.providerReference,
          transfer_group: `payout:${input.payoutId}`,
          "metadata[funds_strategy]": "platform-held-on-demand-payout",
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
          "metadata[source_balance]": "platform",
        }),
        idempotencyKey: input.idempotencyKey,
      });

      if (!transfer.id?.trim()) {
        throw new Error("Stripe did not return a transfer id.");
      }

      return {
        providerTransferReference: transfer.id,
        providerStatus: transfer.status?.trim() || "created",
      };
    },
    async findPlatformTransferForPayout(input) {
      const amountMinorUnits = moneyToMinorUnits(input.amount);
      const query = new URLSearchParams({ transfer_group: `payout:${input.payoutId}`, limit: "100" });
      const listed = await stripeRequest<StripeListResponse<StripeListedTransfer>>(`/v1/transfers?${query}`, {
        method: "GET",
      });
      if (!Array.isArray(listed?.data) || listed.has_more !== false) {
        return { outcome: "unclear", reason: "Stripe's list of transfers for the payout is incomplete." };
      }
      if (listed.data.length === 0) {
        return { outcome: "none" };
      }
      if (listed.data.length > 1) {
        return { outcome: "unclear", reason: "Stripe has more than one transfer for the payout." };
      }
      const transfer: StripeListedTransfer = listed.data[0] ?? {};
      const destination = typeof transfer.destination === "string" ? transfer.destination : transfer.destination?.id;
      const providerTransferReference = transfer.id?.trim();
      if (
        !providerTransferReference ||
        transfer.metadata?.payout_id !== input.payoutId ||
        destination !== input.providerReference ||
        transfer.amount !== amountMinorUnits ||
        transfer.currency?.toLowerCase() !== input.currencyCode
      ) {
        return { outcome: "unclear", reason: "Stripe's transfer for the payout does not match it." };
      }
      if (transfer.reversed !== false || transfer.amount_reversed !== 0) {
        return { outcome: "unclear", reason: "Stripe's transfer for the payout was returned." };
      }
      return { outcome: "found", providerTransferReference, providerStatus: "created" };
    },
    async reversePlatformTransfer(input) {
      const amountMinorUnits = moneyToMinorUnits(input.amount);
      const transferPath = `/v1/transfers/${encodeURIComponent(input.providerTransferReference)}`;
      const transfer = await stripeRequest<StripeReversibleTransferResponse>(transferPath, { method: "GET" });
      if (transfer.id?.trim() !== input.providerTransferReference) {
        throw new Error("Stripe did not return the requested transfer.");
      }
      if (transfer.amount !== amountMinorUnits) {
        throw new Error("Stripe's transfer is for a different amount than the payout.");
      }
      if (amountMinorUnits > 0 && (transfer.amount_reversed ?? 0) >= amountMinorUnits) {
        return { providerReversalReference: transfer.reversals?.data?.[0]?.id?.trim() || transfer.id };
      }

      const reversal = await stripeRequest<StripeTransferReversalResponse>(`${transferPath}/reversals`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
        }),
        idempotencyKey: input.idempotencyKey,
      });

      if (!reversal.id?.trim()) {
        throw new Error("Stripe did not return a transfer reversal id.");
      }

      return { providerReversalReference: reversal.id };
    },
    async createConnectedAccountPayout(input) {
      const amountMinorUnits = moneyToMinorUnits(input.amount);
      await configureOnDemandPayouts(input.providerReference, `${input.idempotencyKey}:manual-payouts`);
      const payout = await stripeRequest<StripePayoutResponse>("/v1/payouts", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          currency: input.currencyCode,
          "metadata[funds_strategy]": "platform-held-on-demand-payout",
          "metadata[transfer_group]": `payout:${input.payoutId}`,
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
        }),
        idempotencyKey: input.idempotencyKey,
        stripeAccount: input.providerReference,
      });

      if (!payout.id?.trim()) {
        throw new Error("Stripe did not return a payout id.");
      }

      return {
        providerPayoutReference: payout.id,
        providerStatus: payout.status?.trim() || "pending",
      };
    },
    async findConnectedAccountPayoutForPayout(input) {
      const amountMinorUnits = moneyToMinorUnits(input.amount);
      const createdSince = Math.floor(Date.parse(input.createdSince) / 1000);
      if (!Number.isFinite(createdSince)) {
        throw new Error("The time to look for a payout from is not a date.");
      }
      const incomplete = {
        outcome: "unclear",
        reason: "Stripe's list of payouts for the account is incomplete.",
      } as const;
      const matches: StripeListedPayout[] = [];
      let startingAfter: string | null = null;
      for (let page = 0; ; page += 1) {
        if (page === PAYOUT_LOOKUP_PAGE_LIMIT) {
          return incomplete;
        }
        const query = new URLSearchParams({ "created[gte]": String(createdSince), limit: "100" });
        if (startingAfter) {
          query.set("starting_after", startingAfter);
        }
        const listed: StripeListResponse<StripeListedPayout> | null = await stripeRequest<
          StripeListResponse<StripeListedPayout>
        >(`/v1/payouts?${query}`, { method: "GET", stripeAccount: input.providerReference });
        if (!Array.isArray(listed?.data) || typeof listed.has_more !== "boolean") {
          return incomplete;
        }
        matches.push(...listed.data.filter((payout) => payout.metadata?.payout_id === input.payoutId));
        if (!listed.has_more) {
          break;
        }
        startingAfter = listed.data.at(-1)?.id?.trim() || null;
        if (!startingAfter) {
          return incomplete;
        }
      }
      if (matches.length === 0) {
        return { outcome: "none" };
      }
      if (matches.length > 1) {
        return { outcome: "unclear", reason: "Stripe has more than one payout carrying this payout's marker." };
      }
      const payout: StripeListedPayout = matches[0] ?? {};
      const providerPayoutReference = payout.id?.trim();
      if (
        !providerPayoutReference ||
        payout.amount !== amountMinorUnits ||
        payout.currency?.toLowerCase() !== input.currencyCode
      ) {
        return { outcome: "unclear", reason: "Stripe's payout carrying this payout's marker does not match it." };
      }
      return { outcome: "found", providerPayoutReference, providerStatus: payout.status?.trim() || "pending" };
    },
    async retrieveConnectedAccountPayout(input, options = {}) {
      const payout = await stripeRequest<StripePayoutResponse & StripeListedPayout>(
        `/v1/payouts/${encodeURIComponent(input.providerPayoutReference)}`,
        {
          method: "GET",
          stripeAccount: input.providerReference,
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );

      if (!payout.id?.trim()) {
        throw new Error("Stripe did not return a payout id.");
      }

      return {
        providerPayoutReference: payout.id,
        providerStatus: payout.status?.trim() || "pending",
        ...reportedPayoutMoney(payout),
        payoutId: metadataValue(payout, "payout_id"),
        failureCode: payout.failure_code?.trim() || null,
        failureMessage: payout.failure_message?.trim() || null,
      };
    },
    async parseMoneyMovementWebhook(input) {
      const event = readStripeWebhookEvent<StripeEventEnvelope>(input, webhookSecrets, webhookToleranceSeconds);
      const object = event.data?.object;

      if (event.type && accountStrategy.handlesReadinessWebhook(event.type)) {
        const providerReference = accountReferenceFromReadinessWebhook(event, object);
        if (!providerReference) {
          throw new ProviderWebhookError(
            "schema-mismatch",
            "Stripe readiness webhook is missing its provider account reference.",
            event.id,
            event.type,
            false,
          );
        }
        const readiness = mapAccountReadiness(await accountStrategy.retrieveAccount(providerReference));

        return {
          kind: "payout-readiness-updated",
          providerEventId: providerEventIdFromEvent(event, providerReference),
          providerReference,
          readiness,
          occurredAt: stripeEventOccurredAt(event),
        } satisfies MoneyMovementWebhookEvent;
      }

      if (!object || typeof object !== "object") {
        throw new ProviderWebhookError(
          "schema-mismatch",
          "Stripe money-movement webhook object is missing.",
          event.id,
          event.type,
          false,
        );
      }

      const occurredAt = stripeEventOccurredAt(event);

      if (event.type === "payout.paid") {
        const providerPayoutReference = String(object.id ?? "").trim();
        if (!providerPayoutReference) {
          return null;
        }
        return {
          kind: "payout-completed",
          providerEventId: providerEventIdFromEvent(event, providerPayoutReference),
          payoutId: metadataValue(object, "payout_id") as Extract<
            MoneyMovementWebhookEvent,
            { kind: "payout-completed" }
          >["payoutId"],
          providerPayoutReference,
          providerStatus: String(object.status ?? "paid"),
          ...reportedPayoutMoney(object),
          occurredAt,
        } satisfies MoneyMovementWebhookEvent;
      }

      if (event.type === "payout.failed") {
        const providerPayoutReference = String(object.id ?? "").trim();
        if (!providerPayoutReference) {
          return null;
        }
        return {
          kind: "payout-failed",
          providerEventId: providerEventIdFromEvent(event, providerPayoutReference),
          payoutId: metadataValue(object, "payout_id") as Extract<
            MoneyMovementWebhookEvent,
            { kind: "payout-failed" }
          >["payoutId"],
          providerPayoutReference,
          providerStatus: String(object.status ?? "failed"),
          ...reportedPayoutMoney(object),
          failureCode: typeof object.failure_code === "string" ? object.failure_code : null,
          failureMessage: typeof object.failure_message === "string" ? object.failure_message : null,
          occurredAt,
        } satisfies MoneyMovementWebhookEvent;
      }

      throw new ProviderWebhookError(
        "unknown-event",
        "Stripe money-movement webhook event type is not supported.",
        event.id,
        event.type,
        false,
      );
    },
  };
}

// Declared after the gateway so that the line positions other documents cite above stay where they are.
import { typedUlidTime } from "@chase-sets/primitives/typed-ids";

type StripeListResponse<T> = Readonly<{
  data?: readonly T[];
  has_more?: boolean;
}>;

type StripeListedTransfer = Readonly<{
  id?: string;
  amount?: number;
  amount_reversed?: number;
  reversed?: boolean;
  currency?: string;
  destination?: string | Readonly<{ id?: string }> | null;
  metadata?: Readonly<Record<string, string>> | null;
}>;

type StripeListedPayout = Readonly<{
  id?: string;
  amount?: number;
  currency?: string;
  status?: string | null;
  metadata?: Readonly<Record<string, string>> | null;
}>;

type StripeListedAccount = Readonly<{ id?: string; metadata?: Readonly<Record<string, string>> | null }>;

/**
 * How long the lookup of an owner's account may take. The seller's page waits 10 seconds for payout setup, and eight
 * more requests to Stripe usually follow one another in it: create the account and read it, set its payout schedule
 * and its email address, read it again and open the setup session. Reading an account takes two requests on v2.
 */
const ACCOUNT_LOOKUP_TIME_LIMIT_MS = 4_000;

/** A list that Stripe never ends must not go on for as long as its answers are quick. */
const ACCOUNT_LOOKUP_PAGE_LIMIT = 100;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long a repeated creation surely gets the first one's account back. Stripe keeps an idempotency key for 24 hours
 * on Accounts v1 and for 30 days on v2 (https://docs.stripe.com/api-v2-overview#idempotency).
 */
const CREATION_KEY_KEPT_MS: Readonly<Record<StripeConnectAccountsApi, number>> = {
  v1: 23 * HOUR_MS,
  v2: 29 * 24 * HOUR_MS,
};

/**
 * One Stripe account per owner. No Stripe account is older than its owner, so while the owner is younger than Stripe's
 * memory of the creation key, the key alone keeps a second one away. After that the accounts Stripe has are read first,
 * for as long as the seller can wait. Then an account is made even if there was more to read: one that was made earlier
 * and never recorded has not been paid by us, so a second one does less harm than a seller who can't set up payouts.
 */
async function ensureOneAccount(
  input: Parameters<MoneyMovementGateway["ensurePayoutAccount"]>[0],
  accountsApi: StripeConnectAccountsApi,
  strategy: StripeConnectAccountApiStrategy,
  request: <T>(path: string, init: RequestInit) => Promise<T>,
): Promise<ProviderPayoutReadiness> {
  const ownerSince = typedUlidTime(input.accountId);
  const find = () => findOwnersAccount(input.accountId, ownerSince, strategy, request);

  if (ownerSince === null || Math.abs(Date.now() - ownerSince) >= CREATION_KEY_KEPT_MS[accountsApi]) {
    const { account, complete } = await find();
    if (account) {
      return account;
    }
    if (!complete) {
      await input.onAccountLookupIncomplete?.();
    }
    return strategy.ensurePayoutAccount(input);
  }

  try {
    return await strategy.ensurePayoutAccount(input);
  } catch (error) {
    // Stripe also answers with an error when the first creation carried another email address, or repeats an old one.
    if (!(error instanceof ProviderAdapterError) || error.providerStatus === undefined) {
      throw error;
    }
    const { account } = await find().catch((lookupError: unknown) => {
      // An unclear owner is for staff to settle. A lookup that Stripe did not answer says nothing new.
      throw lookupError instanceof ProviderAccountOwnerError ? lookupError : error;
    });
    if (!account) {
      throw error;
    }
    return account;
  }
}

/**
 * The Stripe account created for this owner, or null when none was found, and whether all accounts were read. Refuses
 * when there are several, or when Stripe's answer can't be read.
 */
async function findOwnersAccount(
  accountId: string,
  ownerSince: number | null,
  strategy: StripeConnectAccountApiStrategy,
  request: <T>(path: string, init: RequestInit) => Promise<T>,
): Promise<Readonly<{ account: ProviderPayoutReadiness | null; complete: boolean }>> {
  const { references, complete } = await listOwnersAccounts(accountId, ownerSince, request);
  // A closed (v2) or deleted (v1) account can't be paid, so it is not the owner's account.
  const accounts: readonly (StripeAccountResponse & Readonly<{ deleted?: boolean }>)[] = await Promise.all(
    references.map((reference) => strategy.retrieveAccount(reference)),
  );
  const [account, ...others] = accounts.filter(({ closed, deleted }) => closed !== true && deleted !== true);
  if (others.length > 0) {
    throw new ProviderAccountOwnerError("provider_account_owner_unclear");
  }
  if (!account) {
    return { account: null, complete };
  }
  // The list only led here. The answer that gets recorded has to name the owner itself.
  const readiness = mapAccountReadiness(account);
  if (readiness.ownerAccountId !== accountId) {
    throw new ProviderAccountOwnerError();
  }
  return { account: readiness, complete };
}

/**
 * The references of the Stripe accounts that name this owner, and whether the list was read to its end. It is the v1
 * list whichever Accounts API is in use: its pages hold 100 accounts and can start at a date; those of the v2 list hold
 * 20 and can't. That the v1 list has the accounts made through v2, with their metadata, was observed in Stripe's test
 * mode (API version 2026-10-28.endive, December 2026). Stripe does not document it.
 */
async function listOwnersAccounts(
  accountId: string,
  ownerSince: number | null,
  request: <T>(path: string, init: RequestInit) => Promise<T>,
): Promise<Readonly<{ references: readonly string[]; complete: boolean }>> {
  const unclear = () => new ProviderAccountOwnerError("provider_account_owner_unclear");
  const query = new URLSearchParams({ limit: "100" });
  if (ownerSince !== null) {
    // A day earlier, in case the clocks differ. There is no upper bound: v1 and v2 may date one account differently.
    query.set("created[gte]", String(Math.floor((ownerSince - 24 * HOUR_MS) / 1000)));
  }
  const references: string[] = [];
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), ACCOUNT_LOOKUP_TIME_LIMIT_MS);
  try {
    for (let page = 1; ; page += 1) {
      const listed: StripeListResponse<StripeListedAccount> | null = await request<
        StripeListResponse<StripeListedAccount>
      >(`/v1/accounts?${query}`, { method: "GET", signal: limit.signal });
      if (!Array.isArray(listed?.data) || typeof listed.has_more !== "boolean") {
        throw unclear();
      }
      for (const account of listed.data as readonly StripeListedAccount[]) {
        if (account.metadata?.[OWNER_METADATA_KEY]?.trim() === accountId) {
          const reference = account.id?.trim();
          if (!reference) {
            throw unclear();
          }
          references.push(reference);
        }
      }
      if (!listed.has_more) {
        return { references, complete: true };
      }
      const last = listed.data.at(-1)?.id?.trim();
      if (!last) {
        throw unclear();
      }
      if (page === ACCOUNT_LOOKUP_PAGE_LIMIT) {
        return { references, complete: false };
      }
      query.set("starting_after", last);
    }
  } catch (error) {
    if (limit.signal.aborted && error === limit.signal.reason) {
      return { references, complete: false };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The amount and currency of a payout as Stripe reports it. Null where it does not say. */
function reportedPayoutMoney(payout: Readonly<{ amount?: unknown; currency?: unknown }>) {
  return {
    amount: Number.isSafeInteger(payout.amount) ? moneyFromMinorUnits(payout.amount as number) : null,
    currencyCode: typeof payout.currency === "string" ? payout.currency.trim().toLowerCase() || null : null,
  };
}

/** How many pages of an account's payouts a lookup reads before it gives up and reports the answer unclear. */
const PAYOUT_LOOKUP_PAGE_LIMIT = 10;

/**
 * The only Stripe codes that close a payout for good. Each one names something about the seller's own payout
 * account that only the seller can change. Every other code stays open, including ones Stripe adds later and ones
 * that can come from how the platform itself is set up.
 */
const STRIPE_CODES_ONLY_THE_SELLER_CAN_RESOLVE: ReadonlySet<string> = new Set([
  "bank_account_unusable",
  "insufficient_capabilities_for_transfer",
  "payouts_not_allowed",
]);

/**
 * The adapter error for a request Stripe refused. The refusal is definite only when Stripe answered that the request
 * is invalid for one of the reasons listed above. Anything else, including an answer without a reason code or with
 * one this list does not know, may be tried again.
 */
function stripeAdapterError(
  category: ConstructorParameters<typeof ProviderAdapterError>[0],
  message: string,
  answer: Readonly<{ status: number; body: unknown }>,
) {
  const error =
    typeof answer.body === "object" && answer.body !== null && "error" in answer.body
      ? (answer.body as Readonly<{ error?: Readonly<{ type?: unknown; code?: unknown }> | null }>).error
      : null;
  const definiteRefusal =
    answer.status === 400 &&
    error?.type === "invalid_request_error" &&
    typeof error.code === "string" &&
    STRIPE_CODES_ONLY_THE_SELLER_CAN_RESOLVE.has(error.code);
  return new ProviderAdapterError(category, message, answer.status, definiteRefusal);
}
