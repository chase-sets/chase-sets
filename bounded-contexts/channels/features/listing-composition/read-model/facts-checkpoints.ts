import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../context.json" with { type: "json" };

/** The projection that writes what a listing is composed from, for each context the facts come from. */
const FACTS_PROJECTIONS = {
  marketplace: "channel-marketplace-publication-facts",
  catalog: "channel-catalog-publication-facts",
  inventory: "channel-inventory-publication-facts",
  channels: "channel-owned-publication-state",
} as const;
const REACTION = "channel-listing-desired-state-reaction";

export type FactsSource = keyof typeof FACTS_PROJECTIONS;

export const LISTING_STREAM_PREFIX = "marketplace.listing-";

/** Where the group that writes the source's facts stands, and which events it writes down. */
export function factsProjection(sourceContextName: FactsSource) {
  const projectionName = FACTS_PROJECTIONS[sourceContextName];
  const subscription = contextManifest.eventSubscriptions.find(
    (entry) => entry.sourceContextName === sourceContextName && entry.projectionName === projectionName,
  );
  if (!subscription?.eventTypes) throw new Error(`Channels declares no ${projectionName} subscription.`);
  const { subscriptionVersion, eventTypes } = subscription;
  return {
    projectionName,
    checkpointKey: createCheckpointKey({ projectionName, sourceContextName, subscriptionVersion }),
    eventTypes,
  };
}

/** Where the desired-state reaction itself stands with a source's events. */
export function reactionCheckpointKey(sourceContextName: FactsSource): string {
  const reaction = contextManifest.eventReactions.find(
    (entry) => entry.sourceContextName === sourceContextName && entry.reactionName === REACTION,
  );
  if (!reaction) throw new Error(`Channels declares no ${REACTION} for ${sourceContextName}.`);
  return createCheckpointKey({
    projectionName: REACTION,
    sourceContextName,
    subscriptionVersion: reaction.subscriptionVersion,
  });
}

/**
 * Which of these listings the reaction has not composed for the first time: their creation is written down, but the
 * reaction has yet to handle it, or stopped on it. It may be waiting for the card's category and references, so
 * nothing else composes the listing before. Handling the creation does, from all that is written down by then.
 */
export async function readListingsAwaitingCreation(
  db: PgQueryable,
  listingIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (listingIds.length === 0) return new Set();
  const result = await db.query<{ stream_id: string }>(
    `SELECT created.stream_id FROM event_subscription_applications AS created
     WHERE created.projection_key=$1 AND created.stream_id=ANY($3::text[])
       AND created.event_type='marketplace.listing.created' AND created.status='applied'
       AND (created.global_position>COALESCE(
           (SELECT last_global_position FROM event_subscription_checkpoints WHERE checkpoint_key=$2),0)
         OR EXISTS (SELECT 1 FROM event_projection_blocked_streams AS blocked
           WHERE blocked.projection_key=$2 AND blocked.stream_id=created.stream_id
             AND blocked.state IN ('blocked','retrying')
             AND blocked.first_blocked_global_position<=created.global_position))`,
    [
      factsProjection("marketplace").checkpointKey,
      reactionCheckpointKey("marketplace"),
      listingIds.map((listingId) => `${LISTING_STREAM_PREFIX}${listingId}`),
    ],
  );
  return new Set(result.rows.map((row) => row.stream_id.slice(LISTING_STREAM_PREFIX.length)));
}
