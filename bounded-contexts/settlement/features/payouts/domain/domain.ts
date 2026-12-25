import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type { AccountId, PayoutId } from "@chase-sets/primitives/typed-ids";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  addMoney,
  assert,
  assertNever,
  compareMoney,
  ensureIsoTimestamp,
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  normalizeOptionalText,
  type CurrencyCode,
  type PayoutStatus,
} from "../../../support/runtime-support/common";

/**
 * What the provider said, when that is why a payout failed: it refused to make the transfer, so no money left; it
 * refused to create the connected account's payout, so the transfer is still in that account; or it reported that
 * payout failed, so the money is back in that account.
 */
export type PayoutFailureCause = "transfer-refused" | "payout-refused" | "payout-failed";

export type PayoutState = Readonly<{
  payoutId: PayoutId | null;
  accountId: AccountId | null;
  requestedAmount: string | null;
  feeAmount: string | null;
  netAmount: string | null;
  currencyCode: CurrencyCode | null;
  destinationReference: string | null;
  note: string | null;
  status: PayoutStatus | null;
  providerTransferReference: string | null;
  providerPayoutReference: string | null;
  providerStatus: string | null;
  providerFailureCode: string | null;
  providerFailureMessage: string | null;
  notificationEmail: string | null;
  requestedAt: string | null;
  sentAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
  failureCause: PayoutFailureCause | null;
}>;

export const initialPayoutState: PayoutState = {
  payoutId: null,
  accountId: null,
  requestedAmount: null,
  feeAmount: null,
  netAmount: null,
  currencyCode: null,
  destinationReference: null,
  note: null,
  status: null,
  providerTransferReference: null,
  providerPayoutReference: null,
  providerStatus: null,
  providerFailureCode: null,
  providerFailureMessage: null,
  notificationEmail: null,
  requestedAt: null,
  sentAt: null,
  completedAt: null,
  failedAt: null,
  failureReason: null,
  failureCause: null,
};

export type RequestPayoutCommand = Readonly<{
  type: "RequestPayout";
  payoutId: PayoutId;
  accountId: AccountId;
  requestedAmount: string;
  feeAmount: string;
  netAmount: string;
  currencyCode: CurrencyCode;
  destinationReference?: string | null;
  note?: string | null;
  notificationEmail?: string | null;
  requestedAt: string;
}>;

export type MarkPayoutInTransitCommand = Readonly<{
  type: "MarkPayoutInTransit";
  providerTransferReference?: string | null;
  providerPayoutReference?: string | null;
  providerStatus?: string | null;
  sentAt: string;
}>;

export type RecordPayoutProviderReferencesCommand = Readonly<{
  type: "RecordPayoutProviderReferences";
  providerTransferReference?: string | null;
  providerPayoutReference?: string | null;
  providerStatus?: string | null;
  recordedAt: string;
}>;

export type CompletePayoutCommand = Readonly<{
  type: "CompletePayout";
  /** The provider payout reported as paid. Recorded when none is on record; another one than on record is refused. */
  providerPayoutReference?: string | null;
  providerStatus?: string | null;
  completedAt: string;
}>;

export type FailPayoutCommand = Readonly<{
  type: "FailPayout";
  /** The provider payout reported as failed. A completed payout fails only when it names the one it completed with. */
  providerPayoutReference?: string | null;
  failureReason?: string | null;
  providerStatus?: string | null;
  providerFailureCode?: string | null;
  providerFailureMessage?: string | null;
  cause?: PayoutFailureCause | null;
  failedAt: string;
}>;

export type PayoutCommand =
  | RequestPayoutCommand
  | RecordPayoutProviderReferencesCommand
  | MarkPayoutInTransitCommand
  | CompletePayoutCommand
  | FailPayoutCommand;

export type PayoutRequestedEvent = DomainEvent<
  "settlement.payout.requested",
  Readonly<{
    payoutId: PayoutId;
    accountId: AccountId;
    /** Requested amount. Retained as `amount` for historical event compatibility. */
    amount: string;
    requestedAmount?: string;
    feeAmount?: string;
    netAmount?: string;
    currencyCode: CurrencyCode;
    destinationReference: string | null;
    note: string | null;
    notificationEmail: string | null;
    requestedAt: string;
  }>
>;

export type PayoutInTransitEvent = DomainEvent<
  "settlement.payout.in-transit-recorded",
  Readonly<{
    payoutId: PayoutId;
    providerTransferReference: string | null;
    providerPayoutReference: string | null;
    providerStatus: string | null;
    requestedAmount: string;
    feeAmount: string;
    netAmount: string;
    sentAt: string;
  }>
>;

export type PayoutProviderReferencesRecordedEvent = DomainEvent<
  "settlement.payout.provider-references-recorded",
  Readonly<{
    payoutId: PayoutId;
    providerTransferReference: string | null;
    providerPayoutReference: string | null;
    providerStatus: string | null;
    recordedAt: string;
  }>
>;

export type PayoutCompletedEvent = DomainEvent<
  "settlement.payout.completed",
  Readonly<{
    payoutId: PayoutId;
    accountId: AccountId;
    providerStatus: string | null;
    /** Historical compatibility alias for the requested amount. */
    amount: string;
    requestedAmount: string;
    feeAmount: string;
    netAmount: string;
    notificationEmail: string | null;
    completedAt: string;
    csatOutcomeFact?: JsonObject;
  }>
>;

export type PayoutFailedEvent = DomainEvent<
  "settlement.payout.failed",
  Readonly<{
    payoutId: PayoutId;
    failureReason: string | null;
    providerStatus: string | null;
    providerFailureCode: string | null;
    providerFailureMessage: string | null;
    /** Absent on failures recorded before causes were kept, and when the provider gave none. */
    cause?: PayoutFailureCause;
    requestedAmount: string;
    feeAmount: string;
    netAmount: string;
    failedAt: string;
  }>
>;

export type PayoutEvent =
  | PayoutRequestedEvent
  | PayoutProviderReferencesRecordedEvent
  | PayoutInTransitEvent
  | PayoutCompletedEvent
  | PayoutFailedEvent;

export const PAYOUT_COMPLETION_NAMES_ANOTHER_PROVIDER_PAYOUT = "This completion names another provider payout.";

export const PAYOUT_REFUSAL_CONTRADICTS_WHAT_WAS_SENT =
  "A provider refusal cannot close a payout that was sent or has a provider payout on record.";

export const decidePayout: AggregateDecider<PayoutState, PayoutCommand, PayoutEvent> = (state, command) => {
  switch (command.type) {
    case "RequestPayout": {
      assert(state.payoutId === null, "Payout has already been requested.");
      const requestedAmount = normalizeMoneyAmount(command.requestedAmount, {
        fieldName: "Payout requested amount",
      });
      const feeAmount = normalizeMoneyAmount(command.feeAmount, {
        fieldName: "Payout fee amount",
        allowZero: true,
      });
      const netAmount = normalizeMoneyAmount(command.netAmount, {
        fieldName: "Payout net amount",
      });
      assert(
        compareMoney(addMoney(netAmount, feeAmount), requestedAmount) === 0,
        "Payout net amount plus fee must equal requested amount.",
      );
      return [
        {
          type: "settlement.payout.requested",
          data: {
            payoutId: command.payoutId,
            accountId: command.accountId,
            amount: requestedAmount,
            requestedAmount,
            feeAmount,
            netAmount,
            currencyCode: normalizeCurrencyCode(command.currencyCode),
            destinationReference: normalizeOptionalText(command.destinationReference),
            note: normalizeOptionalText(command.note),
            notificationEmail: normalizeOptionalText(command.notificationEmail),
            requestedAt: ensureIsoTimestamp(command.requestedAt, "Payout request must record a timestamp."),
          },
        },
      ];
    }
    case "RecordPayoutProviderReferences": {
      assert(state.payoutId !== null, "Payout must be requested first.");
      assert(
        state.status === "requested" || state.status === "in-transit",
        "Only active payouts can record provider references.",
      );
      const providerTransferReference = normalizeOptionalText(command.providerTransferReference);
      const providerPayoutReference = normalizeOptionalText(command.providerPayoutReference);
      const providerStatus = normalizeOptionalText(command.providerStatus);
      if (
        (providerTransferReference === null || providerTransferReference === state.providerTransferReference) &&
        (providerPayoutReference === null || providerPayoutReference === state.providerPayoutReference) &&
        (providerStatus === null || providerStatus === state.providerStatus)
      ) {
        return [];
      }
      return [
        {
          type: "settlement.payout.provider-references-recorded",
          data: {
            payoutId: state.payoutId,
            providerTransferReference,
            providerPayoutReference,
            providerStatus,
            recordedAt: ensureIsoTimestamp(
              command.recordedAt,
              "Provider reference recording must include a timestamp.",
            ),
          },
        },
      ];
    }
    case "MarkPayoutInTransit":
      assert(state.payoutId !== null, "Payout must be requested first.");
      assert(state.requestedAmount !== null, "Payout must include a requested amount before sending.");
      assert(state.feeAmount !== null, "Payout must include a fee amount before sending.");
      assert(state.netAmount !== null, "Payout must include a net amount before sending.");
      if (state.status === "in-transit") {
        return [];
      }
      assert(state.status === "requested", "Only requested payouts can be sent.");
      return [
        {
          type: "settlement.payout.in-transit-recorded",
          data: {
            payoutId: state.payoutId,
            providerTransferReference: normalizeOptionalText(command.providerTransferReference),
            providerPayoutReference: normalizeOptionalText(command.providerPayoutReference),
            providerStatus: normalizeOptionalText(command.providerStatus),
            requestedAmount: state.requestedAmount,
            feeAmount: state.feeAmount,
            netAmount: state.netAmount,
            sentAt: ensureIsoTimestamp(command.sentAt, "Payout send must record a timestamp."),
          },
        },
      ];
    case "CompletePayout":
      assert(state.payoutId !== null, "Payout must be requested first.");
      assert(state.accountId !== null, "Payout must reference an account before completion.");
      assert(state.requestedAmount !== null, "Payout must include a requested amount before completion.");
      assert(state.feeAmount !== null, "Payout must include a fee amount before completion.");
      assert(state.netAmount !== null, "Payout must include a net amount before completion.");
      const completedAt = ensureIsoTimestamp(command.completedAt, "Payout completion must record a timestamp.");
      const reported = normalizeOptionalText(command.providerPayoutReference);
      assert(
        reported === null || state.providerPayoutReference === null || reported === state.providerPayoutReference,
        PAYOUT_COMPLETION_NAMES_ANOTHER_PROVIDER_PAYOUT,
      );
      // A bank return names the provider payout, so a paid payout keeps the one it was paid with.
      const reference: PayoutEvent[] =
        reported !== null && state.providerPayoutReference === null
          ? [
              {
                type: "settlement.payout.provider-references-recorded",
                data: {
                  payoutId: state.payoutId,
                  providerTransferReference: null,
                  providerPayoutReference: reported,
                  providerStatus: null,
                  recordedAt: completedAt,
                },
              },
            ]
          : [];
      if (state.status === "completed") {
        return reference;
      }
      assert(
        state.status === "requested" || state.status === "in-transit",
        "Only requested or in-transit payouts can complete.",
      );
      return [
        ...reference,
        {
          type: "settlement.payout.completed",
          data: {
            payoutId: state.payoutId,
            accountId: state.accountId,
            providerStatus: normalizeOptionalText(command.providerStatus),
            amount: state.requestedAmount,
            requestedAmount: state.requestedAmount,
            feeAmount: state.feeAmount,
            netAmount: state.netAmount,
            notificationEmail: state.notificationEmail,
            completedAt,
          },
        },
      ];
    case "FailPayout": {
      assert(state.payoutId !== null, "Payout must be requested first.");
      assert(state.requestedAmount !== null, "Payout must include a requested amount before failure.");
      assert(state.feeAmount !== null, "Payout must include a fee amount before failure.");
      assert(state.netAmount !== null, "Payout must include a net amount before failure.");
      if (state.status === "failed") {
        return [];
      }
      const reported = normalizeOptionalText(command.providerPayoutReference);
      assert(
        reported === null || state.providerPayoutReference === null || reported === state.providerPayoutReference,
        "This failure names another provider payout.",
      );
      // A refusal means the provider created nothing. A payout already sent, or with a provider payout on record,
      // says otherwise, so only what the provider reports for that payout may close it.
      assert(
        (command.cause !== "transfer-refused" && command.cause !== "payout-refused") ||
          (state.status === "requested" && state.providerPayoutReference === null),
        PAYOUT_REFUSAL_CONTRADICTS_WHAT_WAS_SENT,
      );
      // A bank can return a payout days after the provider reported it paid.
      assert(
        state.status !== "completed" || (reported !== null && state.providerPayoutReference !== null),
        "Completed payouts can only fail when the provider returns them.",
      );
      return [
        {
          type: "settlement.payout.failed",
          data: {
            payoutId: state.payoutId,
            failureReason: normalizeOptionalText(command.failureReason),
            providerStatus: normalizeOptionalText(command.providerStatus),
            providerFailureCode: normalizeOptionalText(command.providerFailureCode),
            providerFailureMessage: normalizeOptionalText(command.providerFailureMessage),
            ...(command.cause ? { cause: command.cause } : {}),
            requestedAmount: state.requestedAmount,
            feeAmount: state.feeAmount,
            netAmount: state.netAmount,
            failedAt: ensureIsoTimestamp(command.failedAt, "Payout failure must record a timestamp."),
          },
        },
      ];
    }
    default:
      return assertNever(command);
  }
};

export const evolvePayout: AggregateEvolver<PayoutState, PayoutEvent> = (state, event) => {
  switch (event.type) {
    case "settlement.payout.requested":
      return {
        payoutId: event.data.payoutId,
        accountId: event.data.accountId,
        requestedAmount: event.data.requestedAmount ?? event.data.amount,
        feeAmount: event.data.feeAmount ?? "0.00",
        netAmount: event.data.netAmount ?? event.data.amount,
        currencyCode: event.data.currencyCode,
        destinationReference: event.data.destinationReference,
        note: event.data.note,
        status: "requested",
        providerTransferReference: null,
        providerPayoutReference: null,
        providerStatus: null,
        providerFailureCode: null,
        providerFailureMessage: null,
        notificationEmail: event.data.notificationEmail,
        requestedAt: event.data.requestedAt,
        sentAt: null,
        completedAt: null,
        failedAt: null,
        failureReason: null,
        failureCause: null,
      };
    case "settlement.payout.provider-references-recorded":
      return {
        ...state,
        providerTransferReference: event.data.providerTransferReference ?? state.providerTransferReference,
        providerPayoutReference: event.data.providerPayoutReference ?? state.providerPayoutReference,
        providerStatus: event.data.providerStatus ?? state.providerStatus,
      };
    case "settlement.payout.in-transit-recorded":
      return {
        ...state,
        status: "in-transit",
        providerTransferReference: event.data.providerTransferReference ?? state.providerTransferReference,
        providerPayoutReference: event.data.providerPayoutReference ?? state.providerPayoutReference,
        providerStatus: event.data.providerStatus ?? state.providerStatus,
        providerFailureCode: null,
        providerFailureMessage: null,
        sentAt: event.data.sentAt,
      };
    case "settlement.payout.completed":
      return {
        ...state,
        status: "completed",
        providerStatus: event.data.providerStatus ?? state.providerStatus,
        providerFailureCode: null,
        providerFailureMessage: null,
        completedAt: event.data.completedAt,
        failedAt: null,
        failureReason: null,
        failureCause: null,
      };
    case "settlement.payout.failed":
      return {
        ...state,
        status: "failed",
        providerStatus: event.data.providerStatus ?? state.providerStatus,
        providerFailureCode: event.data.providerFailureCode,
        providerFailureMessage: event.data.providerFailureMessage,
        failedAt: event.data.failedAt,
        failureReason: event.data.failureReason,
        failureCause: event.data.cause ?? null,
      };
    default:
      return assertNever(event);
  }
};

export type PayoutMonthState = Readonly<{
  initialized: boolean;
  activePayoutIds: readonly PayoutId[];
}>;

export const initialPayoutMonthState: PayoutMonthState = {
  initialized: false,
  activePayoutIds: [],
};

export type PayoutMonthEvent =
  | DomainEvent<
      "settlement.payout.monthly-baseline-recorded",
      Readonly<{ accountId: AccountId; activePayoutIds: readonly PayoutId[]; recordedAt: string }>
    >
  | DomainEvent<
      "settlement.payout.monthly-request-counted",
      Readonly<{ accountId: AccountId; payoutId: PayoutId; requestedAt: string }>
    >
  | DomainEvent<
      "settlement.payout.monthly-request-released",
      Readonly<{ accountId: AccountId; payoutId: PayoutId; failedAt: string }>
    >;

export const evolvePayoutMonth: AggregateEvolver<PayoutMonthState, PayoutMonthEvent> = (state, event) => {
  switch (event.type) {
    case "settlement.payout.monthly-baseline-recorded":
      return state.initialized
        ? state
        : {
            ...state,
            initialized: true,
            activePayoutIds: [...new Set(event.data.activePayoutIds)],
          };
    case "settlement.payout.monthly-request-counted":
      return state.activePayoutIds.includes(event.data.payoutId)
        ? state
        : { ...state, activePayoutIds: [...state.activePayoutIds, event.data.payoutId] };
    case "settlement.payout.monthly-request-released":
      return {
        ...state,
        activePayoutIds: state.activePayoutIds.filter((payoutId) => payoutId !== event.data.payoutId),
      };
    default:
      return assertNever(event);
  }
};

export function payoutMonthHasActivePayout(state: PayoutMonthState) {
  return state.activePayoutIds.length > 0;
}

export function planPayoutMonthRequest(
  state: PayoutMonthState,
  input: Readonly<{
    accountId: AccountId;
    payoutId: PayoutId;
    requestedAt: string;
    baselineActivePayoutIds: readonly PayoutId[];
  }>,
) {
  const events: PayoutMonthEvent[] = [];
  let effectiveState = state;
  if (!state.initialized) {
    const baselineEvent: PayoutMonthEvent = {
      type: "settlement.payout.monthly-baseline-recorded",
      data: {
        accountId: input.accountId,
        activePayoutIds: [...new Set(input.baselineActivePayoutIds)],
        recordedAt: ensureIsoTimestamp(input.requestedAt, "Payout month baseline must include a timestamp."),
      },
    };
    events.push(baselineEvent);
    effectiveState = evolvePayoutMonth(effectiveState, baselineEvent);
  }

  const isFirstPayoutOfMonth = !payoutMonthHasActivePayout(effectiveState);
  if (!effectiveState.activePayoutIds.includes(input.payoutId)) {
    events.push({
      type: "settlement.payout.monthly-request-counted",
      data: {
        accountId: input.accountId,
        payoutId: input.payoutId,
        requestedAt: ensureIsoTimestamp(input.requestedAt, "Payout month request must include a timestamp."),
      },
    });
  }
  return { isFirstPayoutOfMonth, events } as const;
}

export function planPayoutMonthFailure(
  state: PayoutMonthState,
  input: Readonly<{
    accountId: AccountId;
    payoutId: PayoutId;
    failedAt: string;
    baselineActivePayoutIds: readonly PayoutId[];
  }>,
) {
  const events: PayoutMonthEvent[] = [];
  let effectiveState = state;
  if (!state.initialized) {
    const baselineEvent: PayoutMonthEvent = {
      type: "settlement.payout.monthly-baseline-recorded",
      data: {
        accountId: input.accountId,
        activePayoutIds: [...new Set(input.baselineActivePayoutIds)],
        recordedAt: ensureIsoTimestamp(input.failedAt, "Payout month baseline must include a timestamp."),
      },
    };
    events.push(baselineEvent);
    effectiveState = evolvePayoutMonth(effectiveState, baselineEvent);
  }
  if (effectiveState.activePayoutIds.includes(input.payoutId)) {
    events.push({
      type: "settlement.payout.monthly-request-released",
      data: {
        accountId: input.accountId,
        payoutId: input.payoutId,
        failedAt: ensureIsoTimestamp(input.failedAt, "Payout month failure must include a timestamp."),
      },
    });
  }
  return events;
}

export function payoutMonthStreamId(accountId: AccountId, occurredAt: string) {
  const timestamp = ensureIsoTimestamp(occurredAt, "Payout month selection must include a timestamp.");
  const utcTimestamp = new Date(timestamp).toISOString();
  return `settlement.payout-month-${accountId}-${utcTimestamp.slice(0, 7)}`;
}

export function payoutUtcMonthWindow(occurredAt: string) {
  const timestamp = ensureIsoTimestamp(occurredAt, "Payout month selection must include a timestamp.");
  const instant = new Date(timestamp);
  const year = instant.getUTCFullYear();
  const monthIndex = instant.getUTCMonth();
  return {
    startsAt: new Date(Date.UTC(year, monthIndex, 1)).toISOString(),
    endsAt: new Date(Date.UTC(year, monthIndex + 1, 1)).toISOString(),
  } as const;
}
