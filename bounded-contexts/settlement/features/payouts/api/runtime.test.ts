import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createEventStoreError, type EventStore } from "@chase-sets/event-core/event-store";
import { carryPgCommitOutcome, withPgTransaction } from "@chase-sets/event-core-postgres";
import { isInternalFailure } from "@chase-sets/platform-runtime/internal-failure";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createWalletRuntime } from "../../wallets/api/runtime";
import { PAYOUT_BALANCE_RESERVED_MESSAGE } from "../../wallets/domain/domain";
import type { WalletServices } from "../../wallets/api/runtime";
import { createSettlementPayoutMcpHandlers } from "./mcp";
import { createPayoutRuntime, type PayoutRuntimeDeps } from "./runtime";
import type { PayoutReadinessServices } from "../../payout-readiness/api/runtime";
import type { MoneyMovementGateway } from "@chase-sets/money-movement";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { moneyStatusDetails } from "@chase-sets/http/money-status";
import { ProviderAdapterError, ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { SettlementDomainError } from "../../../support/runtime-support/common";
import type { SettlementPayoutBoundsPolicyValue, SettlementPayoutFeePolicyValue } from "../domain/payout-policy";
import type { SettlementOperationsRecorder } from "./operations";
import { payoutReconciliationErrorCode, PayoutRequestUnconfirmedError } from "./payout-primitives";
import { createPayoutRequestCommit } from "./payout-request-commit";

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_seller" as never,
  },
};

/** What the store throws when the answer to COMMIT was lost with the connection. It calls that a conflict. */
async function lostCommitAnswer() {
  const lost = await withPgTransaction(
    {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql === "COMMIT") throw new Error("Connection terminated unexpectedly");
          return { rows: [] };
        },
        release: () => {},
      }),
    },
    async () => null,
  ).catch((error: unknown) => error);
  return carryPgCommitOutcome(lost, createEventStoreError("concurrency_conflict", "Retryable Postgres conflict."));
}

/** What an adapter throws when the provider answered that it will not do what was asked. */
function refusedForGood(message: string) {
  return new ProviderAdapterError("configuration", message, 400, true);
}

async function seedAvailableWallet(wallets: ReturnType<typeof createWalletRuntime>, amount = "20.00") {
  await wallets.postEntry(
    {
      accountId: "acc_seller" as never,
      ledgerEntryId: `led_seed_${amount}` as never,
      kind: "sale",
      direction: "credit",
      amount,
      currencyCode: "usd",
      fundsStatus: "available",
      description: "Seed available balance",
      postedAt: "2026-04-01T00:00:00.000Z",
    },
    context,
  );
}

function createPayoutReadiness(
  status: "not-started" | "pending" | "ready" | "restricted",
  options: Readonly<{
    updatedAt?: string | null;
    missingRequirements?: readonly string[];
    payoutDestinationChangedAt?: string | null;
    refreshProviderReadiness?: PayoutReadinessServices["refreshProviderReadiness"];
  }> = {},
) {
  const readiness = (updatedAt: string | null = options.updatedAt ?? new Date().toISOString()) => ({
    account_id: "acc_seller",
    status,
    missing_requirements: options.missingRequirements ?? (status === "ready" ? [] : ["provider-onboarding"]),
    provider_reference: "acct_test",
    onboarding_status: status === "ready" ? "complete" : "pending",
    transfer_capability_status: status === "ready" ? "active" : "pending",
    payout_capability_status: status === "ready" ? "active" : "pending",
    payout_destination_status: status === "ready" ? "ready" : "missing",
    payout_destination_fingerprint: "ba_test:bank_account:US:usd:4242:verified",
    payout_destination_changed_at: options.payoutDestinationChangedAt ?? null,
    payout_account_dashboard: "none",
    losses_collector: "application",
    fees_collector: "application",
    requirements_collector: "application",
    updated_at: updatedAt,
  });

  return {
    getPayoutReadiness: async () => readiness(),
    refreshProviderReadiness:
      options.refreshProviderReadiness ??
      (async () => ({
        ...readiness(new Date().toISOString()),
        status: "ready",
        missing_requirements: [],
        onboarding_status: "complete",
        transfer_capability_status: "active",
        payout_capability_status: "active",
        payout_destination_status: "ready",
      })),
  } as unknown as PayoutReadinessServices;
}

function createSyntheticPlatformBalanceGateway(availableAmount: string): MoneyMovementGateway {
  return {
    ...createFakeMoneyMovementGateway(),
    providerName: "synthetic-cent-math-control",
    async retrievePlatformBalance(input) {
      return { currencyCode: input.currencyCode, availableAmount };
    },
  };
}

/** For a runtime whose wallet is a stand-in: the payout is committed without a wallet event. */
const unwrittenPayoutDebits: WalletServices["planPayoutDebits"] = async ({ accountId }, eventContext) => ({
  streamId: `settlement.wallet-${accountId}`,
  expectedVersion: "any",
  context: eventContext,
  events: [],
});

/** The commit port of a runtime whose database is one fake. */
function requestCommitOn(
  eventStore: EventStore,
  db: Readonly<{ query: (sql: string, values?: readonly unknown[]) => Promise<unknown> }>,
) {
  return createPayoutRequestCommit({
    pool: { connect: async () => ({ query: db.query, release: () => {} }) } as never,
    eventStore: { appendToStreamsInTransaction: (_client, inputs) => eventStore.appendToStreams!(inputs) },
  });
}

function createPayoutArithmeticRuntime(
  options: Readonly<{
    walletAvailableAmount?: string;
    walletPendingAmount?: string;
    supportHoldAmount?: string;
    spendHoldAmount?: string;
    platformAvailableAmount?: string;
    inTransitAmounts?: readonly string[];
    boundsPolicy?: SettlementPayoutBoundsPolicyValue;
    feePolicy?: SettlementPayoutFeePolicyValue;
    moneyMovementGateway?: MoneyMovementGateway;
    recentFailurePauseEndsAt?: string;
  }> = {},
) {
  const { eventStore, readAllEvents } = createInMemoryEventStore();
  const payoutRequestIdempotency = new Map<
    string,
    { payout_id: string; requested_amount: string; currency_code: string }
  >();
  let afterIdempotencyReservation: (() => Promise<void>) | null = null;
  const db = {
    query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
      if (sql.includes("settlement_payout_request_idempotency")) {
        const key = `${String(values?.[0])}:${String(values?.[1])}`;
        const existing = payoutRequestIdempotency.get(key);
        if (sql.includes("FOR UPDATE")) {
          return { rows: existing && existing.payout_id === values?.[2] ? [existing] : [] };
        }
        if (sql.includes("DELETE FROM settlement_payout_request_idempotency")) {
          const payoutId = String(values?.[2]);
          const streamId = String(values?.[3]);
          const streamExists = readAllEvents().some((event) => event.streamId === streamId);
          if (existing?.payout_id === payoutId && !streamExists) {
            payoutRequestIdempotency.delete(key);
            return { rows: [{ payout_id: payoutId }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO settlement_payout_request_idempotency")) {
          if (existing) {
            return { rows: [{ ...existing, reserved: false }], rowCount: 1 };
          }
          const inserted = {
            payout_id: String(values?.[2]),
            requested_amount: String(values?.[3]),
            currency_code: String(values?.[4]),
          };
          payoutRequestIdempotency.set(key, inserted);
          if (afterIdempotencyReservation) {
            const hook = afterIdempotencyReservation;
            afterIdempotencyReservation = null;
            await hook();
          }
          return { rows: [{ ...inserted, reserved: true }], rowCount: 1 };
        }
        return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
      }
      if (sql.includes("COUNT(*) FILTER")) {
        return {
          rows: [
            {
              failed_payout_count: options.recentFailurePauseEndsAt ? "1" : "0",
              stale_requested_payout_count: "0",
              in_transit_payout_count: "0",
              recent_failure_pause_ends_at: options.recentFailurePauseEndsAt ?? null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM settlement_wallet_spend_holds")) {
        return { rows: [{ amount: options.spendHoldAmount ?? "0.00" }], rowCount: 1 };
      }
      if (sql.includes("FROM settlement_payout_pages")) {
        const rows = (options.inTransitAmounts ?? []).map((amount, index) => ({
          payout_id: `pyo_synthetic_cent_math_${index}`,
          account_id: "acc_synthetic_cent_math",
          amount,
          currency_code: "usd",
          status: "in-transit",
          updated_at: "2026-08-24T00:00:00.000Z",
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("FROM settlement_ledger_entry_pages entry")) {
        return { rows: [{ amount: options.supportHoldAmount ?? "0.00" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
  const wallets = {
    getWallet: vi.fn(async () => ({
      account_id: "acc_seller",
      currency_code: "usd",
      pending_balance_amount: options.walletPendingAmount ?? "0.00",
      available_balance_amount: options.walletAvailableAmount ?? "20.00",
      total_credited_amount: "20.00",
      total_debited_amount: "0.00",
      negative_balance_status: "in-good-standing",
      negative_balance_started_at: null,
      collections_escalated_at: null,
      opened_at: "2026-08-24T00:00:00.000Z",
      updated_at: "2026-08-24T00:00:00.000Z",
    })),
    postEntry: vi.fn(),
    planPayoutDebits: vi.fn(unwrittenPayoutDebits),
    listNegativeBalanceAccounts: vi.fn(async () => ({ items: [], total: 0 })),
  };
  const payouts = createPayoutRuntime({
    eventStore,
    checkpointStore: createCheckpointStore(),
    db: withProviderAttempts(db) as never,
    wallets: wallets as unknown as WalletServices,
    requestCommit: requestCommitOn(eventStore, db),
    payoutReadiness: createPayoutReadiness("ready"),
    moneyMovementGateway:
      options.moneyMovementGateway ??
      createSyntheticPlatformBalanceGateway(options.platformAvailableAmount ?? "999999.00"),
    ...(options.feePolicy || options.boundsPolicy
      ? {
          policies: {
            resolvePolicy: async (definition: { policyKey: string }, input?: { at?: string }) => ({
              policyKey: definition.policyKey,
              value:
                definition.policyKey === "settlement.payout-fee"
                  ? (options.feePolicy ?? {
                      label: "Payout fee",
                      percentageBps: 25,
                      fixedAmount: "0.25",
                      firstPayoutOfMonthFixedAmount: "0.00",
                    })
                  : (options.boundsPolicy ?? { currencyCode: "usd", minimumAmount: "5.00", maximumAmount: "10000.00" }),
              source: "policy",
              documentId:
                definition.policyKey === "settlement.payout-fee"
                  ? "pol_synthetic_payout_fee"
                  : "pol_synthetic_payout_bounds",
              resolvedAt: input?.at ?? new Date().toISOString(),
            }),
          } as never,
        }
      : {}),
  });

  return {
    payouts,
    readAllEvents,
    wallets,
    db,
    payoutRequestIdempotency,
    setAfterIdempotencyReservation(hook: () => Promise<void>) {
      afterIdempotencyReservation = hook;
    },
  };
}

async function expectNamedSettlementRejection(promise: Promise<unknown>, message: string) {
  let rejection: unknown;
  try {
    await promise;
  } catch (error) {
    rejection = error;
  }
  expect(rejection).toBeInstanceOf(SettlementDomainError);
  expect(rejection).toMatchObject({ name: "SettlementDomainError", message });
}

function createPayoutProviderOperationDb(payoutRows: () => Record<string, unknown>[]) {
  const operations = new Map<string, Record<string, unknown>>();
  const processedProviderEvents = new Set<string>();
  // Which caller holds each payout's provider attempt, as the claim, renew, release and read statements keep it.
  const providerAttempts = new Map<string, unknown>();
  const db = {
    query: async (sql: string, values?: readonly unknown[]) => {
      if (sql.includes("'payout-provider-attempt'")) {
        const payoutId = String(values?.[0]);
        const holder = providerAttempts.get(payoutId);
        if (sql.includes("SELECT 1")) {
          const heldByAnother = holder !== undefined && holder !== (values?.[1] ?? null);
          return { rows: heldByAnother ? [{}] : [], rowCount: heldByAnother ? 1 : 0 };
        }
        if (sql.includes("INSERT INTO settlement_work_claims")) {
          if (holder !== undefined) {
            return { rows: [], rowCount: 0 };
          }
          providerAttempts.set(payoutId, values?.[1]);
          return { rows: [], rowCount: 1 };
        }
        if (holder !== values?.[1]) {
          return { rows: [], rowCount: 0 };
        }
        if (!sql.includes("milliseconds")) {
          providerAttempts.delete(payoutId);
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM settlement_wallet_pages")) {
        return {
          rows: [
            {
              account_id: "acc_seller",
              currency_code: "usd",
              pending_balance_amount: "0.00",
              available_balance_amount: "20.00",
              total_credited_amount: "20.00",
              total_debited_amount: "0.00",
              opened_at: "2026-04-02T00:00:00.000Z",
              updated_at: "2026-04-02T00:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes("INSERT INTO settlement_provider_operations")) {
        const existing = operations.get(String(values?.[0]));
        operations.set(String(values?.[0]), {
          operation_key: values?.[0],
          provider_name: values?.[1],
          operation_kind: values?.[2],
          account_id: values?.[3],
          payout_id: values?.[4],
          idempotency_key: values?.[5],
          request_json: JSON.parse(String(values?.[6] ?? "{}")),
          status: existing?.status ?? "pending",
          provider_object_reference: existing?.provider_object_reference ?? null,
          error_message: existing?.error_message ?? null,
          created_at: existing?.created_at ?? values?.[7],
          updated_at: values?.[7],
          completed_at: existing?.completed_at ?? null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("UPDATE settlement_provider_operations") && sql.includes("SET status = 'pending'")) {
        const existing = operations.get(String(values?.[0]));
        if (existing?.status === "succeeded") {
          operations.set(String(values?.[0]), {
            ...existing,
            status: "pending",
            provider_object_reference: null,
            completed_at: null,
            updated_at: values?.[1],
          });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("UPDATE settlement_provider_operations") && sql.includes("SET status = 'succeeded'")) {
        const existing = operations.get(String(values?.[0]));
        if (existing) {
          operations.set(String(values?.[0]), {
            ...existing,
            status: "succeeded",
            provider_object_reference: values?.[1],
            error_message: null,
            completed_at: values?.[2],
            updated_at: values?.[2],
          });
        }
        return { rows: [], rowCount: existing ? 1 : 0 };
      }

      if (sql.includes("UPDATE settlement_provider_operations") && sql.includes("status = 'failed'")) {
        const existing = operations.get(String(values?.[0]));
        if (existing?.status === "pending") {
          operations.set(String(values?.[0]), {
            ...existing,
            status: "failed",
            error_message: values?.[1],
            completed_at: values?.[2],
            updated_at: values?.[2],
          });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("FROM settlement_provider_operations")) {
        if (sql.includes("WHERE payout_id = $1")) {
          return {
            rows: [...operations.values()].filter((operation) => operation.payout_id === values?.[0]),
            rowCount: operations.size,
          };
        }
      }

      if (sql.includes("settlement_money_movement_webhook_events")) {
        const providerEventId = String(values?.[0] ?? "");
        if (sql.includes("SELECT provider_event_id")) {
          return {
            rows: processedProviderEvents.has(providerEventId) ? [{ provider_event_id: providerEventId }] : [],
            rowCount: processedProviderEvents.has(providerEventId) ? 1 : 0,
          };
        }
        processedProviderEvents.add(providerEventId);
        return { rows: [{ provider_event_id: providerEventId }], rowCount: 1 };
      }

      if (sql.includes("INSERT INTO settlement_provider_idempotency_keys")) {
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM settlement_payout_pages")) {
        const rows = payoutRows();
        if (sql.includes("WHERE provider_payout_reference = $1")) {
          const matched = rows.filter((row) => row.provider_payout_reference === values?.[0]);
          return { rows: matched, rowCount: matched.length };
        }
        if (sql.includes("WHERE payout_id = (")) {
          const operation = [...operations.values()].find((entry) => entry.provider_object_reference === values?.[0]);
          const matched = rows.filter((row) => row.payout_id === operation?.payout_id);
          return { rows: matched, rowCount: matched.length };
        }
        if (values?.[0] && values?.[1] && sql.includes("AND account_id = $2")) {
          const matched = rows.filter((row) => row.payout_id === values[0] && row.account_id === values[1]);
          return { rows: matched, rowCount: matched.length };
        }
        return { rows, rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return { db, operations, expireProviderAttempts: () => providerAttempts.clear() };
}

/** Lets a stub database that knows nothing about provider attempts grant them to one caller at a time. */
function withProviderAttempts<Db extends { query: (sql: string, values?: readonly unknown[]) => Promise<unknown> }>(
  db: Db,
): Db {
  const { db: attempts } = createPayoutProviderOperationDb(() => []);
  return {
    ...db,
    query: (sql: string, values?: readonly unknown[]) =>
      sql.includes("'payout-provider-attempt'") ? attempts.query(sql, values) : db.query(sql, values),
  } as Db;
}

describe("settlement payout runtime", () => {
  it("returns policy bounds and the capped payable balance for quick amounts", async () => {
    const runtime = createPayoutArithmeticRuntime({
      walletAvailableAmount: "500.00",
      supportHoldAmount: "30.00",
      spendHoldAmount: "20.00",
      boundsPolicy: { currencyCode: "usd", minimumAmount: "7.00", maximumAmount: "250.00" },
    });

    await expect(runtime.payouts.getPayoutQuickAmounts({ accountId: "acc_seller" as never })).resolves.toEqual({
      currency_code: "usd",
      minimum_amount: "7.00",
      maximum_amount: "250.00",
      full_available_amount: "250.00",
    });

    for (const holdCase of [
      { supportHoldAmount: "30.00", spendHoldAmount: "20.00", expected: "150.00" },
      { supportHoldAmount: "30.00", spendHoldAmount: "0.00", expected: "170.00" },
      { supportHoldAmount: "0.00", spendHoldAmount: "20.00", expected: "180.00" },
    ]) {
      const holdRuntime = createPayoutArithmeticRuntime({
        walletAvailableAmount: "200.00",
        supportHoldAmount: holdCase.supportHoldAmount,
        spendHoldAmount: holdCase.spendHoldAmount,
        boundsPolicy: { currencyCode: "usd", minimumAmount: "7.00", maximumAmount: "250.00" },
      });
      await expect(
        holdRuntime.payouts.getPayoutQuickAmounts({ accountId: "acc_seller" as never }),
      ).resolves.toMatchObject({ full_available_amount: holdCase.expected });
    }

    for (const walletAvailableAmount of ["0.00", "-5.00"]) {
      const zeroRuntime = createPayoutArithmeticRuntime({
        walletAvailableAmount,
        boundsPolicy: { currencyCode: "usd", minimumAmount: "7.00", maximumAmount: "250.00" },
      });
      await expect(
        zeroRuntime.payouts.getPayoutQuickAmounts({ accountId: "acc_seller" as never }),
      ).resolves.toMatchObject({
        full_available_amount: "0.00",
      });
    }
  });

  it("resolves preview amount selections after policy and holds and ignores a posted available balance", async () => {
    const options = {
      walletAvailableAmount: "180.00",
      supportHoldAmount: "30.00",
      spendHoldAmount: "20.00",
      boundsPolicy: { currencyCode: "usd", minimumAmount: "7.00", maximumAmount: "100.00" } as const,
    };
    const runtime = createPayoutArithmeticRuntime(options);
    const minimum = await runtime.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "1.00", amountSelection: "minimum" },
      context,
    );
    const directMinimum = await runtime.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "7.00" },
      context,
    );
    expect(minimum).toEqual(directMinimum);

    const available = await runtime.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "1.00", amountSelection: "available" },
      context,
    );
    const directAvailable = await runtime.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "100.00" },
      context,
    );
    expect(available).toEqual(directAvailable);
    expect(available.requested_amount).toBe("100.00");

    for (const amountSelection of [null, ""] as const) {
      const selected = await runtime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "12.50", amountSelection },
        context,
      );
      const direct = await runtime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      expect(selected).toEqual(direct);
    }

    const zeroRuntime = createPayoutArithmeticRuntime({
      walletAvailableAmount: "20.00",
      supportHoldAmount: "20.00",
      boundsPolicy: options.boundsPolicy,
    });
    await expectNamedSettlementRejection(
      zeroRuntime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "1.00", amountSelection: "available" },
        context,
      ),
      "Payout amount must be greater than zero.",
    );

    const negativeRuntime = createPayoutArithmeticRuntime({
      walletAvailableAmount: "10.00",
      supportHoldAmount: "15.00",
      spendHoldAmount: "5.00",
      boundsPolicy: options.boundsPolicy,
    });
    await expectNamedSettlementRejection(
      negativeRuntime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "1.00", amountSelection: "available" },
        context,
      ),
      "Payout amount must be greater than zero.",
    );

    const zeroMinimumRuntime = createPayoutArithmeticRuntime({
      boundsPolicy: { currencyCode: "usd", minimumAmount: "0.00", maximumAmount: "100.00" },
    });
    await expectNamedSettlementRejection(
      zeroMinimumRuntime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "1.00", amountSelection: "minimum" },
        context,
      ),
      "Payout amount must be greater than zero.",
    );
  });

  it("settlement payout money consolidation preserves in-range and negative results", async () => {
    const schedules = [
      {
        walletAvailableAmount: "100.00",
        supportHoldAmount: "30.00",
        spendHoldAmount: "20.00",
        available: "50.00",
        estimated: "45.00",
      },
      {
        walletAvailableAmount: "10.00",
        supportHoldAmount: "30.00",
        spendHoldAmount: "20.00",
        available: "-40.00",
        estimated: "0.00",
      },
      {
        walletAvailableAmount: "-5.00",
        supportHoldAmount: "0.00",
        spendHoldAmount: "0.00",
        available: "-5.00",
        estimated: "0.00",
      },
      {
        walletAvailableAmount: "0.00",
        supportHoldAmount: "0.01",
        spendHoldAmount: "0.00",
        available: "-0.01",
        estimated: "0.00",
      },
      {
        walletAvailableAmount: "9999999999.99",
        supportHoldAmount: "0.00",
        spendHoldAmount: "0.00",
        available: "9999999999.99",
        estimated: "9999999994.99",
      },
    ] as const;

    for (const schedule of schedules) {
      const { payouts } = createPayoutArithmeticRuntime(schedule);
      const preview = await payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "5.00" }, context);
      expect(preview.available_balance_amount, JSON.stringify(schedule)).toBe(schedule.available);
      expect(preview.estimated_wallet_balance_after, JSON.stringify(schedule)).toBe(schedule.estimated);
    }
  });

  it("payout-fee-preview quotes first UTC-month payout, subsequent payout, failed-first retry, and month rollover", async () => {
    vi.useFakeTimers();
    const feePolicy = {
      label: "Synthetic payout fee",
      percentageBps: 0,
      fixedAmount: "1.00",
      firstPayoutOfMonthFixedAmount: "2.00",
    } as const;
    try {
      vi.setSystemTime(new Date("2026-08-31T23:59:59.000Z"));
      const activeRuntime = createPayoutArithmeticRuntime({ feePolicy });
      const firstPreview = await activeRuntime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "10.00" },
        context,
      );
      expect(firstPreview).toMatchObject({
        requested_amount: "10.00",
        fee_amount: "3.00",
        net_amount: "7.00",
        monthly_active_fee_amount: "2.00",
        is_first_payout_of_month: true,
        fee_policy_version: "pol_synthetic_payout_fee",
      });
      expect(firstPreview.fee_lines).toEqual([
        { code: "payout-fee", label: "Synthetic payout fee", amount: "1.00" },
        { code: "monthly-active-fee", label: "First payout of the month", amount: "2.00" },
      ]);

      await activeRuntime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context);
      const secondPreview = await activeRuntime.payouts.previewPayoutRequest(
        { accountId: "acc_seller" as never, amount: "10.00" },
        context,
      );
      expect(secondPreview).toMatchObject({
        fee_amount: "1.00",
        net_amount: "9.00",
        monthly_active_fee_amount: "0.00",
        is_first_payout_of_month: false,
      });

      vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
      await expect(
        activeRuntime.payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "10.00" }, context),
      ).resolves.toMatchObject({ fee_amount: "3.00", net_amount: "7.00", is_first_payout_of_month: true });

      const fakeGateway = createFakeMoneyMovementGateway();
      const failedRuntime = createPayoutArithmeticRuntime({
        feePolicy,
        moneyMovementGateway: {
          ...fakeGateway,
          async transferPlatformBalanceToConnectedAccount() {
            throw refusedForGood("Synthetic terminal decline.");
          },
        },
      });
      const failed = await failedRuntime.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "10.00" },
        context,
      );
      expect(failed.payout.status).toBe("failed");
      await expect(
        failedRuntime.payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "10.00" }, context),
      ).resolves.toMatchObject({ fee_amount: "3.00", net_amount: "7.00", is_first_payout_of_month: true });

      const belowFeeRuntime = createPayoutArithmeticRuntime({
        feePolicy: { ...feePolicy, fixedAmount: "5.00", firstPayoutOfMonthFixedAmount: "0.00" },
      });
      await expect(
        belowFeeRuntime.payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "5.00" }, context),
      ).resolves.toMatchObject({
        fee_amount: "5.00",
        net_amount: "0.00",
        can_request: false,
        unavailable_reasons: ["payout-amount-below-fee"],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("payout-fee-concurrency serializes two first-of-month requests through one month stream", async () => {
    const runtime = createPayoutArithmeticRuntime({
      feePolicy: {
        label: "Synthetic payout fee",
        percentageBps: 0,
        fixedAmount: "1.00",
        firstPayoutOfMonthFixedAmount: "2.00",
      },
    });

    const results = await Promise.all([
      runtime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context),
      runtime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context),
    ]);

    expect(results.map((result) => result.payout.fee_amount).sort()).toEqual(["1.00", "3.00"]);
    expect(
      runtime.readAllEvents().filter((event) => event.eventType === "settlement.payout.monthly-baseline-recorded"),
    ).toHaveLength(1);
  });

  it("payout-fee-request-once replays an idempotent request without a second net or fee debit", async () => {
    const runtime = createPayoutArithmeticRuntime();
    const first = await runtime.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50", idempotencyKey: "payout-fee-once" },
      context,
    );
    const replay = await runtime.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50", idempotencyKey: "payout-fee-once" },
      context,
    );

    expect(replay).toEqual(first);
    expect(runtime.wallets.postEntry).not.toHaveBeenCalled();
    expect(runtime.wallets.planPayoutDebits).toHaveBeenCalledTimes(1);
    expect(runtime.wallets.planPayoutDebits.mock.calls[0]![0]).toMatchObject({
      payoutId: first.payoutId,
      debits: [
        { ledgerEntryId: `led_payout_${first.payoutId}`, kind: "payout", amount: "12.21" },
        { ledgerEntryId: `led_payout_fee_${first.payoutId}`, kind: "fee", amount: "0.29" },
      ],
    });
  });

  it("answers an agent's repeated payout request with the payout it already made", async () => {
    const runtime = createPayoutArithmeticRuntime();
    const tool = createSettlementPayoutMcpHandlers(runtime.payouts).toolHandlers["settlement.request-payout"]!;
    const ask = (amount: string, idempotencyKey: string) =>
      tool({
        actor: {
          sessionId: "sess_test",
          tenantId: "tnt_test",
          userId: "usr_test",
          accountId: "acc_seller",
          membershipId: "mem_test",
          roleKey: "owner",
          permissions: ["payouts.request"],
        },
        tool: null as never,
        arguments: { accountId: "acc_seller", amount, idempotencyKey },
        request: new Request("https://api.test/mcp"),
        protocol: { protocolVersion: "2025-06-18", stateless: false, clientInfo: null, clientCapabilities: null },
      });

    const first = await ask("5.00", "agent-payout-once");

    await expect(ask("5.00", "agent-payout-once")).resolves.toEqual(first);
    await expect(ask("6.00", "agent-payout-once")).rejects.toThrow();
    expect(runtime.wallets.planPayoutDebits).toHaveBeenCalledTimes(1);
  });

  it("records nothing and frees the key when the wallet refuses the debits, so the same request works later", async () => {
    const runtime = createPayoutArithmeticRuntime();
    runtime.wallets.planPayoutDebits.mockRejectedValueOnce(new SettlementDomainError(PAYOUT_BALANCE_RESERVED_MESSAGE));
    const ask = (idempotencyKey?: string) =>
      runtime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50", idempotencyKey }, context);

    await expectNamedSettlementRejection(ask("held-then-free"), PAYOUT_BALANCE_RESERVED_MESSAGE);
    expect(runtime.readAllEvents()).toEqual([]);
    expect(runtime.payoutRequestIdempotency.size).toBe(0);

    await expect(ask("held-then-free")).resolves.toMatchObject({ payout: { status: "in-transit" } });

    // Without a key the seller is told the same.
    runtime.wallets.planPayoutDebits.mockRejectedValueOnce(new SettlementDomainError(PAYOUT_BALANCE_RESERVED_MESSAGE));
    await expectNamedSettlementRejection(ask(), PAYOUT_BALANCE_RESERVED_MESSAGE);
  });

  it("gives its key back when the fee rises between its checks and its append", async () => {
    const gateway = createFakeMoneyMovementGateway();
    let afterChecks: (() => Promise<unknown>) | null = null;
    const runtime = createPayoutArithmeticRuntime({
      moneyMovementGateway: {
        ...gateway,
        retrievePlatformBalance: async (...args) => {
          const hook = afterChecks;
          afterChecks = null;
          await hook?.();
          return gateway.retrievePlatformBalance(...args);
        },
      },
      feePolicy: {
        label: "Synthetic monthly-race payout fee",
        percentageBps: 0,
        fixedAmount: "1.00",
        firstPayoutOfMonthFixedAmount: "6.00",
      },
    });
    const first = await runtime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context);
    afterChecks = () =>
      runtime.payouts.failPayout(
        {
          payoutId: first.payoutId,
          accountId: "acc_seller",
          netAmount: first.payout.net_amount,
          feeAmount: first.payout.fee_amount,
          currencyCode: "usd",
        },
        context,
      );

    await expect(
      runtime.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "5.50", idempotencyKey: "synthetic-month-race" },
        context,
      ),
    ).rejects.toThrow("Payout requested amount must exceed the payout fee.");
    expect(runtime.payoutRequestIdempotency.size).toBe(0);
    await expect(
      runtime.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "5.50", idempotencyKey: "synthetic-month-race" },
        context,
      ),
    ).rejects.toThrow("Requested payout amount must exceed the payout fee.");
    expect(runtime.payoutRequestIdempotency.size).toBe(0);
  });

  it("does not remove a competing owner while cleaning up a rejected pre-append reservation", async () => {
    const runtime = createPayoutArithmeticRuntime({
      feePolicy: {
        label: "Synthetic competing-owner payout fee",
        percentageBps: 0,
        fixedAmount: "1.00",
        firstPayoutOfMonthFixedAmount: "6.00",
      },
    });
    const first = await runtime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context);
    runtime.setAfterIdempotencyReservation(async () => {
      runtime.payoutRequestIdempotency.set("acc_seller:synthetic-competing-owner", {
        payout_id: "pyo_synthetic_competing_owner",
        requested_amount: "5.50",
        currency_code: "usd",
      });
      await runtime.payouts.failPayout(
        {
          payoutId: first.payoutId,
          accountId: "acc_seller",
          netAmount: first.payout.net_amount,
          feeAmount: first.payout.fee_amount,
          currencyCode: "usd",
        },
        context,
      );
    });

    await expect(
      runtime.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "5.50", idempotencyKey: "synthetic-competing-owner" },
        context,
      ),
      // The key is another request's now, and that one may have made its payout.
    ).rejects.toBeInstanceOf(PayoutRequestUnconfirmedError);
    expect(runtime.payoutRequestIdempotency.get("acc_seller:synthetic-competing-owner")?.payout_id).toBe(
      "pyo_synthetic_competing_owner",
    );
  });

  it("omits zero fee postings and reverses only the existing net debit", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const reservations = new Map<string, { payout_id: string; requested_amount: string; currency_code: string }>();
    const db = {
      query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("settlement_payout_request_idempotency")) {
          const key = `${String(values?.[0])}:${String(values?.[1])}`;
          const existing = reservations.get(key);
          if (sql.includes("INSERT INTO settlement_payout_request_idempotency")) {
            if (existing) return { rows: [{ ...existing, reserved: false }], rowCount: 1 };
            const inserted = {
              payout_id: String(values?.[2]),
              requested_amount: String(values?.[3]),
              currency_code: String(values?.[4]),
            };
            reservations.set(key, inserted);
            return { rows: [{ ...inserted, reserved: true }], rowCount: 1 };
          }
          return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
        }
        if (sql.includes("COUNT(*) FILTER")) {
          return {
            rows: [{ failed_payout_count: "0", stale_requested_payout_count: "0", in_transit_payout_count: "0" }],
            rowCount: 1,
          };
        }
        if (sql.includes("COALESCE(SUM")) return { rows: [{ amount: "0.00" }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }),
    };
    const realWallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    await seedAvailableWallet(realWallets, "100.00");
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      requestCommit: requestCommitOn(eventStore, db),
      wallets: {
        ...realWallets,
        getWallet: async () => ({
          account_id: "acc_seller",
          currency_code: "usd",
          pending_balance_amount: "0.00",
          available_balance_amount: "100.00",
          total_credited_amount: "100.00",
          total_debited_amount: "0.00",
          negative_balance_status: "in-good-standing" as const,
          negative_balance_started_at: null,
          collections_escalated_at: null,
          opened_at: "2026-09-11T00:00:00.000Z",
          updated_at: "2026-09-11T00:00:00.000Z",
        }),
      },
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      policies: {
        resolvePolicy: async (definition: { policyKey: string }, input?: { at?: string }) => ({
          policyKey: definition.policyKey,
          value:
            definition.policyKey === "settlement.payout-fee"
              ? {
                  label: "Synthetic zero payout fee",
                  percentageBps: 0,
                  fixedAmount: "0.00",
                  firstPayoutOfMonthFixedAmount: "0.00",
                }
              : { currencyCode: "usd", minimumAmount: "5.00", maximumAmount: "10000.00" },
          source: "policy" as const,
          documentId: "pol_synthetic_zero_payout_fee",
          resolvedAt: input?.at ?? new Date().toISOString(),
        }),
      } as never,
    });

    const first = await payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "10.00", idempotencyKey: "synthetic-zero-fee" },
      context,
    );
    expect(first.payout).toMatchObject({
      status: "in-transit",
      requested_amount: "10.00",
      fee_amount: "0.00",
      net_amount: "10.00",
      provider_payout_reference: expect.any(String),
    });
    await expect(
      payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "10.00", idempotencyKey: "synthetic-zero-fee" },
        context,
      ),
    ).resolves.toEqual(first);

    await payouts.failPayout(
      {
        payoutId: first.payoutId,
        accountId: "acc_seller",
        netAmount: "10.00",
        feeAmount: "0.00",
        currencyCode: "usd",
        failureReason: "Synthetic zero-fee failure",
        cause: "payout-failed",
      },
      context,
    );
    const payoutEntries = readAllEvents()
      .filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { payoutId?: string }).payoutId === first.payoutId,
      )
      .map((event) => event.payload);
    expect(payoutEntries).toEqual([
      expect.objectContaining({ kind: "payout", direction: "debit", amount: "10.00" }),
      expect.objectContaining({ kind: "payout-reversal", direction: "credit", amount: "10.00" }),
    ]);
  });

  it("settlement payout nested subtraction fails closed on signed range overflow", async () => {
    const overflow = {
      walletAvailableAmount: "0.00",
      supportHoldAmount: "9999999999.99",
      spendHoldAmount: "9999999999.99",
    } as const;
    const previewRuntime = createPayoutArithmeticRuntime(overflow);
    await expectNamedSettlementRejection(
      previewRuntime.payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "5.00" }, context),
      "Payout available balance must be a valid signed decimal.",
    );
    expect(previewRuntime.readAllEvents()).toHaveLength(0);

    const requestRuntime = createPayoutArithmeticRuntime(overflow);
    await expectNamedSettlementRejection(
      requestRuntime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "5.00" }, context),
      "Payout available balance must be a valid signed decimal.",
    );
    expect(requestRuntime.readAllEvents()).toHaveLength(0);
    expect(requestRuntime.wallets.postEntry).not.toHaveBeenCalled();
  });

  it("says in the payouts read that requests are paused after a failed payout, as the request itself decides", async () => {
    const pausedUntil = "2026-09-01T00:00:00.000Z";
    const paused = createPayoutArithmeticRuntime({ recentFailurePauseEndsAt: pausedUntil });

    const summary = await paused.payouts.getPayoutSummary({ accountId: "acc_seller", canRequestPayouts: true });
    expect(summary.availability).toEqual({
      can_request: false,
      unavailable_reasons: ["recent-payout-failure"],
      unavailable_reason_details: moneyStatusDetails(["recent-payout-failure"]),
      paused_until: pausedUntil,
    });
    const preview = await paused.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "10.00" },
      context,
    );
    expect(preview.unavailable_reasons).toEqual(["recent-payout-failure"]);
    await expectNamedSettlementRejection(
      paused.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "10.00" }, context),
      "Recent payout failures must be reviewed before requesting another payout.",
    );
    expect(paused.readAllEvents()).toHaveLength(0);

    const open = createPayoutArithmeticRuntime();
    const openSummary = await open.payouts.getPayoutSummary({ accountId: "acc_seller", canRequestPayouts: true });
    expect(openSummary.availability).toMatchObject({ can_request: true, unavailable_reasons: [], paused_until: null });
  });

  it("payout preview unavailable reasons are unchanged after money consolidation", async () => {
    const { payouts } = createPayoutArithmeticRuntime({
      walletAvailableAmount: "-5.00",
      walletPendingAmount: "10.00",
    });

    const preview = await payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "10.00" }, context);

    expect(preview.available_balance_amount).toBe("-5.00");
    expect(preview.unavailable_reasons).toEqual([
      "no-available-wallet-balance",
      "negative-balance-active",
      "payout-release-hold-active",
      "amount-exceeds-available-balance",
    ]);
  });

  it("platform balance accepts a signed negative amount and rejects malformed or out-of-range amounts with a named domain error", async () => {
    const negativeRuntime = createPayoutArithmeticRuntime({
      platformAvailableAmount: "-12.34",
      inTransitAmounts: ["55.00"],
    });
    await expect(negativeRuntime.payouts.getPlatformBalanceForecast()).resolves.toMatchObject({
      available_amount: "-12.34",
      pending_payout_demand_amount: "55.00",
      forecast_after_pending_demand_amount: "-67.34",
    });
    const negativePreview = await negativeRuntime.payouts.previewPayoutRequest(
      { accountId: "acc_seller" as never, amount: "5.00" },
      context,
    );
    expect(negativePreview.platform_available_amount).toBe("-12.34");
    expect(negativePreview.unavailable_reasons).toContain("platform-balance-insufficient");
    await expectNamedSettlementRejection(
      negativeRuntime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "5.00" }, context),
      "Platform balance is too low for this payout.",
    );
    expect(negativeRuntime.readAllEvents()).toHaveLength(0);
    expect(negativeRuntime.wallets.postEntry).not.toHaveBeenCalled();

    for (const availableAmount of ["abc", "10000000000000.00", "-10000000000000.00"]) {
      const forecastRuntime = createPayoutArithmeticRuntime({ platformAvailableAmount: availableAmount });
      await expectNamedSettlementRejection(
        forecastRuntime.payouts.getPlatformBalanceForecast(),
        "Platform available amount must be a valid signed decimal.",
      );

      const previewRuntime = createPayoutArithmeticRuntime({ platformAvailableAmount: availableAmount });
      await expectNamedSettlementRejection(
        previewRuntime.payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "5.00" }, context),
        "Platform available amount must be a valid signed decimal.",
      );

      const requestRuntime = createPayoutArithmeticRuntime({ platformAvailableAmount: availableAmount });
      await expectNamedSettlementRejection(
        requestRuntime.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "5.00" }, context),
        "Platform available amount must be a valid signed decimal.",
      );
      expect(requestRuntime.readAllEvents()).toHaveLength(0);
      expect(requestRuntime.wallets.postEntry).not.toHaveBeenCalled();
    }
  });

  it("a platform balance the provider will not give is told in our words, before any payout exists", async () => {
    for (const failure of [
      new ProviderAdapterError("configuration", "Invalid API Key provided: rk_live_123", 401),
      new ProviderTimeoutError(10_000),
      new TypeError("fetch failed"),
    ]) {
      const { payouts, readAllEvents, wallets } = createPayoutArithmeticRuntime({
        moneyMovementGateway: {
          ...createFakeMoneyMovementGateway(),
          async retrievePlatformBalance() {
            throw failure;
          },
        },
      });
      for (const ask of [payouts.previewPayoutRequest, payouts.requestPayout]) {
        await expectNamedSettlementRejection(
          ask({ accountId: "acc_seller" as never, amount: "5.00" }, context),
          "Payouts are temporarily unavailable. Try again later.",
        );
      }
      expect(readAllEvents()).toHaveLength(0);
      expect(wallets.postEntry).not.toHaveBeenCalled();
    }
  });

  it("platform balance forecast keeps every operand aggregate and result canonical", async () => {
    const validRuntime = createPayoutArithmeticRuntime({
      platformAvailableAmount: "100.00",
      inTransitAmounts: ["0.00", "55.00"],
    });
    await expect(validRuntime.payouts.getPlatformBalanceForecast()).resolves.toMatchObject({
      available_amount: "100.00",
      pending_payout_demand_amount: "55.00",
      forecast_after_pending_demand_amount: "45.00",
    });

    const malformedRowRuntime = createPayoutArithmeticRuntime({ inTransitAmounts: ["abc"] });
    await expectNamedSettlementRejection(
      malformedRowRuntime.payouts.getPlatformBalanceForecast(),
      "In-transit payout amount must be a valid decimal.",
    );

    const aggregateOverflowRuntime = createPayoutArithmeticRuntime({
      inTransitAmounts: ["9999999999.99", "9999999999.99"],
    });
    await expectNamedSettlementRejection(
      aggregateOverflowRuntime.payouts.getPlatformBalanceForecast(),
      "Pending payout demand amount must be a valid decimal.",
    );

    const forecastOverflowRuntime = createPayoutArithmeticRuntime({
      platformAvailableAmount: "-9999999999.99",
      inTransitAmounts: ["0.01"],
    });
    await expectNamedSettlementRejection(
      forecastOverflowRuntime.payouts.getPlatformBalanceForecast(),
      "Platform balance forecast must be a valid signed decimal.",
    );
  });

  it("turns a duplicate command with a stale expected version into a typed conflict", async () => {
    const { eventStore } = createInMemoryEventStore();
    const input = {
      streamId: "settlement.payout-conflict",
      expectedVersion: "no_stream" as const,
      context,
      events: [{ eventType: "settlement.payout.requested", payload: {} }],
    };

    await eventStore.appendToStream(input);
    await expect(eventStore.appendToStream(input)).rejects.toMatchObject({
      code: "concurrency_conflict",
      details: { currentVersion: 1 },
    });
  });

  it("records provider-health checks as settlement operation liveness telemetry", async () => {
    const operationEvents: Record<string, unknown>[] = [];
    const payouts = createPayoutRuntime({
      eventStore: createInMemoryEventStore().eventStore,
      checkpointStore: createCheckpointStore(),
      db: {} as never,
      wallets: {} as never,
      payoutReadiness: {} as never,
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    const health = await payouts.getProviderHealth();

    expect(health).toMatchObject({
      provider_name: "fake",
      adapter_mode: "fake",
    });
    expect(operationEvents).toEqual([
      expect.objectContaining({
        kind: "provider-health-checked",
        providerName: "fake",
      }),
    ]);
    expect(operationEvents[0]?.occurredAt).toEqual(expect.any(String));
  });

  it("issue-6299-acceptance-control reverses a payout whose debit committed beyond 500 wallet events", async () => {
    const { eventStore, readAllEvents, streams } = createInMemoryEventStore();
    let payoutRow: Record<string, unknown> | null = null;

    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        if (sql.includes("FROM settlement_payout_pages")) {
          return {
            rows: payoutRow ? [payoutRow] : [],
            rowCount: payoutRow ? 1 : 0,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };

    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });
    await seedAvailableWallet(wallets);
    const walletStreamId = "settlement.wallet-acc_seller";
    const fillerCount = 500 - (streams.get(walletStreamId)?.length ?? 0);
    await eventStore.appendToStream({
      streamId: walletStreamId,
      expectedVersion: streams.get(walletStreamId)?.length ?? 0,
      context,
      events: Array.from({ length: fillerCount }, (_, index) => ({
        eventType: "settlement.wallet.ledger-entry-posted",
        payload: {
          accountId: "acc_seller",
          ledgerEntryId: `led_pagination_${index}`,
          kind: "sale",
          direction: "credit",
          amount: "0.01",
          currencyCode: "usd",
          fundsStatus: "available",
          orderId: null,
          paymentId: null,
          payoutId: null,
          description: "Pagination control",
          postedAt: "2026-04-01T00:00:00.000Z",
        },
      })),
    });

    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
        destinationReference: "bank_123",
        note: "Weekly payout",
      },
      context,
    );

    expect(requested.payout).toMatchObject({
      payout_id: requested.payoutId,
      account_id: "acc_seller",
      requested_amount: "12.50",
      fee_amount: "0.29",
      net_amount: "12.21",
      status: "in-transit",
      provider_transfer_reference: expect.any(String),
      provider_payout_reference: expect.any(String),
      version: requested.version,
    });

    payoutRow = {
      payout_id: requested.payoutId,
      account_id: "acc_seller",
      amount: "12.50",
      currency_code: "usd",
      destination_reference: "bank_123",
      note: "Weekly payout",
      status: "requested",
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: null,
      completed_at: null,
      failed_at: null,
      failure_reason: null,
    };

    await payouts.failPayout(
      {
        payoutId: requested.payoutId,
        accountId: "acc_seller",
        failureReason: "Bank rejected transfer",
        failedAt: "2026-04-02T01:00:00.000Z",
        cause: "payout-failed",
      },
      context,
    );

    const payoutEvents = readAllEvents().filter((event) => event.eventType.startsWith("settlement.payout."));
    const walletEntryEvents = readAllEvents().filter(
      (event) =>
        event.eventType === "settlement.wallet.ledger-entry-posted" &&
        (event.payload as { payoutId?: string }).payoutId === requested.payoutId,
    );

    expect(payoutEvents.map((event) => event.eventType)).toEqual([
      "settlement.payout.monthly-baseline-recorded",
      "settlement.payout.monthly-request-counted",
      "settlement.payout.requested",
      "settlement.payout.provider-references-recorded",
      "settlement.payout.provider-references-recorded",
      "settlement.payout.in-transit-recorded",
      "settlement.payout.monthly-request-released",
      "settlement.payout.failed",
    ]);
    expect(walletEntryEvents).toHaveLength(4);
    expect(
      readAllEvents().find(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { kind?: string }).kind === "payout",
      )?.streamVersion,
    ).toBe(501);
    expect(walletEntryEvents[0]?.payload).toMatchObject({
      kind: "payout",
      direction: "debit",
      amount: "12.21",
    });
    expect(walletEntryEvents[1]?.payload).toMatchObject({
      kind: "fee",
      direction: "debit",
      amount: "0.29",
    });
    expect(walletEntryEvents[2]?.payload).toMatchObject({
      kind: "payout-reversal",
      direction: "credit",
      amount: "12.21",
    });
    expect(walletEntryEvents[3]?.payload).toMatchObject({
      kind: "fee",
      direction: "credit",
      amount: "0.29",
    });
  });

  it("refuses payout requests until the payout destination cooling window ends, whatever an old client sends", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-02T10:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const wallets = {
      getWallet: vi.fn(async () => ({
        account_id: "acc_seller",
        currency_code: "usd",
        pending_balance_amount: "0.00",
        available_balance_amount: "20.00",
        negative_balance_status: "in-good-standing",
      })),
      postEntry: vi.fn(async () => ({ ledgerEntryId: "led_test", version: 1 })),
      planPayoutDebits: unwrittenPayoutDebits,
    };
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets: wallets as never,
      payoutReadiness: createPayoutReadiness("ready", {
        payoutDestinationChangedAt: "2026-06-02T09:00:00.000Z",
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    const preview = await payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "12.50" }, context);
    expect(preview.can_request).toBe(false);
    expect(preview.unavailable_reasons).toContain("payout-destination-cooling-period");
    await expect(payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context)).rejects.toThrow(
      "You can request a payout once the waiting period ends.",
    );
    // Requests used to accept a token here. A client that still sends one waits like everybody else.
    const oldClient = { accountId: "acc_seller", amount: "12.50", sensitiveActionToken: "synthetic" } as never;
    await expect(payouts.requestPayout(oldClient, context)).rejects.toThrow(
      "You can request a payout once the waiting period ends.",
    );
    vi.setSystemTime(new Date("2026-06-03T09:00:00.000Z"));
    await expect(payouts.requestPayout(oldClient, context)).resolves.toMatchObject({
      payout: { status: "in-transit" },
    });
    vi.useRealTimers();
  });

  it("keeps to one time for a request, so that a wait ending meanwhile lets none through unasked", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-03T08:59:59.999Z"));
      const refreshProviderReadiness = vi.fn();
      const readiness = createPayoutReadiness("ready", { refreshProviderReadiness });
      const recorded = await readiness.getPayoutReadiness("acc_seller" as never);
      // Each look at when the destination changed takes a second here, so the wait is over after the first.
      Object.defineProperty(recorded, "payout_destination_changed_at", {
        get: () => {
          vi.setSystemTime(Date.now() + 1_000);
          return "2026-06-02T09:00:00.000Z";
        },
      });
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const payouts = createPayoutRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: withProviderAttempts({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }) as never,
        wallets: {
          getWallet: vi.fn(async () => ({
            account_id: "acc_seller",
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: "20.00",
            negative_balance_status: "in-good-standing",
          })),
          postEntry: vi.fn(async () => ({ ledgerEntryId: "led_test", version: 1 })),
          planPayoutDebits: unwrittenPayoutDebits,
        } as never,
        payoutReadiness: { ...readiness, getPayoutReadiness: async () => recorded } as never,
        moneyMovementGateway: createFakeMoneyMovementGateway(),
      });
      await expect(
        payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context),
      ).rejects.toThrow("You can request a payout once the waiting period ends.");
      expect(refreshProviderReadiness).not.toHaveBeenCalled();
      expect(readAllEvents()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors the payout destination cooling window kill switch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-02T10:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets: {
        getWallet: vi.fn(async () => ({
          account_id: "acc_seller",
          currency_code: "usd",
          pending_balance_amount: "0.00",
          available_balance_amount: "20.00",
          negative_balance_status: "in-good-standing",
        })),
        postEntry: vi.fn(async () => ({ ledgerEntryId: "led_test", version: 1 })),
        planPayoutDebits: unwrittenPayoutDebits,
      } as never,
      payoutReadiness: createPayoutReadiness("ready", {
        payoutDestinationChangedAt: "2026-06-02T09:00:00.000Z",
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      payoutDestinationFrictionPolicy: { enabled: false },
    });

    const preview = await payouts.previewPayoutRequest({ accountId: "acc_seller" as never, amount: "12.50" }, context);
    expect(preview.unavailable_reasons).not.toContain("payout-destination-cooling-period");
    await expect(
      payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context),
    ).resolves.toMatchObject({ payout: { status: "in-transit" } });
    vi.useRealTimers();
  });

  it("blocks payouts while available seller funds are tied to active support holds", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        if (sql.includes("FROM settlement_support_holds support_hold")) {
          return { rows: [{ amount: "12.00" }], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    const preview = await payouts.previewPayoutRequest(
      {
        accountId: "acc_seller" as never,
        amount: "10.00",
      },
      context,
    );

    expect(preview.can_request).toBe(false);
    expect(preview.available_balance_amount).toBe("8.00");
    expect(preview.unavailable_reasons).toContain("support-hold-active");
    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "10.00",
        },
        context,
      ),
    ).rejects.toThrow("Open support requests must be resolved");
  });

  it("pauses payout requests while the wallet has a negative balance", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("COUNT(*) FILTER")) {
          return {
            rows: [
              {
                failed_payout_count: "0",
                stale_requested_payout_count: "0",
                in_transit_payout_count: "0",
              },
            ],
          };
        }
        if (sql.includes("FROM settlement_support_holds support_hold")) {
          return { rows: [{ amount: "0.00" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const wallets = {
      getWallet: vi.fn(async () => ({
        account_id: "acc_seller",
        currency_code: "usd",
        pending_balance_amount: "0.00",
        available_balance_amount: "-12.00",
        total_credited_amount: "0.00",
        total_debited_amount: "12.00",
        negative_balance_status: "negative",
        negative_balance_started_at: "2026-04-02T00:02:00.000Z",
        collections_escalated_at: null,
        opened_at: "2026-04-02T00:00:00.000Z",
        updated_at: "2026-04-02T00:02:00.000Z",
      })),
    };
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets: wallets as never,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    const preview = await payouts.previewPayoutRequest(
      {
        accountId: "acc_seller" as never,
        amount: "10.00",
      },
      context,
    );

    expect(preview.can_request).toBe(false);
    expect(preview.unavailable_reasons).toContain("negative-balance-active");
    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "10.00",
        },
        context,
      ),
    ).rejects.toThrow("Negative balance must be recovered before requesting payout.");
  });

  it("blocks payout requests until payout readiness is ready", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const operationEvents: Record<string, unknown>[] = [];
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("pending"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
          destinationReference: "bank_123",
        },
        context,
      ),
    ).rejects.toThrow("Payout setup must be complete before requesting payouts.");
    expect(readAllEvents()).toHaveLength(0);
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-request-blocked-by-setup",
        accountId: "acc_seller",
        amount: "12.50",
        safeCategory: "setup_incomplete",
      }),
    );
  });

  it("keeps payout preview and requests blocked when embedded setup readiness is stale or requirements remain open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T17:00:00.000Z"));
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const operationEvents: Record<string, unknown>[] = [];
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready", {
        updatedAt: "2026-04-01T17:00:00.000Z",
        missingRequirements: ["external_account"],
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    const preview = await payouts.previewPayoutRequest(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );

    expect(preview.can_request).toBe(false);
    expect(preview.unavailable_reasons).toEqual(["payout-setup-refresh-required", "provider-requirements-open"]);
    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
          destinationReference: "bank_123",
        },
        context,
      ),
    ).rejects.toThrow("Payout setup status must be refreshed before requesting a payout.");
    expect(readAllEvents()).toHaveLength(0);
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-request-blocked-by-setup",
        accountId: "acc_seller",
        safeCategory: "setup_stale",
        staleReadiness: true,
        missingRequirementCount: 1,
      }),
    );
    vi.useRealTimers();
  });

  it("auto-refreshes stale-only payout readiness so a ready seller can preview and request payout in one attempt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T17:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const refreshProviderReadiness = vi.fn(createPayoutReadiness("ready").refreshProviderReadiness);
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready", {
        updatedAt: "2026-04-30T17:00:00.000Z",
        refreshProviderReadiness,
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });
    await seedAvailableWallet(wallets);

    const preview = await payouts.previewPayoutRequest(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );
    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
        destinationReference: "bank_123",
      },
      context,
    );

    expect(preview.can_request).toBe(true);
    expect(preview.unavailable_reasons).toEqual([]);
    expect(requested.payout.status).toBe("in-transit");
    expect(refreshProviderReadiness).toHaveBeenCalledTimes(2);
    expect(refreshProviderReadiness).toHaveBeenNthCalledWith(
      1,
      {
        accountId: "acc_seller",
        providerReference: "acct_test",
      },
      context,
    );
    expect(refreshProviderReadiness).toHaveBeenNthCalledWith(
      2,
      {
        accountId: "acc_seller",
        providerReference: "acct_test",
      },
      context,
    );
    vi.useRealTimers();
  });

  it("keeps stale-only payout readiness blocked when the auto-refresh fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T17:00:00.000Z"));
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const operationEvents: Record<string, unknown>[] = [];
    const refreshProviderReadiness = vi.fn(async () => {
      throw new Error("Provider readiness refresh failed.");
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready", {
        updatedAt: "2026-04-30T17:00:00.000Z",
        refreshProviderReadiness,
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    const preview = await payouts.previewPayoutRequest(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );

    expect(preview.can_request).toBe(false);
    expect(preview.unavailable_reasons).toEqual(["payout-setup-refresh-required"]);
    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
          destinationReference: "bank_123",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "payout_destination_unavailable" });
    expect(readAllEvents()).toHaveLength(0);
    expect(refreshProviderReadiness).toHaveBeenCalledTimes(2);
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-request-blocked-by-setup",
        accountId: "acc_seller",
        safeCategory: "destination_unavailable",
        staleReadiness: true,
        missingRequirementCount: 0,
      }),
    );
    vi.useRealTimers();
  });

  it("records payout request blocks when provider requirements remain open", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const operationEvents: Record<string, unknown>[] = [];
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready", {
        updatedAt: new Date().toISOString(),
        missingRequirements: ["external_account"],
      }),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
      operationsRecorder: {
        record: (event) => {
          operationEvents.push(event);
        },
      },
    });

    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
          destinationReference: "bank_123",
        },
        context,
      ),
    ).rejects.toThrow("Payout setup requirements must be resolved before requesting a payout.");

    expect(readAllEvents()).toHaveLength(0);
    expect(operationEvents).toContainEqual(
      expect.objectContaining({
        kind: "payout-request-blocked-by-setup",
        accountId: "acc_seller",
        safeCategory: "requirements_open",
        missingRequirementCount: 1,
      }),
    );
  });

  it("uses deterministic provider idempotency keys for transfer and payout submission", async () => {
    const { eventStore } = createInMemoryEventStore();
    const queries: string[] = [];
    const db = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const moneyMovementGateway = createFakeMoneyMovementGateway();
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway,
    });
    await seedAvailableWallet(wallets);

    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );

    expect(moneyMovementGateway.usedIdempotencyKeys).toContain(`settlement:payout:${requested.payoutId}:transfer`);
    expect(moneyMovementGateway.usedIdempotencyKeys).toContain(`settlement:payout:${requested.payoutId}:payout`);
    expect(queries.filter((sql) => sql.includes("INSERT INTO settlement_provider_operations"))).toHaveLength(2);
  });

  it("fails before creating payout events when platform balance is too low", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway({
        availableAmount: "10.00",
      }),
    });

    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
        },
        context,
      ),
    ).rejects.toThrow("Platform balance is too low for this payout.");
    expect(readAllEvents()).toHaveLength(0);
  });

  it("enforces payout amount policy before provider money movement", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20000.00",
                total_credited_amount: "20000.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const moneyMovementGateway = createFakeMoneyMovementGateway();
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway,
    });

    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "4.99",
        },
        context,
      ),
    ).rejects.toThrow("Payout amount must be at least 5.00 USD.");
    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "10000.01",
        },
        context,
      ),
    ).rejects.toThrow("Payout amount cannot exceed 10000.00 USD.");
    expect(moneyMovementGateway.usedIdempotencyKeys).toEqual([]);
    expect(readAllEvents()).toHaveLength(0);
  });

  it("leaves a payout recoverable without reversal when payout creation fails transiently after transfer succeeds", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const gateway = createFakeMoneyMovementGateway({ failPayout: true });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: gateway,
    });
    await seedAvailableWallet(wallets);

    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );

    expect(requested.payout).toMatchObject({
      payout_id: requested.payoutId,
      status: "requested",
      provider_transfer_reference: `tr_${requested.payoutId}`,
      provider_payout_reference: null,
    });
    expect(
      readAllEvents()
        .filter((event) => event.eventType.startsWith("settlement.payout."))
        .map((event) => event.eventType),
    ).toEqual([
      "settlement.payout.monthly-baseline-recorded",
      "settlement.payout.monthly-request-counted",
      "settlement.payout.requested",
      "settlement.payout.provider-references-recorded",
    ]);
    expect(
      readAllEvents()
        .filter(
          (event) =>
            event.eventType === "settlement.wallet.ledger-entry-posted" &&
            (event.payload as { payoutId?: string }).payoutId === requested.payoutId,
        )
        .map((event) => event.payload),
    ).toEqual([
      expect.objectContaining({ kind: "payout", direction: "debit", amount: "12.21" }),
      expect.objectContaining({ kind: "fee", direction: "debit", amount: "0.29" }),
    ]);
  });

  it("reverses the wallet when a terminal provider transfer decline fails payout submission", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const fakeGateway = createFakeMoneyMovementGateway();
    const terminalDeclineGateway = {
      ...fakeGateway,
      async transferPlatformBalanceToConnectedAccount() {
        throw refusedForGood("Provider transfer declined.");
      },
    } satisfies typeof fakeGateway;
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: terminalDeclineGateway,
    });
    await seedAvailableWallet(wallets);

    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );

    expect(requested.payout).toMatchObject({
      payout_id: requested.payoutId,
      status: "failed",
      failure_reason: "Payout account details need review.",
      provider_failure_message: expect.stringContaining("Provider"),
      version: requested.version,
    });

    expect(
      readAllEvents()
        .filter((event) => event.eventType.startsWith("settlement.payout."))
        .map((event) => event.eventType),
    ).toEqual([
      "settlement.payout.monthly-baseline-recorded",
      "settlement.payout.monthly-request-counted",
      "settlement.payout.requested",
      "settlement.payout.monthly-request-released",
      "settlement.payout.failed",
    ]);
    expect(
      readAllEvents()
        .filter(
          (event) =>
            event.eventType === "settlement.wallet.ledger-entry-posted" &&
            (event.payload as { payoutId?: string }).payoutId === requested.payoutId,
        )
        .map((event) => event.payload),
    ).toEqual([
      expect.objectContaining({ kind: "payout", direction: "debit" }),
      expect.objectContaining({ kind: "fee", direction: "debit" }),
      expect.objectContaining({ kind: "payout-reversal", direction: "credit" }),
      expect.objectContaining({ kind: "fee", direction: "credit" }),
    ]);
  });

  it("converges a stale requested provider-paid payout through recorded provider operations", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let payoutRow: Record<string, unknown> | null = null;
    const { db } = createPayoutProviderOperationDb(() => (payoutRow ? [payoutRow] : []));
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const fakeGateway = createFakeMoneyMovementGateway();
    let payoutCreateCount = 0;
    const payoutIdempotencyKeys: string[] = [];
    const gateway = {
      ...fakeGateway,
      async createConnectedAccountPayout(input: Parameters<typeof fakeGateway.createConnectedAccountPayout>[0]) {
        payoutCreateCount += 1;
        payoutIdempotencyKeys.push(input.idempotencyKey);
        if (payoutCreateCount === 1) {
          throw Object.assign(new Error("Provider payout request timed out."), { code: "timeout" });
        }
        return {
          providerPayoutReference: `po_${input.payoutId}`,
          providerStatus: "paid",
        };
      },
    } satisfies typeof fakeGateway;
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: gateway,
    });
    await seedAvailableWallet(wallets);

    const requested = await payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context);
    payoutRow = {
      payout_id: requested.payoutId,
      account_id: "acc_seller",
      amount: "12.21",
      requested_amount: "12.50",
      fee_amount: "0.29",
      net_amount: "12.21",
      currency_code: "usd",
      destination_reference: null,
      note: null,
      status: "requested",
      provider_transfer_reference: requested.payout.provider_transfer_reference,
      provider_payout_reference: null,
      provider_status: null,
      provider_failure_code: null,
      provider_failure_message: null,
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: null,
      completed_at: null,
      failed_at: null,
      failure_reason: null,
      last_provider_event_at: null,
      last_reconciled_at: null,
      retry_count: 0,
      next_retry_at: null,
      retry_reason: null,
    };

    const result = await payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);

    expect(result).toMatchObject({ checked: 1, reconciled: 1, ignored: 0, skipped: 0, errors: [] });
    expect(
      readAllEvents()
        .filter((event) => event.eventType.startsWith("settlement.payout."))
        .map((event) => event.eventType),
    ).toContain("settlement.payout.completed");
    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { kind?: string }).kind === "payout-reversal",
      ),
    ).toHaveLength(0);
    expect(payoutIdempotencyKeys).toEqual([
      `settlement:payout:${requested.payoutId}:payout`,
      `settlement:payout:${requested.payoutId}:payout`,
    ]);
  });

  it("correlates payout webhooks through recorded provider operation references", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let payoutRow: Record<string, unknown> | null = null;
    const { db } = createPayoutProviderOperationDb(() => (payoutRow ? [payoutRow] : []));
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const gateway = createFakeMoneyMovementGateway();
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: gateway,
    });
    await seedAvailableWallet(wallets);
    const requested = await payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context);
    payoutRow = {
      payout_id: requested.payoutId,
      account_id: "acc_seller",
      amount: "12.21",
      requested_amount: "12.50",
      fee_amount: "0.29",
      net_amount: "12.21",
      currency_code: "usd",
      destination_reference: null,
      note: null,
      status: "requested",
      provider_transfer_reference: null,
      provider_payout_reference: null,
      provider_status: null,
      provider_failure_code: null,
      provider_failure_message: null,
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: null,
      completed_at: null,
      failed_at: null,
      failure_reason: null,
      last_provider_event_at: null,
      last_reconciled_at: null,
      retry_count: 0,
      next_retry_at: null,
      retry_reason: null,
    };

    const result = await payouts.processMoneyMovementWebhook(
      {
        rawBody: JSON.stringify({
          kind: "payout-completed",
          providerEventId: "evt_provider_paid",
          providerPayoutReference: `po_${requested.payoutId}`,
          providerStatus: "paid",
        }),
        signatureHeader: null,
      },
      context,
    );

    expect(result).toEqual({ received: true, ignored: false });
    expect(
      readAllEvents()
        .filter((event) => event.eventType.startsWith("settlement.payout."))
        .map((event) => event.eventType),
    ).toContain("settlement.payout.completed");
  });

  it.each([
    ["recorded", { accountId: "acc_seller", version: 1 }, { received: true, ignored: false }],
    ["refused", "refused", { received: true, ignored: true }],
    ["unknown", null, null],
  ])("answers a provider account update that was %s", async (_name, recorded, answer) => {
    const { db } = createPayoutProviderOperationDb(() => []);
    const { eventStore } = createInMemoryEventStore();
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets: {} as never,
      payoutReadiness: { recordProviderReadinessFromWebhook: async () => recorded } as never,
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });
    const answered = payouts.processMoneyMovementWebhook(
      {
        rawBody: JSON.stringify({ kind: "payout-readiness-updated", providerReference: "acct_1" }),
        signatureHeader: null,
      },
      context,
    );

    // A refused update is acknowledged, so the provider does not send it again; an unknown account is retried.
    if (answer) await expect(answered).resolves.toEqual(answer);
    else await expect(answered).rejects.toThrow();
  });

  it("records no payout when the wallet cannot take its debits", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const realWallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    await seedAvailableWallet(realWallets);
    const wallets = {
      ...realWallets,
      planPayoutDebits: async () => {
        throw new Error("simulated unreadable wallet");
      },
    } satisfies WalletServices;
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    await expect(
      payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context),
    ).rejects.toBeInstanceOf(PayoutRequestUnconfirmedError);

    expect(readAllEvents().filter((event) => event.streamId.startsWith("settlement.payout"))).toEqual([]);
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => (event.payload as { kind?: string }).kind),
    ).toEqual(["sale"]);
  });

  it("posts the payout reversal on retry when failure was recorded before the reversal", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let payoutRow: Record<string, unknown> | null = null;
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        if (sql.includes("FROM settlement_payout_pages")) {
          return {
            rows: payoutRow ? [payoutRow] : [],
            rowCount: payoutRow ? 1 : 0,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const realWallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    await seedAvailableWallet(realWallets);
    let failNextReversal = true;
    const wallets = {
      ...realWallets,
      postEntry: async (...args: Parameters<WalletServices["postEntry"]>) => {
        if (args[0].kind === "payout-reversal" && failNextReversal) {
          failNextReversal = false;
          throw new Error("simulated crash after payout failure");
        }
        return realWallets.postEntry(...args);
      },
    } satisfies WalletServices;
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: {
        ...createFakeMoneyMovementGateway(),
        async transferPlatformBalanceToConnectedAccount() {
          throw refusedForGood("Provider transfer declined.");
        },
      },
    });

    await expect(
      payouts.requestPayout(
        {
          accountId: "acc_seller" as never,
          amount: "12.50",
        },
        context,
      ),
    ).resolves.toMatchObject({ payout: { status: "requested" } });
    expect(failNextReversal).toBe(false);

    const payoutId = (
      readAllEvents().find((event) => event.eventType === "settlement.payout.requested")?.payload as
        | { payoutId?: string }
        | undefined
    )?.payoutId;
    expect(payoutId).toEqual(expect.any(String));
    payoutRow = {
      payout_id: payoutId,
      account_id: "acc_seller",
      amount: "12.50",
      currency_code: "usd",
      destination_reference: null,
      note: null,
      status: "failed",
      provider_transfer_reference: null,
      provider_payout_reference: null,
      provider_status: "failed",
      provider_failure_code: null,
      provider_failure_message: "Provider transfer declined.",
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: null,
      completed_at: null,
      failed_at: "2026-04-02T01:00:00.000Z",
      failure_reason: "Payout account details need review.",
    };

    await payouts.failPayout(
      {
        payoutId: payoutId as string,
        accountId: "acc_seller",
        failureReason: "Payout account details need review.",
        failedAt: "2026-04-02T01:05:00.000Z",
      },
      context,
    );

    const walletEntryEvents = readAllEvents().filter(
      (event) =>
        event.eventType === "settlement.wallet.ledger-entry-posted" &&
        ["payout", "payout-reversal"].includes((event.payload as { kind?: string }).kind ?? ""),
    );
    expect(walletEntryEvents.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        ledgerEntryId: `led_payout_${payoutId}`,
        kind: "payout",
        direction: "debit",
      }),
      expect.objectContaining({
        ledgerEntryId: `led_payout_reversal_${payoutId}`,
        kind: "payout-reversal",
        direction: "credit",
      }),
    ]);
  });

  it("does not mark payout webhooks processed when the payout projection is not ready", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT provider_event_id") && sql.includes("settlement_money_movement_webhook_events")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO settlement_money_movement_webhook_events")) {
          throw new Error("Provider event should not be marked processed before payout effects commit.");
        }
        if (sql.includes("FROM settlement_payout_pages")) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    await expect(
      payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-completed",
            providerEventId: "evt_provider_paid_before_projection",
            providerPayoutReference: "po_missing",
          }),
          signatureHeader: null,
        },
        context,
      ),
    ).rejects.toThrow("Payout was not found for provider webhook.");
    expect(
      db.query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO settlement_money_movement_webhook_events")),
    ).toBe(false);
  });

  it("fails and reverses a payout from webhook metadata before the payout projection catches up", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const { db } = createPayoutProviderOperationDb(() => []);
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });
    await seedAvailableWallet(wallets);
    const requested = await payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context);

    await expect(
      payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-failed",
            providerEventId: "evt_failed_before_projection",
            payoutId: requested.payoutId,
            providerPayoutReference: `po_${requested.payoutId}`,
          }),
          signatureHeader: null,
        },
        context,
      ),
    ).resolves.toEqual({ received: true, ignored: false });

    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { kind?: string }).kind === "payout-reversal",
      ),
    ).toHaveLength(1);
    expect(readAllEvents().map((event) => event.eventType)).toContain("settlement.payout.failed");

    await expect(
      payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-failed",
            providerEventId: "evt_failed_before_projection",
            payoutId: requested.payoutId,
            providerPayoutReference: `po_${requested.payoutId}`,
          }),
          signatureHeader: null,
        },
        context,
      ),
    ).resolves.toEqual({ received: true, ignored: true, failure_class: "inbox-conflict" });
    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { kind?: string }).kind === "payout-reversal",
      ),
    ).toHaveLength(1);
    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { ledgerEntryId?: string }).ledgerEntryId ===
            `led_payout_fee_reversal_${requested.payoutId}`,
      ),
    ).toHaveLength(1);
  });

  it("processes duplicate payout failure webhooks without duplicate reversals", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let payoutRow: Record<string, unknown> | null = null;
    const processedProviderEvents = new Set<string>();
    const db = {
      query: async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("FROM settlement_wallet_pages")) {
          return {
            rows: [
              {
                account_id: "acc_seller",
                currency_code: "usd",
                pending_balance_amount: "0.00",
                available_balance_amount: "20.00",
                total_credited_amount: "20.00",
                total_debited_amount: "0.00",
                opened_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        if (sql.includes("FROM settlement_payout_pages")) {
          return {
            rows: payoutRow ? [payoutRow] : [],
            rowCount: payoutRow ? 1 : 0,
          };
        }

        if (sql.includes("settlement_money_movement_webhook_events")) {
          const providerEventId = String(values?.[0] ?? "");
          if (sql.includes("SELECT provider_event_id")) {
            return {
              rows: processedProviderEvents.has(providerEventId) ? [{ provider_event_id: providerEventId }] : [],
              rowCount: processedProviderEvents.has(providerEventId) ? 1 : 0,
            };
          }
          processedProviderEvents.add(providerEventId);
          return {
            rows: [{ provider_event_id: providerEventId }],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    };
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: withProviderAttempts(db) as never,
      wallets,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });
    await seedAvailableWallet(wallets);
    const requested = await payouts.requestPayout(
      {
        accountId: "acc_seller" as never,
        amount: "12.50",
      },
      context,
    );
    payoutRow = {
      payout_id: requested.payoutId,
      account_id: "acc_seller",
      amount: "12.21",
      requested_amount: "12.50",
      fee_amount: "0.29",
      net_amount: "12.21",
      currency_code: "usd",
      destination_reference: null,
      note: null,
      status: "in-transit",
      provider_transfer_reference: `tr_${requested.payoutId}`,
      provider_payout_reference: `po_${requested.payoutId}`,
      provider_status: "pending",
      provider_failure_code: null,
      provider_failure_message: null,
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: "2026-04-02T00:00:00.000Z",
      completed_at: null,
      failed_at: null,
      failure_reason: null,
    };

    const rawBody = JSON.stringify({
      kind: "payout-failed",
      providerEventId: "evt_fake_failure",
      providerPayoutReference: `po_${requested.payoutId}`,
    });
    await payouts.processMoneyMovementWebhook({ rawBody, signatureHeader: null }, context);
    await payouts.processMoneyMovementWebhook({ rawBody, signatureHeader: null }, context);

    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { kind?: string }).kind === "payout-reversal",
      ),
    ).toHaveLength(1);
    expect(
      readAllEvents().filter(
        (event) =>
          event.eventType === "settlement.wallet.ledger-entry-posted" &&
          (event.payload as { ledgerEntryId?: string }).ledgerEntryId ===
            `led_payout_fee_reversal_${requested.payoutId}`,
      ),
    ).toHaveLength(1);
  });

  it("hands off reconciliation immediately when the durable job claim is lost", async () => {
    const { eventStore } = createInMemoryEventStore();
    const payoutRow = {
      payout_id: "pay_handoff",
      account_id: "acc_seller",
      amount: "12.50",
      currency_code: "usd",
      destination_reference: null,
      note: null,
      status: "in-transit",
      provider_transfer_reference: "tr_handoff",
      provider_payout_reference: "po_handoff",
      provider_status: "pending",
      provider_failure_code: null,
      provider_failure_message: null,
      requested_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
      sent_at: "2026-04-02T00:00:00.000Z",
      completed_at: null,
      failed_at: null,
      failure_reason: null,
      last_provider_event_at: null,
      last_reconciled_at: null,
      retry_count: 0,
      next_retry_at: null,
      retry_reason: null,
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("settlement_payout_pages")) {
          return { rows: [payoutRow], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const gateway = createFakeMoneyMovementGateway();
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      wallets: {} as never,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: gateway,
    });
    const jobContext = {
      signal: new AbortController().signal,
      claimTtlMs: 120_000,
      throwIfCancelled: vi.fn(),
      renew: vi.fn(async () => {
        throw new Error("Payout reconciliation job claim was lost.");
      }),
      checkpointProgress: vi.fn(),
    };

    await expect(
      payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context, jobContext),
    ).rejects.toThrow("claim was lost");
    expect(gateway.usedIdempotencyKeys).toEqual([]);
    expect(jobContext.checkpointProgress).not.toHaveBeenCalled();
  });
});

const RELOCATED_PAYOUT = "<payout>";

function sqlEffect(sql: string) {
  const text = sql.replace(/\s+/g, " ").trim();
  const keyword = text.split(" ", 1)[0]!.toUpperCase();
  const target = /^WITH (\w+)/.exec(text)?.[1] ?? /\b(?:INTO|UPDATE|FROM) (\w+)/.exec(text)?.[1];
  return target ? `${keyword} ${target}` : keyword;
}

function recordGatewayEffects(effects: string[], gateway: MoneyMovementGateway): MoneyMovementGateway {
  return {
    ...gateway,
    async retrievePlatformBalance(input) {
      effects.push(`gateway retrievePlatformBalance ${JSON.stringify(input)}`);
      return gateway.retrievePlatformBalance(input);
    },
    async transferPlatformBalanceToConnectedAccount(input) {
      effects.push(`gateway transferPlatformBalanceToConnectedAccount ${JSON.stringify(input)}`);
      return gateway.transferPlatformBalanceToConnectedAccount(input);
    },
    async findPlatformTransferForPayout(input) {
      effects.push(`gateway findPlatformTransferForPayout ${JSON.stringify(input)}`);
      return gateway.findPlatformTransferForPayout(input);
    },
    async reversePlatformTransfer(input) {
      effects.push(`gateway reversePlatformTransfer ${JSON.stringify(input)}`);
      return gateway.reversePlatformTransfer(input);
    },
    async findConnectedAccountPayoutForPayout(input) {
      effects.push(`gateway findConnectedAccountPayoutForPayout ${JSON.stringify(input)}`);
      return gateway.findConnectedAccountPayoutForPayout(input);
    },
    async createConnectedAccountPayout(input) {
      effects.push(`gateway createConnectedAccountPayout ${JSON.stringify(input)}`);
      return gateway.createConnectedAccountPayout(input);
    },
    async retrieveConnectedAccountPayout(input, options) {
      const optionKeys = options === undefined ? "undefined" : Object.keys(options).join("+") || "{}";
      const signal = options?.signal instanceof AbortSignal ? "live" : "none";
      effects.push(
        `gateway retrieveConnectedAccountPayout ${JSON.stringify(input)} options=${optionKeys} signal=${signal}`,
      );
      return gateway.retrieveConnectedAccountPayout(input, options);
    },
    async parseMoneyMovementWebhook(input) {
      effects.push("gateway parseMoneyMovementWebhook");
      return gateway.parseMoneyMovementWebhook(input);
    },
  };
}

/** What the provider reports beside the status for a payout as relocationPayoutRow has it. */
const reportedForPayout = { amount: "12.21", currencyCode: "usd", payoutId: null } as const;

function relocationPayoutRow(payoutId: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    payout_id: payoutId,
    account_id: "acc_seller",
    amount: "12.21",
    requested_amount: "12.50",
    fee_amount: "0.29",
    net_amount: "12.21",
    currency_code: "usd",
    destination_reference: null,
    note: null,
    status: "in-transit",
    provider_transfer_reference: `tr_${payoutId}`,
    provider_payout_reference: `po_${payoutId}`,
    provider_status: "pending",
    provider_failure_code: null,
    provider_failure_message: null,
    requested_at: "2026-04-02T00:00:00.000Z",
    updated_at: "2026-04-02T00:00:00.000Z",
    sent_at: "2026-04-02T00:00:00.000Z",
    completed_at: null,
    failed_at: null,
    failure_reason: null,
    last_provider_event_at: null,
    last_reconciled_at: null,
    retry_count: 0,
    next_retry_at: null,
    retry_reason: null,
    ...overrides,
  };
}

function createRelocationHarness(
  options: Readonly<{
    payoutRows?: () => Record<string, unknown>[];
    gateway?: MoneyMovementGateway;
    /** Whether a pass still holds its claim on a payout when it reaches it. Left out, the claim is as stored. */
    renewWorkClaims?: boolean | ((payoutId: string) => boolean);
    afterPayoutCommitted?: PayoutRuntimeDeps["afterPayoutCommitted"];
    wrapWallets?: (wallets: WalletServices) => WalletServices;
    beforeQuery?: (sql: string, values?: readonly unknown[]) => Promise<void>;
    beforeRead?: (streamId: string) => void;
    /** Stands between the runtime and an append to several streams. */
    append?: NonNullable<EventStore["appendToStreams"]> extends (inputs: infer Inputs) => infer Results
      ? (inputs: Inputs, store: () => Results) => Results
      : never;
    /** The seller's provider account as payout setup reports it now. It is `acct_test` when this is left out. */
    providerAccount?: () => string | null;
  }> = {},
) {
  const effects: string[] = [];
  const { eventStore: memoryEventStore, readAllEvents } = createInMemoryEventStore();
  const eventStore: EventStore = {
    ...memoryEventStore,
    readStream: async (input) => {
      effects.push(`read ${input.streamId.replace(/-\d{4}-\d{2}$/, "-<month>")}`);
      options.beforeRead?.(input.streamId);
      return memoryEventStore.readStream(input);
    },
    appendToStream: async (input) => {
      const stored = await memoryEventStore.appendToStream(input);
      effects.push(...stored.map((event) => `event ${event.eventType}`));
      return stored;
    },
    appendToStreams: async (inputs) => {
      const store = async () => {
        const results = await memoryEventStore.appendToStreams!(inputs);
        effects.push(...results.flatMap((result) => result.storedEvents.map((event) => `event ${event.eventType}`)));
        return results;
      };
      return options.append ? options.append(inputs, store) : store();
    },
  };
  const {
    db: operationDb,
    operations,
    expireProviderAttempts,
  } = createPayoutProviderOperationDb(options.payoutRows ?? (() => []));
  const requestKeys = new Map<string, { payout_id: string; requested_amount: string; currency_code: string }>();
  let keyLock = Promise.resolve();
  /** One connection: it waits for the key's row while another connection has it, and keeps it until it ends. */
  const connect = async () => {
    let unlock = () => {};
    return {
      query: async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("FOR UPDATE")) {
          const before = keyLock;
          keyLock = new Promise<void>((resolve) => (unlock = resolve));
          await before;
          const kept = requestKeys.get(String(values?.[1]));
          return { rows: kept && kept.payout_id === values?.[2] ? [{ payout_id: kept.payout_id }] : [] };
        }
        if (sql.includes("DELETE FROM settlement_payout_request_idempotency")) {
          if (readAllEvents().some((event) => event.streamId === values?.[3])) return { rows: [] };
          requestKeys.delete(String(values?.[1]));
          return { rows: [{ payout_id: values?.[2] }] };
        }
        return { rows: [] };
      },
      release: () => unlock(),
    };
  };
  const db = {
    query: async (sql: string, values?: readonly unknown[]) => {
      effects.push(`db ${sqlEffect(sql)}`);
      await options.beforeQuery?.(sql, values);
      if (sql.includes("settlement_payout_request_idempotency")) {
        const key = String(values?.[1]);
        const kept = requestKeys.get(key);
        if (sql.includes("DELETE FROM")) requestKeys.delete(key);
        if (!sql.includes("INSERT INTO") || kept)
          return { rows: kept ? [{ ...kept, reserved: false }] : [], rowCount: kept ? 1 : 0 };
        const row = {
          payout_id: String(values?.[2]),
          requested_amount: String(values?.[3]),
          currency_code: String(values?.[4]),
        };
        requestKeys.set(key, row);
        return { rows: [{ ...row, reserved: true }], rowCount: 1 };
      }
      if (
        options.renewWorkClaims !== undefined &&
        sql.includes("UPDATE settlement_work_claims") &&
        sql.includes("'payout-reconciliation'")
      ) {
        const renewed =
          typeof options.renewWorkClaims === "function"
            ? options.renewWorkClaims(String(values?.[0]))
            : options.renewWorkClaims;
        return { rows: [], rowCount: renewed ? 1 : 0 };
      }
      return operationDb.query(sql, values);
    },
  };
  const readiness = createPayoutReadiness("ready");
  const payoutReadiness: PayoutReadinessServices = {
    ...readiness,
    getPayoutReadiness: async (...args) => {
      effects.push("readiness getPayoutReadiness");
      const current = await readiness.getPayoutReadiness(...args);
      return options.providerAccount ? { ...current, provider_reference: options.providerAccount() } : current;
    },
  };
  const operationsRecorder: SettlementOperationsRecorder = {
    record: (event) => {
      effects.push(`operation ${event.kind}${event.reason ? `: ${event.reason}` : ""}`);
    },
  };
  const wallets = createWalletRuntime({ eventStore, checkpointStore: createCheckpointStore(), db: db as never });
  const payouts = createPayoutRuntime({
    eventStore,
    checkpointStore: createCheckpointStore(),
    db: db as never,
    wallets: options.wrapWallets?.(wallets) ?? wallets,
    payoutReadiness,
    moneyMovementGateway: recordGatewayEffects(effects, options.gateway ?? createFakeMoneyMovementGateway()),
    operationsRecorder,
    afterPayoutCommitted: options.afterPayoutCommitted,
    requestCommit: createPayoutRequestCommit({
      pool: { connect } as never,
      eventStore: { appendToStreamsInTransaction: (_client, inputs) => eventStore.appendToStreams!(inputs) },
    }),
  });

  return {
    payouts,
    wallets,
    readAllEvents,
    operations,
    requestKeys,
    expireProviderAttempts,
    takeEffects(payoutId?: string) {
      return effects.splice(0).map((effect) => (payoutId ? effect.replaceAll(payoutId, RELOCATED_PAYOUT) : effect));
    },
  };
}

function createReconciliationJobPool(
  effects: string[],
  options: Readonly<{ payoutRow: Record<string, unknown>; failFirstParentUpdate?: boolean }>,
) {
  const at = "2026-04-02T00:00:00.000Z";
  const job = {
    job_id: "job_relocation",
    job_kind: "payout-reconciliation",
    status: "running",
    payload: { accountId: "acc_seller", limit: 1 },
    progress: { phase: "queued", completed: 0, total: 1, message: "Payout reconciliation queued." },
    result: null,
    error_message: null,
    event_context: context,
    claim_owner_id: null,
    claimed_until: null,
    attempt_count: 0,
    next_eligible_at: at,
    created_at: at,
    started_at: at,
    completed_at: null,
    updated_at: at,
  };
  const unit = {
    job_id: job.job_id,
    unit_id: String(options.payoutRow.payout_id),
    unit_kind: "payout-reconciliation",
    state: "running",
    payload: {
      payoutId: options.payoutRow.payout_id,
      providerPayoutReference: options.payoutRow.provider_payout_reference,
    },
    result: null,
    error_message: null,
    claim_owner_id: "worker_relocation:lane-0",
    claim_token: "claim_relocation",
    claimed_until: at,
    attempt_count: 1,
    created_at: at,
    updated_at: at,
    completed_at: null,
  };
  const prefixed = (prefix: string, row: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [`${prefix}${key}`, value]));
  let parentUpdates = 0;
  const answer = async (sql: string) => {
    if (sql.includes("WITH workflow_budget")) {
      return { rows: [{ ...prefixed("job_", job), ...prefixed("unit_", unit) }], rowCount: 1 };
    }
    if (sql.includes("WITH terminal_unit")) {
      return { rows: [{ job_id: job.job_id }], rowCount: 1 };
    }
    if (sql.includes("FROM settlement_payout_reconciliation_jobs WHERE job_id = $1 AND status IN")) {
      return { rows: [{ job_id: job.job_id }], rowCount: 1 };
    }
    if (sql.includes("FROM settlement_payout_reconciliation_work_units") && sql.includes("ORDER BY created_at ASC")) {
      const completed = {
        ...unit,
        state: "completed",
        result: { payoutId: unit.unit_id, status: "ignored", message: null },
      };
      return { rows: [completed], rowCount: 1 };
    }
    if (sql.trim().startsWith("UPDATE settlement_payout_reconciliation_jobs AS job")) {
      parentUpdates += 1;
      if (options.failFirstParentUpdate && parentUpdates === 1) {
        throw new Error("Synthetic parent job update failure.");
      }
      return { rows: [prefixed("job_", { ...job, status: "completed" })], rowCount: 1 };
    }
    if (sql.includes("FROM settlement_payout_pages")) {
      return { rows: [options.payoutRow], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  let transactions = 0;

  return {
    query: async (sql: string) => {
      effects.push(`pool ${sqlEffect(sql)}`);
      return answer(sql);
    },
    connect: async () => {
      transactions += 1;
      const transaction = `tx${transactions}`;
      return {
        query: async (sql: string) => {
          effects.push(`${transaction} ${sqlEffect(sql)}`);
          return answer(sql);
        },
        release: () => {
          effects.push(`${transaction} release`);
        },
      };
    },
  };
}

describe("payout relocation preserves ordered effects and transaction rollback", () => {
  it("keeps request commit, ledger posting, provider submission and in-transit marking in order", async () => {
    const harness = createRelocationHarness();
    await seedAvailableWallet(harness.wallets);
    harness.takeEffects();

    const requested = await harness.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50" },
      context,
    );

    expect(requested.payout).toMatchObject({
      status: "in-transit",
      requested_amount: "12.50",
      fee_amount: "0.29",
      net_amount: "12.21",
      provider_transfer_reference: `tr_${requested.payoutId}`,
      provider_payout_reference: `po_${requested.payoutId}`,
    });
    expect(harness.takeEffects(requested.payoutId)).toEqual([
      "db SELECT settlement_wallet_pages",
      "readiness getPayoutReadiness",
      "db SELECT settlement_payout_pages",
      "db SELECT settlement_ledger_entry_pages",
      "db SELECT settlement_wallet_spend_holds",
      "read settlement.payout-month-acc_seller-<month>",
      "db SELECT event_store_events",
      'gateway retrievePlatformBalance {"currencyCode":"usd"}',
      "read settlement.payout-<payout>",
      "read settlement.payout-month-acc_seller-<month>",
      "db SELECT event_store_events",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      // One commit: the month, the payout, its net debit and its fee.
      "event settlement.payout.monthly-baseline-recorded",
      "event settlement.payout.monthly-request-counted",
      "event settlement.payout.requested",
      "event settlement.wallet.ledger-entry-posted",
      "event settlement.wallet.ledger-entry-posted",
      "operation payout-requested",
      "db INSERT settlement_work_claims",
      "read settlement.payout-<payout>",
      "db SELECT settlement_provider_operations",
      "db INSERT settlement_provider_operations",
      "db UPDATE settlement_work_claims",
      'gateway transferPlatformBalanceToConnectedAccount {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:transfer"}',
      "db UPDATE settlement_provider_operations",
      "db INSERT settlement_provider_idempotency_keys",
      "read settlement.payout-<payout>",
      "event settlement.payout.provider-references-recorded",
      "operation provider-transfer-submitted",
      "db INSERT settlement_provider_operations",
      "db UPDATE settlement_work_claims",
      'gateway createConnectedAccountPayout {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:payout"}',
      "db UPDATE settlement_provider_operations",
      "db INSERT settlement_provider_idempotency_keys",
      "read settlement.payout-<payout>",
      "event settlement.payout.provider-references-recorded",
      "operation provider-payout-submitted",
      "read settlement.payout-<payout>",
      "event settlement.payout.in-transit-recorded",
      "db UPDATE settlement_work_claims",
    ]);
  });

  it("reverses a terminal transfer decline with the fixed net and fee reversal identities", async () => {
    const fakeGateway = createFakeMoneyMovementGateway();
    const harness = createRelocationHarness({
      gateway: {
        ...fakeGateway,
        async transferPlatformBalanceToConnectedAccount() {
          throw refusedForGood("Provider transfer declined.");
        },
      },
    });
    await seedAvailableWallet(harness.wallets);
    harness.takeEffects();

    const requested = await harness.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50" },
      context,
    );

    expect(requested.payout).toMatchObject({ status: "failed", failure_reason: "Payout account details need review." });
    expect(harness.takeEffects(requested.payoutId)).toEqual([
      "db SELECT settlement_wallet_pages",
      "readiness getPayoutReadiness",
      "db SELECT settlement_payout_pages",
      "db SELECT settlement_ledger_entry_pages",
      "db SELECT settlement_wallet_spend_holds",
      "read settlement.payout-month-acc_seller-<month>",
      "db SELECT event_store_events",
      'gateway retrievePlatformBalance {"currencyCode":"usd"}',
      "read settlement.payout-<payout>",
      "read settlement.payout-month-acc_seller-<month>",
      "db SELECT event_store_events",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      // One commit: the month, the payout, its net debit and its fee.
      "event settlement.payout.monthly-baseline-recorded",
      "event settlement.payout.monthly-request-counted",
      "event settlement.payout.requested",
      "event settlement.wallet.ledger-entry-posted",
      "event settlement.wallet.ledger-entry-posted",
      "operation payout-requested",
      "db INSERT settlement_work_claims",
      "read settlement.payout-<payout>",
      "db SELECT settlement_provider_operations",
      "db INSERT settlement_provider_operations",
      "db UPDATE settlement_work_claims",
      'gateway transferPlatformBalanceToConnectedAccount {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:transfer"}',
      "db UPDATE settlement_provider_operations",
      "operation payout-failed: Provider transfer declined.",
      "db UPDATE settlement_work_claims",
      "db SELECT settlement_payout_pages",
      "read settlement.payout-<payout>",
      "read settlement.payout-month-acc_seller-<month>",
      "event settlement.payout.monthly-request-released",
      "event settlement.payout.failed",
      "db SELECT settlement_work_claims",
      "db SELECT settlement_provider_operations",
      // One read of the ledger, then the two commands of each reversal's posting.
      "read settlement.wallet-acc_seller",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      "event settlement.wallet.ledger-entry-posted",
      "operation payout-reversal-posted: Payout account details need review.",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      "db SELECT event_store_aggregate_snapshots",
      "read settlement.wallet-acc_seller",
      "event settlement.wallet.ledger-entry-posted",
      "operation payout-reversal-posted: Payout account details need review.",
      "db UPDATE settlement_work_claims",
    ]);
    expect(
      harness
        .readAllEvents()
        .filter(
          (event) =>
            event.eventType === "settlement.wallet.ledger-entry-posted" &&
            (event.payload as { payoutId?: string }).payoutId === requested.payoutId,
        )
        .map((event) => (event.payload as { ledgerEntryId: string }).ledgerEntryId),
    ).toEqual([
      `led_payout_${requested.payoutId}`,
      `led_payout_fee_${requested.payoutId}`,
      `led_payout_reversal_${requested.payoutId}`,
      `led_payout_fee_reversal_${requested.payoutId}`,
    ]);
  });

  it("leaves recording a reversal to the run that posted it first", async () => {
    const fakeGateway = createFakeMoneyMovementGateway();
    const harness = createRelocationHarness({
      gateway: {
        ...fakeGateway,
        async transferPlatformBalanceToConnectedAccount() {
          throw refusedForGood("Provider transfer declined.");
        },
      },
      wrapWallets: (wallets) => ({
        ...wallets,
        async postEntry(params, eventContext) {
          // Another run returns the money after this one has read the ledger.
          if (params.ledgerEntryId.startsWith("led_payout_reversal_")) await wallets.postEntry(params, eventContext);
          return wallets.postEntry(params, eventContext);
        },
      }),
    });
    await seedAvailableWallet(harness.wallets);
    const before = await harness.wallets.loadWalletState("acc_seller" as never);
    harness.takeEffects();

    await harness.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context);

    // Only the fee reversal is this run's own.
    expect(
      harness.takeEffects().filter((effect) => effect.startsWith("operation payout-reversal-posted")),
    ).toHaveLength(1);
    const after = await harness.wallets.loadWalletState("acc_seller" as never);
    expect(after.availableBalanceAmount).toBe(before.availableBalanceAmount);
    expect(after.entries.filter((entry) => entry.payoutId !== null && entry.direction === "credit")).toHaveLength(2);
  });

  it("records provider references before completing from webhook metadata and dedupes the redelivery", async () => {
    const harness = createRelocationHarness({ gateway: createFakeMoneyMovementGateway({ failPayout: true }) });
    await seedAvailableWallet(harness.wallets);
    const requested = await harness.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50" },
      context,
    );
    expect(requested.payout).toMatchObject({ status: "requested", provider_payout_reference: null });
    harness.takeEffects();
    const delivery = {
      rawBody: JSON.stringify({
        kind: "payout-completed",
        providerEventId: "evt_relocation_paid",
        amount: reportedForPayout.amount,
        currencyCode: reportedForPayout.currencyCode,
        payoutId: requested.payoutId,
        providerPayoutReference: `po_${requested.payoutId}`,
        providerStatus: "paid",
      }),
      signatureHeader: null,
    };

    const first = await harness.payouts.processMoneyMovementWebhook(delivery, context);
    const firstEffects = harness.takeEffects(requested.payoutId);
    const redelivery = await harness.payouts.processMoneyMovementWebhook(delivery, context);

    expect(first).toEqual({ received: true, ignored: false });
    expect(firstEffects).toEqual([
      "gateway parseMoneyMovementWebhook",
      "db SELECT settlement_money_movement_webhook_events",
      "db SELECT settlement_payout_pages",
      "db SELECT settlement_payout_pages",
      "read settlement.payout-<payout>",
      "read settlement.payout-<payout>",
      "db SELECT settlement_provider_operations",
      "read settlement.payout-<payout>",
      "event settlement.payout.provider-references-recorded",
      "event settlement.payout.completed",
      "operation payout-completed",
      "db SELECT settlement_provider_operations",
      "db INSERT settlement_money_movement_webhook_events",
    ]);
    expect(redelivery).toEqual({ received: true, ignored: true, failure_class: "inbox-conflict" });
    expect(harness.takeEffects(requested.payoutId)).toEqual([
      "gateway parseMoneyMovementWebhook",
      "db SELECT settlement_money_movement_webhook_events",
      "operation money-movement-webhook-ignored: Provider webhook event was already processed.",
    ]);
  });

  it("renews each reconciliation claim and passes the side-effect signal to the provider read", async () => {
    let payoutRow: Record<string, unknown> | null = null;
    const fakeGateway = createFakeMoneyMovementGateway();
    const harness = createRelocationHarness({
      payoutRows: () => (payoutRow ? [payoutRow] : []),
      renewWorkClaims: true,
      gateway: {
        ...fakeGateway,
        async retrieveConnectedAccountPayout(input) {
          return {
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "paid",
            failureCode: null,
            failureMessage: null,
          };
        },
      },
    });
    await seedAvailableWallet(harness.wallets);
    const requested = await harness.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50" },
      context,
    );
    payoutRow = relocationPayoutRow(requested.payoutId);
    harness.takeEffects();
    const checkpoints: unknown[] = [];
    const jobContext = {
      signal: new AbortController().signal,
      claimTtlMs: 120_000,
      throwIfCancelled: vi.fn(),
      renew: vi.fn(async () => undefined),
      checkpointProgress: vi.fn(async (progress: unknown, result?: unknown) => {
        checkpoints.push({ progress, result });
      }),
    };

    const result = await harness.payouts.reconcilePayoutsNeedingAttention(
      { accountId: "acc_seller", limit: 1, claimOwnerId: "worker_relocation", claimTtlMs: 60_000 },
      context,
      jobContext,
    );

    expect(result).toEqual({ checked: 1, reconciled: 1, ignored: 0, skipped: 0, errors: [] });
    expect(harness.takeEffects(requested.payoutId)).toEqual([
      "db WITH candidates",
      "db UPDATE settlement_work_claims",
      "db SELECT settlement_payout_pages",
      "db SELECT settlement_provider_operations",
      'gateway retrieveConnectedAccountPayout {"providerReference":"acct_test","providerPayoutReference":"po_<payout>"} options=signal signal=live',
      "read settlement.payout-<payout>",
      "event settlement.payout.completed",
      "operation payout-completed",
      "db SELECT settlement_provider_operations",
      "db INSERT settlement_reconciliation_runs",
    ]);
    expect(jobContext.throwIfCancelled).toHaveBeenCalledTimes(2);
    expect(checkpoints).toEqual([
      {
        progress: { phase: "processing", completed: 1, total: 1, message: "Reconciled payout." },
        result: { checked: 1, reconciled: 1, ignored: 0, skipped: 0, errors: [] },
      },
    ]);
  });

  it("skips a payout whose work claim cannot be renewed, before any provider I/O, and records the pass", async () => {
    const harness = createRelocationHarness({
      payoutRows: () => [relocationPayoutRow("pyo_relocation_claim")],
      renewWorkClaims: false,
    });

    await expect(
      harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1, claimOwnerId: "worker_relocation", claimTtlMs: 60_000 },
        context,
      ),
    ).resolves.toEqual({ checked: 1, reconciled: 0, ignored: 0, skipped: 1, errors: [] });
    expect(harness.takeEffects()).toEqual([
      "db WITH candidates",
      "db UPDATE settlement_work_claims",
      "db INSERT settlement_reconciliation_runs",
    ]);
  });

  it("goes on to the next payout when the claim on one was lost", async () => {
    const harness = createRelocationHarness({
      payoutRows: () => [relocationPayoutRow("pyo_claim_lost"), relocationPayoutRow("pyo_claim_kept")],
      renewWorkClaims: (payoutId) => payoutId !== "pyo_claim_lost",
    });

    const result = await harness.payouts.reconcilePayoutsNeedingAttention(
      { accountId: "acc_seller", limit: 2, claimOwnerId: "worker_relocation", claimTtlMs: 60_000 },
      context,
    );

    expect(result).toMatchObject({ checked: 2, skipped: 1, errors: [] });
    expect(result.reconciled + result.ignored).toBe(1);
    const effects = harness.takeEffects();
    const providerCalls = effects.filter((effect) => effect.startsWith("gateway "));
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]).toContain('"providerPayoutReference":"po_pyo_claim_kept"');
    expect(effects.at(-1)).toBe("db INSERT settlement_reconciliation_runs");
  });

  it("resubmits a missing transfer and payout through reconciliation with the recorded idempotency identities", async () => {
    let payoutRow: Record<string, unknown> | null = null;
    const fakeGateway = createFakeMoneyMovementGateway();
    let transferAttempts = 0;
    const harness = createRelocationHarness({
      payoutRows: () => (payoutRow ? [payoutRow] : []),
      gateway: {
        ...fakeGateway,
        async transferPlatformBalanceToConnectedAccount(input) {
          transferAttempts += 1;
          if (transferAttempts === 1) {
            throw Object.assign(new Error("Provider transfer timed out."), { code: "timeout" });
          }
          return fakeGateway.transferPlatformBalanceToConnectedAccount(input);
        },
      },
    });
    await seedAvailableWallet(harness.wallets);
    const requested = await harness.payouts.requestPayout(
      { accountId: "acc_seller" as never, amount: "12.50" },
      context,
    );
    expect(requested.payout).toMatchObject({ status: "requested", provider_transfer_reference: null });
    payoutRow = relocationPayoutRow(requested.payoutId, {
      status: "requested",
      provider_transfer_reference: null,
      provider_payout_reference: null,
      provider_status: null,
      sent_at: null,
    });
    harness.takeEffects();

    const result = await harness.payouts.reconcilePayoutsNeedingAttention(
      { accountId: "acc_seller", limit: 1 },
      context,
    );

    expect(result).toEqual({ checked: 1, reconciled: 1, ignored: 0, skipped: 0, errors: [] });
    expect(harness.takeEffects(requested.payoutId)).toEqual([
      "db SELECT settlement_payout_pages",
      "db INSERT settlement_work_claims",
      "read settlement.payout-<payout>",
      "read settlement.wallet-acc_seller",
      "readiness getPayoutReadiness",
      "db SELECT settlement_provider_operations",
      'gateway findPlatformTransferForPayout {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd"}',
      "read settlement.payout-<payout>",
      "read settlement.wallet-acc_seller",
      "db INSERT settlement_provider_operations",
      "db UPDATE settlement_work_claims",
      'gateway transferPlatformBalanceToConnectedAccount {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:transfer"}',
      "db UPDATE settlement_provider_operations",
      "db INSERT settlement_provider_idempotency_keys",
      "read settlement.payout-<payout>",
      "event settlement.payout.provider-references-recorded",
      "read settlement.payout-<payout>",
      "read settlement.wallet-acc_seller",
      "db INSERT settlement_provider_operations",
      "db UPDATE settlement_work_claims",
      'gateway createConnectedAccountPayout {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:payout"}',
      "db UPDATE settlement_provider_operations",
      "db INSERT settlement_provider_idempotency_keys",
      "read settlement.payout-<payout>",
      "event settlement.payout.provider-references-recorded",
      "read settlement.payout-<payout>",
      "event settlement.payout.in-transit-recorded",
      "db UPDATE settlement_work_claims",
      "db INSERT settlement_reconciliation_runs",
    ]);
  });

  describe("sends money only for a payout the wallet still holds", () => {
    const requestedRow = {
      status: "requested",
      provider_transfer_reference: null,
      provider_payout_reference: null,
      provider_status: null,
      sent_at: null,
    };

    function sends(effects: readonly string[]) {
      return effects.filter((effect) => /^gateway (transferPlatformBalance|createConnectedAccountPayout)/.test(effect));
    }

    function returns(effects: readonly string[]) {
      return effects.filter((effect) => effect.startsWith("gateway reversePlatformTransfer"));
    }

    function reportFailed(
      harness: ReturnType<typeof createRelocationHarness>,
      payoutId: string,
      providerEventId: string,
      providerPayoutReference = `po_${payoutId}`,
    ) {
      return harness.payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-failed",
            providerEventId,
            payoutId,
            providerPayoutReference,
            amount: reportedForPayout.amount,
            currencyCode: reportedForPayout.currencyCode,
          }),
          signatureHeader: null,
        },
        context,
      );
    }

    async function reportPaid(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      await harness.payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-completed",
            providerEventId: "evt_paid",
            payoutId,
            providerPayoutReference: `po_${payoutId}`,
          }),
          signatureHeader: null,
        },
        context,
      );
      expect(payoutStatusEvents(harness, payoutId).at(-1)).toBe("settlement.payout.completed");
    }

    async function recordTransfer(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      await harness.payouts.commandHandler({
        streamId: `settlement.payout-${payoutId}`,
        command: {
          type: "RecordPayoutProviderReferences",
          providerTransferReference: `tr_${payoutId}`,
          providerPayoutReference: null,
          providerStatus: null,
          recordedAt: "2026-04-02T00:30:00.000Z",
        },
        context,
      });
    }

    function walletEffect(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    function payoutStatusEvents(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.streamId === `settlement.payout-${payoutId}`)
        .map((event) => event.eventType);
    }

    async function requestWithoutSending(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      await harness.payouts.commandHandler({
        streamId: `settlement.payout-${payoutId}`,
        command: {
          type: "RequestPayout",
          payoutId: payoutId as never,
          accountId: "acc_seller" as never,
          requestedAmount: "12.50",
          feeAmount: "0.29",
          netAmount: "12.21",
          currencyCode: "usd",
          destinationReference: null,
          note: null,
          requestedAt: "2026-04-02T00:00:00.000Z",
        },
        context,
      });
    }

    async function postDebit(
      harness: ReturnType<typeof createRelocationHarness>,
      payoutId: string,
      ledgerEntryId: string,
    ) {
      await harness.wallets.postEntry(
        {
          accountId: "acc_seller" as never,
          ledgerEntryId: ledgerEntryId as never,
          kind: "payout",
          direction: "debit",
          amount: "12.21",
          currencyCode: "usd",
          fundsStatus: "available",
          payoutId: payoutId as never,
          description: "Payout",
          postedAt: "2026-04-02T00:00:00.000Z",
        },
        context,
      );
    }

    async function failWithoutRefund(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      await harness.payouts.commandHandler({
        streamId: `settlement.payout-${payoutId}`,
        command: {
          type: "FailPayout",
          failureReason: "Payout account details need review.",
          providerStatus: "failed",
          providerFailureCode: null,
          providerFailureMessage: null,
          failedAt: "2026-04-02T01:00:00.000Z",
        },
        context,
      });
    }

    function declineFirstTransfer(): MoneyMovementGateway {
      const gateway = createFakeMoneyMovementGateway();
      let attempts = 0;
      return {
        ...gateway,
        async transferPlatformBalanceToConnectedAccount(input) {
          attempts += 1;
          if (attempts === 1) {
            throw refusedForGood("Provider transfer declined.");
          }
          return gateway.transferPlatformBalanceToConnectedAccount(input);
        },
      };
    }

    it.each(["failed", "requested"])("does not resend a refunded payout whose row reads %s", async (status) => {
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        gateway: declineFirstTransfer(),
      });
      await seedAvailableWallet(harness.wallets);
      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      expect(payout.status).toBe("failed");
      payoutRow = relocationPayoutRow(payoutId, { ...requestedRow, status });
      harness.takeEffects();

      for (let run = 0; run < 2; run += 1) {
        await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
      }

      expect(sends(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });

    it("records and sends nothing for a payout the wallet no longer covers", async () => {
      const harness = createRelocationHarness();
      await seedAvailableWallet(harness.wallets);
      const ask = () => harness.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context);
      await ask();
      const before = harness.readAllEvents().length;
      harness.takeEffects();

      // The wallet page still shows the balance the first payout took.
      await expectNamedSettlementRejection(ask(), "Available balance is too low for this payout.");

      expect(sends(harness.takeEffects())).toEqual([]);
      expect(harness.readAllEvents()).toHaveLength(before);
    });

    describe("a hold placed while a payout is requested", () => {
      async function hold(harness: ReturnType<typeof createRelocationHarness>, amount: string) {
        await harness.wallets.placeSpendHold(
          { accountId: "acc_seller" as never, holdId: "hold_label_1", amount, placedAt: "2026-04-02T00:00:00.000Z" },
          context,
        );
      }

      // 20.00 is there and 12.50 is asked for: 12.21 is sent and 0.29 is the fee.
      it.each([
        ["reserves what would be sent", "15.00"],
        ["reserves one cent of the fee", "7.51"],
      ])("refuses the payout when it %s", async (_name, amount) => {
        for (const moment of ["before the wallet is read", "between that read and the commit"]) {
          const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
            wrapWallets: (wallets) => ({
              ...wallets,
              planPayoutDebits: async (params, eventContext) => {
                if (moment === "before the wallet is read") await hold(harness, amount);
                const planned = await wallets.planPayoutDebits(params, eventContext);
                await hold(harness, amount);
                return planned;
              },
            }),
          });
          await seedAvailableWallet(harness.wallets);
          harness.takeEffects();

          await expectNamedSettlementRejection(
            harness.payouts.requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context),
            PAYOUT_BALANCE_RESERVED_MESSAGE,
          );

          expect(sends(harness.takeEffects())).toEqual([]);
          expect(harness.readAllEvents().filter((event) => event.streamId.startsWith("settlement.payout"))).toEqual([]);
          expect(await harness.wallets.loadWalletState("acc_seller" as never)).toMatchObject({
            availableBalanceAmount: "20.00",
            heldBalanceAmount: amount,
          });
        }
      });

      it("leaves the payout alone when enough stays free for it and its fee", async () => {
        const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
          wrapWallets: (wallets) => ({
            ...wallets,
            planPayoutDebits: async (params, eventContext) => {
              const planned = await wallets.planPayoutDebits(params, eventContext);
              await hold(harness, "7.50");
              return planned;
            },
          }),
        });
        await seedAvailableWallet(harness.wallets);

        const { payoutId, payout } = await harness.payouts.requestPayout(
          { accountId: "acc_seller" as never, amount: "12.50" },
          context,
        );

        expect(payout.status).toBe("in-transit");
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
        expect(await harness.wallets.loadWalletState("acc_seller" as never)).toMatchObject({
          availableBalanceAmount: "7.50",
          heldBalanceAmount: "7.50",
        });
      });
    });

    describe("a request whose append ended without an answer", () => {
      const request = { accountId: "acc_seller" as never, amount: "12.50", idempotencyKey: "one-payout" };
      const unanswered = [
        ["the answer to COMMIT was lost", lostCommitAnswer],
        [
          "the store failed without saying when",
          async () =>
            createEventStoreError("infrastructure_failure", "Failed to append events to Postgres event store."),
        ],
      ] as const;

      /** A seller with 20.00, whose payouts the job finds on its page. */
      async function seller(options: Parameters<typeof createRelocationHarness>[0]) {
        const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
          ...options,
          payoutRows: () => requested(harness).map((payoutId) => relocationPayoutRow(payoutId, requestedRow)),
        });
        await seedAvailableWallet(harness.wallets);
        harness.takeEffects();
        return harness;
      }

      function requested(harness: ReturnType<typeof createRelocationHarness>) {
        return harness
          .readAllEvents()
          .filter((event) => event.eventType === "settlement.payout.requested")
          .map((event) => event.streamId.replace("settlement.payout-", ""));
      }

      async function reconcile(harness: ReturnType<typeof createRelocationHarness>) {
        await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
      }

      it.each(unanswered)("goes on with the payout when it was stored: %s", async (_name, failure) => {
        let appends = 0;
        const harness = await seller({
          append: async (_inputs, store) => {
            const stored = await store();
            if (++appends === 1) throw await failure();
            return stored;
          },
        });

        const first = await harness.payouts.requestPayout(request, context);
        expect(first.payout.status).toBe("in-transit");
        await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
          payoutId: first.payoutId,
        });
        await reconcile(harness);

        expect(requested(harness)).toEqual([first.payoutId]);
        expect(walletEffect(harness, first.payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
        expect(sends(harness.takeEffects())).toHaveLength(2);
      });

      it.each(unanswered)(
        "pays once when nobody can say at first whether it was stored: %s",
        async (_name, failure) => {
          let down = false;
          const harness = await seller({
            append: async (_inputs, store) => {
              await store();
              down = true;
              throw await failure();
            },
            beforeRead: (streamId) => {
              if (down && streamId.startsWith("settlement.payout-pyo")) throw new Error("Connection terminated");
            },
          });

          const unconfirmed = await harness.payouts.requestPayout(request, context).catch((error: unknown) => error);
          // Not a refusal: an agent is told that the outcome is unknown, and the route answers 503.
          expect(unconfirmed).toBeInstanceOf(PayoutRequestUnconfirmedError);
          expect(isInternalFailure(unconfirmed)).toBe(true);
          expect(harness.requestKeys.size).toBe(1);
          expect(sends(harness.takeEffects())).toEqual([]);

          down = false;
          const [payoutId] = requested(harness);
          await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
            payoutId,
            payout: { status: "requested" },
          });
          await reconcile(harness);
          await harness.payouts.requestPayout(request, context);

          expect(requested(harness)).toEqual([payoutId]);
          expect(walletEffect(harness, payoutId!)).toEqual(["debit 12.21", "debit 0.29"]);
          expect(sends(harness.takeEffects())).toHaveLength(2);
        },
      );

      it("finds a payout that is stored only after it was looked for", async () => {
        let late: (() => Promise<unknown>) | null = null;
        const harness = await seller({
          append: async (inputs, store) => {
            if (inputs.some((input) => input.events.length > 0) && !late) {
              late = store;
              throw await lostCommitAnswer();
            }
            // The guard waits for the append that still holds the payout's stream.
            await late?.();
            return store();
          },
        });

        const { payoutId, payout } = await harness.payouts.requestPayout(request, context);

        expect(payout.status).toBe("in-transit");
        expect(requested(harness)).toEqual([payoutId]);
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      });

      it("refuses and frees the key once the payout cannot be stored any more", async () => {
        let appends = 0;
        const guards: unknown[] = [];
        const harness = await seller({
          append: async (inputs, store) => {
            if (++appends === 1) throw createEventStoreError("infrastructure_failure", "synthetic-store-words");
            if (inputs.every((input) => input.events.length === 0)) guards.push(...inputs);
            return store();
          },
        });

        await expectNamedSettlementRejection(
          harness.payouts.requestPayout(request, context),
          "Your payout wasn't requested, and nothing was taken from your balance. Try again.",
        );
        expect(guards).toEqual([expect.objectContaining({ expectedVersion: 0, events: [] })]);
        expect(requested(harness)).toEqual([]);
        expect(harness.requestKeys.size).toBe(0);
        await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
          payout: { status: "in-transit" },
        });
      });

      it("pays under the payout its key already names when that one was never stored", async () => {
        const harness = await seller({});
        harness.requestKeys.set("one-payout", {
          payout_id: "pyo_not_there_yet",
          requested_amount: "12.50",
          currency_code: "usd",
        });
        await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
          payoutId: "pyo_not_there_yet",
          payout: { status: "in-transit" },
        });
        expect(requested(harness)).toEqual(["pyo_not_there_yet"]);
        expect(walletEffect(harness, "pyo_not_there_yet")).toEqual(["debit 12.21", "debit 0.29"]);
      });

      it("answers with the payout when something fails after it was stored, and the job sends it once", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        let down = true;
        const harness = await seller({
          beforeQuery: async (sql) => {
            if (down && sql.includes("INSERT INTO settlement_work_claims")) throw new Error("synthetic-secret");
          },
        });

        const { payoutId, payout } = await harness.payouts.requestPayout(request, context);
        expect(payout.status).toBe("requested");
        expect(sends(harness.takeEffects())).toEqual([]);
        expect(logged).toHaveBeenCalledOnce();
        expect(JSON.stringify(logged.mock.calls)).not.toContain("synthetic-secret");
        logged.mockRestore();

        down = false;
        await reconcile(harness);
        expect(sends(harness.takeEffects())).toHaveLength(2);
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      });
    });

    describe("a request that stopped after it took its key", () => {
      const request = { accountId: "acc_seller" as never, amount: "12.50", idempotencyKey: "one-payout" };

      const refusals = new Set<unknown>();
      const refuseNext = (harness: ReturnType<typeof createRelocationHarness>) => refusals.add(harness);

      /** The first request waits before it stores anything, or during its append. It goes on when it is let. */
      async function stopped(where: "before its append" | "during its append" = "before its append") {
        let goOn = () => {};
        const gate = new Promise<void>((resolve) => (goOn = resolve));
        let arrived = () => {};
        const waiting = new Promise<void>((resolve) => (arrived = resolve));
        let calls = 0;
        const wait = async () => {
          if (++calls > 1) return;
          arrived();
          await gate;
        };
        const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
          wrapWallets: (wallets) => ({
            ...wallets,
            planPayoutDebits: async (params, eventContext) => {
              if (refusals.delete(harness)) throw new SettlementDomainError(PAYOUT_BALANCE_RESERVED_MESSAGE);
              const planned = await wallets.planPayoutDebits(params, eventContext);
              if (where === "before its append") await wait();
              return planned;
            },
          }),
          append: async (_inputs, store) => {
            if (where === "during its append") await wait();
            return store();
          },
        });
        await seedAvailableWallet(harness.wallets);
        const first = harness.payouts.requestPayout(request, context).catch((error: unknown) => error);
        await waiting;
        return { harness, first, goOn };
      }

      function paid(harness: ReturnType<typeof createRelocationHarness>) {
        const ids = harness
          .readAllEvents()
          .filter((event) => event.eventType === "settlement.payout.requested")
          .map((event) => event.streamId.replace("settlement.payout-", ""));
        expect(ids).toHaveLength(1);
        expect(walletEffect(harness, ids[0]!)).toEqual(["debit 12.21", "debit 0.29"]);
        expect(sends(harness.takeEffects())).toHaveLength(2);
        return ids[0];
      }

      it("is paid by its repeat, and answers with the same payout when it goes on", async () => {
        const { harness, first, goOn } = await stopped();
        const named = [...harness.requestKeys.values()][0]!.payout_id;

        await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({ payoutId: named });

        goOn();
        expect(await first).toMatchObject({ payoutId: named });
        expect(paid(harness)).toBe(named);
      });

      it.each(["13.00", "0.01", "not an amount"])(
        "is not stored for another amount, and %s is not refused while it can still be paid",
        async (amount) => {
          const { harness, first, goOn } = await stopped();
          const keys = new Map(harness.requestKeys);

          await expect(harness.payouts.requestPayout({ ...request, amount }, context)).rejects.toBeInstanceOf(
            PayoutRequestUnconfirmedError,
          );
          expect(harness.requestKeys).toEqual(keys);
          expect(harness.readAllEvents().filter((event) => event.streamId.startsWith("settlement.payout"))).toEqual([]);

          goOn();
          const { payoutId } = (await first) as { payoutId: string };
          expect(paid(harness)).toBe(payoutId);
        },
      );

      it("stores nothing after its repeat was refused, and a later duplicate is a new request", async () => {
        const { harness, first, goOn } = await stopped();
        refuseNext(harness);
        await expectNamedSettlementRejection(
          harness.payouts.requestPayout(request, context),
          PAYOUT_BALANCE_RESERVED_MESSAGE,
        );
        expect(harness.requestKeys.size).toBe(0);

        goOn();
        expect(await first).toBeInstanceOf(PayoutRequestUnconfirmedError);
        expect(harness.readAllEvents().filter((event) => event.streamId.startsWith("settlement.payout"))).toEqual([]);

        const { payoutId } = await harness.payouts.requestPayout(request, context);
        expect(paid(harness)).toBe(payoutId);
      });

      it.each([
        ["is gone", null],
        ["names another payout", "pyo_somebody_else"],
      ])("stores nothing and is not refused when its key %s", async (_name, payoutId) => {
        const { harness, first, goOn } = await stopped();
        harness.requestKeys.clear();
        if (payoutId) {
          harness.requestKeys.set("one-payout", {
            payout_id: payoutId,
            requested_amount: "12.50",
            currency_code: "usd",
          });
        }
        goOn();

        expect(await first).toBeInstanceOf(PayoutRequestUnconfirmedError);
        expect(harness.readAllEvents().filter((event) => event.streamId.startsWith("settlement.payout"))).toEqual([]);
        expect(harness.requestKeys.get("one-payout")?.payout_id ?? null).toBe(payoutId);
      });

      it("shares its payout with a repeat that arrives during its append", async () => {
        const { harness, first, goOn } = await stopped("during its append");

        const repeat = harness.payouts.requestPayout(request, context);
        setTimeout(goOn, 100);

        const { payoutId } = (await first) as { payoutId: string };
        expect(await repeat).toMatchObject({ payoutId });
        expect(paid(harness)).toBe(payoutId);
      });

      it.each(["is gone", "names another payout"])(
        "is not refused when its key %s before it can give it back",
        async (now) => {
          const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
            wrapWallets: (wallets) => ({
              ...wallets,
              planPayoutDebits: async () => {
                const [kept] = harness.requestKeys.values();
                harness.requestKeys.clear();
                if (now !== "is gone")
                  harness.requestKeys.set("one-payout", { ...kept!, payout_id: "pyo_somebody_else" });
                throw new SettlementDomainError(PAYOUT_BALANCE_RESERVED_MESSAGE);
              },
            }),
          });
          await seedAvailableWallet(harness.wallets);

          await expect(harness.payouts.requestPayout(request, context)).rejects.toBeInstanceOf(
            PayoutRequestUnconfirmedError,
          );
          expect(harness.requestKeys.size).toBe(now === "is gone" ? 0 : 1);
        },
      );
    });

    describe("a database that fails while a request is answered", () => {
      const request = { accountId: "acc_seller" as never, amount: "12.50", idempotencyKey: "one-payout" };
      // What the event store makes of a connection lost during any read.
      const lostRead = () =>
        createEventStoreError("concurrency_conflict", "Retryable Postgres conflict while appending events.");

      function stored(harness: ReturnType<typeof createRelocationHarness>) {
        return harness.readAllEvents().filter((event) => event.eventType === "settlement.payout.requested");
      }

      async function expectUnconfirmed(answer: Promise<unknown>) {
        const error = await answer.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(PayoutRequestUnconfirmedError);
        expect(isInternalFailure(error)).toBe(true);
      }

      it.each(["the payout's events", "the key"])(
        "does not refuse a repeated request when %s cannot be read, and pays once",
        async (lost) => {
          let down = false;
          const harness = createRelocationHarness({
            beforeRead: (streamId) => {
              if (down && lost === "the payout's events" && streamId.startsWith("settlement.payout-pyo")) {
                throw lostRead();
              }
            },
            beforeQuery: async (sql) => {
              if (down && lost === "the key" && sql.includes("settlement_payout_request_idempotency")) {
                throw new Error("synthetic words of a driver");
              }
            },
          });
          await seedAvailableWallet(harness.wallets);
          const first = await harness.payouts.requestPayout(request, context);

          down = true;
          await expectUnconfirmed(harness.payouts.requestPayout(request, context));

          down = false;
          await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
            payoutId: first.payoutId,
          });
          expect(stored(harness)).toHaveLength(1);
          expect(walletEffect(harness, first.payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
          expect(sends(harness.takeEffects())).toHaveLength(2);
        },
      );

      it("still refuses a key that was used for another amount", async () => {
        const harness = createRelocationHarness();
        await seedAvailableWallet(harness.wallets);
        await harness.payouts.requestPayout(request, context);

        await expectNamedSettlementRejection(
          harness.payouts.requestPayout({ ...request, amount: "13.00" }, context),
          "This idempotency key was already used for a different payout amount.",
        );
      });

      it.each(["settlement.payout-month-", "settlement.payout-pyo", "settlement.wallet-"])(
        "does not refuse a request that could not read %s, and its key can be used again",
        async (prefix) => {
          let down = false;
          const harness = createRelocationHarness({
            beforeRead: (streamId) => {
              if (down && streamId.startsWith(prefix)) throw lostRead();
            },
          });
          await seedAvailableWallet(harness.wallets);

          down = true;
          await expectUnconfirmed(harness.payouts.requestPayout(request, context));
          expect(stored(harness)).toEqual([]);
          expect(harness.requestKeys.size).toBe(1);

          down = false;
          await expect(harness.payouts.requestPayout(request, context)).resolves.toMatchObject({
            payout: { status: "in-transit" },
          });
          expect(stored(harness)).toHaveLength(1);
        },
      );

      it.each([
        ["the balance it took is missing", null],
        ["the platform's balance cannot be read", new Error("synthetic provider words")],
      ])("answers with the payout the same key made meanwhile when %s", async (_name, failure) => {
        const gateway = createFakeMoneyMovementGateway();
        let other: Promise<unknown> | null = null;
        let balanceFails = false;
        const harness: ReturnType<typeof createRelocationHarness> = createRelocationHarness({
          gateway: {
            ...gateway,
            retrievePlatformBalance: async (...args) => {
              if (balanceFails) throw failure;
              return gateway.retrievePlatformBalance(...args);
            },
          },
          wrapWallets: (wallets) => ({
            ...wallets,
            getWallet: async (accountId) => {
              const page = await wallets.getWallet(accountId);
              if (other) return page;
              other = harness.payouts.requestPayout(request, context);
              await other;
              if (failure) {
                balanceFails = true;
                return page;
              }
              return { ...page, available_balance_amount: "7.50" };
            },
          }),
        });
        await seedAvailableWallet(harness.wallets);

        const answer = await harness.payouts.requestPayout(request, context);

        expect(await other).toMatchObject({ payoutId: answer.payoutId });
        expect(stored(harness)).toHaveLength(1);
        expect(sends(harness.takeEffects())).toHaveLength(2);
      });

      it("refuses in its own words when other writers win every time", async () => {
        const harness = createRelocationHarness({
          append: async () => {
            throw createEventStoreError("concurrency_conflict", "Expected stream version does not match.");
          },
        });
        await seedAvailableWallet(harness.wallets);

        await expectNamedSettlementRejection(
          harness.payouts.requestPayout(request, context),
          "Your payout wasn't requested, and nothing was taken from your balance. Try again.",
        );
        expect(harness.requestKeys.size).toBe(0);
      });
    });

    it("sends a payout whose fee was never taken, and gives back only what was", async () => {
      // A request that took the two amounts one after the other could stop in between.
      const payoutId = "pyo_net_only";
      const harness = createRelocationHarness({ payoutRows: () => [relocationPayoutRow(payoutId, requestedRow)] });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, `led_payout_${payoutId}`);

      await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);

      const sent = sends(harness.takeEffects());
      expect(sent).toHaveLength(2);
      expect(sent.every((effect) => effect.includes('"amount":"12.21"'))).toBe(true);
      expect(payoutStatusEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21"]);

      await reportFailed(harness, payoutId, "evt_net_only");
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "credit 12.21"]);
    });

    it("fails a payout that was recorded but never taken from the wallet", async () => {
      const payoutId = "pyo_never_debited";
      const harness = createRelocationHarness({ payoutRows: () => [relocationPayoutRow(payoutId, requestedRow)] });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);

      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );

      expect(result).toMatchObject({ checked: 1, reconciled: 1, errors: [] });
      expect(sends(harness.takeEffects(payoutId))).toEqual([]);
      expect(payoutStatusEvents(harness, payoutId)).toEqual([
        "settlement.payout.requested",
        "settlement.payout.failed",
      ]);
      expect(walletEffect(harness, payoutId)).toEqual([]);
    });

    it("finishes a refund that was interrupted before any transfer, without sending the payout", async () => {
      const payoutId = "pyo_interrupted_refund";
      const harness = createRelocationHarness({
        payoutRows: () => [relocationPayoutRow(payoutId, { ...requestedRow, status: "failed" })],
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, `led_payout_${payoutId}`);
      await failWithoutRefund(harness, payoutId);

      await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);

      expect(sends(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "credit 12.21"]);
    });

    it("asks for review when a failed payout's debit cannot be matched to refund it", async () => {
      const payoutId = "pyo_generated_ledger_id";
      const harness = createRelocationHarness({
        payoutRows: () => [relocationPayoutRow(payoutId, { ...requestedRow, status: "failed" })],
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, "led_generated");
      await failWithoutRefund(harness, payoutId);

      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );

      expect(result).toMatchObject({ checked: 1, reconciled: 0, ignored: 1, errors: [] });
      const effects = harness.takeEffects(payoutId);
      expect(sends(effects)).toEqual([]);
      expect(effects).toContain(
        "operation payout-review-required: A failed payout still holds wallet money that could not be matched to its debit.",
      );
    });

    it("asks for review once when a failed payout the provider has a payout for holds a debit that cannot be matched", async () => {
      const payoutId = "pyo_generated_ledger_id_sent";
      const harness = createRelocationHarness({
        payoutRows: () => [
          relocationPayoutRow(payoutId, {
            ...requestedRow,
            status: "failed",
            provider_payout_reference: `po_${payoutId}`,
          }),
        ],
        gateway: {
          ...createFakeMoneyMovementGateway(),
          retrieveConnectedAccountPayout: async () => ({
            ...reportedForPayout,
            providerPayoutReference: `po_${payoutId}`,
            providerStatus: "failed",
            failureCode: "account_closed",
            failureMessage: "The bank account was closed.",
          }),
        },
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, "led_generated");
      await failWithoutRefund(harness, payoutId);

      for (let run = 0; run < 2; run += 1) {
        await expect(
          harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context),
        ).resolves.toMatchObject({ checked: 1, reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(sends(effects)).toEqual([]);
      expect(returns(effects)).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual([
        "operation payout-review-required: A failed payout still holds wallet money that could not be matched to its debit.",
      ]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21"]);
    });

    it("asks the provider instead of refunding when the transfer's outcome is unknown", async () => {
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        gateway: {
          ...createFakeMoneyMovementGateway(),
          async transferPlatformBalanceToConnectedAccount() {
            throw Object.assign(new Error("Provider transfer timed out."), { code: "timeout" });
          },
        },
      });
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      await failWithoutRefund(harness, payoutId);
      payoutRow = relocationPayoutRow(payoutId, { ...requestedRow, status: "failed" });
      harness.takeEffects();

      await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);

      // The attempt was moments ago, so the provider's "no such transfer" is not taken as final yet.
      const effects = harness.takeEffects(payoutId);
      expect(sends(effects)).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("gateway ")).map((effect) => effect.split(" ")[1])).toEqual([
        "findPlatformTransferForPayout",
      ]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it("does not send a request that was closed before it asked the provider", async () => {
      const harness = createRelocationHarness({
        afterPayoutCommitted: async () => {
          const payoutId = harness
            .readAllEvents()
            .find((event) => event.eventType === "settlement.payout.requested")!
            .streamId.replace("settlement.payout-", "");
          await harness.payouts.failPayout(
            { payoutId, accountId: "acc_seller", netAmount: "12.21", feeAmount: "0.29", currencyCode: "usd" },
            context,
          );
        },
      });
      await seedAvailableWallet(harness.wallets);
      harness.takeEffects();

      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );

      expect(payout.status).toBe("failed");
      expect(sends(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });

    it("keeps a payout that reconciliation sent before its request did", async () => {
      const harness = createRelocationHarness({
        payoutRows: () =>
          harness
            .readAllEvents()
            .filter((event) => event.eventType === "settlement.payout.requested")
            .map((event) => relocationPayoutRow(event.streamId.replace("settlement.payout-", ""), requestedRow)),
        afterPayoutCommitted: async () => {
          await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
        },
      });
      await seedAvailableWallet(harness.wallets);
      harness.takeEffects();

      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );

      expect(payout.status).toBe("in-transit");
      expect(sends(harness.takeEffects(payoutId))).toHaveLength(2);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it.each(["transferPlatformBalanceToConnectedAccount", "createConnectedAccountPayout"] as const)(
      "does not repeat what reconciliation sent when the answer to %s was lost",
      async (lost) => {
        const provider = createFakeMoneyMovementGateway();
        const harness = createRelocationHarness({
          gateway: {
            ...provider,
            [lost]: async (input: never) => {
              await provider[lost](input);
              throw Object.assign(new Error("Provider request timed out."), { code: "timeout" });
            },
          },
          payoutRows: () =>
            harness
              .readAllEvents()
              .filter((event) => event.eventType === "settlement.payout.requested")
              .map((event) => relocationPayoutRow(event.streamId.replace("settlement.payout-", ""), requestedRow)),
          afterPayoutCommitted: async () => {
            await harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
          },
        });
        await seedAvailableWallet(harness.wallets);
        harness.takeEffects();

        const { payoutId, payout } = await harness.payouts.requestPayout(
          { accountId: "acc_seller" as never, amount: "12.50" },
          context,
        );

        expect(payout.status).toBe("requested");
        const asked = sends(harness.takeEffects(payoutId));
        expect(asked).toHaveLength(lost === "createConnectedAccountPayout" ? 2 : 1);
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      },
    );

    it("asks for review when a failed payout may already have been paid out", async () => {
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        gateway: createFakeMoneyMovementGateway({ failPayout: true }),
      });
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      harness.takeEffects();
      await harness.payouts.failPayout(
        { payoutId, accountId: "acc_seller", netAmount: "12.21", feeAmount: "0.29", currencyCode: "usd" },
        context,
      );
      payoutRow = relocationPayoutRow(payoutId, { ...requestedRow, status: "failed" });
      const closing = harness.takeEffects(payoutId);

      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );

      expect(result).toMatchObject({ checked: 1, ignored: 1, errors: [] });
      const effects = harness.takeEffects(payoutId);
      expect(sends(effects)).toEqual([]);
      // Closing the payout asked for the review. The pass that finds it again does not ask a second time.
      expect(
        [...closing, ...effects].filter((effect) => effect.startsWith("operation payout-review-required")),
      ).toEqual(["operation payout-review-required: A payout that must not be sent has a transfer on record."]);
      expect(returns(effects)).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it("returns the transfer before it credits a payout the provider reports failed, once", async () => {
      const harness = createRelocationHarness();
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      harness.takeEffects();

      await expect(reportFailed(harness, payoutId, "evt_first")).resolves.toMatchObject({ ignored: false });

      const effects = harness.takeEffects(payoutId);
      expect(returns(effects)).toEqual([
        'gateway reversePlatformTransfer {"payoutId":"<payout>","accountId":"acc_seller","providerTransferReference":"tr_<payout>","amount":"12.21","idempotencyKey":"settlement:payout:<payout>:transfer-reversal"}',
      ]);
      expect(effects.indexOf("event settlement.payout.failed")).toBeLessThan(effects.indexOf(returns(effects)[0]!));
      expect(effects.indexOf(returns(effects)[0]!)).toBeLessThan(
        effects.indexOf("event settlement.wallet.ledger-entry-posted"),
      );
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);

      await expect(reportFailed(harness, payoutId, "evt_second")).resolves.toMatchObject({ ignored: true });

      const repeated = harness.takeEffects(payoutId);
      expect(returns(repeated)).toEqual([]);
      expect(repeated.filter((effect) => effect.startsWith("operation "))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toHaveLength(4);
    });

    it("gives the money back when the bank returns a payout that was already paid", async () => {
      const harness = createRelocationHarness();
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      await expect(reportFailed(harness, payoutId, "evt_other_moving", "po_other")).resolves.toEqual({
        received: true,
        ignored: true,
      });
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      await reportPaid(harness, payoutId);
      harness.takeEffects();

      // Only the provider can take a completed payout back, and only the one it completed with.
      await expect(
        harness.payouts.failPayout(
          { payoutId, accountId: "acc_seller", netAmount: "12.21", feeAmount: "0.29", currencyCode: "usd" },
          context,
        ),
      ).rejects.toThrow("Completed payouts can only fail when the provider returns them.");
      await expect(reportFailed(harness, payoutId, "evt_other", "po_other")).resolves.toEqual({
        received: true,
        ignored: true,
      });
      expect(returns(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);

      await expect(reportFailed(harness, payoutId, "evt_returned")).resolves.toMatchObject({ ignored: false });

      expect(payoutStatusEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(returns(harness.takeEffects(payoutId))).toHaveLength(1);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);

      await expect(reportFailed(harness, payoutId, "evt_repeated")).resolves.toMatchObject({ ignored: true });
      expect(walletEffect(harness, payoutId)).toHaveLength(4);
    });

    it.each(["still moving", "already paid"])(
      "holds the credit for a payout %s until the provider returns the transfer",
      async (before) => {
        let payoutRow: Record<string, unknown> | null = null;
        let refuse = true;
        const gateway = createFakeMoneyMovementGateway();
        const harness = createRelocationHarness({
          payoutRows: () => (payoutRow ? [payoutRow] : []),
          gateway: {
            ...gateway,
            async reversePlatformTransfer(input) {
              if (refuse) {
                throw new Error("Insufficient funds in the connected account.");
              }
              return gateway.reversePlatformTransfer(input);
            },
          },
        });
        const reconcile = () =>
          harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
        await seedAvailableWallet(harness.wallets);
        const { payoutId } = await harness.payouts.requestPayout(
          { accountId: "acc_seller" as never, amount: "12.50" },
          context,
        );
        if (before === "already paid") {
          await reportPaid(harness, payoutId);
        }
        harness.takeEffects();

        await expect(reportFailed(harness, payoutId, "evt_failed")).resolves.toMatchObject({ received: true });

        expect(harness.takeEffects(payoutId)).toContain(
          "operation payout-review-required: The provider did not return a failed payout's transfer.",
        );
        expect(payoutStatusEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);

        payoutRow = relocationPayoutRow(payoutId, { status: "failed" });
        await expect(reconcile()).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        const askedAgain = harness.takeEffects(payoutId);
        expect(returns(askedAgain)).toHaveLength(1);
        // The same reason is not reported a second time.
        expect(askedAgain.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual([]);
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);

        refuse = false;
        await expect(reconcile()).resolves.toMatchObject({ reconciled: 1, ignored: 0, errors: [] });
        expect(returns(harness.takeEffects(payoutId))).toHaveLength(1);
        expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);

        await expect(reconcile()).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        const settled = harness.takeEffects(payoutId);
        expect(returns(settled)).toEqual([]);
        expect(settled.filter((effect) => effect.startsWith("operation "))).toEqual([]);
        expect(walletEffect(harness, payoutId)).toHaveLength(4);
      },
    );

    it("credits without asking again when an earlier run returned the transfer but stopped there", async () => {
      let stopBeforeCredit = true;
      const harness = createRelocationHarness({
        wrapWallets: (wallets) => ({
          ...wallets,
          postEntry: async (...args) => {
            if (args[0].kind === "payout-reversal" && stopBeforeCredit) {
              stopBeforeCredit = false;
              throw new Error("simulated stop before the credit");
            }
            return wallets.postEntry(...args);
          },
        }),
      });
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      await expect(reportFailed(harness, payoutId, "evt_failed")).rejects.toThrow("simulated stop before the credit");
      expect(returns(harness.takeEffects(payoutId))).toHaveLength(1);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);

      await expect(reportFailed(harness, payoutId, "evt_failed")).resolves.toMatchObject({ ignored: false });

      expect(returns(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });

    it("returns the transfer of a failed payout that was never paid out", async () => {
      const payoutId = "pyo_transferred_only";
      const harness = createRelocationHarness({
        payoutRows: () => [relocationPayoutRow(payoutId, { ...requestedRow, status: "failed" })],
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, `led_payout_${payoutId}`);
      await recordTransfer(harness, payoutId);
      await failWithoutRefund(harness, payoutId);

      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );

      expect(result).toMatchObject({ checked: 1, reconciled: 1, errors: [] });
      const effects = harness.takeEffects(payoutId);
      expect(sends(effects)).toEqual([]);
      expect(returns(effects)).toHaveLength(1);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "credit 12.21"]);
    });

    it.each([
      ["with a provider payout", { status: "failed" }],
      ["without a provider payout", { ...requestedRow, status: "failed" }],
    ])("leaves an already credited payout whose transfer stands for review, %s", async (_name, row) => {
      const payoutId = "pyo_credited_earlier";
      const harness = createRelocationHarness({
        payoutRows: () => [relocationPayoutRow(payoutId, row)],
        gateway: {
          ...createFakeMoneyMovementGateway(),
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "failed",
            failureCode: "account_closed",
            failureMessage: "The bank account is closed.",
          }),
        },
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, `led_payout_${payoutId}`);
      await recordTransfer(harness, payoutId);
      await failWithoutRefund(harness, payoutId);
      await harness.wallets.postEntry(
        {
          accountId: "acc_seller" as never,
          ledgerEntryId: `led_payout_reversal_${payoutId}` as never,
          kind: "payout-reversal",
          direction: "credit",
          amount: "12.21",
          currencyCode: "usd",
          fundsStatus: "available",
          payoutId: payoutId as never,
          description: "Reversed failed payout",
          postedAt: "2026-04-02T01:00:00.000Z",
        },
        context,
      );
      harness.takeEffects();

      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );

      expect(result).toMatchObject({ checked: 1, reconciled: 0, ignored: 1, errors: [] });
      const effects = harness.takeEffects(payoutId);
      expect([...sends(effects), ...returns(effects)]).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("operation "))).toEqual([
        "operation payout-review-required: A closed payout still has a transfer that was not returned.",
      ]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21", "credit 12.21"]);
    });

    it.each([
      ["with a provider payout", { status: "failed" }],
      ["without a provider payout", { ...requestedRow, status: "failed" }],
    ])("names both reasons when a failed payout's older debit and its transfer stand, %s", async (_name, row) => {
      const payoutId = "pyo_older_debit";
      const harness = createRelocationHarness({
        payoutRows: () => [relocationPayoutRow(payoutId, row)],
        gateway: {
          ...createFakeMoneyMovementGateway(),
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "failed",
            failureCode: "account_closed",
            failureMessage: "The bank account is closed.",
          }),
        },
      });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, "led_01OLDER");
      await recordTransfer(harness, payoutId);
      await failWithoutRefund(harness, payoutId);
      harness.takeEffects();

      for (let run = 0; run < 2; run += 1) {
        await expect(
          harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context),
        ).resolves.toMatchObject({ checked: 1, reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect([...sends(effects), ...returns(effects)]).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("operation "))).toEqual([
        "operation payout-review-required: A closed payout still has a transfer that was not returned.",
        "operation payout-review-required: A failed payout still holds wallet money that could not be matched to its debit.",
      ]);
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21"]);
    });

    it("asks for review when the provider reports a failure for a payout with no transfer on record", async () => {
      const payoutId = "pyo_no_transfer";
      const harness = createRelocationHarness({ payoutRows: () => [relocationPayoutRow(payoutId, requestedRow)] });
      await seedAvailableWallet(harness.wallets);
      await requestWithoutSending(harness, payoutId);
      await postDebit(harness, payoutId, `led_payout_${payoutId}`);

      await reportFailed(harness, payoutId, "evt_failed");

      const effects = harness.takeEffects(payoutId);
      expect(returns(effects)).toEqual([]);
      expect(effects).toContain(
        "operation payout-review-required: A payout that must not be sent has a transfer on record.",
      );
      expect(walletEffect(harness, payoutId)).toEqual(["debit 12.21"]);
    });
  });
  describe("keeps the provider payout a payout was paid with", () => {
    function deliver(
      harness: ReturnType<typeof createRelocationHarness>,
      kind: "payout-completed" | "payout-failed",
      payoutId: string,
      providerPayoutReference: string,
      providerEventId: string,
    ) {
      return harness.payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind,
            providerEventId,
            payoutId,
            providerPayoutReference,
            amount: reportedForPayout.amount,
            currencyCode: reportedForPayout.currencyCode,
          }),
          signatureHeader: null,
        },
        context,
      );
    }

    function payoutEvents(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.streamId === `settlement.payout-${payoutId}`)
        .map((event) => event.eventType);
    }

    function walletEntries(harness: ReturnType<typeof createRelocationHarness>, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    it("records the provider payout of a payout that completed without one, so the bank can return it once", async () => {
      const harness = createRelocationHarness({ gateway: createFakeMoneyMovementGateway({ failPayout: true }) });
      await seedAvailableWallet(harness.wallets);
      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      expect(payout).toMatchObject({ status: "requested", provider_payout_reference: null });
      await harness.payouts.commandHandler({
        streamId: `settlement.payout-${payoutId}`,
        command: { type: "CompletePayout", completedAt: "2026-04-02T02:00:00.000Z" },
        context,
      });

      await expect(deliver(harness, "payout-completed", payoutId, "po_late", "evt_paid")).resolves.toMatchObject({
        received: true,
        ignored: false,
      });

      expect(payoutEvents(harness, payoutId).slice(-2)).toEqual([
        "settlement.payout.completed",
        "settlement.payout.provider-references-recorded",
      ]);
      await expect(deliver(harness, "payout-failed", payoutId, "po_other", "evt_other")).resolves.toEqual({
        received: true,
        ignored: true,
      });
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);

      await expect(deliver(harness, "payout-failed", payoutId, "po_late", "evt_returned")).resolves.toMatchObject({
        ignored: false,
      });
      await expect(deliver(harness, "payout-failed", payoutId, "po_late", "evt_returned_again")).resolves.toMatchObject(
        { ignored: true },
      );
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });

    it.each(["still moving", "already paid"])(
      "asks for review when the provider reports another payout paid for a payout %s",
      async (before) => {
        const harness = createRelocationHarness();
        await seedAvailableWallet(harness.wallets);
        const { payoutId } = await harness.payouts.requestPayout(
          { accountId: "acc_seller" as never, amount: "12.50" },
          context,
        );
        if (before === "already paid") {
          await deliver(harness, "payout-completed", payoutId, `po_${payoutId}`, "evt_paid");
        }
        const recorded = payoutEvents(harness, payoutId);
        harness.takeEffects();

        await expect(deliver(harness, "payout-completed", payoutId, "po_other", "evt_other_paid")).resolves.toEqual({
          received: true,
          ignored: true,
        });

        expect(payoutEvents(harness, payoutId)).toEqual(recorded);
        expect(harness.takeEffects(payoutId).filter((effect) => effect.startsWith("operation "))).toEqual([
          "operation payout-review-required: Provider reports another payout paid for this payout; operator review is required.",
        ]);
        // The payout on record still completes, and only that one can be returned.
        if (before === "still moving") {
          await expect(
            deliver(harness, "payout-completed", payoutId, `po_${payoutId}`, "evt_paid"),
          ).resolves.toMatchObject({ ignored: false });
        }
        await expect(deliver(harness, "payout-failed", payoutId, "po_other", "evt_other_failed")).resolves.toEqual({
          received: true,
          ignored: true,
        });
        expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
        // Paying the payout on record does not answer why the provider paid another one, or why that one failed.
        expect(
          [...harness.operations.values()]
            .filter((operation) => operation.operation_kind === "payout-review-required")
            .map((operation) => operation.status),
        ).toEqual(["pending", "pending"]);
      },
    );

    it.each(["a run", "the provider's report"])(
      "asks for review when %s finds a payout paid that failed here, before its page shows the failure",
      async (source) => {
        let page: Record<string, unknown>[] = [];
        const harness = createRelocationHarness({
          payoutRows: () => page,
          gateway: {
            ...createFakeMoneyMovementGateway(),
            retrieveConnectedAccountPayout: async ({ providerPayoutReference }) => ({
              ...reportedForPayout,
              providerPayoutReference,
              providerStatus: "paid",
              failureCode: null,
              failureMessage: null,
            }),
          },
        });
        await seedAvailableWallet(harness.wallets);
        const { payoutId } = await harness.payouts.requestPayout(
          { accountId: "acc_seller" as never, amount: "12.50" },
          context,
        );
        await deliver(harness, "payout-failed", payoutId, `po_${payoutId}`, "evt_failed");
        const recorded = payoutEvents(harness, payoutId);
        const wallet = walletEntries(harness, payoutId);
        expect(recorded.at(-1)).toBe("settlement.payout.failed");
        page = [
          relocationPayoutRow(payoutId, {
            status: "in-transit",
            provider_transfer_reference: `tr_${payoutId}`,
            provider_payout_reference: `po_${payoutId}`,
          }),
        ];
        harness.takeEffects();

        for (let again = 0; again < 2; again += 1) {
          if (source === "a run") {
            await expect(
              harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context),
            ).resolves.toMatchObject({ checked: 1, reconciled: 0, ignored: 1, errors: [] });
          } else {
            await expect(
              deliver(harness, "payout-completed", payoutId, `po_${payoutId}`, `evt_paid_${again}`),
            ).resolves.toEqual({ received: true, ignored: true });
          }
        }

        expect(harness.takeEffects(payoutId).filter((effect) => effect.startsWith("operation "))).toEqual([
          "operation payout-review-required: Provider reports paid for a locally failed payout; operator review is required.",
        ]);
        expect(payoutEvents(harness, payoutId)).toEqual(recorded);
        expect(walletEntries(harness, payoutId)).toEqual(wallet);
      },
    );

    it("completes once when the provider's report arrives before the request has recorded its payout", async () => {
      const fakeGateway = createFakeMoneyMovementGateway();
      const harness = createRelocationHarness({
        gateway: {
          ...fakeGateway,
          async createConnectedAccountPayout(input) {
            const created = await fakeGateway.createConnectedAccountPayout(input);
            await deliver(harness, "payout-completed", input.payoutId, created.providerPayoutReference, "evt_early");
            return created;
          },
        },
      });
      await seedAvailableWallet(harness.wallets);

      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );

      const events = payoutEvents(harness, payoutId);
      expect(events.filter((type) => type === "settlement.payout.completed")).toHaveLength(1);
      expect(events).not.toContain("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      await expect(
        deliver(harness, "payout-failed", payoutId, `po_${payoutId}`, "evt_returned"),
      ).resolves.toMatchObject({ ignored: false });
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });
  });

  describe("keeps one transfer and one provider payout per payout", () => {
    type Harness = ReturnType<typeof createRelocationHarness>;
    type Step = "transfer" | "payout";
    const unanswered = () => Object.assign(new Error("The provider did not answer."), { code: "timeout" });

    /** A gateway whose first transfer or payout creation happens at the provider and then loses its answer. */
    function losingFirstAnswer(step: Step, overrides: Partial<MoneyMovementGateway> = {}): MoneyMovementGateway {
      const gateway = createFakeMoneyMovementGateway();
      let attempts = 0;
      const firstAnswerLost = async <T>(create: () => Promise<T>) => {
        const created = await create();
        attempts += 1;
        if (attempts === 1) {
          throw unanswered();
        }
        return created;
      };
      return {
        ...gateway,
        transferPlatformBalanceToConnectedAccount: (input) =>
          step === "transfer"
            ? firstAnswerLost(() => gateway.transferPlatformBalanceToConnectedAccount(input))
            : gateway.transferPlatformBalanceToConnectedAccount(input),
        createConnectedAccountPayout: (input) =>
          step === "payout"
            ? firstAnswerLost(() => gateway.createConnectedAccountPayout(input))
            : gateway.createConnectedAccountPayout(input),
        ...overrides,
      };
    }

    /** Requests a payout whose first attempt at `step` was left unanswered, as the reconciliation job finds it. */
    async function requestLeftUnanswered(step: Step, gateway: MoneyMovementGateway) {
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({ payoutRows: () => (payoutRow ? [payoutRow] : []), gateway });
      await seedAvailableWallet(harness.wallets);
      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      expect(payout).toMatchObject({ status: "requested", provider_payout_reference: null });
      const row = (overrides: Readonly<Record<string, unknown>> = {}) => {
        payoutRow = relocationPayoutRow(payoutId, {
          status: "requested",
          provider_transfer_reference: step === "payout" ? `tr_${payoutId}` : null,
          provider_payout_reference: null,
          provider_status: null,
          sent_at: null,
          ...overrides,
        });
      };
      row();
      harness.takeEffects();
      return { harness, payoutId, row };
    }

    function reconcile(harness: Harness) {
      return harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
    }

    function created(effects: readonly string[]) {
      return effects
        .filter((effect) => /^gateway (transferPlatformBalance|createConnectedAccountPayout)/.test(effect))
        .map((effect) => effect.split(" ")[1]);
    }

    function payoutEvents(harness: Harness, payoutId: string) {
      return harness.readAllEvents().filter((event) => event.streamId === `settlement.payout-${payoutId}`);
    }

    function walletEntries(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    it("keeps the transfer an unanswered attempt made instead of making another", async () => {
      const { harness, payoutId } = await requestLeftUnanswered("transfer", losingFirstAnswer("transfer"));

      await expect(reconcile(harness)).resolves.toEqual({
        checked: 1,
        reconciled: 1,
        ignored: 0,
        skipped: 0,
        errors: [],
      });

      expect(created(harness.takeEffects(payoutId))).toEqual(["createConnectedAccountPayout"]);
      expect(payoutEvents(harness, payoutId).at(-1)).toMatchObject({
        eventType: "settlement.payout.in-transit-recorded",
        payload: { providerTransferReference: `tr_${payoutId}`, providerPayoutReference: `po_${payoutId}` },
      });
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it("keeps the provider payout an unanswered attempt created instead of creating another", async () => {
      const { harness, payoutId } = await requestLeftUnanswered("payout", losingFirstAnswer("payout"));

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(created(harness.takeEffects(payoutId))).toEqual([]);
      expect(payoutEvents(harness, payoutId).at(-1)).toMatchObject({
        eventType: "settlement.payout.in-transit-recorded",
        payload: { providerTransferReference: `tr_${payoutId}`, providerPayoutReference: `po_${payoutId}` },
      });
    });

    it.each([
      ["transfer", "An earlier transfer attempt could not be confirmed. The provider's records disagree."],
      ["payout", "An earlier payout attempt could not be confirmed. The provider's records disagree."],
    ] as const)("stops for review when the provider's records do not settle an earlier %s", async (step, reason) => {
      const unclear = async () => ({ outcome: "unclear", reason: "The provider's records disagree." }) as const;
      const { harness, payoutId } = await requestLeftUnanswered(
        step,
        losingFirstAnswer(step, {
          findPlatformTransferForPayout: unclear,
          findConnectedAccountPayoutForPayout: unclear,
        }),
      );
      const recorded = payoutEvents(harness, payoutId).length;

      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(created(effects)).toEqual([]);
      // Both passes stop the same way. The reason is reported once.
      expect(effects.filter((effect) => effect.startsWith("operation "))).toEqual([
        `operation payout-review-required: ${reason}`,
      ]);
      expect(payoutEvents(harness, payoutId)).toHaveLength(recorded);
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it.each([
      ["transfer", "closed"],
      ["transfer", "given its transfer"],
      ["transfer", "sent"],
      ["payout", "closed"],
      ["payout", "given its provider payout"],
      ["payout", "sent"],
    ] as const)("creates no %s for a payout that was %s while the provider was asked", async (step, change) => {
      const at = "2026-04-02T00:30:00.000Z";
      const references = { providerTransferReference: "tr_elsewhere", providerPayoutReference: "po_elsewhere" };
      // The provider has nothing from the earlier attempt, and the payout moves on before it answers.
      const movesOn = async (input: Readonly<{ payoutId: string }>) => {
        await harness.payouts.commandHandler({
          streamId: `settlement.payout-${input.payoutId}`,
          command:
            change === "closed"
              ? { type: "FailPayout", failedAt: at }
              : change === "sent"
                ? { type: "MarkPayoutInTransit", ...references, sentAt: at }
                : {
                    type: "RecordPayoutProviderReferences",
                    ...(step === "transfer"
                      ? { providerTransferReference: references.providerTransferReference }
                      : { providerPayoutReference: references.providerPayoutReference }),
                    recordedAt: at,
                  },
          context,
        });
        return { outcome: "none" } as const;
      };
      const { harness, payoutId } = await requestLeftUnanswered(
        step,
        losingFirstAnswer(step, {
          findPlatformTransferForPayout: movesOn,
          findConnectedAccountPayoutForPayout: movesOn,
        }),
      );

      await expect(reconcile(harness)).resolves.toMatchObject({ checked: 1, errors: [] });

      const effects = harness.takeEffects(payoutId);
      expect(created(effects)).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("gateway reversePlatformTransfer"))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it.each(["transfer", "payout"] as const)(
      "creates nothing while the provider cannot say whether an earlier %s happened",
      async (step) => {
        const unavailable = async () => {
          throw new Error("The provider is unavailable.");
        };
        const { harness, payoutId } = await requestLeftUnanswered(
          step,
          losingFirstAnswer(step, {
            findPlatformTransferForPayout: unavailable,
            findConnectedAccountPayoutForPayout: unavailable,
          }),
        );

        // The payout was requested long ago, so a person is asked to look instead of the pass failing again.
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });

        const effects = harness.takeEffects(payoutId);
        expect(created(effects)).toEqual([]);
        expect(effects.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual([
          "operation payout-review-required: A payout has not been sent after repeated attempts.",
        ]);
        expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
      },
    );

    it("tries again under the recorded identity when the provider holds nothing for the earlier attempt", async () => {
      const gateway = createFakeMoneyMovementGateway();
      let attempts = 0;
      const { harness, payoutId } = await requestLeftUnanswered("payout", {
        ...gateway,
        async createConnectedAccountPayout(input) {
          attempts += 1;
          if (attempts === 1) {
            throw unanswered();
          }
          return gateway.createConnectedAccountPayout(input);
        },
      });

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(harness.takeEffects(payoutId).filter((effect) => effect.startsWith("gateway "))).toEqual([
        'gateway findConnectedAccountPayoutForPayout {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","createdSince":"2026-04-01T00:00:00.000Z"}',
        'gateway createConnectedAccountPayout {"payoutId":"<payout>","accountId":"acc_seller","providerReference":"acct_test","amount":"12.21","currencyCode":"usd","idempotencyKey":"settlement:payout:<payout>:payout"}',
      ]);
    });

    it("makes one transfer when the job reaches a payout whose request is still waiting for the answer", async () => {
      const gateway = createFakeMoneyMovementGateway();
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        gateway: {
          ...gateway,
          async transferPlatformBalanceToConnectedAccount(input) {
            const transfer = await gateway.transferPlatformBalanceToConnectedAccount(input);
            if (!payoutRow) {
              payoutRow = relocationPayoutRow(input.payoutId, {
                status: "requested",
                provider_transfer_reference: null,
                provider_payout_reference: null,
                provider_status: null,
                sent_at: null,
              });
              // The request is still sending this payout, so the job leaves it alone.
              await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
            }
            return transfer;
          },
        },
      });
      await seedAvailableWallet(harness.wallets);

      const { payoutId, payout } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );

      expect(payout).toMatchObject({
        status: "in-transit",
        provider_transfer_reference: `tr_${payoutId}`,
        provider_payout_reference: `po_${payoutId}`,
      });
      expect(created(harness.takeEffects(payoutId))).toEqual([
        "transferPlatformBalanceToConnectedAccount",
        "createConnectedAccountPayout",
      ]);
      expect(
        payoutEvents(harness, payoutId).filter((event) => event.eventType === "settlement.payout.in-transit-recorded"),
      ).toHaveLength(1);
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it("completes once when the provider already paid the payout an unanswered attempt created", async () => {
      const { harness, payoutId } = await requestLeftUnanswered(
        "payout",
        losingFirstAnswer("payout", {
          findConnectedAccountPayoutForPayout: async (input) => ({
            outcome: "found",
            providerPayoutReference: `po_${input.payoutId}`,
            providerStatus: "paid",
          }),
        }),
      );

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });
      await expect(
        harness.payouts.processMoneyMovementWebhook(
          {
            rawBody: JSON.stringify({
              kind: "payout-completed",
              providerEventId: "evt_paid",
              payoutId,
              providerPayoutReference: `po_${payoutId}`,
            }),
            signatureHeader: null,
          },
          context,
        ),
      ).resolves.toMatchObject({ ignored: true });

      expect(created(harness.takeEffects(payoutId))).toEqual([]);
      const events = payoutEvents(harness, payoutId);
      expect(events.filter((event) => event.eventType === "settlement.payout.completed")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ eventType: "settlement.payout.completed" });
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29"]);
    });

    it("returns the money once when the payout an unanswered attempt created has since failed", async () => {
      const failed = {
        providerStatus: "failed",
        failureCode: "account_closed",
        failureMessage: "The bank account is closed.",
      } as const;
      const { harness, payoutId, row } = await requestLeftUnanswered(
        "payout",
        losingFirstAnswer("payout", {
          findConnectedAccountPayoutForPayout: async (input) => ({
            outcome: "found",
            providerPayoutReference: `po_${input.payoutId}`,
            providerStatus: failed.providerStatus,
          }),
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            ...failed,
          }),
        }),
      );

      await reconcile(harness);
      row({ status: "in-transit", provider_payout_reference: `po_${payoutId}` });
      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness);
      }

      const effects = harness.takeEffects(payoutId);
      expect(created(effects)).toEqual([]);
      expect(effects.filter((effect) => effect.startsWith("gateway reversePlatformTransfer"))).toHaveLength(1);
      expect(payoutEvents(harness, payoutId).at(-1)).toMatchObject({ eventType: "settlement.payout.failed" });
      expect(walletEntries(harness, payoutId)).toEqual(["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"]);
    });
  });

  describe("closes a payout the provider refuses for good, once", () => {
    type Harness = ReturnType<typeof createRelocationHarness>;
    type Step = "transfer" | "payout";
    const credited = ["debit 12.21", "debit 0.29", "credit 12.21", "credit 0.29"];
    const debited = ["debit 12.21", "debit 0.29"];

    /** A gateway whose transfer or payout creation gives each of `answers` in turn, then the last one again. */
    function answering(step: Step, answers: readonly Error[], overrides: Partial<MoneyMovementGateway> = {}) {
      const gateway = createFakeMoneyMovementGateway();
      let attempts = 0;
      const refuse = () => {
        attempts += 1;
        throw answers[Math.min(attempts, answers.length) - 1]!;
      };
      return {
        ...gateway,
        transferPlatformBalanceToConnectedAccount: async (input) =>
          step === "transfer" ? refuse() : gateway.transferPlatformBalanceToConnectedAccount(input),
        createConnectedAccountPayout: async (input) =>
          step === "payout" ? refuse() : gateway.createConnectedAccountPayout(input),
        ...overrides,
      } satisfies MoneyMovementGateway;
    }

    async function request(
      step: Step,
      options: Parameters<typeof createRelocationHarness>[0],
      rowOverrides: Readonly<Record<string, unknown>> = {},
    ) {
      let payoutRow: Record<string, unknown> | null = null;
      const harness = createRelocationHarness({ ...options, payoutRows: () => (payoutRow ? [payoutRow] : []) });
      await seedAvailableWallet(harness.wallets);
      const outcome = await harness.payouts
        .requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context)
        .then(
          (requested) => requested.payout.status,
          (error: Error) => error.message,
        );
      const payoutId = (
        harness.readAllEvents().find((event) => event.eventType === "settlement.payout.requested")!.payload as {
          payoutId: string;
        }
      ).payoutId;
      // The job reads the payout page, which shows what the payout's own history says.
      const row = () => {
        const status = payoutEvents(harness, payoutId).at(-1) === "settlement.payout.failed" ? "failed" : "requested";
        payoutRow = relocationPayoutRow(payoutId, {
          status,
          provider_transfer_reference: step === "payout" ? `tr_${payoutId}` : null,
          provider_payout_reference: null,
          provider_status: null,
          sent_at: null,
          ...rowOverrides,
        });
      };
      row();
      return { harness, payoutId, outcome, row };
    }

    async function reconcile(harness: Harness, row: () => void) {
      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );
      row();
      return result;
    }

    function gatewayCalls(effects: readonly string[]) {
      return effects.filter((effect) => effect.startsWith("gateway ")).map((effect) => effect.split(" ")[1]);
    }

    function payoutEvents(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.streamId === `settlement.payout-${payoutId}`)
        .map((event) => event.eventType);
    }

    function walletEntries(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    it("returns the transfer and the money once when the provider refuses the request's payout", async () => {
      const { harness, payoutId, outcome, row } = await request("payout", {
        gateway: answering("payout", [refusedForGood("This account cannot receive payouts.")]),
      });

      expect(outcome).toBe("failed");
      expect(gatewayCalls(harness.takeEffects(payoutId))).toEqual([
        "retrievePlatformBalance",
        "transferPlatformBalanceToConnectedAccount",
        "createConnectedAccountPayout",
        "reversePlatformTransfer",
      ]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);

      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      expect(gatewayCalls(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
      expect(payoutEvents(harness, payoutId).filter((type) => type === "settlement.payout.failed")).toHaveLength(1);
    });

    it.each([
      ["transfer", ["findPlatformTransferForPayout", "transferPlatformBalanceToConnectedAccount"]],
      ["payout", ["findConnectedAccountPayoutForPayout", "createConnectedAccountPayout", "reversePlatformTransfer"]],
    ] as const)("closes a payout once when the job's own %s attempt is refused for good", async (step, calls) => {
      const { harness, payoutId, outcome, row } = await request(step, {
        gateway: answering(step, [new Error("The provider did not answer."), refusedForGood("Not allowed.")]),
      });
      expect(outcome).toBe("requested");
      harness.takeEffects();

      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });
      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, errors: [] });
      }

      expect(gatewayCalls(harness.takeEffects(payoutId))).toEqual(calls);
      expect(payoutEvents(harness, payoutId).filter((type) => type === "settlement.payout.failed")).toHaveLength(1);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it.each(["transfer", "payout"] as const)(
      "keeps a payout open when the provider's refusal of its %s may change",
      async (step) => {
        const notNow = new ProviderAdapterError("balance_insufficient", "Insufficient funds.", 400);
        const { harness, payoutId, outcome, row } = await request(step, { gateway: answering(step, [notNow]) });
        expect(outcome).toBe("requested");

        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });

        expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
        expect(gatewayCalls(harness.takeEffects(payoutId))).not.toContain("reversePlatformTransfer");
      },
    );

    it("returns the money on a later pass when a refused transfer was closed without the wallet credit", async () => {
      let stopped = false;
      const { harness, payoutId, outcome, row } = await request("transfer", {
        gateway: answering("transfer", [refusedForGood("This account cannot receive transfers.")]),
        wrapWallets: (wallets) => ({
          ...wallets,
          postEntry: async (entry, entryContext) => {
            if (entry.direction === "credit" && entry.payoutId && !stopped) {
              stopped = true;
              throw new Error("Stopped before the wallet credit.");
            }
            return wallets.postEntry(entry, entryContext);
          },
        }),
      });
      expect(outcome).toBe("requested");
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
      harness.takeEffects();

      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      expect(gatewayCalls(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it("returns the money on a later pass when a refused payout's transfer could not be returned at first", async () => {
      const fake = createFakeMoneyMovementGateway();
      let returns = 0;
      const { harness, payoutId, outcome, row } = await request("payout", {
        gateway: {
          ...answering("payout", [refusedForGood("This account cannot receive payouts.")]),
          async reversePlatformTransfer(input) {
            returns += 1;
            if (returns === 1) {
              throw new Error("The provider did not answer.");
            }
            return fake.reversePlatformTransfer(input);
          },
        },
      });
      expect(outcome).toBe("failed");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
      harness.takeEffects();

      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      expect(gatewayCalls(harness.takeEffects(payoutId))).toEqual(["reversePlatformTransfer"]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    /** A job whose own payout attempt is refused for good just after another path changed the payout. */
    async function refusedAfter(change: (payoutId: string) => Promise<unknown>) {
      let attempts = 0;
      return request("payout", {
        gateway: answering("payout", [], {
          createConnectedAccountPayout: async (input) => {
            attempts += 1;
            if (attempts === 1) {
              throw new Error("The provider did not answer.");
            }
            await change(input.payoutId);
            throw refusedForGood("Not allowed.");
          },
        }),
      });
    }

    const refusedWhatWasSent =
      "operation payout-review-required: The provider refused a payout that was already sent or has a provider payout on record.";

    it("keeps a refused payout's transfer for review when a provider payout is on record for it", async () => {
      const { harness, payoutId, row } = await refusedAfter((id) =>
        harness.payouts.commandHandler({
          streamId: `settlement.payout-${id}`,
          command: {
            type: "RecordPayoutProviderReferences",
            providerPayoutReference: "po_elsewhere",
            recordedAt: "2026-04-02T00:30:00.000Z",
          },
          context,
        }),
      );
      harness.takeEffects();

      for (let run = 0; run < 3; run += 1) {
        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(gatewayCalls(effects)).not.toContain("reversePlatformTransfer");
      expect(gatewayCalls(effects).filter((call) => call === "createConnectedAccountPayout")).toHaveLength(1);
      expect(effects.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual([
        refusedWhatWasSent,
      ]);
      // The payout is still requested: only what the provider reports for the payout on record closes it.
      expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.provider-references-recorded");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("keeps a payout in transit when a refusal arrives after it was sent", async () => {
      const { harness, payoutId, row } = await refusedAfter((id) =>
        harness.payouts.commandHandler({
          streamId: `settlement.payout-${id}`,
          command: {
            type: "MarkPayoutInTransit",
            providerTransferReference: `tr_${id}`,
            providerPayoutReference: "po_elsewhere",
            sentAt: "2026-04-02T00:30:00.000Z",
          },
          context,
        }),
      );
      harness.takeEffects();

      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });

      const effects = harness.takeEffects(payoutId);
      expect(gatewayCalls(effects)).not.toContain("reversePlatformTransfer");
      expect(effects.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual([
        refusedWhatWasSent,
      ]);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it.each([
      ["transfer", "long ago", 1],
      ["payout", "long ago", 1],
      ["transfer", "just now", 0],
      ["payout", "just now", 0],
    ] as const)(
      "keeps trying a %s the provider may still accept, for a payout requested %s, with %i review",
      async (step, requested, reviews) => {
        const notNow = new ProviderAdapterError("balance_insufficient", "Insufficient funds.", 400);
        const { harness, payoutId, row } = await request(
          step,
          { gateway: answering(step, [notNow]) },
          { requested_at: requested === "just now" ? new Date().toISOString() : "2026-04-02T00:00:00.000Z" },
        );
        harness.takeEffects();

        for (let run = 0; run < 3; run += 1) {
          await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        const effects = harness.takeEffects(payoutId);
        expect(
          gatewayCalls(effects).filter((call) =>
            ["transferPlatformBalanceToConnectedAccount", "createConnectedAccountPayout"].includes(call!),
          ),
        ).toHaveLength(3);
        expect(effects.filter((effect) => effect.startsWith("operation payout-review-required"))).toEqual(
          Array.from(
            { length: reviews },
            () => "operation payout-review-required: A payout has not been sent after repeated attempts.",
          ),
        );
        expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    // The provider repeats its first answer for a key for about a day, and a request it could not finish may still
    // be completed on its side later. A second key would be a second request for the same money, so every attempt
    // carries the key of the first, whatever the provider answered.
    it.each(
      (["transfer", "payout"] as const).flatMap((step) =>
        (
          [
            ["gave no answer", () => new Error("The provider did not answer.")],
            ["was busy", () => new ProviderAdapterError("provider_unavailable", "Too many requests.", 429)],
            ["was still handling the key", () => new ProviderAdapterError("capability_missing", "In use.", 409)],
            ["had a server error", () => new ProviderAdapterError("provider_unavailable", "Server error.", 503)],
            ["refused for now", () => new ProviderAdapterError("balance_insufficient", "Insufficient funds.", 400)],
          ] as const
        ).map(([answer, error]) => [step, answer, error] as const),
      ),
    )("sends every %s attempt with the first attempt's key after the provider %s", async (step, _answer, error) => {
      const { harness, payoutId, row } = await request(step, { gateway: answering(step, [error()]) });
      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      const call = step === "transfer" ? "transferPlatformBalanceToConnectedAccount" : "createConnectedAccountPayout";
      const keys = harness
        .takeEffects()
        .filter((effect) => effect.startsWith(`gateway ${call} `))
        .map(
          (effect) =>
            (JSON.parse(effect.slice(`gateway ${call} `.length)) as { idempotencyKey: string }).idempotencyKey,
        );
      expect(keys).toEqual(Array.from({ length: 3 }, () => `settlement:payout:${payoutId}:${step}`));
      expect(harness.operations.get(`payout:${payoutId}:${step}`)).toMatchObject({
        idempotency_key: `settlement:payout:${payoutId}:${step}`,
      });
      expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("sends a paid report for a payout closed as refused to review and leaves the money as it is", async () => {
      const { harness, payoutId } = await request("payout", {
        gateway: answering("payout", [refusedForGood("This account cannot receive payouts.")]),
      });
      harness.takeEffects();

      await expect(
        harness.payouts.processMoneyMovementWebhook(
          {
            rawBody: JSON.stringify({
              kind: "payout-completed",
              providerEventId: "evt_paid",
              payoutId,
              providerPayoutReference: `po_${payoutId}`,
            }),
            signatureHeader: null,
          },
          context,
        ),
      ).resolves.toEqual({ received: true, ignored: true });

      expect(
        harness.takeEffects(payoutId).filter((effect) => effect.startsWith("operation payout-review-required")),
      ).toHaveLength(1);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });
  });

  describe("lets one caller at a time send or close a payout", () => {
    type Harness = ReturnType<typeof createRelocationHarness>;
    type Step = "transfer" | "payout";
    const debited = ["debit 12.21", "debit 0.29"];
    const credited = [...debited, "credit 12.21", "credit 0.29"];
    const operationKind = { transfer: "platform-transfer-create", payout: "connected-account-payout-create" } as const;
    const creation = {
      transfer: "transferPlatformBalanceToConnectedAccount",
      payout: "createConnectedAccountPayout",
    } as const;
    const unanswered = () => new Error("The provider did not answer.");

    /** A gateway whose creation of `step` is answered by `answer`, which is told how many attempts came before. */
    function creating(
      step: Step,
      answer: <T>(earlier: number, send: () => Promise<T>) => Promise<T>,
    ): MoneyMovementGateway {
      const fake = createFakeMoneyMovementGateway();
      let attempts = 0;
      return {
        ...fake,
        transferPlatformBalanceToConnectedAccount: (input) =>
          step === "transfer"
            ? answer(attempts++, () => fake.transferPlatformBalanceToConnectedAccount(input))
            : fake.transferPlatformBalanceToConnectedAccount(input),
        createConnectedAccountPayout: (input) =>
          step === "payout"
            ? answer(attempts++, () => fake.createConnectedAccountPayout(input))
            : fake.createConnectedAccountPayout(input),
      };
    }

    /**
     * Requests a payout and leaves it as the reconciliation job finds it. `beforeReserving` runs each time a caller
     * is about to record that it will ask the provider for `step`, `beforeTaking` each time one is about to take the
     * payout.
     */
    async function request(
      step: Step,
      gateway: MoneyMovementGateway,
      beforeReserving: (harness: Harness, payoutId: string) => Promise<void> = async () => undefined,
      beforeTaking: () => void = () => undefined,
    ) {
      let payoutRow: Record<string, unknown> | null = null;
      const harness: Harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        gateway,
        beforeQuery: async (sql, values) => {
          if (sql.includes("INSERT INTO settlement_work_claims") && sql.includes("'payout-provider-attempt'")) {
            beforeTaking();
          }
          if (sql.includes("INSERT INTO settlement_provider_operations") && values?.[2] === operationKind[step]) {
            await beforeReserving(harness, String(values[4]));
          }
        },
      });
      await seedAvailableWallet(harness.wallets);
      const outcome = await harness.payouts
        .requestPayout({ accountId: "acc_seller" as never, amount: "12.50" }, context)
        .then(
          (requested) => requested.payout.status,
          (error: Error) => error.message,
        );
      const payoutId = (
        harness.readAllEvents().find((event) => event.eventType === "settlement.payout.requested")!.payload as {
          payoutId: string;
        }
      ).payoutId;
      // The job reads the payout page, which shows what the payout's own history says.
      const row = () => {
        payoutRow = relocationPayoutRow(payoutId, {
          status: payoutEvents(harness, payoutId).at(-1) === "settlement.payout.failed" ? "failed" : "requested",
          provider_transfer_reference: step === "payout" ? `tr_${payoutId}` : null,
          provider_payout_reference: null,
          provider_status: null,
          sent_at: null,
        });
      };
      row();
      harness.takeEffects();
      return { harness, payoutId, outcome, row };
    }

    async function reconcile(harness: Harness, row: () => void) {
      const result = await harness.payouts.reconcilePayoutsNeedingAttention(
        { accountId: "acc_seller", limit: 1 },
        context,
      );
      row();
      return result;
    }

    /** Another path closes the payout without a word from the provider. */
    function close(harness: Harness, payoutId: string) {
      return harness.payouts.failPayout(
        {
          payoutId,
          accountId: "acc_seller",
          failureReason: "Payout was not sent.",
          netAmount: "12.21",
          feeAmount: "0.29",
          currencyCode: "usd",
        },
        context,
      );
    }

    function gatewayCalls(harness: Harness, payoutId: string) {
      return harness
        .takeEffects(payoutId)
        .filter((effect) => effect.startsWith("gateway "))
        .map((effect) => effect.split(" ")[1]!);
    }

    function payoutEvents(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.streamId === `settlement.payout-${payoutId}`)
        .map((event) => event.eventType);
    }

    function walletEntries(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    it("returns no money for a payout closed while its request sends the transfer, until the transfer is back", async () => {
      let closed = false;
      const { harness, payoutId, row } = await request(
        "transfer",
        createFakeMoneyMovementGateway(),
        async (requesting, id) => {
          if (!closed) {
            closed = true;
            await close(requesting, id);
          }
        },
      );

      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      expect(gatewayCalls(harness, payoutId)).toEqual(["reversePlatformTransfer"]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it("returns no money for a payout closed while the job sends its transfer, until the transfer is back", async () => {
      let stage: "request" | "job" | "closed" = "request";
      const { harness, payoutId, outcome, row } = await request(
        "transfer",
        createFakeMoneyMovementGateway(),
        async (reconciling, id) => {
          if (stage === "request") {
            throw new Error("Stopped before the provider was asked.");
          }
          if (stage === "job") {
            stage = "closed";
            await close(reconciling, id);
          }
        },
      );
      expect(outcome).toBe("requested");
      stage = "job";

      // The job finds the payout closed once its transfer is made, and returns that transfer in the same pass.
      await expect(reconcile(harness, row)).resolves.toMatchObject({ checked: 1, errors: [] });

      expect(gatewayCalls(harness, payoutId)).toEqual([creation.transfer, "reversePlatformTransfer"]);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(credited);

      for (let run = 0; run < 2; run += 1) {
        await reconcile(harness, row);
      }

      expect(gatewayCalls(harness, payoutId)).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it("returns no money for a payout closed while the job sends its provider payout, until the provider reports on it", async () => {
      let stage: "request" | "job" | "closed" = "request";
      const { harness, payoutId, outcome, row } = await request(
        "payout",
        createFakeMoneyMovementGateway(),
        async (reconciling, id) => {
          if (stage === "request") {
            throw new Error("Stopped before the provider was asked.");
          }
          if (stage === "job") {
            stage = "closed";
            await close(reconciling, id);
          }
        },
      );
      expect(outcome).toBe("requested");
      stage = "job";

      for (let run = 0; run < 3; run += 1) {
        await reconcile(harness, row);
      }

      // The provider payout is on its way to the bank, so the transfer stays where it is and nothing is credited.
      // The pass that made it asks the provider once how it stands, since the payout was closed meanwhile.
      expect(gatewayCalls(harness, payoutId)).toEqual([creation.payout, "retrieveConnectedAccountPayout"]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      await harness.payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-failed",
            providerEventId: "evt_returned",
            payoutId,
            providerPayoutReference: `po_${payoutId}`,
          }),
          signatureHeader: null,
        },
        context,
      );

      expect(gatewayCalls(harness, payoutId)).toEqual(["parseMoneyMovementWebhook", "reversePlatformTransfer"]);
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it.each(["transfer", "payout"] as const)(
      "keeps a second pass from sending a %s while the first waits for the provider's answer",
      async (step) => {
        let second: unknown = null;
        const { harness, payoutId, outcome, row } = await request(
          step,
          creating(step, async (earlier, send) => {
            if (earlier === 0) {
              throw unanswered();
            }
            if (earlier === 1) {
              second = await reconcile(harness, row);
              return send();
            }
            throw refusedForGood("Not allowed.");
          }),
        );
        expect(outcome).toBe("requested");

        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });

        expect(second).toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        expect(gatewayCalls(harness, payoutId).filter((call) => call === creation[step])).toHaveLength(1);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it("leaves a payout open when a transfer is refused for a caller that no longer holds it", async () => {
      let second: Promise<unknown> = Promise.resolve();
      let secondAsked = () => {};
      const askedBySecond = new Promise<void>((resolve) => {
        secondAsked = resolve;
      });
      let answerSecond = () => {};
      const secondAnswered = new Promise<void>((resolve) => {
        answerSecond = resolve;
      });
      const { harness, payoutId, row } = await request(
        "transfer",
        creating("transfer", async (earlier, send) => {
          if (earlier === 0) {
            throw unanswered();
          }
          if (earlier === 1) {
            // The first pass waits so long that its hold runs out, and a second pass asks the provider again.
            harness.expireProviderAttempts();
            second = reconcile(harness, row);
            await askedBySecond;
            throw refusedForGood("Not allowed.");
          }
          secondAsked();
          await secondAnswered;
          return send();
        }),
      );

      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      answerSecond();
      await expect(second).resolves.toMatchObject({ reconciled: 1, errors: [] });
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it.each(["transfer", "payout"] as const)(
      "sends no %s once the caller's hold on the payout has run out",
      async (step) => {
        let runOut = false;
        const { harness, payoutId, row } = await request(
          step,
          creating(step, async (earlier, send) => {
            if (earlier === 0) {
              throw unanswered();
            }
            return send();
          }),
          async (reconciling) => {
            if (runOut) {
              runOut = false;
              reconciling.expireProviderAttempts();
            }
          },
        );
        runOut = true;

        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        expect(gatewayCalls(harness, payoutId)).not.toContain(creation[step]);

        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });
        expect(gatewayCalls(harness, payoutId).filter((call) => call === creation[step])).toHaveLength(1);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it.each([
      ["paid", "payout-completed", "settlement.payout.completed", debited],
      ["failed", "payout-failed", "settlement.payout.failed", credited],
    ] as const)(
      "settles a payout the provider reports %s before the job has recorded its provider payout, in that pass",
      async (_, report, lastEvent, wallet) => {
        let stage: "request" | "job" = "request";
        const fake = createFakeMoneyMovementGateway();
        const { harness, payoutId, row } = await request(
          "payout",
          {
            ...fake,
            async createConnectedAccountPayout(input) {
              const created = await fake.createConnectedAccountPayout(input);
              // The provider's report arrives before the job has recorded the provider payout it just created.
              await harness.payouts.processMoneyMovementWebhook(
                {
                  rawBody: JSON.stringify({
                    kind: report,
                    providerEventId: "evt_early",
                    payoutId: input.payoutId,
                    providerPayoutReference: created.providerPayoutReference,
                  }),
                  signatureHeader: null,
                },
                context,
              );
              return created;
            },
            async retrieveConnectedAccountPayout(input) {
              return {
                ...reportedForPayout,
                providerPayoutReference: input.providerPayoutReference,
                providerStatus: report === "payout-failed" ? "failed" : "paid",
                failureCode: report === "payout-failed" ? "account_closed" : null,
                failureMessage: report === "payout-failed" ? "The bank account is closed." : null,
              };
            },
          },
          async () => {
            if (stage === "request") {
              throw new Error("Stopped before the provider was asked.");
            }
          },
        );
        stage = "job";

        await expect(reconcile(harness, row)).resolves.toMatchObject({ checked: 1, errors: [] });

        expect(payoutEvents(harness, payoutId).at(-1)).toBe(lastEvent);
        expect(payoutEvents(harness, payoutId).filter((event) => event === lastEvent)).toHaveLength(1);
        expect(gatewayCalls(harness, payoutId).filter((call) => call === "reversePlatformTransfer")).toHaveLength(
          report === "payout-failed" ? 1 : 0,
        );
        expect(walletEntries(harness, payoutId)).toEqual(wallet);
      },
    );

    it.each(["transfer", "payout"] as const)(
      "sends no %s from a request whose hold on the payout ran out before the provider was asked",
      async (step) => {
        let created = 0;
        let runOut = false;
        const { harness, payoutId, outcome } = await request(
          step,
          creating(step, async (_, send) => {
            created += 1;
            return send();
          }),
          async (requesting) => {
            if (!runOut) {
              runOut = true;
              requesting.expireProviderAttempts();
            }
          },
        );

        expect(outcome).toBe("requested");
        expect(created).toBe(0);
        expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it.each(["transfer", "payout"] as const)(
      "sends no %s when renewing the hold took so long that it may run out during the request",
      async (step) => {
        let stage: "request" | "slow" | "normal" = "request";
        let clock = 0;
        const now = vi.spyOn(performance, "now").mockImplementation(() => {
          clock += stage === "slow" ? 100_000 : 1;
          return clock;
        });
        try {
          const { harness, payoutId, row } = await request(
            step,
            creating(step, async (earlier, send) => {
              if (earlier === 0) {
                throw unanswered();
              }
              return send();
            }),
          );
          stage = "slow";

          await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
          expect(gatewayCalls(harness, payoutId)).not.toContain(creation[step]);

          stage = "normal";
          await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });
          expect(gatewayCalls(harness, payoutId).filter((call) => call === creation[step])).toHaveLength(1);
          expect(walletEntries(harness, payoutId)).toEqual(debited);
        } finally {
          now.mockRestore();
        }
      },
    );

    /**
     * A payout that another path closed while its request sent the transfer, and whose request got no answer for
     * that transfer. `made` says whether the provider made the transfer.
     */
    async function closedWithTransferUnanswered(made: boolean, overrides: Partial<MoneyMovementGateway> = {}) {
      let closed = false;
      const left = await request(
        "transfer",
        {
          ...creating("transfer", async (_, send) => {
            if (made) {
              await send();
            }
            throw unanswered();
          }),
          ...overrides,
        },
        async (requesting, id) => {
          if (!closed) {
            closed = true;
            await close(requesting, id);
          }
        },
      );
      expect(payoutEvents(left.harness, left.payoutId).at(-1)).toBe("settlement.payout.failed");
      expect(walletEntries(left.harness, left.payoutId)).toEqual(debited);
      const attempt = left.harness.operations.get(`payout:${left.payoutId}:transfer`)!;
      expect(attempt.provider_object_reference ?? null).toBeNull();
      return {
        ...left,
        /** Moves the time of the transfer attempt, as its record has it. */
        attemptedAgo: (ms: number) => {
          attempt.updated_at = new Date(Date.now() - ms).toISOString();
        },
      };
    }

    function reviewsAndCalls(harness: Harness, payoutId: string) {
      const effects = harness.takeEffects(payoutId);
      return {
        reviews: effects
          .filter((effect) => effect.startsWith("operation payout-review-required"))
          .map((effect) => effect.slice("operation payout-review-required: ".length)),
        calls: effects.filter((effect) => effect.startsWith("gateway ")).map((effect) => effect.split(" ")[1]!),
      };
    }

    it("returns the transfer an unanswered attempt made for a payout closed meanwhile, and credits it once", async () => {
      const { harness, payoutId, row } = await closedWithTransferUnanswered(true);

      for (let run = 0; run < 3; run += 1) {
        await expect(reconcile(harness, row)).resolves.toMatchObject({ errors: [] });
      }

      expect(reviewsAndCalls(harness, payoutId)).toEqual({
        reviews: [],
        calls: ["findPlatformTransferForPayout", "reversePlatformTransfer"],
      });
      expect(harness.operations.get(`payout:${payoutId}:transfer`)).toMatchObject({
        status: "succeeded",
        provider_object_reference: `tr_${payoutId}`,
      });
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it("credits a closed payout once the provider has had time to show the transfer and has none", async () => {
      const { harness, payoutId, row, attemptedAgo } = await closedWithTransferUnanswered(false);

      // The attempt is recent, so its request may still reach the provider.
      attemptedAgo(14 * 60 * 1000);
      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      expect(reviewsAndCalls(harness, payoutId)).toEqual({ reviews: [], calls: ["findPlatformTransferForPayout"] });
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      attemptedAgo(16 * 60 * 1000);
      for (let run = 0; run < 3; run += 1) {
        await expect(reconcile(harness, row)).resolves.toMatchObject({ errors: [] });
      }

      expect(reviewsAndCalls(harness, payoutId)).toEqual({ reviews: [], calls: ["findPlatformTransferForPayout"] });
      expect(walletEntries(harness, payoutId)).toEqual(credited);
    });

    it.each([
      [
        "cannot say what the attempt left",
        async () => ({ outcome: "unclear", reason: "The list is incomplete." }) as const,
        "An earlier transfer attempt could not be confirmed. The list is incomplete.",
      ],
      [
        "cannot be asked",
        async () => {
          throw new ProviderAdapterError("provider_unavailable", "The provider is down.", 503);
        },
        "The provider could not be asked whether a failed payout's transfer was made. Look for a transfer in the payout's transfer group at the provider.",
      ],
    ] as const)(
      "asks for a review of a closed payout when the provider %s, and credits nothing",
      async (_, find, reason) => {
        const { harness, payoutId, row, attemptedAgo } = await closedWithTransferUnanswered(true, {
          findPlatformTransferForPayout: find,
        });
        attemptedAgo(60 * 60 * 1000);

        for (let run = 0; run < 2; run += 1) {
          await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        const { reviews, calls } = reviewsAndCalls(harness, payoutId);
        expect(reviews).toEqual([reason]);
        expect(calls).not.toContain("reversePlatformTransfer");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    function openReviews(harness: Harness) {
      return [...harness.operations.values()]
        .filter((operation) => operation.operation_kind === "payout-review-required" && operation.status === "pending")
        .map((operation) => (operation.request_json as { reason: string }).reason);
    }

    it("closes the review of a transfer the provider did not return once it is back and the wallet is credited", async () => {
      const fake = createFakeMoneyMovementGateway();
      let returnable = false;
      const { harness, payoutId, row } = await request("payout", {
        ...fake,
        createConnectedAccountPayout: async () => {
          throw refusedForGood("This account cannot receive payouts.");
        },
        reversePlatformTransfer: async (input) => {
          if (!returnable) {
            throw new Error("Not enough balance in the connected account.");
          }
          return fake.reversePlatformTransfer(input);
        },
      });
      expect(openReviews(harness)).toEqual(["The provider did not return a failed payout's transfer."]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      returnable = true;
      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(walletEntries(harness, payoutId)).toEqual(credited);
      expect(openReviews(harness)).toEqual([]);
    });

    it.each([
      ["transfer was made", "could not say", true],
      ["transfer was made", "could not be asked", true],
      ["transfer was not made", "could not say", false],
      ["transfer was not made", "could not be asked", false],
    ] as const)(
      "closes the review of a closed payout once the provider says its %s, after it %s",
      async (_, first, made) => {
        let clear = false;
        const { harness, payoutId, row, attemptedAgo } = await closedWithTransferUnanswered(made, {
          findPlatformTransferForPayout: async () => {
            if (clear) {
              return made
                ? { outcome: "found", providerTransferReference: `tr_${payoutId}`, providerStatus: "created" }
                : { outcome: "none" };
            }
            if (first === "could not say") {
              return { outcome: "unclear", reason: "The list is incomplete." };
            }
            throw new ProviderAdapterError("provider_unavailable", "The provider is down.", 503);
          },
        });
        attemptedAgo(60 * 60 * 1000);
        await reconcile(harness, row);
        expect(openReviews(harness)).toHaveLength(1);

        clear = true;
        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });

        expect(walletEntries(harness, payoutId)).toEqual(credited);
        expect(openReviews(harness)).toEqual([]);
      },
    );

    it("opens an answered review again when its reason comes back before the wallet is credited", async () => {
      const reason =
        "The provider could not be asked whether a failed payout's transfer was made. Look for a transfer in the payout's transfer group at the provider.";
      let down = true;
      const { harness, payoutId, row, attemptedAgo } = await closedWithTransferUnanswered(false, {
        findPlatformTransferForPayout: async () => {
          if (down) {
            throw new ProviderAdapterError("provider_unavailable", "The provider is down.", 503);
          }
          return { outcome: "none" };
        },
      });
      attemptedAgo(60 * 60 * 1000);
      await reconcile(harness, row);
      expect(openReviews(harness)).toEqual([reason]);

      // The provider answers, which closes the review, and then the credit does not get through.
      down = false;
      const postEntry = vi
        .spyOn(harness.wallets, "postEntry")
        .mockRejectedValueOnce(new Error("The wallet could not be written."));
      expect((await reconcile(harness, row)).errors).toHaveLength(1);
      expect(postEntry).toHaveBeenCalledTimes(1);
      postEntry.mockRestore();
      expect(openReviews(harness)).toEqual([]);

      down = true;
      harness.takeEffects();
      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }
      expect(reviewsAndCalls(harness, payoutId).reviews).toEqual([reason]);
      expect(openReviews(harness)).toEqual([reason]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      down = false;
      await expect(reconcile(harness, row)).resolves.toMatchObject({ reconciled: 1, errors: [] });
      expect(walletEntries(harness, payoutId)).toEqual(credited);
      expect(openReviews(harness)).toEqual([]);
    });

    it("keeps a review open that asks whether the seller was paid when the payout settles by failure", async () => {
      const fake = createFakeMoneyMovementGateway();
      let returnable = false;
      const { harness, payoutId, row } = await request("payout", {
        ...fake,
        createConnectedAccountPayout: async () => {
          throw refusedForGood("This account cannot receive payouts.");
        },
        reversePlatformTransfer: async (input) => {
          if (!returnable) {
            throw new Error("Not enough balance in the connected account.");
          }
          return fake.reversePlatformTransfer(input);
        },
      });
      await harness.payouts.processMoneyMovementWebhook(
        {
          rawBody: JSON.stringify({
            kind: "payout-completed",
            providerEventId: "evt_paid_elsewhere",
            payoutId,
            providerPayoutReference: "po_elsewhere",
          }),
          signatureHeader: null,
        },
        context,
      );

      returnable = true;
      await reconcile(harness, row);

      expect(walletEntries(harness, payoutId)).toEqual(credited);
      expect(openReviews(harness)).toEqual([
        "Provider reports paid for a locally failed payout; operator review is required.",
      ]);
    });

    it("takes a stalled request's transfer attempt as made when it was, not when the payout was requested", async () => {
      let stalledUntil = 0;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { harness, payoutId } = await request(
          "transfer",
          creating("transfer", async () => {
            throw unanswered();
          }),
          async () => undefined,
          () => {
            stalledUntil = Date.now() + 20 * 60 * 1000;
            vi.setSystemTime(stalledUntil);
          },
        );

        const attempt = harness.operations.get(`payout:${payoutId}:transfer`)!;
        expect(stalledUntil).toBeGreaterThan(0);
        expect(Date.parse(String(attempt.created_at))).toBeGreaterThanOrEqual(stalledUntil);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("keeps a payout with the provider account its transfer went to", () => {
    type Harness = ReturnType<typeof createRelocationHarness>;
    type Left = "transfer unanswered" | "payout not started" | "payout unanswered" | "in transit";
    const debited = ["debit 12.21", "debit 0.29"];
    const differentAccounts = "A payout's transfer and provider payout name different provider accounts.";
    const unanswered = () => new Error("The provider did not answer.");
    const notFound = () => new ProviderAdapterError("unknown", "No such payout.", 404);

    /**
     * Requests a payout while the seller's provider account is `acct_test` and leaves it as `left` says. The test
     * then changes the account payout setup reports through `setAccount`.
     */
    async function requested(left: Left, overrides: Partial<MoneyMovementGateway> = {}) {
      let payoutRow: Record<string, unknown> | null = null;
      let account: string | null = "acct_test";
      let requesting = true;
      const fake = createFakeMoneyMovementGateway();
      const harness = createRelocationHarness({
        payoutRows: () => (payoutRow ? [payoutRow] : []),
        providerAccount: () => account,
        gateway: {
          ...fake,
          async transferPlatformBalanceToConnectedAccount(input) {
            const created = await fake.transferPlatformBalanceToConnectedAccount(input);
            if (requesting && left === "transfer unanswered") {
              throw unanswered();
            }
            return created;
          },
          async createConnectedAccountPayout(input) {
            if (requesting && (left === "payout not started" || left === "payout unanswered")) {
              throw unanswered();
            }
            return fake.createConnectedAccountPayout(input);
          },
          ...overrides,
        },
      });
      await seedAvailableWallet(harness.wallets);
      const { payoutId } = await harness.payouts.requestPayout(
        { accountId: "acc_seller" as never, amount: "12.50" },
        context,
      );
      requesting = false;
      const sent = left === "in transit";
      if (left === "payout not started") {
        harness.operations.delete(`payout:${payoutId}:payout`);
      }
      payoutRow = relocationPayoutRow(payoutId, {
        status: sent ? "in-transit" : "requested",
        provider_transfer_reference: left === "transfer unanswered" ? null : `tr_${payoutId}`,
        provider_payout_reference: sent ? `po_${payoutId}` : null,
        provider_status: sent ? "pending" : null,
        sent_at: sent ? "2026-04-02T00:00:00.000Z" : null,
      });
      harness.takeEffects();
      return {
        harness,
        payoutId,
        setAccount: (next: string | null) => {
          account = next;
        },
        setRequestedAt: (requestedAt: string) => {
          payoutRow = { ...payoutRow, requested_at: requestedAt };
        },
        setStatus: (status: string) => {
          payoutRow = { ...payoutRow, status };
        },
        setTransferReference: (provider_transfer_reference: string | null) => {
          payoutRow = { ...payoutRow, provider_transfer_reference };
        },
        /** Changes the provider account a recorded transfer or provider payout request names. */
        setRecordedAccount: (step: "transfer" | "payout", recorded: string | null) => {
          const operation = harness.operations.get(`payout:${payoutId}:${step}`)!;
          const request = Object.fromEntries(
            Object.entries(operation.request_json as Record<string, unknown>).filter(
              ([field]) => field !== "providerReference",
            ),
          );
          operation.request_json = recorded === null ? request : { ...request, providerReference: recorded };
        },
      };
    }

    function reconcile(harness: Harness) {
      return harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 1 }, context);
    }

    /** Each provider call of a pass with the provider account it named, such as `createConnectedAccountPayout acct_test`. */
    function providerCalls(effects: readonly string[]) {
      return effects
        .filter((effect) => effect.startsWith("gateway "))
        .map((effect) => {
          const [, call] = effect.split(" ");
          const account = /"providerReference":"([^"]+)"/.exec(effect)?.[1];
          return account ? `${call} ${account}` : call;
        });
    }

    function reviews(effects: readonly string[]) {
      return effects
        .filter((effect) => effect.startsWith("operation payout-review-required"))
        .map((effect) => effect.slice("operation payout-review-required: ".length));
    }

    function payoutEvents(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.streamId === `settlement.payout-${payoutId}`)
        .map((event) => event.eventType);
    }

    function walletEntries(harness: Harness, payoutId: string) {
      return harness
        .readAllEvents()
        .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
        .map((event) => event.payload as { payoutId?: string; direction: string; amount: string })
        .filter((entry) => entry.payoutId === payoutId)
        .map((entry) => `${entry.direction} ${entry.amount}`);
    }

    it("sends the provider payout to the account an unanswered transfer went to after the seller's account changed", async () => {
      const { harness, payoutId, setAccount } = await requested("transfer unanswered");
      setAccount("acct_new");

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(providerCalls(harness.takeEffects(payoutId))).toEqual([
        "findPlatformTransferForPayout acct_test",
        "createConnectedAccountPayout acct_test",
      ]);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
    });

    it.each(["acct_new", null])(
      "starts the provider payout on the account the transfer went to when the seller's account is now %s",
      async (account) => {
        const { harness, payoutId, setAccount } = await requested("payout not started");
        setAccount(account);

        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

        expect(providerCalls(harness.takeEffects(payoutId))).toEqual(["createConnectedAccountPayout acct_test"]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      },
    );

    it.each(["acct_new", null])(
      "reads a payout in transit on the account it was sent from when the seller's account is now %s",
      async (account) => {
        const { harness, payoutId, setAccount } = await requested("in transit", {
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "paid",
            failureCode: null,
            failureMessage: null,
          }),
        });
        setAccount(account);

        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

        expect(providerCalls(harness.takeEffects(payoutId))).toEqual(["retrieveConnectedAccountPayout acct_test"]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.completed");
      },
    );

    it("creates nothing for a payout whose transfer and provider payout name different accounts", async () => {
      const { harness, payoutId, setRecordedAccount } = await requested("payout unanswered");
      setRecordedAccount("payout", "acct_other");

      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(providerCalls(effects)).toEqual([]);
      expect(reviews(effects)).toEqual([differentAccounts]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("reads a provider payout that was created on another account than the transfer where it was created", async () => {
      const { harness, payoutId, setRecordedAccount } = await requested("in transit");
      setRecordedAccount("payout", "acct_other");

      await expect(reconcile(harness)).resolves.toMatchObject({ errors: [] });

      const effects = harness.takeEffects(payoutId);
      expect(providerCalls(effects)).toEqual(["retrieveConnectedAccountPayout acct_other"]);
      expect(reviews(effects)).toEqual([differentAccounts]);
    });

    it("sends a payout the provider does not have on the account it was sent from to review and returns no money", async () => {
      const { harness, payoutId, setAccount } = await requested("in transit", {
        retrieveConnectedAccountPayout: async () => {
          throw notFound();
        },
      });
      setAccount("acct_new");

      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(providerCalls(effects)).toEqual([
        "retrieveConnectedAccountPayout acct_test",
        "retrieveConnectedAccountPayout acct_test",
      ]);
      expect(reviews(effects)).toEqual([
        "The provider has no payout by this reference on the account it was sent from.",
      ]);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("reports a payout the provider does not have yet as an error of the pass during its first hour", async () => {
      const { harness, payoutId, setRequestedAt } = await requested("in transit", {
        retrieveConnectedAccountPayout: async () => {
          throw notFound();
        },
      });
      setRequestedAt(new Date(Date.now() - 59 * 60 * 1000).toISOString());

      await expect(reconcile(harness)).resolves.toMatchObject({
        reconciled: 0,
        errors: [{ payoutId, message: "No such payout.", code: "provider:unknown:404" }],
      });

      expect(reviews(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("reads a payout whose records name no account on the seller's account, and sends it to review when it is not there", async () => {
      const { harness, payoutId, setAccount, setRecordedAccount } = await requested("in transit", {
        retrieveConnectedAccountPayout: async () => {
          throw notFound();
        },
      });
      setRecordedAccount("transfer", null);
      setRecordedAccount("payout", null);
      setAccount("acct_new");

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });

      const effects = harness.takeEffects(payoutId);
      expect(providerCalls(effects)).toEqual(["retrieveConnectedAccountPayout acct_new"]);
      expect(reviews(effects)).toEqual([
        "The provider has no payout by this reference on the seller's provider account, and the account it was sent from is not on record.",
      ]);
      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("marks the review of a payout the provider could not report on done once the provider reports it paid", async () => {
      let missing = true;
      const { harness, payoutId } = await requested("in transit", {
        retrieveConnectedAccountPayout: async (input) => {
          if (missing) {
            throw notFound();
          }
          return {
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "paid",
            failureCode: null,
            failureMessage: null,
          };
        },
      });
      const review = () =>
        [...harness.operations.values()]
          .filter((operation) => operation.operation_kind === "payout-review-required")
          .map(({ status, provider_object_reference }) => ({ status, provider_object_reference }));

      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      expect(review()).toEqual([{ status: "pending", provider_object_reference: null }]);

      missing = false;
      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.completed");
      expect(review()).toEqual([{ status: "succeeded", provider_object_reference: `po_${payoutId}` }]);
    });

    it("marks that review done too once the provider reports the payout failed and the wallet is credited", async () => {
      let missing = true;
      const { harness, payoutId } = await requested("in transit", {
        retrieveConnectedAccountPayout: async (input) => {
          if (missing) {
            throw notFound();
          }
          return {
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus: "failed",
            failureCode: "account_closed",
            failureMessage: "The bank account is closed.",
          };
        },
      });
      const review = () =>
        [...harness.operations.values()]
          .filter((operation) => operation.operation_kind === "payout-review-required")
          .map((operation) => operation.status);

      await reconcile(harness);
      expect(review()).toEqual(["pending"]);

      missing = false;
      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

      expect(walletEntries(harness, payoutId)).toEqual([...debited, "credit 12.21", "credit 0.29"]);
      expect(review()).toEqual(["succeeded"]);
    });

    it("asks once for a review of a payout with no provider account to be sent to, and sends it when there is one", async () => {
      const { harness, payoutId, setAccount, setRequestedAt } = await requested("transfer unanswered");
      // The request stopped before it recorded that it would ask the provider.
      harness.operations.delete(`payout:${payoutId}:transfer`);
      setAccount(null);

      setRequestedAt(new Date(Date.now() - 59 * 60 * 1000).toISOString());
      await expect(reconcile(harness)).resolves.toMatchObject({
        errors: [{ payoutId, message: "Payout setup must include a provider account for reconciliation." }],
      });
      expect(reviews(harness.takeEffects(payoutId))).toEqual([]);

      setRequestedAt(new Date(Date.now() - 61 * 60 * 1000).toISOString());
      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }
      const effects = harness.takeEffects(payoutId);
      expect(reviews(effects)).toEqual(["A payout has no provider account to be sent to."]);
      expect(providerCalls(effects)).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);

      setAccount("acct_new");
      await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });
      expect(providerCalls(harness.takeEffects(payoutId))).toEqual([
        "transferPlatformBalanceToConnectedAccount acct_new",
        "createConnectedAccountPayout acct_new",
      ]);
    });

    it.each([
      ["in-transit", ["A payout has no provider account to be checked on."]],
      ["completed", []],
    ])("does not fail the pass for a payout %s with no provider account to be checked on", async (status, expected) => {
      const { harness, payoutId, setAccount, setRecordedAccount, setStatus } = await requested("in transit");
      setRecordedAccount("transfer", null);
      setRecordedAccount("payout", null);
      setAccount(null);
      setStatus(status);

      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(reviews(effects)).toEqual(expected);
      expect(providerCalls(effects)).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it.each([401, 403])(
      "sends a payout the provider refuses to report on (%s) to review and returns no money",
      async (status) => {
        const { harness, payoutId } = await requested("in transit", {
          retrieveConnectedAccountPayout: async () => {
            throw new ProviderAdapterError("authentication", "No access to this account.", status);
          },
        });

        for (let run = 0; run < 2; run += 1) {
          await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        expect(reviews(harness.takeEffects(payoutId))).toEqual([
          "The provider refused to report on this payout on the account it was sent from.",
        ]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it.each([
      [
        "is down",
        () => new ProviderAdapterError("provider_unavailable", "The provider is down.", 503),
        "provider:provider_unavailable:503",
      ],
      [
        "is busy",
        () => new ProviderAdapterError("provider_unavailable", "The provider is down.", 429),
        "provider:provider_unavailable:429",
      ],
      [
        "does not answer",
        () => new ProviderAdapterError("provider_unavailable", "The provider is down."),
        "provider:provider_unavailable",
      ],
    ])("keeps a payout in transit out of review while the provider %s", async (_, failure, code) => {
      const { harness, payoutId } = await requested("in transit", {
        retrieveConnectedAccountPayout: async () => {
          throw failure();
        },
      });

      await expect(reconcile(harness)).resolves.toMatchObject({
        reconciled: 0,
        errors: [{ payoutId, message: "The provider is down.", code }],
      });

      expect(reviews(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    const earlierAttemptLookups = [
      ["transfer unanswered", "findPlatformTransferForPayout", 403],
      ["transfer unanswered", "findPlatformTransferForPayout", 404],
      ["payout unanswered", "findConnectedAccountPayoutForPayout", 401],
      ["payout unanswered", "findConnectedAccountPayoutForPayout", 404],
      ["payout unanswered", "findConnectedAccountPayoutForPayout", undefined],
    ] as const;

    it.each(earlierAttemptLookups)(
      "sends a payout left with its %s to review when %s keeps failing (%s), and creates nothing",
      async (left, lookup, status) => {
        const { harness, payoutId } = await requested(left, {
          [lookup]: async () => {
            throw new ProviderAdapterError("unknown", "The provider cannot be asked.", status);
          },
        });

        for (let run = 0; run < 2; run += 1) {
          await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        const effects = harness.takeEffects(payoutId);
        expect(providerCalls(effects)).toEqual([`${lookup} acct_test`, `${lookup} acct_test`]);
        expect(reviews(effects)).toEqual(["A payout has not been sent after repeated attempts."]);
        expect(payoutEvents(harness, payoutId)).not.toContain("settlement.payout.failed");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it("reports an earlier attempt that cannot be looked up as an error of the pass during the payout's first hour", async () => {
      const { harness, payoutId, setRequestedAt } = await requested("payout unanswered", {
        findConnectedAccountPayoutForPayout: async () => {
          throw new ProviderAdapterError("authentication", "The provider cannot be asked.", 403);
        },
      });
      setRequestedAt(new Date(Date.now() - 59 * 60 * 1000).toISOString());

      await expect(reconcile(harness)).resolves.toMatchObject({
        reconciled: 0,
        errors: [{ payoutId, message: "The provider cannot be asked.", code: "provider:authentication:403" }],
      });

      expect(reviews(harness.takeEffects(payoutId))).toEqual([]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    const providerPayoutDiffers = "Stripe's payout does not match this one.";
    const requestDiffers = "This payout is not what was asked of Stripe before.";
    /** Changes one field of a recorded transfer or provider payout request. */
    const setRequested = (harness: Harness, payoutId: string, step: string, field: string, value: string) => {
      const operation = harness.operations.get(`payout:${payoutId}:${step}`)!;
      operation.request_json = { ...(operation.request_json as Record<string, unknown>), [field]: value };
    };

    describe.each(["paid", "failed"])("when the provider reports a payout %s", (providerStatus) => {
      it.each([
        ["for another amount", { amount: "12.20" }],
        ["without an amount", { amount: null }],
        ["in another currency", { currencyCode: "eur" }],
        ["without a currency", { currencyCode: null }],
        ["made for another payout", { payoutId: "pyo_other" }],
        ["under another reference", { providerPayoutReference: "po_other" }],
      ])("settles nothing and asks for a review once when it is %s", async (_case, reported) => {
        const { harness, payoutId } = await requested("in transit", {
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus,
            failureCode: null,
            failureMessage: "Words of the provider.",
            ...reported,
          }),
        });

        for (let run = 0; run < 2; run += 1) {
          await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        const effects = harness.takeEffects(payoutId);
        expect(providerCalls(effects)).toEqual([
          "retrieveConnectedAccountPayout acct_test",
          "retrieveConnectedAccountPayout acct_test",
        ]);
        expect(reviews(effects)).toEqual([providerPayoutDiffers]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      });

      it("settles it when the report names this payout", async () => {
        let reportedPayout = "";
        const { harness, payoutId } = await requested("in transit", {
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            payoutId: reportedPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus,
            failureCode: null,
            failureMessage: null,
          }),
        });
        reportedPayout = payoutId;

        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 1, errors: [] });

        expect(reviews(harness.takeEffects(payoutId))).toEqual([]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe(
          providerStatus === "paid" ? "settlement.payout.completed" : "settlement.payout.failed",
        );
      });
    });

    it.each(
      (
        [
          ["transfer unanswered", "transfer"],
          ["payout not started", "transfer"],
          ["payout unanswered", "payout"],
        ] as const
      ).flatMap(([left, step]) =>
        (
          [
            ["amount", "99.00"],
            ["payoutId", "pyo_other"],
            ["accountId", "acc_other"],
            ["currencyCode", "eur"],
          ] as const
        ).map(([field, value]) => [left, step, field, value] as const),
      ),
    )(
      "asks the provider nothing for a payout left with its %s when its recorded %s request has another %s",
      async (left, step, field, value) => {
        const { harness, payoutId } = await requested(left);
        setRequested(harness, payoutId, step, field, value);

        for (let run = 0; run < 2; run += 1) {
          await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
        }

        const effects = harness.takeEffects(payoutId);
        expect(providerCalls(effects)).toEqual([]);
        expect(reviews(effects)).toEqual([requestDiffers]);
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    it.each([
      ["amount", "99.00"],
      ["payoutId", "pyo_other"],
    ])(
      "neither looks up nor credits a failed payout whose recorded transfer request has another %s",
      async (field, value) => {
        const { harness, payoutId, setStatus } = await requested("transfer unanswered");
        setRequested(harness, payoutId, "transfer", field, value);
        await harness.payouts.commandHandler({
          streamId: `settlement.payout-${payoutId}`,
          command: {
            type: "FailPayout",
            failureReason: null,
            providerStatus: "failed",
            providerFailureCode: null,
            providerFailureMessage: null,
            failedAt: "2026-04-02T01:00:00.000Z",
          },
          context,
        });
        setStatus("failed");

        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });

        const effects = harness.takeEffects(payoutId);
        expect(providerCalls(effects)).toEqual([]);
        expect(reviews(effects)).toEqual([requestDiffers]);
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      },
    );

    describe.each([
      ["a scheduled run", (harness: Harness) => reconcile(harness)],
      [
        "a check of this payout alone",
        (harness: Harness, payoutId: string) =>
          harness.payouts.reconcileProviderPayout({ providerPayoutReference: `po_${payoutId}` }, context),
      ],
    ] as const)("when %s reads a provider payout already on record", (_caller, check) => {
      const differences: readonly [string, string, string, string, string][] = [
        ["payout request names another account", "payout", "providerReference", "acct_other", differentAccounts],
        ["transfer request names another account", "transfer", "providerReference", "acct_other", differentAccounts],
        ["transfer request has another amount", "transfer", "amount", "99.00", requestDiffers],
        ["payout request has another amount", "payout", "amount", "99.00", requestDiffers],
        ["payout request has another currency", "payout", "currencyCode", "eur", requestDiffers],
        ["payout request is for another payout", "payout", "payoutId", "pyo_other", requestDiffers],
      ];
      const inTransit = (providerStatus: string) =>
        requested("in transit", {
          retrieveConnectedAccountPayout: async (input) => ({
            ...reportedForPayout,
            providerPayoutReference: input.providerPayoutReference,
            providerStatus,
            failureCode: null,
            failureMessage: null,
          }),
        });

      it.each(differences)(
        "returns and credits nothing for a failed one when the %s",
        async (_case, step, field, value, reason) => {
          const { harness, payoutId } = await inTransit("failed");
          setRequested(harness, payoutId, step, field, value);

          await check(harness, payoutId);
          await check(harness, payoutId);

          const effects = harness.takeEffects(payoutId);
          expect(providerCalls(effects).map((call) => call.split(" ")[0])).toEqual([
            "retrieveConnectedAccountPayout",
            "retrieveConnectedAccountPayout",
          ]);
          expect(reviews(effects)).toEqual([reason]);
          expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
          expect(walletEntries(harness, payoutId)).toEqual(debited);
        },
      );

      it.each(differences)(
        "completes a paid one and still asks for a review when the %s",
        async (_case, step, field, value, reason) => {
          const { harness, payoutId } = await inTransit("paid");
          setRequested(harness, payoutId, step, field, value);

          await check(harness, payoutId);

          expect(reviews(harness.takeEffects(payoutId))).toEqual([reason]);
          expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.completed");
          expect(walletEntries(harness, payoutId)).toEqual(debited);
        },
      );
    });

    describe.each([
      ["paid", "payout-completed"],
      ["failed", "payout-failed"],
    ] as const)("when the provider sends word that a payout is %s", (_status, kind) => {
      const settled = kind === "payout-completed" ? "settlement.payout.completed" : "settlement.payout.failed";
      const send = (
        harness: Harness,
        payoutId: string,
        providerEventId: string,
        said: Readonly<Record<string, unknown>> = {},
      ) =>
        harness.payouts.processMoneyMovementWebhook(
          {
            rawBody: JSON.stringify({
              kind,
              providerEventId,
              payoutId,
              providerPayoutReference: `po_${payoutId}`,
              amount: reportedForPayout.amount,
              currencyCode: reportedForPayout.currencyCode,
              ...said,
            }),
            signatureHeader: null,
          },
          context,
        );

      it.each([
        ["for another amount", { amount: "12.20" }],
        ["without an amount", { amount: null }],
        ["in another currency", { currencyCode: "eur" }],
        ["without a currency", { currencyCode: null }],
        ["for another payout under this one's reference", { payoutId: "pyo_other" }],
      ])("answers it, settles nothing and asks for a review once when it is %s", async (_case, said) => {
        const { harness, payoutId } = await requested("in transit");

        for (const event of ["evt_first", "evt_second"]) {
          await expect(send(harness, payoutId, event, said)).resolves.toEqual({ received: true, ignored: true });
        }

        expect(reviews(harness.takeEffects(payoutId))).toEqual([providerPayoutDiffers]);
        expect(payoutEvents(harness, payoutId).at(-1)).toBe("settlement.payout.in-transit-recorded");
        expect(walletEntries(harness, payoutId)).toEqual(debited);

        await expect(send(harness, payoutId, "evt_right")).resolves.toEqual({ received: true, ignored: false });
        expect(payoutEvents(harness, payoutId).at(-1)).toBe(settled);
      });

      it("settles nothing under another reference than the one the provider payout request got", async () => {
        const { harness, payoutId } = await requested("payout unanswered");
        harness.operations.get(`payout:${payoutId}:payout`)!.provider_object_reference = `po_${payoutId}`;
        const recorded = payoutEvents(harness, payoutId);

        await expect(send(harness, payoutId, "evt_other", { providerPayoutReference: "po_other" })).resolves.toEqual({
          received: true,
          ignored: true,
        });

        expect(reviews(harness.takeEffects(payoutId))).toEqual([providerPayoutDiffers]);
        expect(payoutEvents(harness, payoutId)).toEqual(recorded);
        expect(walletEntries(harness, payoutId)).toEqual(debited);
      });

      it.each([
        ["payout request names another account", "payout", "providerReference", "acct_other", differentAccounts],
        ["transfer request has another amount", "transfer", "amount", "99.00", requestDiffers],
        ["payout request is for another payout", "payout", "payoutId", "pyo_other", requestDiffers],
      ])(
        `${kind === "payout-completed" ? "completes it" : "credits nothing"} and asks for a review once when the %s`,
        async (_case, step, field, value, reason) => {
          const { harness, payoutId } = await requested("in transit");
          setRequested(harness, payoutId, step, field, value);

          for (const event of ["evt_first", "evt_second"]) {
            await expect(send(harness, payoutId, event)).resolves.toMatchObject({ received: true });
          }

          expect(reviews(harness.takeEffects(payoutId))).toEqual([reason]);
          expect(payoutEvents(harness, payoutId).at(-1)).toBe(
            kind === "payout-completed" ? settled : "settlement.payout.in-transit-recorded",
          );
          expect(walletEntries(harness, payoutId)).toEqual(debited);
        },
      );
    });

    it.each([
      ["names another account than the provider payout's", "acct_test"],
      ["names none and the seller's account is not the provider payout's", null],
    ])("neither looks up nor makes a transfer whose request %s", async (_case, recorded) => {
      const { harness, payoutId, setRecordedAccount, setTransferReference } = await requested("payout unanswered");
      setRecordedAccount("transfer", recorded);
      setRecordedAccount("payout", "acct_other");
      // The transfer's reference is on neither record.
      setTransferReference(null);
      harness.operations.get(`payout:${payoutId}:transfer`)!.provider_object_reference = null;

      for (let run = 0; run < 2; run += 1) {
        await expect(reconcile(harness)).resolves.toMatchObject({ reconciled: 0, ignored: 1, errors: [] });
      }

      const effects = harness.takeEffects(payoutId);
      expect(providerCalls(effects)).toEqual([]);
      expect(reviews(effects)).toEqual([differentAccounts]);
      expect(walletEntries(harness, payoutId)).toEqual(debited);
    });

    it("goes on with the payouts after one it sends to review", async () => {
      let rows: Record<string, unknown>[] = [];
      let answers = true;
      const fake = createFakeMoneyMovementGateway();
      const harness = createRelocationHarness({
        payoutRows: () => rows,
        gateway: {
          ...fake,
          async transferPlatformBalanceToConnectedAccount(input) {
            if (!answers) {
              throw unanswered();
            }
            return fake.transferPlatformBalanceToConnectedAccount(input);
          },
        },
      });
      await seedAvailableWallet(harness.wallets);
      answers = false;
      const request = async (amount: string) => {
        const { payoutId } = await harness.payouts.requestPayout({ accountId: "acc_seller" as never, amount }, context);
        const { amount: net } = harness.operations.get(`payout:${payoutId}:transfer`)!.request_json as {
          amount: string;
        };
        return relocationPayoutRow(payoutId, {
          amount: net,
          net_amount: net,
          status: "requested",
          provider_transfer_reference: null,
          provider_payout_reference: null,
        });
      };
      rows = [await request("6.00"), await request("5.00")];
      answers = true;
      const [first, second] = rows.map((row) => String(row.payout_id));
      setRequested(harness, first!, "transfer", "amount", "99.00");
      harness.takeEffects();

      await expect(
        harness.payouts.reconcilePayoutsNeedingAttention({ accountId: "acc_seller", limit: 2 }, context),
      ).resolves.toMatchObject({ checked: 2, reconciled: 1, ignored: 1, errors: [] });

      expect(payoutEvents(harness, first!).at(-1)).toBe("settlement.payout.requested");
      expect(payoutEvents(harness, second!).at(-1)).toBe("settlement.payout.in-transit-recorded");
    });
  });

  it.each([
    ["a provider that did not answer in time", new ProviderTimeoutError(30_000), "provider:timeout"],
    ["a broken rule of our own", new SettlementDomainError("Payout acc_seller cannot be sent."), "settlement-rule"],
    ["anything else", new TypeError("Cannot read properties of undefined (reading 'id')"), "internal"],
    ["something that is not an error", "acct_test refused", "internal"],
  ])("names %s by a fixed code that carries none of its words", (_, error, code) => {
    expect(payoutReconciliationErrorCode(error)).toBe(code);
  });

  it("keeps the completed-run write inside the work-unit transaction that rolls back", async () => {
    const effects: string[] = [];
    const pool = createReconciliationJobPool(effects, {
      payoutRow: relocationPayoutRow("pyo_relocation_rollback"),
      failFirstParentUpdate: true,
    });
    const payouts = createPayoutRuntime({
      eventStore: createInMemoryEventStore().eventStore,
      checkpointStore: createCheckpointStore(),
      db: pool as never,
      wallets: {} as never,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: recordGatewayEffects(effects, createFakeMoneyMovementGateway()),
    });

    const processed = await payouts.processNextPayoutReconciliationJob({
      claimOwnerId: "worker_relocation:lane-0",
      claimTtlMs: 60_000,
    });

    expect(processed).toBe(1);
    expect(effects).toEqual([
      "tx1 BEGIN",
      "tx1 SELECT settlement_payout_reconciliation_work_units",
      "tx1 WITH workflow_budget",
      "tx1 INSERT settlement_payout_reconciliation_job_events",
      "tx1 SELECT",
      "tx1 COMMIT",
      "tx1 release",
      "pool SELECT settlement_payout_pages",
      "pool SELECT settlement_provider_operations",
      'gateway retrieveConnectedAccountPayout {"providerReference":"acct_test","providerPayoutReference":"po_pyo_relocation_rollback"} options=signal signal=none',
      "tx2 BEGIN",
      "tx2 WITH terminal_unit",
      "tx2 SELECT settlement_payout_reconciliation_jobs",
      "tx2 SELECT settlement_payout_reconciliation_work_units",
      "tx2 INSERT settlement_reconciliation_runs",
      "tx2 UPDATE settlement_payout_reconciliation_jobs",
      "tx2 ROLLBACK",
      "tx2 release",
      "tx3 BEGIN",
      "tx3 WITH terminal_unit",
      "tx3 SELECT settlement_payout_reconciliation_jobs",
      "tx3 SELECT settlement_payout_reconciliation_work_units",
      "tx3 INSERT settlement_reconciliation_runs",
      "tx3 UPDATE settlement_payout_reconciliation_jobs",
      "tx3 INSERT settlement_payout_reconciliation_job_events",
      "tx3 SELECT",
      "tx3 COMMIT",
      "tx3 release",
    ]);
    expect(effects.filter((effect) => effect.includes("settlement_reconciliation_runs"))).toEqual([
      "tx2 INSERT settlement_reconciliation_runs",
      "tx3 INSERT settlement_reconciliation_runs",
    ]);
  });

  it("releases the claimed work unit without provider I/O when the worker lease is lost", async () => {
    const effects: string[] = [];
    const pool = createReconciliationJobPool(effects, { payoutRow: relocationPayoutRow("pyo_relocation_lease") });
    const payouts = createPayoutRuntime({
      eventStore: createInMemoryEventStore().eventStore,
      checkpointStore: createCheckpointStore(),
      db: pool as never,
      wallets: {} as never,
      payoutReadiness: createPayoutReadiness("ready"),
      moneyMovementGateway: recordGatewayEffects(effects, createFakeMoneyMovementGateway()),
    });

    const processed = await payouts.processNextPayoutReconciliationJob({
      claimOwnerId: "worker_relocation:lane-0",
      claimTtlMs: 60_000,
      throwIfLeaseLost: () => {
        throw new Error("Lost lease worker_relocation:lane-0.");
      },
    });

    expect(processed).toBe(0);
    expect(effects).toEqual([
      "tx1 BEGIN",
      "tx1 SELECT settlement_payout_reconciliation_work_units",
      "tx1 WITH workflow_budget",
      "tx1 INSERT settlement_payout_reconciliation_job_events",
      "tx1 SELECT",
      "tx1 COMMIT",
      "tx1 release",
      "tx2 BEGIN",
      "tx2 UPDATE settlement_payout_reconciliation_work_units",
      "tx2 COMMIT",
      "tx2 release",
      "pool SELECT settlement_payout_reconciliation_work_units",
      "tx3 BEGIN",
      "tx3 WITH exhausted",
      "tx3 WITH claimable",
      "tx3 COMMIT",
      "tx3 release",
    ]);
  });
});
