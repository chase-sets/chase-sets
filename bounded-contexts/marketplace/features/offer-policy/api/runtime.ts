import { createHash } from "node:crypto";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { isStoreConflict } from "../../../support/request-support/store-conflict";
import {
  decideMarketplaceOffer,
  evolveMarketplaceOffer,
  initialMarketplaceOfferState,
  type MarketplaceOfferEvent,
} from "../../offers/domain/domain";
import { buyerOfferPolicyCodec } from "../domain/codec";
import {
  buyerOfferPolicyIdSchema,
  buyerOfferPolicyRequestSchema,
  type BuyerOfferPolicyRequest,
} from "../domain/contracts";
import {
  assertPolicy,
  assertBuyerOfferPolicySelection,
  BuyerOfferPolicyError,
  decideBuyerOfferPolicy,
  evolveBuyerOfferPolicy,
  initialBuyerOfferPolicyState,
  validateBuyerOfferPolicyTerms,
  type BuyerOfferPolicyAudit,
  type BuyerOfferPolicyCommand,
  type BuyerOfferPolicyState,
} from "../domain/domain";
import { buildBuyerOfferPolicyProjectionHandlers } from "../read-model/projection";
import type { ManagedOfferPricing } from "../../offers/api/managed-authority";
import { buyerOfferPolicyOutcomeSchema } from "../domain/contracts";
import { createMarketplaceAttempt } from "../../mutation-recovery/api/attempt";
import { offerPolicyAttemptResultSchema } from "./attempt-result";
import { isUnreadableHistory, marketplaceRecoveryLoader } from "../../mutation-recovery/api/repository";
import { marketplaceOfferRecoveryCodec } from "../../offers/domain/recovery-codec";

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function stableEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableEvidence);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "evaluatedAt")
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, stableEvidence(item)]),
  );
}
const streamId = (policyId: string) => `marketplace.offer-policy-${policyId}`;

export function serializeBuyerOfferPolicy(
  state: BuyerOfferPolicyState,
  version: number,
  offerVersions: Readonly<Record<string, number>>,
) {
  return {
    policyId: state.policyId,
    status: state.status,
    version,
    revision: state.revision,
    currency: state.currency ?? state.preview?.terms.currency ?? null,
    authority: state.authority,
    preview: state.preview,
    offerVersions,
  };
}

export function createBuyerOfferPolicyRuntime(
  deps: Readonly<{
    eventStore: EventStore;
    db: PgQueryable;
    managedOfferPricing?: ManagedOfferPricing;
    /** Installed only alongside atomic application/acceptance enforcement, never an account-controlled flag. */
    enforcement?: Readonly<{ assertInstalled(): void }>;
  }>,
) {
  const { repository: rawPolicyRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: buyerOfferPolicyCodec,
    initialState: () => initialBuyerOfferPolicyState,
    evolve: evolveBuyerOfferPolicy,
    decide: decideBuyerOfferPolicy,
  });
  const offerCodec = createPassthroughDomainEventCodec<MarketplaceOfferEvent>();
  const { repository: rawOfferRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: offerCodec,
    initialState: () => initialMarketplaceOfferState,
    evolve: evolveMarketplaceOffer,
    decide: decideMarketplaceOffer,
  });
  const repository = {
    ...rawPolicyRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialBuyerOfferPolicyState,
      buyerOfferPolicyCodec,
      evolveBuyerOfferPolicy,
    ),
  };
  const offers = {
    ...rawOfferRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialMarketplaceOfferState,
      marketplaceOfferRecoveryCodec,
      evolveMarketplaceOffer,
    ),
  };

  async function owned(policyId: string, buyerAccountId: string) {
    buyerOfferPolicyIdSchema.parse(policyId);
    const loaded = await repository.load(streamId(policyId));
    if (loaded.state.buyerAccountId !== buyerAccountId)
      throw new BuyerOfferPolicyError("not_found", "Buyer Offer Policy not found.");
    return loaded;
  }

  /** The Offers that can be read. One that can't has no version here, and a preview or consent that names it is refused. */
  async function loadReadableOffers(ids: readonly string[]) {
    const loaded = await Promise.all(
      ids.map((id) =>
        offers.load(`marketplace.offer-${id}`).catch((error: unknown) => {
          if (!isUnreadableHistory(error)) throw error;
          console.warn("[marketplace] an Offer named by a buyer's Offer Policies cannot be read", { offerId: id });
          return null;
        }),
      ),
    );
    return loaded.filter((offer) => offer !== null);
  }

  /** The buyer's policy, or null when it can't be read: one such policy must not hide the others. */
  async function readableSnapshot(policyId: string, buyerAccountId: string) {
    try {
      const current = await owned(policyId, buyerAccountId);
      return await snapshot(current.state, current.version);
    } catch (error) {
      const missing = error instanceof BuyerOfferPolicyError && error.code === "not_found";
      if (!missing && !isUnreadableHistory(error)) throw error;
      console.warn("[marketplace] a Buyer Offer Policy was left out of its buyer's list", {
        policyId,
        reason: missing ? "not_found" : "unreadable",
      });
      return null;
    }
  }

  async function snapshot(state: BuyerOfferPolicyState, version: number) {
    const ids = [
      ...new Set(
        [...(state.authority?.offers ?? []), ...(state.preview?.terms.offers ?? [])].map((offer) => offer.offerId),
      ),
    ];
    const selected = await loadReadableOffers(ids);
    return serializeBuyerOfferPolicy(
      state,
      version,
      Object.fromEntries(
        selected
          .filter((offer) => offer.state.buyerAccountId === state.buyerAccountId)
          .map((offer) => [offer.state.offerId!, offer.version]),
      ),
    );
  }

  async function execute(policyId: string, input: BuyerOfferPolicyRequest, context: EventStoreContext) {
    buyerOfferPolicyIdSchema.parse(policyId);
    const request = buyerOfferPolicyRequestSchema.parse(input);
    const buyerAccountId = context.audit.forAccountId;
    const { attemptId, ...canonicalRequest } = request;
    const attempt = createMarketplaceAttempt(
      deps.eventStore,
      {
        attemptId,
        mutationKind: "offer-policy.command",
        accountId: buyerAccountId,
        target: { kind: "offer-policy", id: policyId },
        request: canonicalRequest,
      },
      offerPolicyAttemptResultSchema,
    );
    const first = await attempt.read();
    if (first) return first;
    const current =
      request.type === "CreateBuyerOfferPolicy"
        ? await repository.load(streamId(policyId))
        : await owned(policyId, buyerAccountId);
    if (current.state.policyId && current.state.buyerAccountId !== buyerAccountId)
      throw new BuyerOfferPolicyError("not_found", "Buyer Offer Policy not found.");
    const requestHash = hash({
      policyId,
      actorUserId: context.audit.performedByUserId,
      buyerAccountId,
      request: canonicalRequest,
    });
    const prior = current.events.find((event) => event.data.operationId === request.operationId);
    if (prior) {
      if (prior.data.requestHash !== requestHash)
        throw new BuyerOfferPolicyError(
          "operation_conflict",
          "Operation identity was already used for different authority.",
        );
      const result = await snapshot(current.state, current.version);
      return attempt.commit(
        [{ streamId: streamId(policyId), expectedVersion: current.version, events: [], context }],
        result,
        { id: policyId, version: result.version },
        context,
      );
    }
    if (request.expectedVersion !== current.version)
      throw new BuyerOfferPolicyError("stale_preview", "Policy version changed. Refresh before continuing.");
    const audit: BuyerOfferPolicyAudit = {
      schemaVersion: 1,
      policyId,
      buyerAccountId,
      actorUserId: context.audit.performedByUserId,
      operationId: request.operationId,
      requestHash,
      recordedAt: new Date().toISOString(),
    };
    let command: BuyerOfferPolicyCommand;
    const guards: AppendToStreamInput[] = [];
    if (request.type === "PreviewBuyerOfferPolicy" || request.type === "AuthorizeBuyerOfferPolicy") {
      const previewTerms = request.type === "PreviewBuyerOfferPolicy" ? request.terms : current.state.preview?.terms;
      if (!previewTerms) throw new BuyerOfferPolicyError("stale_preview", "A fresh preview is required.");
      const terms = validateBuyerOfferPolicyTerms(current.state, previewTerms);
      const loadedOffers = await Promise.all(
        terms.offers.map((selection) => offers.load(`marketplace.offer-${selection.offerId}`)),
      );
      if (
        loadedOffers.some(
          (offer, index) =>
            offer.state.buyerAccountId === buyerAccountId && offer.version !== terms.offers[index]!.offerVersion,
        )
      )
        throw new BuyerOfferPolicyError("stale_preview", "Offer selection is stale. Request a fresh preview.");
      assertBuyerOfferPolicySelection(policyId, buyerAccountId, terms, loadedOffers);
      if (!deps.managedOfferPricing)
        throw new BuyerOfferPolicyError("enforcement_unavailable", "Market Price evaluation is unavailable.");
      const evaluatedAt = new Date().toISOString();
      const targets = await deps.managedOfferPricing.evaluateTargets(
        terms.offers.map((selection) => ({
          selection,
          currency: terms.currency,
          adjustmentBps: terms.adjustmentBps,
          policyRevision: current.state.revision + 1,
          evaluatedAt,
        })),
      );
      assertPolicy(targets.length === terms.offers.length, "Complete Market Price evaluation is required.");
      const outcomes = targets.map((result, index) =>
        buyerOfferPolicyOutcomeSchema.parse({
          offerId: terms.offers[index]!.offerId,
          currentUnitItemAmount: loadedOffers[index]!.state.priceAmount,
          result:
            result.status === "target"
              ? { status: result.status, unitItemAmount: result.unitItemAmount, evidence: result.evidence }
              : { status: result.status, reason: result.reason, evidence: result.evidence },
        }),
      );
      // Re-evaluate at the current instant, but bind stable evidence and outcomes,
      // not the clock tick at which Pricing evaluated them.
      const evidenceHash = (value: unknown) => hash(stableEvidence(value));
      if (
        request.type === "AuthorizeBuyerOfferPolicy" &&
        evidenceHash(outcomes) !== evidenceHash(current.state.preview?.outcomes ?? null)
      )
        throw new BuyerOfferPolicyError("stale_preview", "Market Price evidence changed. Request a fresh preview.");
      for (const [index, loaded] of loadedOffers.entries()) {
        guards.push({
          streamId: `marketplace.offer-${terms.offers[index]!.offerId}`,
          expectedVersion: loaded.version,
          context,
          events:
            request.type === "AuthorizeBuyerOfferPolicy"
              ? decideMarketplaceOffer(loaded.state, { type: "BindOfferToBuyerPolicy", buyerAccountId, policyId }).map(
                  offerCodec.encode,
                )
              : [],
        });
      }
      if (request.type === "PreviewBuyerOfferPolicy") {
        command = {
          type: request.type,
          audit,
          preview: {
            previewId: hash({ policyId, policyVersion: current.version + 1, terms, outcomes }),
            policyVersion: current.version + 1,
            terms,
            outcomes,
          },
        };
      } else {
        if (!deps.enforcement)
          throw new BuyerOfferPolicyError(
            "enforcement_unavailable",
            "Managed Offer acceptance and application enforcement is not installed.",
          );
        deps.enforcement.assertInstalled();
        command = {
          type: request.type,
          audit,
          previewId: request.previewId,
          policyVersion: current.version,
          consent: request.consent,
        };
      }
    } else command = { type: request.type, audit };
    const events = decideBuyerOfferPolicy(current.state, command);
    const next = await snapshot(events.reduce(evolveBuyerOfferPolicy, current.state), current.version + events.length);
    const result = {
      ...next,
      offerVersions: {
        ...next.offerVersions,
        ...Object.fromEntries(
          guards
            .filter((guard) => guard.events.length > 0)
            .map((guard) => [
              guard.streamId.replace("marketplace.offer-", ""),
              Number(guard.expectedVersion) + guard.events.length,
            ]),
        ),
      },
    };
    assertPolicy(deps.eventStore.appendToStreams, "Buyer Offer Policy commands require atomic append support.");
    try {
      return await attempt.commit(
        [
          {
            streamId: streamId(policyId),
            expectedVersion: current.version,
            events: events.map(buyerOfferPolicyCodec.encode),
            context,
          },
          ...guards,
        ],
        result,
        { id: policyId, version: result.version },
        context,
      );
    } catch (error) {
      if (isStoreConflict(error)) {
        throw new BuyerOfferPolicyError("stale_preview", "Policy or selected Offers changed. Request a fresh preview.");
      }
      // An event says every selected Offer with its evidence, so how many fit depends on that evidence.
      if (typeof error === "object" && error !== null && "code" in error && error.code === "payload_too_large")
        throw new BuyerOfferPolicyError("too_many_offers", "The selected Offers do not fit one policy.");
      throw error;
    }
  }
  return {
    execute,
    async get(policyId: string, buyerAccountId: string) {
      const current = await owned(policyId, buyerAccountId);
      return snapshot(current.state, current.version);
    },
    async list(buyerAccountId: string, afterPolicyId = "", limit = 100, offerIds: readonly string[] = []) {
      assertPolicy(
        Number.isInteger(limit) && limit >= 1 && limit <= 100,
        "Policy page size must be between 1 and 100.",
      );
      if (afterPolicyId) buyerOfferPolicyIdSchema.parse(afterPolicyId);
      assertPolicy(offerIds.length <= 100, "Offer selection is bounded to 100.");
      for (const id of offerIds) buyerOfferPolicyIdSchema.parse(id);
      const result = await deps.db.query<{ state: BuyerOfferPolicyState; last_stream_version: number }>(
        `SELECT state, last_stream_version FROM marketplace_buyer_offer_policy_pages
         WHERE buyer_account_id = $1 AND policy_id > $2
           AND (cardinality($4::text[]) = 0 OR policy_id IN (
             SELECT policy_id FROM marketplace_buyer_offer_policy_memberships WHERE offer_id = ANY($4::text[])
           ) OR EXISTS (SELECT 1 FROM jsonb_array_elements(state->'preview'->'terms'->'offers') selected
                        WHERE selected->>'offerId' = ANY($4::text[])))
         ORDER BY policy_id LIMIT $3`,
        [buyerAccountId, afterPolicyId, limit, offerIds],
      );
      const selected = await loadReadableOffers(offerIds);
      const ownedOffers = selected.filter((offer) => offer.state.buyerAccountId === buyerAccountId);
      const policyIds = [
        ...new Set([
          ...result.rows.map((row) => row.state.policyId!),
          ...ownedOffers.flatMap((offer) => (offer.state.buyerOfferPolicyId ? [offer.state.buyerOfferPolicyId] : [])),
        ]),
      ]
        .filter((id) => id > afterPolicyId)
        .sort()
        .slice(0, limit);
      const snapshots = await Promise.all(policyIds.map((id) => readableSnapshot(id, buyerAccountId)));
      return {
        items: snapshots.filter((item) => item !== null),
        offerVersions: Object.fromEntries(ownedOffers.map((offer) => [offer.state.offerId!, offer.version])),
        nextCursor: policyIds.length === limit ? policyIds.at(-1)! : null,
      };
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "marketplace-offer-policy-projection",
        handlers: buildBuyerOfferPolicyProjectionHandlers(deps.db),
      }),
    ],
  };
}
export type BuyerOfferPolicyServices = ReturnType<typeof createBuyerOfferPolicyRuntime>;
export type BuyerOfferPolicyListSnapshot = Awaited<ReturnType<BuyerOfferPolicyServices["list"]>>;
