import { createCheckpointKey, requireProjectionAppliedEvent } from "@chase-sets/bounded-context-runtime";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../context.json" with { type: "json" };

/** The projection that writes what a listing is composed from, for each context the facts come from. */
const FACTS_PROJECTIONS = {
  marketplace: "channel-marketplace-publication-facts",
  catalog: "channel-catalog-publication-facts",
  inventory: "channel-inventory-publication-facts",
  channels: "channel-owned-publication-state",
} as const;

/** What the reaction appends itself. It reads these from their own streams or from the event, not from the facts. */
const REACTION_OUTPUT = ["channels.channel-listing.", "channels.channel-listing-reconciliation."];

/**
 * The desired-state reaction composes listings from tables that four other groups write, each at its own
 * pace. Wrapped in this, it handles a change only after the group that writes that change down has applied it.
 *
 * That is enough for every listing to end up composed from all its facts. A composition reads the tables
 * as they are then, so of two changes the one written down last is handled after both, and that handling sees
 * both. The same holds for a reconciliation run: the change that asks for it is written down before the
 * run is enqueued, a change that arrives while it drains restarts it or asks for the next one, and a listing is
 * never composed from less than what the run was asked for. So the run itself needs no wait of its own, which
 * would hold every seller's events for as long as the facts take, once for each page.
 *
 * The groups that write the facts wait for nothing here, so the two cannot wait for each other.
 */
export function afterPublicationFacts(
  sourceContextName: keyof typeof FACTS_PROJECTIONS,
  handlers: ProjectorHandlerMap,
  db: PgQueryable,
): ProjectorHandlerMap {
  const projectionName = FACTS_PROJECTIONS[sourceContextName];
  const subscription = contextManifest.eventSubscriptions.find(
    (entry) => entry.sourceContextName === sourceContextName && entry.projectionName === projectionName,
  );
  if (!subscription?.eventTypes) throw new Error(`Channels declares no ${projectionName} subscription.`);
  const written = new Set<string>(subscription.eventTypes);
  const projection = {
    projectionName,
    checkpointKey: createCheckpointKey({
      projectionName,
      sourceContextName,
      subscriptionVersion: subscription.subscriptionVersion,
    }),
  };
  return Object.fromEntries(
    Object.entries(handlers).map(([eventType, handler]) => {
      if (!written.has(eventType) || REACTION_OUTPUT.some((prefix) => eventType.startsWith(prefix)))
        return [eventType, handler];
      return [
        eventType,
        async (...args: Parameters<ProjectorHandlerMap[string]>) => {
          const [event, context] = args;
          await requireProjectionAppliedEvent(resolveProjectionDb(context, db), projection, event);
          await handler(event, context);
        },
      ];
    }),
  );
}
