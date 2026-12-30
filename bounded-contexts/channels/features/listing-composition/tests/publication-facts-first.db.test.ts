import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createSubscriptionRunner,
  projectionDependencyWaitEventId,
  type ContextSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as channelsModule } from "../../../index";
import { createChannelListingCompositionRuntime } from "../api/runtime";
import { createChannelCompositionProfileRegistry } from "../domain/canonical";
import { syntheticProfile } from "./test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Channels DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["marketplace", "catalog", "inventory", "channels"] as const;
type ContextName = (typeof contextNames)[number];
const FACTS = [
  "channel-marketplace-publication-facts",
  "channel-catalog-publication-facts",
  "channel-inventory-publication-facts",
  "channel-owned-publication-state",
];
const REACTION = "channel-listing-desired-state-reaction";
const nearMint = [{ dimensionId: "condition", optionId: "near-mint" }];
const context: EventStoreContext = {
  tenantId: "tnt_facts_first" as never,
  audit: { performedByUserId: "usr_facts_first" as never, forAccountId: "account" as never },
};

describeDb("the desired-state reaction and the groups that write its facts", () => {
  let pools: Readonly<Record<ContextName, PgTransactionalPool>>;
  let facts: readonly ContextSubscriptionRunner[];
  let reaction: readonly ContextSubscriptionRunner[];
  let versions: Map<string, number>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "channel_facts_first");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    for (const name of ["marketplace", "catalog", "inventory"] as const)
      await pools[name].query(composeModuleSchemaSql({ schemaSql: "" }));
    await bootstrapContextDatabase(channelsModule, pools.channels);
    versions = new Map();
    const runners = createRunners();
    facts = runners.filter((runner) => FACTS.includes(runner.projectionName));
    reaction = runners.filter((runner) => runner.projectionName === REACTION);
    expect([facts.length, reaction.length]).toEqual([4, 4]);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("sends a listing whose settings the reaction hears of first", async () => {
    await connect();
    await list("one");
    await settle();
    expect(await wanted("one")).toBeNull();

    await saveSettings();
    await reactBeforeTheFacts();

    expect(await wanted("one")).toMatchObject({ quantity: 10, price: { amountMinor: 2_000 } });
  });

  it("sends the new price when the reaction hears of it first", async () => {
    await onSale("one");
    await append("marketplace", "marketplace.listing-one", "marketplace.listing.price-updated", {
      priceAmount: "25.00",
      priceCurrencyCode: "USD",
    });
    await reactBeforeTheFacts();

    expect(await wanted("one")).toMatchObject({ price: { amountMinor: 2_500 } });
  });

  it("sends the lower quantity when the reaction hears of a sale or a hold first", async () => {
    await onSale("one");
    await append("inventory", "inventory.item-item-one", "inventory.item.adjusted", {
      itemId: "item-one",
      quantityDelta: -3,
    });
    await reactBeforeTheFacts();
    expect(await wanted("one")).toMatchObject({ quantity: 7 });

    await append("inventory", "inventory.hold-hold-one", "inventory.hold.placed", {
      holdId: "hold-one",
      itemId: "item-one",
      quantity: 2,
    });
    await append("inventory", "inventory.hold-hold-two", "inventory.hold.placed", {
      holdId: "hold-two",
      itemId: "item-one",
      quantity: 1,
    });
    await reactBeforeTheFacts();
    expect(await wanted("one")).toMatchObject({ quantity: 4 });

    // An ended hold names no item, so the reaction can only find it through the facts.
    await append("inventory", "inventory.hold-hold-two", "inventory.hold.released", { holdId: "hold-two" });
    await reactBeforeTheFacts();
    expect(await wanted("one")).toMatchObject({ quantity: 5 });
  });

  it("sends a listing whose publication the reaction hears of first", async () => {
    await connect();
    await saveSettings();
    await list("one", { published: false });
    await settle();
    expect(await wanted("one")).toBeNull();

    await append("marketplace", "marketplace.listing-one", "marketplace.listing.published", {});
    await reactBeforeTheFacts();

    expect(await wanted("one")).toMatchObject({ quantity: 10, price: { amountMinor: 2_000 } });
  });

  it("finishes a run of several pages while the facts groups stand still", async () => {
    await connect();
    for (let index = 0; index < 101; index += 1) await list(`many-${String(index).padStart(3, "0")}`);
    await settle();
    await saveSettings();
    await drain(facts);

    await drain(reaction);

    const settled = await pools.channels.query(
      `SELECT payload->'outcome' AS outcome FROM event_store_events
       WHERE event_type='channels.channel-listing-reconciliation.run-settled' ORDER BY global_position DESC LIMIT 1`,
    );
    expect(settled.rows).toEqual([{ outcome: { kind: "complete", processedCount: 101 } }]);
    expect(await wanted("many-100")).toMatchObject({ quantity: 10 });
  });

  it("stops only the stream the facts stopped on, and goes on with it after both are retried", async () => {
    await onSale("one");
    await list("two");
    await settle();
    await pools.channels.query(
      "ALTER TABLE channels_listing_publication_facts ADD CONSTRAINT refuse_price CHECK (price_amount::text NOT LIKE '25%')",
    );
    for (const [listing, priceAmount] of [
      ["one", "25.00"],
      ["two", "30.00"],
    ] as const)
      await append("marketplace", `marketplace.listing-${listing}`, "marketplace.listing.price-updated", {
        priceAmount,
        priceCurrencyCode: "USD",
      });
    await settle();
    expect(await wanted("one")).toMatchObject({ price: { amountMinor: 2_000 } });
    expect(await wanted("two")).toMatchObject({ price: { amountMinor: 3_000 } });
    expect(await stoppedStreams()).toEqual([
      { projection_key: `${REACTION}:marketplace:v1`, stream_id: "marketplace.listing-one" },
      { projection_key: "channel-marketplace-publication-facts:marketplace:v1", stream_id: "marketplace.listing-one" },
    ]);

    await pools.channels.query("ALTER TABLE channels_listing_publication_facts DROP CONSTRAINT refuse_price");
    for (const runner of [...facts, ...reaction].filter((entry) => entry.sourceContextName === "marketplace"))
      await runner.retryBlockedStream("marketplace.listing-one");
    await drain(reaction);
    expect(await wanted("one")).toMatchObject({ price: { amountMinor: 2_500 } });
    expect(await stoppedStreams()).toEqual([]);
  });

  it("waits while the facts are rebuilt, and appends nothing when it is replayed itself", async () => {
    await onSale("one");
    for (const runner of facts) await runner.reset();
    await append("marketplace", "marketplace.listing-one", "marketplace.listing.price-updated", {
      priceAmount: "25.00",
      priceCurrencyCode: "USD",
    });
    await reactBeforeTheFacts();
    expect(await wanted("one")).toMatchObject({ price: { amountMinor: 2_500 } });

    const before = await wantedCount();
    for (const runner of reaction) await runner.reset();
    await drain(reaction);
    expect(await wantedCount()).toBe(before);
  });

  function createRunners(): readonly ContextSubscriptionRunner[] {
    const eventStore = createPostgresEventStore({ pool: pools.channels });
    const services = {
      ...channelsModule.createServices(pools.channels, {
        channelSaleRecorder: async (): Promise<never> => {
          throw new Error("not reached");
        },
      }),
      listingComposition: createChannelListingCompositionRuntime({
        eventStore,
        transactionalEventStore: eventStore,
        db: pools.channels,
        profiles: createChannelCompositionProfileRegistry([syntheticProfile]),
      }),
    };
    return (channelsModule.buildSubscriptions?.(services) ?? [])
      .filter((entry) => [...FACTS, REACTION].includes(entry.projectionName))
      .map((entry) =>
        createSubscriptionRunner("channels", pools.channels, pools[entry.sourceContextName as ContextName], entry),
      );
  }

  /** What the two hosts did: the reaction does all it can with the event before the facts are written. */
  async function reactBeforeTheFacts() {
    for (let processed = 1; processed > 0; ) {
      processed = 0;
      for (const runner of reaction)
        try {
          processed += (await runner.runOnce()).processed;
        } catch (error) {
          if (projectionDependencyWaitEventId(error) === null) throw error;
        }
    }
    await settle();
  }
  async function settle() {
    await drain(facts);
    await drain(reaction);
  }
  async function drain(runners: readonly ContextSubscriptionRunner[]) {
    for (let processed = 1; processed > 0; ) {
      processed = 0;
      for (const runner of runners) processed += (await runner.runOnce()).processed;
    }
  }

  async function append(source: ContextName, streamId: string, eventType: string, payload: JsonObject) {
    const version = versions.get(streamId) ?? 0;
    await createPostgresEventStore({ pool: pools[source] }).appendToStream({
      streamId,
      expectedVersion: version === 0 ? "no_stream" : version,
      context,
      events: [{ eventType, payload }],
    });
    versions.set(streamId, version + 1);
  }
  async function onSale(listing: string) {
    await connect();
    await saveSettings();
    await list(listing);
    await settle();
    expect(await wanted(listing)).toMatchObject({ quantity: 10, price: { amountMinor: 2_000 } });
  }
  async function connect() {
    const connection = "channels.connection-connection";
    await append("channels", connection, "channels.connection.connected", {
      connectionId: "connection",
      accountId: "account",
      providerKey: "synthetic-provider",
      environment: "sandbox",
    });
    await append("channels", connection, "channels.connection.activated", { connectionId: "connection" });
    const mappings = [
      ["category", "catalog-category:cards", "trading-cards"],
      ["condition", "selected-option:condition:near-mint", "near-mint"],
    ] as const;
    await append(
      "channels",
      "channels.channel-publication-configuration-connection",
      "channels.channel-publication-configuration.mapping-candidate-recorded",
      {
        connectionId: "connection",
        provenance: "compose-discovered",
        candidates: mappings.map(([dimension, sourceKey, targetKey]) => ({
          dimension,
          sourceKey,
          proposedTargetKey: targetKey,
          confidenceTier: "high",
          evidence: { listingId: "one", derivedFrom: "facts-first" },
        })),
      },
    );
    for (const [dimension, sourceKey, targetKey] of mappings)
      await append(
        "channels",
        "channels.channel-publication-configuration-connection",
        "channels.channel-publication-configuration.mapping-review-decided",
        {
          connectionId: "connection",
          dimension,
          sourceKey,
          targetKey,
          confidenceTier: "manual",
          reviewStatus: "accepted",
          evidence: { listingId: "one", derivedFrom: "facts-first" },
        },
      );
  }
  async function saveSettings() {
    await append(
      "channels",
      "channels.channel-publication-configuration-connection",
      "channels.channel-publication-configuration.settings-replaced",
      {
        connectionId: "connection",
        settings: {
          titlePrefix: "",
          titleSuffix: "",
          descriptionFooter: "",
          categoryAllowlist: ["cards"],
          excludedListingIds: [],
        },
      },
    );
  }
  async function list(listing: string, options: Readonly<{ published: boolean }> = { published: true }) {
    const catalogItem = `catalog.item-card-${listing}`;
    await append("catalog", catalogItem, "catalog.catalog-item.category-assigned", { categoryId: "cards" });
    await append("catalog", catalogItem, "catalog.catalog-item.external-product-reference-linked", {
      providerKey: "synthetic-provider",
      externalKey: `sku:${listing}`,
      selectedOptions: nearMint,
    });
    await append("catalog", catalogItem, "catalog.catalog-item.external-catalog-item-reference-linked", {
      providerKey: "synthetic-provider",
      externalKey: `product:${listing}`,
    });
    await append("inventory", `inventory.item-item-${listing}`, "inventory.item.created", {
      itemId: `item-${listing}`,
      accountId: "account",
      catalogItemId: `card-${listing}`,
      storageLocationId: "location",
      totalQuantity: 10,
    });
    await append("marketplace", `marketplace.listing-${listing}`, "marketplace.listing.created", {
      listingId: listing,
      accountId: "account",
      inventoryItemId: `item-${listing}`,
      catalogItemId: `card-${listing}`,
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 100,
      selectedOptions: nearMint,
      itemTitle: "Synthetic card",
      itemSubtitle: null,
      productSummary: "Synthetic description",
      gradedCard: null,
    });
    if (options.published)
      await append("marketplace", `marketplace.listing-${listing}`, "marketplace.listing.published", {});
  }

  async function wanted(listing: string) {
    const result = await pools.channels.query<{ draft: JsonObject | null }>(
      `SELECT payload->'draft' AS draft FROM event_store_events
       WHERE event_type='channels.channel-listing.desired-state-changed' AND payload->>'listingId'=$1
       ORDER BY global_position DESC LIMIT 1`,
      [listing],
    );
    return result.rows[0]?.draft ?? null;
  }
  async function wantedCount() {
    const result = await pools.channels.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id LIKE 'channels.channel-listing-cl%'",
    );
    return result.rows[0]!.count;
  }
  async function stoppedStreams() {
    const result = await pools.channels.query(
      `SELECT projection_key,stream_id FROM event_projection_blocked_streams
       WHERE state IN ('blocked','retrying') ORDER BY projection_key COLLATE "C"`,
    );
    return result.rows;
  }
});
