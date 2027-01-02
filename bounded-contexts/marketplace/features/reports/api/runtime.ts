import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import {
  EVENT_STORE_READ_PAGE_SIZE_MAX,
  ZERO_GLOBAL_POSITION,
  type EventStoreContext,
  type StoredEvent,
} from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";
import { isStoreConflict } from "../../../support/request-support/store-conflict";
import { ZodError } from "zod";
import { MarketplaceListingDomainError } from "../../listings/domain/listing-error";
import { ReputationDomainError } from "../../reviews/domain/common";
import {
  decideMarketplaceListing,
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type MarketplaceListingEvent,
} from "../../listings/domain/domain";
import { getReviewModerationTarget } from "../../reviews/read-model/queries";
import {
  createMarketplaceAttempt,
  MarketplaceAttemptError,
  hashMarketplaceRequest,
} from "../../mutation-recovery/api/attempt";
import { readMarketplaceRecoveryHistory } from "../../mutation-recovery/domain/history";
import {
  canonicalMarketplaceRequest,
  marketplaceCanonicalRequest,
  type MarketplaceMutationRecoveryResult,
} from "../../mutation-recovery/domain/contracts";
import {
  decideMarketplaceReport,
  evolveMarketplaceReport,
  initialMarketplaceReportState,
  reportDetailsFit,
  type MarketplaceReportCommand,
  type MarketplaceReportEvent,
  type MarketplaceReportState,
  type MarketplaceListingReportReason,
  type MarketplaceReviewReportReason,
  type MarketplaceReporterKind,
} from "../domain/domain";
import {
  marketplaceListingReportAutoUnlistPolicy,
  type MarketplaceListingReportAutoUnlistPolicyValue,
} from "../domain/listing-report-auto-unlist-policy";
import {
  listingReportAttemptResultSchema,
  reviewReportAttemptResultSchema,
  reportAttemptFactSchema,
} from "./attempt-result";
import { marketplaceReporterFingerprint } from "./reporter";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

type ListingReportInput = Readonly<{
  attemptId: string;
  listingId: string;
  reporterKind: MarketplaceReporterKind;
  reporterKey: string;
  reporterAccountId: string | null;
  reporterUserId: string | null;
  reason: MarketplaceListingReportReason;
  details?: string | null;
  sourceRoutePath: string;
}>;
type ReviewReportInput = Readonly<{
  attemptId: string;
  reviewId: string;
  reporterAccountId: string;
  reporterUserId: string | null;
  reason: MarketplaceReviewReportReason;
  details?: string | null;
  sourceRoutePath: string;
}>;
type ReportResult = { reportId: string; version: number };
type ListingReportResult = ReportResult & { reportCount: number; threshold: number; autoUnlisted: boolean };
export type MarketplaceReportServices = Readonly<{
  commandHandler: CommandHandler<MarketplaceReportCommand, MarketplaceReportState, MarketplaceReportEvent>;
  reportListing: (params: ListingReportInput, context: EventStoreContext) => Promise<ListingReportResult>;
  reportReview: (params: ReviewReportInput, context: EventStoreContext) => Promise<ReportResult>;
}>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function reportValidationError(target: "listing" | "review", message: string) {
  return target === "listing"
    ? new MarketplaceListingDomainError("command-rejected", message)
    : new ReputationDomainError(message);
}

export class DuplicateReportError extends Error {
  constructor() {
    super("This reporter has already reported this content.");
  }
}

function assertReportInput(target: "listing" | "review", condition: unknown, message: string): asserts condition {
  if (!condition) throw reportValidationError(target, message);
}

function createReportAttempt<T>(target: "listing" | "review", ...args: Parameters<typeof createMarketplaceAttempt<T>>) {
  try {
    return createMarketplaceAttempt(...args);
  } catch (error) {
    // The caller controls the target identity, not the actor binding or the stored recovery facts.
    if (
      error instanceof ZodError &&
      error.issues.every(({ path }) => path.length === 2 && path[0] === "target" && path[1] === "id")
    ) {
      throw reportValidationError(target, `That ${target} ID isn't valid. Open the ${target} and try again.`);
    }
    throw error;
  }
}

function stableReportStreamId(targetType: "listing" | "review", targetId: string, reporterKey: string) {
  return `marketplace.report-${targetType}-${targetId}-${reporterKey}`.replace(/[^A-Za-z0-9_.:-]/g, "-");
}

export function createMarketplaceReportRuntime(
  deps: Readonly<{
    eventStore: EventStore;
    db: PgQueryable;
    /** The Marketplace platform-policy runtime; absent decides with the compiled policy defaults. */
    policies?: Pick<PolicyRuntime, "resolvePolicy">;
  }>,
): MarketplaceReportServices {
  const reportCodec = createPassthroughDomainEventCodec<MarketplaceReportEvent>();
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: reportCodec,
    initialState: () => initialMarketplaceReportState,
    evolve: evolveMarketplaceReport,
    decide: decideMarketplaceReport,
  });
  const listingRuntime = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<MarketplaceListingEvent>(),
    initialState: () => initialMarketplaceListingState,
    evolve: evolveMarketplaceListing,
    decide: decideMarketplaceListing,
  });

  async function readReport(streamId: string, binding: MarketplaceMutationRecoveryResult, reporterKey: string) {
    const history = await readMarketplaceRecoveryHistory<StoredEvent | null>(
      deps.eventStore,
      streamId,
      null,
      (state, event) => {
        if (state || event.eventType !== "marketplace.report.submitted") throw new Error("Invalid report history.");
        const fact = reportAttemptFactSchema.parse(event.payload);
        const actor = fact.reporterKind === "account" ? fact.reporterAccountId : fact.reporterKey;
        if (
          actor !== fact.recovery.actorBinding.accountId ||
          actor !== binding.actorBinding.accountId ||
          event.forAccountId !== actor ||
          fact.reporterKey !== reporterKey ||
          fact.targetId !== fact.recovery.target.id ||
          fact.targetId !== binding.target.id ||
          fact.recovery.target.kind !== binding.target.kind ||
          fact.recovery.mutationKind !== `${fact.targetType}.report` ||
          fact.recovery.mutationKind !== binding.mutationKind ||
          fact.recovery.canonicalRequestHash !==
            hashMarketplaceRequest(marketplaceCanonicalRequest(fact.recovery.mutationKind, fact))
        )
          throw new Error("Invalid report binding.");
        return event;
      },
    );
    if (!history.complete)
      throw new MarketplaceAttemptError("history_incomplete", "Report history could not be confirmed.");
    if (history.state) {
      const fact = reportAttemptFactSchema.parse(history.state.payload);
      if (fact.recovery.attemptKeyFingerprint !== binding.attemptKeyFingerprint) throw new DuplicateReportError();
      if (canonicalMarketplaceRequest(fact.recovery) !== canonicalMarketplaceRequest(binding))
        throw new MarketplaceAttemptError(
          "attempt_conflict",
          "This reporter already used this report attempt with a different payload.",
        );
    }
    return history.state;
  }

  async function submitReport(
    command: MarketplaceReportCommand,
    binding: MarketplaceMutationRecoveryResult,
    context: EventStoreContext,
    legacyReporterKey: string,
  ) {
    const streamId = stableReportStreamId(command.targetType, command.targetId, command.reporterKey);
    const prior = await readReport(streamId, binding, command.reporterKey);
    if (prior) return prior;
    // @stream-read-contract bounded-contexts/marketplace/features/reports/api/runtime.test.ts
    const legacy = await deps.eventStore.readStream({
      streamId: stableReportStreamId(
        command.targetType,
        command.targetId,
        `${command.reporterKind}:${legacyReporterKey.trim()}`,
      ),
      limit: 1,
    });
    if (legacy.length > 0) throw new DuplicateReportError();
    // Check caller text against the stored fact shape without classifying failures from the whole decider.
    assertReportInput(
      command.targetType,
      reportDetailsFit(command.details),
      "Report details must be 1000 characters or fewer.",
    );
    assertReportInput(
      command.targetType,
      reportAttemptFactSchema.shape.sourceRoutePath.safeParse(command.sourceRoutePath.trim()).success,
      "Source route path is required.",
    );
    const events = decideMarketplaceReport(initialMarketplaceReportState, { ...command, recovery: binding });
    try {
      const result = await deps.eventStore.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        events: events.map(reportCodec.encode),
        context,
      });
      const stored = result[0];
      assert(stored, "Report append returned no event.");
      return stored;
    } catch (error) {
      if (!isStoreConflict(error)) throw error;
      const first = await readReport(streamId, binding, command.reporterKey);
      assert(first, "Concurrent report could not be confirmed.");
      return first;
    }
  }

  /**
   * The Listing Report Auto-Unlist Policy in force now. A rejected resolution
   * propagates: the Report is already stored, and the retried attempt
   * evaluates it under the terms in force at the retry.
   */
  async function resolveListingReportAutoUnlistPolicy(): Promise<MarketplaceListingReportAutoUnlistPolicyValue> {
    if (!deps.policies) {
      return marketplaceListingReportAutoUnlistPolicy.defaultValue;
    }
    const resolved = await deps.policies.resolvePolicy(marketplaceListingReportAutoUnlistPolicy);
    return resolved.value;
  }

  async function repairListingThreshold(
    listingId: string,
    reportId: string,
    countedAt: string,
    context: EventStoreContext,
  ) {
    // One resolution decides both the window and the threshold of this evaluation.
    const { distinctReporterThreshold, windowDays } = await resolveListingReportAutoUnlistPolicy();
    const events: StoredEvent[] = [];
    let afterGlobalPosition = ZERO_GLOBAL_POSITION;
    for (;;) {
      const page = await deps.eventStore.readAll({
        afterGlobalPosition,
        eventTypes: ["marketplace.report.submitted"],
        limit: EVENT_STORE_READ_PAGE_SIZE_MAX,
      });
      events.push(...page);
      if (page.length < EVENT_STORE_READ_PAGE_SIZE_MAX) break;
      afterGlobalPosition = page.at(-1)!.globalPosition;
    }
    const reporterKeys = new Set<string>();
    const windowStartsAt = Date.parse(countedAt) - windowDays * MILLISECONDS_PER_DAY;
    const eligibleReports: { reportId: string; submittedAt: string }[] = [];
    for (const event of events) {
      if (event.eventType !== "marketplace.report.submitted") continue;
      const payload = event.payload as Record<string, unknown>;
      if (
        payload.targetType !== "listing" ||
        payload.targetId !== listingId ||
        // Only a signed-in account counts. A visitor's report goes to the moderation queue, for a person to decide.
        payload.reporterKind !== "account" ||
        typeof payload.submittedAt !== "string" ||
        !Number.isFinite(Date.parse(payload.submittedAt)) ||
        Date.parse(payload.submittedAt) < windowStartsAt
      )
        continue;
      if (typeof payload.reporterKey !== "string" || typeof payload.reportId !== "string")
        throw new MarketplaceAttemptError("history_incomplete", "Report threshold history is invalid.");
      const key = payload.recovery
        ? payload.reporterKey
        : marketplaceReporterFingerprint("account", payload.reporterKey.replace(/^account:/, ""));
      reporterKeys.add(key);
      if (reporterKeys.size >= distinctReporterThreshold)
        eligibleReports.push({ reportId: payload.reportId, submittedAt: payload.submittedAt });
    }
    let autoUnlisted = false;
    if (eligibleReports.length > 0) {
      const streamId = `marketplace.listing-${listingId}`;
      for (let retry = 0; retry < 3; retry++) {
        const current = await listingRuntime.repository.load(streamId);
        const appliedSources = new Set(
          current.state.appliedListingEnforcements.map(({ sourceActionId }) => sourceActionId),
        );
        autoUnlisted = appliedSources.has(reportId);
        if (current.state.status !== "active") break;

        let state = initialMarketplaceListingState;
        let activatedAt: string | undefined;
        for (const [index, event] of current.events.entries()) {
          const next = evolveMarketplaceListing(state, event);
          if (state.status !== "active" && next.status === "active") {
            activatedAt = current.storedEvents[index]!.occurredAt;
          }
          state = next;
        }
        assert(activatedAt, "Active listing has no activation event.");
        const activatedAtMs = Date.parse(activatedAt);
        const unapplied = eligibleReports.filter((candidate) => !appliedSources.has(candidate.reportId));
        // A pre-activation report can only source removal when its own interrupted attempt is retried.
        const source =
          unapplied.find((candidate) => Date.parse(candidate.submittedAt) >= activatedAtMs) ??
          unapplied.find((candidate) => candidate.reportId === reportId);
        if (!source) break;
        try {
          const removal = await listingRuntime.commandHandler({
            streamId,
            expectedVersion: current.version,
            command: {
              type: "AutoUnlistListing",
              reportId: source.reportId,
              reportCount: reporterKeys.size,
              threshold: distinctReporterThreshold,
              autoUnlistedAt: Date.parse(source.submittedAt) < activatedAtMs ? activatedAt : source.submittedAt,
              listingEnforcementActionId: createId("lea"),
            },
            context,
          });
          autoUnlisted = removal.state.appliedListingEnforcements.some(
            ({ sourceActionId }) => sourceActionId === reportId,
          );
          if (removal.state.status !== "active") break;
        } catch (error) {
          if (error instanceof MarketplaceListingDomainError) {
            // The automatic command is generated by this runtime, not the reporter.
            throw new Error(error.message, { cause: error });
          }
          if (!isStoreConflict(error) || retry === 2) throw error;
        }
      }
    }
    return {
      reportCount: reporterKeys.size,
      threshold: distinctReporterThreshold,
      autoUnlisted,
    };
  }

  return {
    commandHandler,
    async reportListing(params, suppliedContext) {
      const reporterKey = marketplaceReporterFingerprint(params.reporterKind, params.reporterKey);
      const accountId = params.reporterKind === "account" ? params.reporterAccountId : reporterKey;
      assert(accountId, "Reporter is required.");
      if (params.reporterKind === "account") {
        assert(
          params.reporterKey === accountId && suppliedContext.audit.forAccountId === accountId,
          "Report actor account mismatch.",
        );
      } else
        assert(
          params.reporterAccountId === null && params.reporterUserId === null,
          "Visitor reports cannot carry account authority.",
        );
      const context: EventStoreContext = {
        ...suppliedContext,
        audit: { ...suppliedContext.audit, forAccountId: accountId as AccountId },
      };
      const attempt = createReportAttempt(
        "listing",
        deps.eventStore,
        {
          attemptId: params.attemptId,
          mutationKind: "listing.report",
          accountId,
          target: { kind: "listing", id: params.listingId },
          request: { targetId: params.listingId, reason: params.reason, details: params.details ?? null },
        },
        listingReportAttemptResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const listing = (await listingRuntime.repository.load(`marketplace.listing-${params.listingId}`)).state;
      assertReportInput("listing", listing.listingId !== null, "Listing not found.");
      assertReportInput(
        "listing",
        !params.reporterAccountId || listing.accountId !== params.reporterAccountId,
        "Sellers cannot report their own listing.",
      );
      const report = await submitReport(
        {
          type: "SubmitMarketplaceReport",
          reportId: createId("rpt"),
          targetType: "listing",
          targetId: params.listingId,
          targetOwnerAccountId: listing.accountId,
          reporterKind: params.reporterKind,
          reporterKey,
          reporterAccountId: params.reporterAccountId,
          reporterUserId: params.reporterUserId,
          reason: params.reason,
          details: params.details ?? null,
          sourceRoutePath: params.sourceRoutePath,
          submittedAt: new Date().toISOString(),
        },
        attempt.binding,
        context,
        params.reporterKey,
      );
      const threshold = await repairListingThreshold(
        params.listingId,
        (report.payload as { reportId: string }).reportId,
        (report.payload as { submittedAt: string }).submittedAt,
        context,
      );
      const result = {
        reportId: (report.payload as { reportId: string }).reportId,
        version: report.streamVersion,
        ...threshold,
      };
      return attempt.commit([], result, { id: result.reportId, version: result.version }, context);
    },
    async reportReview(params, context) {
      assert(context.audit.forAccountId === params.reporterAccountId, "Report actor account mismatch.");
      const reporterKey = marketplaceReporterFingerprint("account", params.reporterAccountId);
      const attempt = createReportAttempt(
        "review",
        deps.eventStore,
        {
          attemptId: params.attemptId,
          mutationKind: "review.report",
          accountId: params.reporterAccountId,
          target: { kind: "review", id: params.reviewId },
          request: { targetId: params.reviewId, reason: params.reason, details: params.details ?? null },
        },
        reviewReportAttemptResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const streamId = stableReportStreamId("review", params.reviewId, reporterKey);
      let report = await readReport(streamId, attempt.binding, reporterKey);
      if (!report) {
        const review = await getReviewModerationTarget(deps.db, params.reviewId);
        assertReportInput("review", review !== null, "Review not found.");
        assertReportInput("review", review.status === "active", "This review is no longer active.");
        assertReportInput("review", review.revealed_at !== null, "This review has not been revealed yet.");
        assertReportInput("review", !review.held, "This review is not publicly available.");
        assertReportInput(
          "review",
          review.author_account_id !== params.reporterAccountId,
          "Accounts cannot report a review they wrote.",
        );
        report = await submitReport(
          {
            type: "SubmitMarketplaceReport",
            reportId: createId("rpt"),
            targetType: "review",
            targetId: params.reviewId,
            targetOwnerAccountId: review.subject_account_id,
            reporterKind: "account",
            reporterKey,
            reporterAccountId: params.reporterAccountId,
            reporterUserId: params.reporterUserId,
            reason: params.reason,
            details: params.details ?? null,
            sourceRoutePath: params.sourceRoutePath,
            submittedAt: new Date().toISOString(),
          },
          attempt.binding,
          context,
          params.reporterAccountId,
        );
      }
      const result = { reportId: (report.payload as { reportId: string }).reportId, version: report.streamVersion };
      return attempt.commit([], result, { id: result.reportId, version: result.version }, context);
    },
  };
}
