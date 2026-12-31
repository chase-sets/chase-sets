import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { ProviderAccountOwnerError, type ProviderPayoutReadiness } from "@chase-sets/money-movement";
import { createPayoutReadinessRuntime } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const seller = "acc_seller" as never;
const refusal = "Payout setup isn't available right now.";
const mismatch = "provider_account_owner_mismatch";

/** One provider with its accounts and their owners, and one store. `pages` holds what each account's page shows. */
function setup(
  options: Readonly<{ owners?: Record<string, string | null>; pages?: Record<string, string>; created?: string }> = {},
) {
  const owners: Record<string, string | null> = { ...options.owners };
  const pages: Record<string, string> = { ...options.pages };
  const streams = new Map<string, unknown[]>();
  const operations: Record<string, unknown>[] = [];
  let position = 0;

  const readiness = (providerReference: string): ProviderPayoutReadiness => ({
    providerReference,
    ownerAccountId: owners[providerReference] ?? null,
    contactEmail: "owner@example.test",
    onboardingStatus: "complete",
    transferCapabilityStatus: "active",
    payoutCapabilityStatus: "active",
    payoutDestinationStatus: "ready",
    payoutDestinationFingerprint: "ba_owner",
    payoutAccountDashboard: "none",
    lossesCollector: "application",
    feesCollector: "application",
    requirementsCollector: "application",
    blockingRequirements: [],
    advisoryRequirements: [],
    disabledReason: null,
    requirementsDeadline: null,
  });
  const opened = (input: { providerReference: string }) => ({
    providerReference: input.providerReference,
    clientSecret: "secret",
    url: "https://connect.stripe.test/x",
    expiresAt: null,
    components: [],
    readiness: readiness(input.providerReference),
  });
  const gateway = {
    providerName: "stripe",
    ensurePayoutAccount: vi.fn(async (input: { accountId: string }) => {
      const reference = options.created ?? "acct_new";
      if (!(reference in owners)) owners[reference] = input.accountId;
      return readiness(reference);
    }),
    refreshPayoutReadiness: vi.fn(async (input: { providerReference: string }) => readiness(input.providerReference)),
    createPayoutSetupSession: vi.fn(async (input: { providerReference: string }) => opened(input)),
    createPayoutSetupLink: vi.fn(async (input: { providerReference: string }) => opened(input)),
    createPayoutAccountManagementSession: vi.fn(async (input: { providerReference: string }) => opened(input)),
    createPayoutNotificationBannerSession: vi.fn(async (input: { providerReference: string }) => opened(input)),
  };
  const eventStore = {
    appendToStream: vi.fn(async (input: { streamId: string; events: { eventType: string; payload: unknown }[] }) => {
      const existing = streams.get(input.streamId) ?? [];
      const stored = input.events.map((event, index) => ({
        eventId: `evt_${++position}`,
        streamId: input.streamId,
        streamVersion: existing.length + index + 1,
        globalPosition: String(position),
        tenantId: "tnt_test",
        eventType: event.eventType,
        payload: event.payload,
        metadata: {},
        occurredAt: "2026-05-01T00:00:00.000Z",
        recordedAt: "2026-05-01T00:00:00.000Z",
        performedByUserId: "usr_test",
        forAccountId: "acc_seller",
      }));
      streams.set(input.streamId, [...existing, ...stored]);
      return stored;
    }),
    readStream: vi.fn(async (input: { streamId: string }) => streams.get(input.streamId) ?? []),
    readAll: vi.fn(async () => [...streams.values()].flat()),
  };
  const services = createPayoutReadinessRuntime({
    eventStore: eventStore as never,
    commit: (append) => eventStore.appendToStream(append as never) as never,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: {
      query: async (sql: string, [value]: [string]) => ({
        rows: Object.entries(pages)
          .filter(([account, reference]) => (sql.includes("WHERE provider_reference") ? reference : account) === value)
          .map(([account, reference]) => ({
            account_id: account,
            status: "ready",
            provider_reference: reference,
            missing_requirements: [],
          })),
      }),
    } as never,
    moneyMovementGateway: gateway as never,
    operationsRecorder: { record: (event) => void operations.push(event) },
  });
  /** The provider account each stream recorded, in order. */
  const recorded = () =>
    eventStore.appendToStream.mock.calls.flatMap(([input]) =>
      input.events.map((event) => {
        const payload = event.payload as { accountId: string; providerReference: string };
        return [payload.accountId, payload.providerReference];
      }),
    );
  const webhook = (providerReference: string) =>
    services.recordProviderReadinessFromWebhook(
      { providerReference, ownerAccountId: readiness(providerReference).ownerAccountId },
      context,
    );
  return { services, gateway, eventStore, operations, recorded, webhook };
}

describe("the key a hosted setup link is created with", () => {
  const other = "acc_other" as never;
  const target = { contactEmail: "me@example.test", returnUrl: "https://a.test", refreshUrl: "https://a.test" };
  /** The keys the provider was given for links to these accounts, each asked for with this key. */
  async function linkKeys(...asked: (readonly [accountId: never, idempotencyKey: string])[]) {
    const { services, gateway } = setup({ pages: { acc_seller: "acct_mine", acc_other: "acct_other" } });
    gateway.refreshPayoutReadiness.mockImplementation(async (input) => ({
      ...(await gateway.ensurePayoutAccount({ accountId: "acc_unused" })),
      providerReference: input.providerReference,
      ownerAccountId: null,
    }));
    for (const [accountId, idempotencyKey] of asked)
      await services.createHostedPayoutSetupLink({ ...target, accountId, idempotencyKey }, context);
    return gateway.createPayoutSetupLink.mock.calls.map(
      ([input]) => (input as unknown as { idempotencyKey: string }).idempotencyKey,
    );
  }

  it("names the seller's account and holds only a digest of the caller's key", async () => {
    const digest = createHash("sha256").update("link").digest("hex");
    expect(await linkKeys([seller, "link"])).toEqual([`settlement:payout-account:acc_seller:hosted-setup:${digest}`]);
  });

  it("is the same when a call is repeated, and another for another key or another seller", async () => {
    const [first, repeated, otherKey, otherSeller] = await linkKeys(
      [seller, "link"],
      [seller, "link"],
      [seller, "link-2"],
      [other, "link"],
    );
    expect(repeated).toBe(first);
    expect(new Set([first, otherKey, otherSeller]).size).toBe(3);
  });

  it("is never the key of another call, whatever key the caller chose", async () => {
    const reserved = "settlement:payout-account:acc_other";
    const keys = await linkKeys(
      [seller, reserved],
      [seller, `${reserved}:contact-email`],
      [seller, `${reserved}:hosted-setup:${createHash("sha256").update("link").digest("hex")}`],
    );
    for (const key of keys) expect(key).toMatch(/^settlement:payout-account:acc_seller:hosted-setup:[0-9a-f]{64}$/);
  });

  it("leaves room for the provider's limit of 255 characters", async () => {
    const [key] = await linkKeys([seller, "k".repeat(200)]);
    expect(`${key}:contact-email`.length).toBeLessThanOrEqual(255);
  });
});
describe("payout provider account ownership", () => {
  it("does not read or record a provider account a request names when none is on record", async () => {
    const { services, gateway, recorded } = setup({ owners: { acct_other: "acc_other" } });

    const row = await services.refreshProviderReadiness(
      { accountId: seller, providerReference: "acct_other" },
      context,
    );

    expect(row.provider_reference).toBe("acct_new");
    expect(gateway.refreshPayoutReadiness).not.toHaveBeenCalled();
    expect(recorded()).toEqual([["acc_seller", "acct_new"]]);
  });

  it("refuses a request that names another provider account than the one on record", async () => {
    const { services, gateway, recorded } = setup({ pages: { acc_seller: "acct_mine" } });

    await expect(
      services.refreshProviderReadiness({ accountId: seller, providerReference: "acct_other" }, context),
    ).rejects.toMatchObject({ code: "provider_reference_mismatch" });
    expect(gateway.refreshPayoutReadiness).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
  });

  it("uses the account's own events in every call while its page is behind", async () => {
    const { services, gateway, recorded } = setup();
    await services.createPayoutSetupSession({ accountId: seller }, context);
    expect(gateway.ensurePayoutAccount).toHaveBeenCalledTimes(1);

    await services.refreshProviderReadiness({ accountId: seller, providerReference: "acct_new" }, context);
    await services.createPayoutSetupSession({ accountId: seller }, context);
    await services.createHostedPayoutSetupLink(
      { accountId: seller, returnUrl: "https://a.test", refreshUrl: "https://a.test", idempotencyKey: "link" },
      context,
    );
    await services.createPayoutAccountManagementSession(
      { accountId: seller, authenticatedAt: new Date().toISOString() },
      context,
    );
    await services.createPayoutNotificationBannerSession({ accountId: seller });
    await expect(
      services.refreshProviderReadiness({ accountId: seller, providerReference: "acct_other" }, context),
    ).rejects.toMatchObject({ code: "provider_reference_mismatch" });

    expect(gateway.ensurePayoutAccount).toHaveBeenCalledTimes(1);
    expect(new Set(recorded().map(([, reference]) => reference))).toEqual(new Set(["acct_new"]));
  });

  it("refuses a recorded provider account the provider gives another owner, before it is opened or changed", async () => {
    const { services, gateway, recorded, operations } = setup({
      owners: { acct_other: "acc_other" },
      pages: { acc_seller: "acct_other" },
    });

    await expect(services.refreshProviderReadiness({ accountId: seller }, context)).rejects.toThrow(refusal);
    await expect(
      services.createPayoutSetupSession({ accountId: seller, contactEmail: "me@example.test" }, context),
    ).rejects.toThrow(refusal);
    await expect(
      services.createHostedPayoutSetupLink(
        {
          accountId: seller,
          contactEmail: "me@example.test",
          returnUrl: "https://a.test",
          refreshUrl: "https://a.test",
          idempotencyKey: "link",
        },
        context,
      ),
    ).rejects.toThrow(refusal);

    // The gateway writes the contact email in these two calls, so neither may be reached.
    expect(gateway.createPayoutSetupSession).not.toHaveBeenCalled();
    expect(gateway.createPayoutSetupLink).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
    expect(operations.map((operation) => [operation.kind, operation.safeCategory])).toEqual([
      ["payout-readiness-refresh-failed", mismatch],
      ["payout-setup-session-failed", mismatch],
      ["payout-setup-session-failed", mismatch],
    ]);
  });

  it("counts an account that was made before the provider's accounts could all be read, and records it", async () => {
    const { services, gateway, recorded, operations } = setup();
    const ensure = gateway.ensurePayoutAccount.getMockImplementation()!;
    gateway.ensurePayoutAccount.mockImplementation(async (input) => {
      await (input as { onAccountLookupIncomplete?: () => Promise<void> }).onAccountLookupIncomplete?.();
      return ensure(input);
    });

    await services.createPayoutSetupSession({ accountId: seller }, context);

    expect(operations.map((operation) => [operation.kind, operation.accountId, operation.safeCategory])).toEqual([
      ["payout-account-lookup-incomplete", "acc_seller", "provider_account_lookup_incomplete"],
      ["payout-setup-session-created", "acc_seller", undefined],
    ]);
    expect(new Set(recorded().map(([, reference]) => reference))).toEqual(new Set(["acct_new"]));
  });

  it("names the refusal when the provider account can't be managed or shown for another owner", async () => {
    const { services, gateway, operations } = setup({ pages: { acc_seller: "acct_other" } });
    gateway.createPayoutAccountManagementSession.mockRejectedValue(new ProviderAccountOwnerError());
    gateway.createPayoutNotificationBannerSession.mockRejectedValue(new ProviderAccountOwnerError());

    await expect(
      services.createPayoutAccountManagementSession(
        { accountId: seller, authenticatedAt: new Date().toISOString() },
        context,
      ),
    ).rejects.toThrow(refusal);
    await expect(services.createPayoutNotificationBannerSession({ accountId: seller })).rejects.toThrow(refusal);
    expect(operations.map((operation) => [operation.kind, operation.safeCategory])).toEqual([
      ["payout-account-management-session-failed", mismatch],
      ["payout-notification-banner-session-failed", mismatch],
    ]);
  });

  it("records a provider account without an owner only where it is already on record", async () => {
    const first = setup({ created: "acct_unnamed", owners: { acct_unnamed: null } });
    await expect(first.services.refreshProviderReadiness({ accountId: seller }, context)).rejects.toThrow(refusal);
    expect(first.recorded()).toEqual([]);

    const known = setup({ pages: { acc_seller: "acct_unnamed" } });
    await known.services.refreshProviderReadiness({ accountId: seller }, context);
    await known.webhook("acct_unnamed");
    expect(known.recorded()).toEqual([
      ["acc_seller", "acct_unnamed"],
      ["acc_seller", "acct_unnamed"],
    ]);
  });

  it("refuses a provider update for an account that is not the owner", async () => {
    const { webhook, recorded, operations } = setup({
      owners: { acct_other: "acc_other" },
      pages: { acc_seller: "acct_other" },
    });

    await expect(webhook("acct_other")).resolves.toBe("refused");
    expect(recorded()).toEqual([]);
    expect(operations).toEqual([
      expect.objectContaining({
        kind: "payout-readiness-webhook-refused",
        accountId: "acc_seller",
        safeCategory: mismatch,
      }),
    ]);
  });

  it("gives a provider update to the owner when two accounts have the provider account on record", async () => {
    const { webhook, recorded } = setup({
      owners: { acct_shared: "acc_owner" },
      pages: { acc_seller: "acct_shared", acc_owner: "acct_shared" },
    });

    await expect(webhook("acct_shared")).resolves.toMatchObject({ accountId: "acc_owner" });
    expect(recorded()).toEqual([["acc_owner", "acct_shared"]]);
  });
});
