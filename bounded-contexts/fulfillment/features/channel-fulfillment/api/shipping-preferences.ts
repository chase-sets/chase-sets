import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostagePolicy } from "@chase-sets/product-measures";
import { isStoreConflict } from "@chase-sets/platform-runtime/commit-outcome";
import {
  overLimit,
  parseShippingPreferences,
  samePreferences,
  shippingLimits,
  standardShippingPreferences,
  storedShippingPreferences,
  type ChannelShippingLimits,
  type ChannelShippingPreferences,
} from "../domain/shipping-preferences";

const prefix = "fulfillment.channel-shipping-preferences";
const setType = `${prefix}.set`;

export type ChannelShippingPreferencesView = Readonly<{
  /** Whether the seller saved their own. Until they do, `preferences` are the standard ones. */
  saved: boolean;
  /** Names what was read. A save sends it back, so it never replaces a change it did not see. */
  version: number;
  preferences: ChannelShippingPreferences;
  standard: ChannelShippingPreferences;
  limits: ChannelShippingLimits;
}>;

export type SaveShippingPreferencesResult =
  | ChannelShippingPreferencesView
  | Readonly<{
      error: "validation_failed" | "over_limit" | "preferences_changed" | "sources_unavailable";
      field?: string;
    }>;

/** One seller account's choice of how its channel orders are packed and sent. */
export function createChannelShippingPreferences({
  store,
  policy,
}: Readonly<{
  store: Pick<EventStore, "readStream" | "appendToStream">;
  /** The active postage policy. Without it the limits are unknown, so nothing is shown or saved. */
  policy: (() => Promise<PostagePolicy>) | undefined;
}>) {
  /** What the account saved, or null when it never did. Only its own events count. */
  async function saved(accountId: string) {
    const last = (await readCompleteStream(store, { streamId: `${prefix}-${accountId}` })).at(-1);
    if (!last) return null;
    const preferences = storedShippingPreferences((last.payload as { preferences?: unknown }).preferences);
    if (last.eventType !== setType || last.forAccountId !== accountId || !preferences)
      throw new Error("Channel shipping preferences cannot be read.");
    return { preferences, version: last.streamVersion };
  }

  async function active() {
    return policy ? policy().catch(() => null) : null;
  }

  function view(rules: PostagePolicy, current: Awaited<ReturnType<typeof saved>>): ChannelShippingPreferencesView {
    const standard = standardShippingPreferences(rules);
    return {
      saved: current !== null,
      version: current?.version ?? 0,
      preferences: current?.preferences ?? standard,
      standard,
      limits: shippingLimits(rules),
    };
  }

  return {
    saved,

    /** Null when the postage policy cannot be read right now. */
    async read(accountId: string): Promise<ChannelShippingPreferencesView | null> {
      const [rules, current] = await Promise.all([active(), saved(accountId)]);
      return rules && view(rules, current);
    },

    /**
     * Saves the whole set over the one read as `version`. Sending what is already saved again
     * changes nothing, so a repeated request succeeds. Orders already reviewed keep the preferences
     * they were bought with.
     */
    async save(
      context: EventStoreContext,
      input: Readonly<{ version: number; preferences: unknown }>,
    ): Promise<SaveShippingPreferencesResult> {
      const accountId = context.audit.forAccountId;
      const preferences = parseShippingPreferences(input.preferences);
      if (!preferences || !Number.isSafeInteger(input.version) || input.version < 0)
        return { error: "validation_failed" };
      const [rules, current] = await Promise.all([active(), saved(accountId)]);
      if (!rules) return { error: "sources_unavailable" };
      if (current && samePreferences(current.preferences, preferences)) return view(rules, current);
      const field = overLimit(preferences, shippingLimits(rules));
      if (field) return { error: "over_limit", field };
      if ((current?.version ?? 0) !== input.version) return { error: "preferences_changed" };
      try {
        const [stored] = await store.appendToStream({
          streamId: `${prefix}-${accountId}`,
          expectedVersion: current?.version ?? "no_stream",
          wakeSourceContextName: "fulfillment",
          context,
          events: [{ eventType: setType, payload: { preferences } }],
        });
        return view(rules, { preferences, version: stored!.streamVersion });
      } catch (error) {
        if (!isStoreConflict(error)) throw error;
        // Another request saved first. If it saved the same choice, this one is done too.
        const after = await saved(accountId);
        return after && samePreferences(after.preferences, preferences)
          ? view(rules, after)
          : { error: "preferences_changed" };
      }
    },
  };
}

export type ChannelShippingPreferencesService = ReturnType<typeof createChannelShippingPreferences>;
