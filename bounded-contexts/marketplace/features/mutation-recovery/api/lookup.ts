import type { EventStore } from "@chase-sets/event-core/event-store";
import { marketplaceAttemptBinding, marketplaceAttemptStream, completedMarketplaceAttemptSchema } from "./attempt";
import { readMarketplaceRecoveryHistory } from "../domain/history";
import {
  isMarketplaceListingMutationKind,
  marketplaceMutationRecoveryResultSchema,
  type MarketplaceMutationRecoveryResult,
  type MarketplaceMutationKind,
} from "../domain/contracts";
import { createListingMutationLookup } from "../../listings/api/listing-attempt";
import {
  offerAttemptResultSchema,
  offerAcceptanceResultSchema,
  offerPriceAttemptResultSchema,
} from "../../offers/api/attempt-result";
import { offerPolicyAttemptResultSchema } from "../../offer-policy/api/attempt-result";
import { authorizationResultSchema } from "../../offer-payment-authorization/domain/contracts";
import { withMarketplaceAttemptReceipt } from "./receipt";
import { reviewAttemptResultSchema, reviewReplyAttemptResultSchema } from "../../reviews/api/attempt-result";
import { listingReportAttemptResultSchema, reviewReportAttemptResultSchema } from "../../reports/api/attempt-result";
import { validateReviewReportOutcome } from "./review-report-outcome";

export function createMarketplaceMutationLookup(eventStore: Pick<EventStore, "readStream">) {
  // Listing kinds have no attempt stream: their owner stream carries the attempt's stamped events.
  const listingLookup = createListingMutationLookup(eventStore);
  return async (input: {
    attemptId: string;
    accountId: string;
    mutationKind: MarketplaceMutationKind;
    target: MarketplaceMutationRecoveryResult["target"];
    requestHash: string;
    listingId?: string | null;
  }): Promise<MarketplaceMutationRecoveryResult> => {
    const { mutationKind } = input;
    if (isMarketplaceListingMutationKind(mutationKind)) return listingLookup({ ...input, mutationKind });
    const binding = marketplaceAttemptBinding({
      attemptId: input.attemptId,
      accountId: input.accountId,
      mutationKind: input.mutationKind,
      target: input.target,
      request: null,
    });
    const notObserved: MarketplaceMutationRecoveryResult = {
      ...binding,
      canonicalRequestHash: input.requestHash,
      ownerStatus: "not-observed",
    };
    const resultSchema =
      input.mutationKind === "offer-payment-authorization.command"
        ? authorizationResultSchema
        : input.mutationKind === "review.submit"
          ? reviewAttemptResultSchema
          : input.mutationKind === "review.reply"
            ? reviewReplyAttemptResultSchema
            : input.mutationKind === "review.report"
              ? reviewReportAttemptResultSchema
              : input.mutationKind === "listing.report"
                ? listingReportAttemptResultSchema
                : input.mutationKind === "offer.accept"
                  ? offerAcceptanceResultSchema
                  : input.mutationKind === "offer-policy.command"
                    ? offerPolicyAttemptResultSchema
                    : input.mutationKind === "offer.update-price"
                      ? offerPriceAttemptResultSchema
                      : offerAttemptResultSchema;
    const completedSchema = completedMarketplaceAttemptSchema<unknown>(resultSchema);
    let wrongOwner = false;
    let completedResult: unknown;
    const reader = {
      readStream: async (request: Parameters<EventStore["readStream"]>[0]) => {
        const events = await eventStore.readStream(request);
        if (events.some((event) => event.forAccountId !== input.accountId)) wrongOwner = true;
        return events;
      },
    };
    const history = await readMarketplaceRecoveryHistory<MarketplaceMutationRecoveryResult | null>(
      reader,
      marketplaceAttemptStream(binding),
      null,
      (state, event) => {
        if (state || event.eventType !== "marketplace.mutation-attempt.completed")
          throw new Error("Invalid attempt history.");
        const completed = completedSchema.parse(event.payload);
        completedResult = completed.result;
        if (completed.recovery.ownerStatus !== "committed" || !completed.recovery.ownerReceipt)
          throw new Error("Invalid receipt.");
        return withMarketplaceAttemptReceipt(completed.recovery, event);
      },
    );
    if (wrongOwner) return notObserved;
    if (!history.complete) return { ...notObserved, ownerStatus: "ambiguous", reason: "history-incomplete" };
    const prior = history.state;
    if (
      !prior ||
      prior.actorBinding.accountId !== input.accountId ||
      prior.mutationKind !== input.mutationKind ||
      prior.attemptKeyFingerprint !== binding.attemptKeyFingerprint ||
      prior.target.kind !== input.target.kind ||
      prior.target.id !== input.target.id
    )
      return notObserved;
    if (prior.canonicalRequestHash !== input.requestHash) {
      if (
        input.mutationKind.startsWith("review.") ||
        input.mutationKind === "listing.report" ||
        input.mutationKind === "offer-payment-authorization.command"
      )
        return { ...notObserved, ownerStatus: "conflict" };
      return notObserved;
    }
    try {
      await validateReviewReportOutcome(eventStore, prior, completedResult);
    } catch {
      return { ...notObserved, ownerStatus: "ambiguous", reason: "history-incomplete" };
    }
    return prior;
  };
}
