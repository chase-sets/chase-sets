import { describe, expect, it, vi } from "vitest";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { Hono } from "hono";
import { ProviderAdapterError, ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { createMcpRoutes } from "@chase-sets/platform-runtime/mcp";
import { ProviderAccountOwnerError, type ProviderPayoutReadiness } from "@chase-sets/money-movement";
import { createSettlementPayoutReadinessMcpHandlers } from "./mcp";
import type { PayoutReadinessCommit } from "./readiness-commit";
import { createPayoutReadinessRuntime, PayoutAccountManagementError, type PayoutReadinessServices } from "./runtime";

/**
 * A session-authentication moment inside the default 15-minute
 * account-management step-up window. Derived from the clock the runtime reads
 * so the fixture cannot silently age past the window.
 */
function freshAuthenticatedAt(minutesAgo = 1) {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_seller" as never,
  },
};

function createEventStore() {
  let globalPosition = 0;
  const streams = new Map<string, unknown[]>();
  return {
    appendToStream: vi.fn(
      async (input: { streamId: string; events: readonly { eventType: string; payload: unknown }[] }) => {
        const existing = streams.get(input.streamId) ?? [];
        const stored = input.events.map((event, index) => {
          globalPosition += 1;
          return {
            eventId: `evt_${globalPosition}`,
            streamId: input.streamId,
            streamVersion: existing.length + index + 1,
            globalPosition: String(globalPosition),
            tenantId: "tnt_test",
            eventType: event.eventType,
            payload: event.payload,
            metadata: {},
            occurredAt: "2026-05-01T00:00:00.000Z",
            recordedAt: "2026-05-01T00:00:00.000Z",
            performedByUserId: "usr_test",
            forAccountId: "acc_seller",
          };
        });
        streams.set(input.streamId, [...existing, ...stored]);
        return stored;
      },
    ),
    readStream: vi.fn(async (input: { streamId: string }) => streams.get(input.streamId) ?? []),
    readAll: vi.fn(async () => [...streams.values()].flat()),
  };
}

/** The store and what commits to it; the notices it is given are kept in `notices`. */
function storedIn(eventStore: ReturnType<typeof createEventStore>, notices: unknown[] = []) {
  return {
    eventStore: eventStore as never,
    commit: (async (append, notice) => {
      const stored = await eventStore.appendToStream(append);
      if (notice) notices.push(notice);
      return stored;
    }) as (...args: Parameters<PayoutReadinessCommit>) => Promise<never>,
  };
}

/** Puts a provider account on the seller's record, as an earlier answer of the provider would have. */
function recordEarlier(
  services: PayoutReadinessServices,
  recorded: Readonly<{ providerReference: string; contactEmail?: string; payoutDestinationFingerprint?: string }>,
) {
  return services.commandHandler({
    streamId: "settlement.payout-readiness-acc_seller",
    command: {
      type: "RecordPayoutReadiness",
      accountId: "acc_seller" as never,
      status: "pending",
      recordedAt: "2026-06-01T17:00:00.000Z",
      ...recorded,
    },
    context,
  });
}

describe("payout readiness runtime", () => {
  it("creates embedded payout setup sessions with provider-neutral components", async () => {
    const setupKeys: string[] = [];
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(async () => ({
        providerReference: "acct_123",
        ownerAccountId: "acc_seller",
        onboardingStatus: "pending",
        transferCapabilityStatus: "active",
        payoutCapabilityStatus: "pending",
        payoutDestinationStatus: "pending",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: ["external_account"],
        advisoryRequirements: [],
        disabledReason: null,
        requirementsDeadline: null,
      })),
      refreshPayoutReadiness: vi.fn(),
      createPayoutSetupSession: vi.fn(async (input: { idempotencyKey: string }) => {
        setupKeys.push(input.idempotencyKey);
        return {
          providerReference: "acct_123",
          clientSecret: "provider_session_secret",
          expiresAt: "2026-06-01T15:00:00.000Z",
          components: ["payout-setup"],
          readiness: {
            providerReference: "acct_123",
            ownerAccountId: "acc_seller",
            onboardingStatus: "pending",
            transferCapabilityStatus: "active",
            payoutCapabilityStatus: "pending",
            payoutDestinationStatus: "pending",
            payoutAccountDashboard: "none",
            lossesCollector: "application",
            feesCollector: "application",
            requirementsCollector: "application",
            blockingRequirements: ["external_account"],
            advisoryRequirements: [],
            disabledReason: null,
            requirementsDeadline: null,
          },
        };
      }),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(
      services.createPayoutSetupSession(
        { accountId: "acc_seller" as never, contactEmail: "seller@example.test" },
        context,
      ),
    ).resolves.toEqual({
      clientSecret: "provider_session_secret",
      providerReference: "acct_123",
      expiresAt: "2026-06-01T15:00:00.000Z",
      components: ["payout-setup"],
      readiness: expect.objectContaining({
        account_id: "acc_seller",
        status: "pending",
        provider_reference: "acct_123",
        missing_requirements: ["external_account"],
      }),
    });
    expect(setupKeys).toHaveLength(1);
    expect(setupKeys[0]).toMatch(/^settlement:payout-account:acc_seller:embedded-setup:setup_/);
    expect(moneyMovementGateway.ensurePayoutAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        contactEmail: "seller@example.test",
      }),
    );
    expect(moneyMovementGateway.createPayoutSetupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        providerReference: "acct_123",
        contactEmail: "seller@example.test",
      }),
    );
    expect(JSON.stringify(eventStore.appendToStream.mock.calls)).not.toContain("provider_session_secret");
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-setup-session-created",
        accountId: "acc_seller",
        setupSurface: "embedded-payout-setup",
        providerReference: "acct_123",
        readinessStatus: "pending",
        missingRequirementCount: 1,
      }),
    );
    expect(JSON.stringify(operationEvents)).not.toContain("provider_session_secret");
  });

  it("passes contact email into setup sessions for existing provider accounts", async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            account_id: "acc_seller",
            status: "pending",
            missing_requirements: ["external_account"],
            provider_reference: "acct_existing",
            onboarding_status: "pending",
            transfer_capability_status: "active",
            payout_capability_status: "pending",
            payout_destination_status: "missing",
            payout_account_dashboard: "none",
            losses_collector: "application",
            fees_collector: "application",
            requirements_collector: "application",
            updated_at: "2026-06-01T16:00:00.000Z",
          },
        ],
      })),
    };
    const readiness: ProviderPayoutReadiness = {
      providerReference: "acct_existing",
      ownerAccountId: "acc_seller",
      onboardingStatus: "pending",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: ["external_account"],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(async () => readiness),
      createPayoutSetupSession: vi.fn(async () => ({
        providerReference: "acct_existing",
        clientSecret: "provider_session_secret",
        expiresAt: null,
        components: ["payout-setup"],
        readiness,
      })),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
    });

    await expect(
      services.createPayoutSetupSession(
        { accountId: "acc_seller" as never, contactEmail: "seller@example.test" },
        context,
      ),
    ).resolves.toMatchObject({
      providerReference: "acct_existing",
      components: ["payout-setup"],
    });
    expect(moneyMovementGateway.refreshPayoutReadiness).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        providerReference: "acct_existing",
      }),
    );
    expect(moneyMovementGateway.ensurePayoutAccount).not.toHaveBeenCalled();
    expect(moneyMovementGateway.createPayoutSetupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        providerReference: "acct_existing",
        contactEmail: "seller@example.test",
      }),
    );
  });

  it("creates fresh embedded account management sessions instead of replaying expired provider secrets", async () => {
    const managementKeys: string[] = [];
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            account_id: "acc_seller",
            status: "ready",
            missing_requirements: [],
            provider_reference: "acct_existing",
            onboarding_status: "complete",
            transfer_capability_status: "active",
            payout_capability_status: "active",
            payout_destination_status: "verified",
            payout_account_dashboard: "none",
            losses_collector: "application",
            fees_collector: "application",
            requirements_collector: "application",
            updated_at: "2026-06-01T16:00:00.000Z",
          },
        ],
      })),
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(),
      createPayoutSetupSession: vi.fn(),
      createPayoutAccountManagementSession: vi.fn(async (input: { idempotencyKey: string }) => {
        managementKeys.push(input.idempotencyKey);
        return {
          providerReference: "acct_existing",
          clientSecret: `provider_management_secret_${managementKeys.length}`,
          expiresAt: "2026-06-01T15:00:00.000Z",
          components: ["payout-account-management"],
        };
      }),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(
      services.createPayoutAccountManagementSession(
        { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt() },
        context,
      ),
    ).resolves.toMatchObject({
      providerReference: "acct_existing",
      clientSecret: "provider_management_secret_1",
      components: ["payout-account-management"],
    });
    await expect(
      services.createPayoutAccountManagementSession(
        { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt() },
        context,
      ),
    ).resolves.toMatchObject({
      providerReference: "acct_existing",
      clientSecret: "provider_management_secret_2",
      components: ["payout-account-management"],
    });

    expect(managementKeys).toHaveLength(2);
    expect(managementKeys[0]).toMatch(/^settlement:payout-account:acc_seller:embedded-manage:manage_/);
    expect(managementKeys[1]).toMatch(/^settlement:payout-account:acc_seller:embedded-manage:manage_/);
    expect(managementKeys[1]).not.toBe(managementKeys[0]);
    expect(operationEvents).toEqual([
      expect.objectContaining({
        kind: "payout-account-management-session-created",
        accountId: "acc_seller",
        setupSurface: "embedded-account-management",
        providerReference: "acct_existing",
      }),
      expect.objectContaining({
        kind: "payout-account-management-session-created",
        accountId: "acc_seller",
        setupSurface: "embedded-account-management",
        providerReference: "acct_existing",
      }),
    ]);
    expect(JSON.stringify(operationEvents)).not.toContain("provider_management_secret");
  });

  describe("embedded account management step-up", () => {
    function createManagementServices(options: Readonly<{ providerReference?: string | null }> = {}) {
      const operationEvents: Record<string, unknown>[] = [];
      const moneyMovementGateway = {
        providerName: "stripe",
        ensurePayoutAccount: vi.fn(),
        refreshPayoutReadiness: vi.fn(),
        createPayoutSetupSession: vi.fn(),
        createPayoutAccountManagementSession: vi.fn(async () => ({
          providerReference: options.providerReference ?? "acct_existing",
          clientSecret: "provider_management_secret",
          expiresAt: "2026-06-01T15:00:00.000Z",
          components: ["payout-account-management"],
        })),
        retrievePlatformBalance: vi.fn(),
        transferPlatformBalanceToConnectedAccount: vi.fn(),
        reversePlatformTransfer: vi.fn(),
        createConnectedAccountPayout: vi.fn(),
        retrieveConnectedAccountPayout: vi.fn(),
        parseMoneyMovementWebhook: vi.fn(),
      };
      const rows =
        options.providerReference === null
          ? []
          : [
              {
                account_id: "acc_seller",
                status: "restricted",
                missing_requirements: ["external_account"],
                provider_reference: options.providerReference ?? "acct_existing",
                onboarding_status: "pending",
                transfer_capability_status: "inactive",
                payout_capability_status: "inactive",
                payout_destination_status: "missing",
                payout_account_dashboard: "none",
                losses_collector: "application",
                fees_collector: "application",
                requirements_collector: "application",
                updated_at: "2026-06-01T16:00:00.000Z",
              },
            ];
      const db = { query: vi.fn(async () => ({ rows })) };
      const services = createPayoutReadinessRuntime({
        ...storedIn(createEventStore()),
        checkpointStore: {
          loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
          saveCheckpoint: vi.fn(async () => {}),
        },
        db: db as never,
        moneyMovementGateway: moneyMovementGateway as never,
        operationsRecorder: {
          record: (event) => {
            operationEvents.push(event);
          },
        },
      });
      return { services, moneyMovementGateway, operationEvents, db };
    }

    async function captureRefusal(call: Promise<unknown>): Promise<PayoutAccountManagementError> {
      let captured: unknown;
      let refused = false;
      try {
        await call;
      } catch (error) {
        refused = true;
        captured = error;
      }
      expect(refused).toBe(true);
      expect(captured).toBeInstanceOf(PayoutAccountManagementError);
      return captured as PayoutAccountManagementError;
    }

    async function expectStepUpRefusal(harness: ReturnType<typeof createManagementServices>, call: Promise<unknown>) {
      const error = await captureRefusal(call);
      expect(error.code).toBe("step_up_required");
      expect(harness.moneyMovementGateway.createPayoutAccountManagementSession).not.toHaveBeenCalled();
      expect(harness.operationEvents).toContainEqual(
        expect.objectContaining({
          kind: "payout-account-management-session-failed",
          accountId: "acc_seller",
          setupSurface: "embedded-account-management",
          safeCategory: "step_up_required",
        }),
      );
    }

    it("refuses with step_up_required and never calls the provider when the session carries no authentication moment", async () => {
      const harness = createManagementServices();

      await expectStepUpRefusal(
        harness,
        harness.services.createPayoutAccountManagementSession({ accountId: "acc_seller" as never }, context),
      );
    });

    it("refuses with step_up_required when the session authenticated outside the policy window", async () => {
      const harness = createManagementServices();

      await expectStepUpRefusal(
        harness,
        harness.services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt(16) },
          context,
        ),
      );
    });

    it("refuses with step_up_required when the authentication moment is unparsable or in the future", async () => {
      const unparsable = createManagementServices();
      await expectStepUpRefusal(
        unparsable,
        unparsable.services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: "not-a-timestamp" },
          context,
        ),
      );

      const future = createManagementServices();
      await expectStepUpRefusal(
        future,
        future.services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt(-5) },
          context,
        ),
      );
    });

    // Predecessor-shaped negative control: the retired contract accepted a
    // caller-supplied `sensitiveActionToken` and a wired verifier. Neither
    // exists now, so a caller replaying the old shape -- token present, no
    // recent authentication -- must still be refused. A green assertion here
    // proves the dead path cannot be revived by an old client.
    it("ignores a predecessor sensitive-action token and still refuses without recent authentication", async () => {
      const harness = createManagementServices();
      // The exact params shape the retired contract accepted, cast at the
      // boundary because the current signature no longer admits it.
      const predecessorParams = {
        accountId: "acc_seller",
        actorUserId: "usr_seller",
        sensitiveActionToken: "fresh-step-up",
      } as unknown as Parameters<typeof harness.services.createPayoutAccountManagementSession>[0];

      await expectStepUpRefusal(
        harness,
        harness.services.createPayoutAccountManagementSession(predecessorParams, context),
      );
    });

    it("creates the session when the acting session authenticated inside the policy window", async () => {
      const { services, moneyMovementGateway, operationEvents } = createManagementServices();

      await expect(
        services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt() },
          context,
        ),
      ).resolves.toMatchObject({
        providerReference: "acct_existing",
        components: ["payout-account-management"],
      });
      expect(moneyMovementGateway.createPayoutAccountManagementSession).toHaveBeenCalledTimes(1);
      expect(operationEvents).toContainEqual(
        expect.objectContaining({
          kind: "payout-account-management-session-created",
          setupSurface: "embedded-account-management",
        }),
      );
    });

    it("honors a Settlement-owned window wider than the default", async () => {
      const services = createPayoutReadinessRuntime({
        ...storedIn(createEventStore()),
        checkpointStore: {
          loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
          saveCheckpoint: vi.fn(async () => {}),
        },
        db: {
          query: vi.fn(async () => ({
            rows: [
              {
                account_id: "acc_seller",
                status: "restricted",
                missing_requirements: ["external_account"],
                provider_reference: "acct_existing",
                onboarding_status: "pending",
                transfer_capability_status: "inactive",
                payout_capability_status: "inactive",
                payout_destination_status: "missing",
                payout_account_dashboard: "none",
                losses_collector: "application",
                fees_collector: "application",
                requirements_collector: "application",
                updated_at: "2026-06-01T16:00:00.000Z",
              },
            ],
          })),
        } as never,
        moneyMovementGateway: {
          providerName: "stripe",
          ensurePayoutAccount: vi.fn(),
          refreshPayoutReadiness: vi.fn(),
          createPayoutSetupSession: vi.fn(),
          createPayoutAccountManagementSession: vi.fn(async () => ({
            providerReference: "acct_existing",
            clientSecret: "provider_management_secret",
            expiresAt: null,
            components: ["payout-account-management"],
          })),
          retrievePlatformBalance: vi.fn(),
          transferPlatformBalanceToConnectedAccount: vi.fn(),
          reversePlatformTransfer: vi.fn(),
          createConnectedAccountPayout: vi.fn(),
          retrieveConnectedAccountPayout: vi.fn(),
          parseMoneyMovementWebhook: vi.fn(),
        } as never,
        payoutDestinationFrictionPolicy: { accountManagementRecentAuthMaxAgeMinutes: 60 },
      });

      await expect(
        services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt(45) },
          context,
        ),
      ).resolves.toMatchObject({ components: ["payout-account-management"] });
    });

    // Provider-authority failures stay a separate outcome: a recently
    // authenticated seller with no provider account gets
    // `missing_provider_account`, never `step_up_required`, so no client ever
    // offers re-authentication as the remedy for it.
    it("keeps a missing provider account distinct from step_up_required", async () => {
      const { services, moneyMovementGateway, operationEvents } = createManagementServices({
        providerReference: null,
      });

      const error = await captureRefusal(
        services.createPayoutAccountManagementSession(
          { accountId: "acc_seller" as never, authenticatedAt: freshAuthenticatedAt() },
          context,
        ),
      );
      expect(error.code).toBe("missing_provider_account");

      expect(moneyMovementGateway.createPayoutAccountManagementSession).not.toHaveBeenCalled();
      expect(operationEvents).toContainEqual(
        expect.objectContaining({
          kind: "payout-account-management-session-failed",
          safeCategory: "missing_provider_account",
        }),
      );
      expect(operationEvents).not.toContainEqual(expect.objectContaining({ safeCategory: "step_up_required" }));
    });
  });

  it("records setup session failures by safe category without leaking provider messages", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(),
      createPayoutSetupSession: vi.fn(),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const error = new Error("provider payload included client_secret and tax id");
    Object.assign(error, { statusCode: 429 });
    moneyMovementGateway.ensurePayoutAccount.mockRejectedValueOnce(error);
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(services.createPayoutSetupSession({ accountId: "acc_seller" as never }, context)).rejects.toThrow(
      "Payout setup isn't available right now.",
    );

    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-setup-session-failed",
        accountId: "acc_seller",
        setupSurface: "embedded-payout-setup",
        safeCategory: "provider_rate_limited",
      }),
    );
    expect(JSON.stringify(operationEvents)).not.toContain("client_secret");
    expect(JSON.stringify(operationEvents)).not.toContain("tax id");
  });

  it("answers in our words when the provider refuses any part of payout setup", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const refuse = vi.fn(async () => {
      throw new ProviderAdapterError("configuration", "No such account: 'acct_existing'; tax id 123", 400);
    });
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: {
        query: vi.fn(async () => ({
          rows: [
            {
              account_id: "acc_seller",
              status: "pending",
              missing_requirements: [],
              provider_reference: "acct_existing",
              updated_at: "2026-06-01T16:00:00.000Z",
            },
          ],
        })),
      } as never,
      moneyMovementGateway: {
        providerName: "stripe",
        refreshPayoutReadiness: refuse,
        createPayoutAccountManagementSession: refuse,
        createPayoutNotificationBannerSession: refuse,
      } as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });
    const accountId = "acc_seller" as never;

    for (const ask of [
      () => services.createPayoutSetupSession({ accountId }, context),
      () =>
        services.createHostedPayoutSetupLink(
          { accountId, returnUrl: "https://a.test", refreshUrl: "https://a.test", idempotencyKey: "key" },
          context,
        ),
      () => services.refreshProviderReadiness({ accountId }, context),
      () =>
        services.createPayoutAccountManagementSession({ accountId, authenticatedAt: freshAuthenticatedAt() }, context),
      () => services.createPayoutNotificationBannerSession({ accountId }),
    ]) {
      await expect(ask()).rejects.toThrow(
        "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.",
      );
    }

    expect(refuse).toHaveBeenCalledTimes(5);
    expect(operationEvents.map((event) => event.kind)).toEqual([
      "payout-setup-session-failed",
      "payout-setup-session-failed",
      "payout-readiness-refresh-failed",
      "payout-account-management-session-failed",
      "payout-notification-banner-session-failed",
    ]);
    expect(new Set(operationEvents.map((event) => event.safeCategory))).toEqual(new Set(["provider_validation"]));
    expect(JSON.stringify(operationEvents)).not.toContain("tax id");
  });

  it.each([
    ["settlement.create-payout-onboarding-link", "Create Payout Onboarding Link.", "createPayoutSetupLink"],
    ["settlement.refresh-readiness", "Refresh Payout Readiness.", "ensurePayoutAccount"],
  ])(
    "tells an agent that the outcome is unknown when the provider doesn't answer %s",
    async (tool, confirmationText, unanswered) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const ask = vi.fn(async () => {
        throw new ProviderTimeoutError(10_000);
      });
      const answered: ProviderPayoutReadiness = {
        providerReference: "acct_existing",
        ownerAccountId: "acc_seller",
        onboardingStatus: "pending",
        transferCapabilityStatus: "pending",
        payoutCapabilityStatus: "pending",
        payoutDestinationStatus: "missing",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: [],
        advisoryRequirements: [],
        disabledReason: null,
        requirementsDeadline: null,
      };
      const known = { account_id: "acc_seller", status: "pending", missing_requirements: [] };
      const recorded = { ...known, provider_reference: "acct_existing", updated_at: "2026-06-01T16:00:00.000Z" };
      const services = createPayoutReadinessRuntime({
        ...storedIn(createEventStore()),
        checkpointStore: {
          loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
          saveCheckpoint: vi.fn(async () => {}),
        },
        db: { query: vi.fn(async () => ({ rows: tool.endsWith("link") ? [recorded] : [] })) } as never,
        moneyMovementGateway: {
          providerName: "stripe",
          refreshPayoutReadiness: vi.fn(async () => answered),
          [unanswered]: ask,
        } as never,
      });
      const app = new Hono<{ Variables: { actor: ResolvedActor } }>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "sess_1",
          tenantId: "tnt_test",
          userId: "usr_test",
          accountId: "acc_seller",
          membershipId: "mem_1",
          roleKey: "manager",
          permissions: ["payouts.setup", "payouts.view"],
        });
        await next();
      });
      app.route("/", createMcpRoutes(createSettlementPayoutReadinessMcpHandlers(services)));
      const urls = tool.endsWith("link") ? { returnUrl: "https://a.test/", refreshUrl: "https://a.test/" } : {};
      const call = async () => {
        const confirmation = { confirmed: true, text: confirmationText };
        const args = { accountId: "acc_seller", idempotencyKey: "key_1", reason: "Set up.", confirmationText };
        const params = { name: tool, arguments: { ...args, ...urls }, confirmation };
        const body = JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params });
        return (await app.request("/", { method: "POST", body })).text();
      };

      const first = await call();
      const repeat = await call();

      expect(first).toContain("The outcome of the call with this idempotency key is unknown.");
      expect(repeat).toContain("already in progress");
      expect(ask).toHaveBeenCalledTimes(1);
      log.mockRestore();
    },
  );

  it("answers in our words when the banner can't read the seller's record", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: {
        query: vi.fn(async () => {
          throw new Error('relation "settlement_payout_readiness" does not exist');
        }),
      } as never,
      moneyMovementGateway: { providerName: "stripe" } as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(services.createPayoutNotificationBannerSession({ accountId: "acc_seller" as never })).rejects.toThrow(
      "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.",
    );
    expect(operationEvents).toEqual([
      expect.objectContaining({ kind: "payout-notification-banner-session-failed", safeCategory: "internal" }),
    ]);
  });

  it.each([
    [new ProviderAccountOwnerError("provider_account_owner_unclear"), "provider_account_owner_unclear"],
    [new ProviderAdapterError("configuration", "No such account: 'acct_existing'", 404), "provider:configuration:404"],
    [new Error("duplicate key value violates unique constraint"), "internal"],
  ])("names a setup failure the provider categories do not cover: %s", async (failure, safeCategory) => {
    const operationEvents: Record<string, unknown>[] = [];
    const services = createPayoutReadinessRuntime({
      ...storedIn(createEventStore()),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: {
        query: vi.fn(async () => ({
          rows: [{ account_id: "acc_seller", status: "pending", provider_reference: "acct_existing" }],
        })),
      } as never,
      moneyMovementGateway: {
        providerName: "stripe",
        createPayoutNotificationBannerSession: vi.fn(async () => {
          throw failure;
        }),
      } as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(services.createPayoutNotificationBannerSession({ accountId: "acc_seller" as never })).rejects.toThrow(
      "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.",
    );
    expect(operationEvents).toEqual([
      expect.objectContaining({ kind: "payout-notification-banner-session-failed", safeCategory }),
    ]);
  });

  it("records the same provider-neutral readiness shape from manual refresh and webhooks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T17:00:00.000Z"));
    const readiness: ProviderPayoutReadiness = {
      providerReference: "acct_123",
      ownerAccountId: "acc_seller",
      onboardingStatus: "pending",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: ["external_account", "individual.verification.document"],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    };
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            account_id: "acc_seller",
            status: "pending",
            missing_requirements: ["external_account"],
            provider_reference: "acct_123",
            onboarding_status: "pending",
            transfer_capability_status: "active",
            payout_capability_status: "pending",
            payout_destination_status: "missing",
            payout_account_dashboard: "none",
            losses_collector: "application",
            fees_collector: "application",
            requirements_collector: "application",
            updated_at: "2026-06-01T16:00:00.000Z",
          },
        ],
      })),
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(async () => readiness),
      createPayoutSetupSession: vi.fn(),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
    });

    await services.refreshProviderReadiness({ accountId: "acc_seller" as never }, context);
    await services.recordProviderReadinessFromWebhook(
      {
        providerReference: "acct_123",
        ownerAccountId: "acc_seller",
      },
      context,
    );

    const recordedPayloads = eventStore.appendToStream.mock.calls
      .flatMap(([input]) => input.events)
      .map((event) => event.payload as { data?: Record<string, unknown> } & Record<string, unknown>)
      .map((payload) => payload.data ?? payload);

    expect(recordedPayloads).toHaveLength(2);
    expect(recordedPayloads[0]).toMatchObject({ previousStatus: "not-started" });
    expect(recordedPayloads[1]).toMatchObject({ previousStatus: "pending" });
    expect(recordedPayloads[0]).toMatchObject({
      accountId: "acc_seller",
      status: "pending",
      providerReference: "acct_123",
      onboardingStatus: "pending",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      missingRequirements: ["external_account", "individual.verification.document"],
      recordedAt: "2026-06-01T17:00:00.000Z",
    });
    vi.useRealTimers();
  });

  it("records Accounts v1 account webhook readiness downgrades for known provider accounts", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            account_id: "acc_seller",
            status: "ready",
            missing_requirements: [],
            provider_reference: "acct_v1",
            onboarding_status: "complete",
            transfer_capability_status: "active",
            payout_capability_status: "active",
            payout_destination_status: "ready",
            payout_account_dashboard: "none",
            losses_collector: "application",
            fees_collector: "application",
            requirements_collector: "application",
            updated_at: "2026-06-01T16:00:00.000Z",
          },
        ],
      })),
    };
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: {
        providerName: "stripe",
        ensurePayoutAccount: vi.fn(),
        refreshPayoutReadiness: vi.fn(async () => ({
          providerReference: "acct_v1",
          ownerAccountId: "acc_seller",
          onboardingStatus: "pending",
          transferCapabilityStatus: "active",
          payoutCapabilityStatus: "active",
          payoutDestinationStatus: "missing",
          payoutAccountDashboard: "express",
          lossesCollector: "stripe",
          feesCollector: "unknown",
          requirementsCollector: "stripe",
          blockingRequirements: [
            "external_account",
            "provider_dashboard_posture",
            "provider_fee_payer_posture",
            "provider_loss_liability_posture",
            "provider_requirement_collection_posture",
          ],
          advisoryRequirements: [],
          disabledReason: null,
          requirementsDeadline: null,
        })),
        createPayoutSetupSession: vi.fn(),
        createPayoutAccountManagementSession: vi.fn(),
        retrievePlatformBalance: vi.fn(),
        transferPlatformBalanceToConnectedAccount: vi.fn(),
        reversePlatformTransfer: vi.fn(),
        createConnectedAccountPayout: vi.fn(),
        retrieveConnectedAccountPayout: vi.fn(),
        parseMoneyMovementWebhook: vi.fn(),
      } as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await services.recordProviderReadinessFromWebhook(
      {
        providerReference: "acct_v1",
        ownerAccountId: "acc_seller",
      },
      context,
    );

    const recordedPayload = eventStore.appendToStream.mock.calls[0]?.[0].events[0]?.payload as {
      data?: Record<string, unknown>;
    } & Record<string, unknown>;
    expect(recordedPayload.data ?? recordedPayload).toMatchObject({
      accountId: "acc_seller",
      status: "pending",
      providerReference: "acct_v1",
      onboardingStatus: "pending",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "missing",
      payoutAccountDashboard: "express",
      lossesCollector: "stripe",
      feesCollector: "unknown",
      requirementsCollector: "stripe",
      missingRequirements: [
        "external_account",
        "provider_dashboard_posture",
        "provider_fee_payer_posture",
        "provider_loss_liability_posture",
        "provider_requirement_collection_posture",
      ],
    });
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-readiness-webhook-recorded",
        accountId: "acc_seller",
        providerReference: "acct_v1",
        readinessStatus: "pending",
        payoutAccountDashboard: "express",
      }),
    );
  });

  it.each(["seller@example.test", " seller@example.test "])(
    "emits email and web notifications when a webhook changes the payout destination fingerprint (%j)",
    async (contactEmail) => {
      const notifications: unknown[] = [];
      const db = {
        query: vi.fn(async () => ({
          rows: [
            {
              account_id: "acc_seller",
              status: "ready",
              missing_requirements: [],
              provider_reference: "acct_v1",
              contact_email: "seller@example.test",
              onboarding_status: "complete",
              transfer_capability_status: "active",
              payout_capability_status: "active",
              payout_destination_status: "ready",
              payout_destination_fingerprint: "ba_old:bank_account:US:usd:4242:verified",
              payout_destination_changed_at: null,
              payout_account_dashboard: "none",
              losses_collector: "application",
              fees_collector: "application",
              requirements_collector: "application",
              updated_at: "2026-06-01T16:00:00.000Z",
            },
          ],
        })),
      };
      const eventStore = createEventStore();
      const services = createPayoutReadinessRuntime({
        ...storedIn(eventStore, notifications),
        checkpointStore: {
          loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
          saveCheckpoint: vi.fn(async () => {}),
        },
        db: db as never,
        moneyMovementGateway: {
          providerName: "stripe",
          ensurePayoutAccount: vi.fn(),
          refreshPayoutReadiness: vi.fn(async () => ({
            providerReference: "acct_v1",
            ownerAccountId: "acc_seller",
            contactEmail,
            onboardingStatus: "complete",
            transferCapabilityStatus: "active",
            payoutCapabilityStatus: "active",
            payoutDestinationStatus: "ready",
            payoutDestinationFingerprint: "ba_new:bank_account:US:usd:6789:verified",
            payoutAccountDashboard: "none",
            lossesCollector: "application",
            feesCollector: "application",
            requirementsCollector: "application",
            blockingRequirements: [],
            advisoryRequirements: [],
            disabledReason: null,
            requirementsDeadline: null,
          })),
          createPayoutSetupSession: vi.fn(),
          createPayoutAccountManagementSession: vi.fn(),
          retrievePlatformBalance: vi.fn(),
          transferPlatformBalanceToConnectedAccount: vi.fn(),
          reversePlatformTransfer: vi.fn(),
          createConnectedAccountPayout: vi.fn(),
          retrieveConnectedAccountPayout: vi.fn(),
          parseMoneyMovementWebhook: vi.fn(),
        } as never,
      });

      await recordEarlier(services, {
        providerReference: "acct_v1",
        contactEmail: "seller@example.test",
        payoutDestinationFingerprint: "ba_old:bank_account:US:usd:4242:verified",
      });
      await services.recordProviderReadinessFromWebhook(
        {
          providerReference: "acct_v1",
          ownerAccountId: "acc_seller",
        },
        context,
      );

      const recordedPayload = eventStore.appendToStream.mock.calls.at(-1)?.[0].events[0]?.payload as {
        data?: Record<string, unknown>;
      } & Record<string, unknown>;
      expect(recordedPayload.data ?? recordedPayload).toMatchObject({
        payoutDestinationFingerprint: "ba_new:bank_account:US:usd:6789:verified",
        payoutDestinationChangedAt: expect.any(String),
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        message: {
          messageType: "settlement.payout-destination-changed",
          criticality: "security",
          channels: [
            { channel: "email", to: [{ email: "seller@example.test" }] },
            { channel: "web", recipient: { accountId: "acc_seller" } },
          ],
        },
      });
    },
  );

  it("ignores Accounts v1 account webhook readiness for unknown provider accounts", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: {
        query: vi.fn(async () => ({ rows: [] })),
      } as never,
      moneyMovementGateway: {
        providerName: "stripe",
        ensurePayoutAccount: vi.fn(),
        refreshPayoutReadiness: vi.fn(async () => ({
          providerReference: "acct_unknown",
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
        })),
        createPayoutSetupSession: vi.fn(),
        createPayoutAccountManagementSession: vi.fn(),
        retrievePlatformBalance: vi.fn(),
        transferPlatformBalanceToConnectedAccount: vi.fn(),
        reversePlatformTransfer: vi.fn(),
        createConnectedAccountPayout: vi.fn(),
        retrieveConnectedAccountPayout: vi.fn(),
        parseMoneyMovementWebhook: vi.fn(),
      } as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(
      services.recordProviderReadinessFromWebhook(
        {
          providerReference: "acct_unknown",
          ownerAccountId: "acc_seller",
        },
        context,
      ),
    ).resolves.toBeNull();

    expect(eventStore.appendToStream).not.toHaveBeenCalled();
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-readiness-webhook-ignored",
        providerReference: "acct_unknown",
        safeCategory: "missing_provider_account",
      }),
    );
  });

  it("records account webhooks from committed readiness before its projection catches up", async () => {
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as never,
      moneyMovementGateway: {
        providerName: "stripe",
        refreshPayoutReadiness: vi.fn(async () => ({
          providerReference: "acct_before_projection",
          ownerAccountId: "acc_seller",
          contactEmail: "seller@example.test",
          onboardingStatus: "complete",
          transferCapabilityStatus: "active",
          payoutCapabilityStatus: "active",
          payoutDestinationStatus: "ready",
          payoutAccountDashboard: "none",
          lossesCollector: "application",
          feesCollector: "application",
          requirementsCollector: "application",
          blockingRequirements: [],
          advisoryRequirements: ["individual.verification.document"],
          disabledReason: null,
          requirementsDeadline: "2026-08-01T00:00:00.000Z",
        })),
      } as never,
    });

    await recordEarlier(services, { providerReference: "acct_before_projection", contactEmail: "seller@example.test" });

    await expect(
      services.recordProviderReadinessFromWebhook(
        {
          providerReference: "acct_before_projection",
          ownerAccountId: "acc_seller",
        },
        context,
      ),
    ).resolves.toMatchObject({ accountId: "acc_seller" });

    expect(eventStore.appendToStream).toHaveBeenCalledTimes(2);
    expect(eventStore.appendToStream).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        events: [
          expect.objectContaining({
            payload: expect.objectContaining({
              status: "ready",
              missingRequirements: [],
              advisoryRequirements: ["individual.verification.document"],
              disabledReason: null,
              requirementsDeadline: "2026-08-01T00:00:00.000Z",
            }),
          }),
        ],
      }),
    );
  });

  it("fails safe when a webhook omits provider requirement arrays", async () => {
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: {
        query: vi.fn(async () => ({
          rows: [
            {
              account_id: "acc_seller",
              contact_email: "seller@example.test",
              payout_destination_fingerprint: null,
              payout_destination_changed_at: null,
            },
          ],
          rowCount: 1,
        })),
      } as never,
      moneyMovementGateway: {
        providerName: "stripe",
        refreshPayoutReadiness: vi.fn(async () => ({
          providerReference: "acct_missing_requirements",
          ownerAccountId: "acc_seller",
          onboardingStatus: "complete",
          transferCapabilityStatus: "active",
          payoutCapabilityStatus: "active",
          payoutDestinationStatus: "ready",
          payoutAccountDashboard: "none",
          lossesCollector: "application",
          feesCollector: "application",
          requirementsCollector: "application",
          disabledReason: null,
          requirementsDeadline: null,
        })),
      } as never,
    });

    await expect(
      services.recordProviderReadinessFromWebhook(
        {
          providerReference: "acct_missing_requirements",
          ownerAccountId: "acc_seller",
        },
        context,
      ),
    ).resolves.toMatchObject({ accountId: "acc_seller" });

    expect(eventStore.appendToStream).toHaveBeenCalledWith(
      expect.objectContaining({
        events: [
          expect.objectContaining({
            payload: expect.objectContaining({
              status: "pending",
              missingRequirements: [],
              advisoryRequirements: [],
            }),
          }),
        ],
      }),
    );
  });

  it("returns fresh provider readiness from refresh without waiting for projection catch-up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T18:00:00.000Z"));
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(async () => ({
        providerReference: "acct_embedded_smoke",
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
        advisoryRequirements: ["individual.verification.document"],
        disabledReason: null,
        requirementsDeadline: "2026-08-01T00:00:00.000Z",
      })),
      createPayoutSetupSession: vi.fn(),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const eventStore = createEventStore();
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    // The account created its provider account a moment ago, and its page does not show it yet.
    await recordEarlier(services, { providerReference: "acct_embedded_smoke" });
    await expect(
      services.refreshProviderReadiness(
        {
          accountId: "acc_seller" as never,
          contactEmail: "seller@example.test",
          providerReference: "acct_embedded_smoke",
        },
        context,
      ),
    ).resolves.toMatchObject({
      account_id: "acc_seller",
      status: "ready",
      missing_requirements: [],
      advisory_requirements: ["individual.verification.document"],
      requirements_deadline: "2026-08-01T00:00:00.000Z",
      provider_reference: "acct_embedded_smoke",
      payout_account_dashboard: "none",
      losses_collector: "application",
      fees_collector: "application",
      requirements_collector: "application",
      updated_at: "2026-06-01T18:00:00.000Z",
    });
    expect(moneyMovementGateway.refreshPayoutReadiness).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        providerReference: "acct_embedded_smoke",
      }),
    );
    expect(moneyMovementGateway.ensurePayoutAccount).not.toHaveBeenCalled();
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-readiness-refresh-succeeded",
        accountId: "acc_seller",
        providerReference: "acct_embedded_smoke",
        readinessStatus: "ready",
        payoutAccountDashboard: "none",
      }),
    );
    vi.useRealTimers();
  });

  it("fails closed when a refresh returns a different provider account than the existing setup", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            account_id: "acc_seller",
            status: "pending",
            missing_requirements: ["external_account"],
            provider_reference: "acct_existing",
            onboarding_status: "pending",
            transfer_capability_status: "active",
            payout_capability_status: "pending",
            payout_destination_status: "missing",
            payout_account_dashboard: "none",
            losses_collector: "application",
            fees_collector: "application",
            requirements_collector: "application",
            updated_at: "2026-06-01T16:00:00.000Z",
          },
        ],
      })),
    };
    const eventStore = createEventStore();
    const moneyMovementGateway = {
      providerName: "stripe",
      ensurePayoutAccount: vi.fn(),
      refreshPayoutReadiness: vi.fn(async () => ({
        providerReference: "acct_other",
        ownerAccountId: "acc_seller",
        onboardingStatus: "pending",
        transferCapabilityStatus: "active",
        payoutCapabilityStatus: "pending",
        payoutDestinationStatus: "missing",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: ["external_account"],
        advisoryRequirements: [],
        disabledReason: null,
        requirementsDeadline: null,
      })),
      createPayoutSetupSession: vi.fn(),
      createPayoutAccountManagementSession: vi.fn(),
      retrievePlatformBalance: vi.fn(),
      transferPlatformBalanceToConnectedAccount: vi.fn(),
      reversePlatformTransfer: vi.fn(),
      createConnectedAccountPayout: vi.fn(),
      retrieveConnectedAccountPayout: vi.fn(),
      parseMoneyMovementWebhook: vi.fn(),
    };
    const services = createPayoutReadinessRuntime({
      ...storedIn(eventStore),
      checkpointStore: {
        loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
        saveCheckpoint: vi.fn(async () => {}),
      },
      db: db as never,
      moneyMovementGateway: moneyMovementGateway as never,
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(services.refreshProviderReadiness({ accountId: "acc_seller" as never }, context)).rejects.toThrow(
      "Payout setup changed while refreshing. Please restart payout setup.",
    );
    expect(eventStore.appendToStream).not.toHaveBeenCalled();
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-readiness-refresh-failed",
        accountId: "acc_seller",
        providerReference: "acct_existing",
        safeCategory: "provider_validation",
      }),
    );
  });
});
