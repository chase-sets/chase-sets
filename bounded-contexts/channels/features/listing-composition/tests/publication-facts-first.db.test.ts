import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createSubscriptionRunner,
  projectionDependencyWaitEventId,
  resolveModuleProjectionGroups,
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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { module as channelsModule } from "../../../index";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerCompositionProfiles } from "../../tcgplayer-csv/domain/profile";
import { createChannelListingCompositionRuntime, type ChannelListingCompositionServices } from "../api/runtime";
import { createChannelCompositionProfileRegistry } from "../domain/canonical";
import type { ChannelCompositionProfile } from "../domain/contracts";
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
/** A channel that keeps its own category, as eBay and TCGplayer do: only the seller's list of categories needs the card's. */
const keepsCategory = {
  ...syntheticProfile,
  category: { ...syntheticProfile.category, mode: "snapshot-preserved" as const },
  requiresProviderProductReference: false,
  requiresProviderCatalogItemReference: false,
};
const nearMint = [{ dimensionId: "condition", optionId: "near-mint" }];
const tcgplayerListing = tcgplayerExternalListingId("product:1", "Near Mint");
const context: EventStoreContext = {
  tenantId: "tnt_facts_first" as never,
  audit: { performedByUserId: "usr_facts_first" as never, forAccountId: "account" as never },
};

describeDb("the desired-state reaction and the groups that write its facts", () => {
  let pools: Readonly<Record<ContextName, PgTransactionalPool>>;
  let facts: readonly ContextSubscriptionRunner[];
  let reaction: readonly ContextSubscriptionRunner[];
  let versions: Map<string, number>;
  let composition: ChannelListingCompositionServices;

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

  it("queues a publication and a sale while cards nobody lists are imported", async () => {
    await onSale("one");
    await list("two", { published: false });
    await settle();
    const pass = workerPass();
    await pass();

    // The import never pauses, and the group that writes Catalog's facts never gets to it.
    await importCard("before");
    await append("marketplace", "marketplace.listing-two", "marketplace.listing.published", {});
    await append("inventory", "inventory.item-item-one", "inventory.item.adjusted", {
      itemId: "item-one",
      quantityDelta: -1,
    });
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));
    const waits: (string | null)[] = [];
    for (let index = 0; index < 4; index += 1) {
      await importCard(`during-${index}`);
      waits.push(await pass());
    }

    expect(await queued("two")).toEqual({ kind: "publish", quantity: 10 });
    expect(await queued("one")).toMatchObject({ quantity: 9 });
    expect(waits).toEqual([null, null, null, null]);
  });

  it("sends a card listed while it is imported, once its facts are written down", async () => {
    await connect();
    await saveSettings();
    await settle();
    await list("new");
    const pass = workerPass();
    // Catalog's events of the card come before anybody is known to list it.
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    await importCard("after");
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));
    expect(await pass()).not.toBeNull();

    await drain(facts);
    await drain(reaction);
    expect(await wanted("new")).toMatchObject({ quantity: 10, categoryKey: "trading-cards" });
  });

  it("holds a new listing of an unknown card while the facts are further behind than the ledger remembers", async () => {
    await connect();
    await saveSettings();
    await settle();
    await list("new");
    await importCard("after");
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    await pools.channels.query("DELETE FROM event_subscription_applications WHERE stream_id='catalog.item-card-new'");
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));
    expect(await workerPass()()).not.toBeNull();

    await drain(facts);
    await drain(reaction);
    expect(await wanted("new")).toMatchObject({ quantity: 10, categoryKey: "trading-cards" });
  });

  it("stops a new listing whose card the facts stopped on, and sends it after both are retried", async () => {
    await connect();
    await saveSettings();
    await settle();
    await pools.channels.query(
      "ALTER TABLE channels_catalog_item_category_facts ADD CONSTRAINT refuse_card CHECK (catalog_item_id <> 'card-new')",
    );
    await list("new");
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    await importCard("after");
    await settle();
    const catalogFacts = facts.find((runner) => runner.sourceContextName === "catalog")!;
    expect(await stoppedStreams()).toEqual([
      { projection_key: catalogFacts.checkpointKey, stream_id: "catalog.item-card-new" },
      { projection_key: `${REACTION}:marketplace:v1`, stream_id: "marketplace.listing-new" },
    ]);

    await pools.channels.query("ALTER TABLE channels_catalog_item_category_facts DROP CONSTRAINT refuse_card");
    const retry = (runners: readonly ContextSubscriptionRunner[], source: ContextName, streamId: string) =>
      runners.find((runner) => runner.sourceContextName === source)!.retryBlockedStream(streamId);
    await retry(facts, "catalog", "catalog.item-card-new");
    await retry(reaction, "marketplace", "marketplace.listing-new");
    await drain(reaction);
    expect(await wanted("new")).toMatchObject({ quantity: 10 });
    expect(await stoppedStreams()).toEqual([]);
  });

  it("holds no listing whose card is known while Catalog's facts are written again from the start", async () => {
    await onSale("one");
    await facts.find((runner) => runner.sourceContextName === "catalog")!.reset();
    // A second seller's listing of the first card, and a new price of the first.
    await append("marketplace", "marketplace.listing-again", "marketplace.listing.created", listed("again", "one"));
    await append("marketplace", "marketplace.listing-again", "marketplace.listing.published", {});
    await append("marketplace", "marketplace.listing-one", "marketplace.listing.price-updated", {
      priceAmount: "25.00",
      priceCurrencyCode: "USD",
    });
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));

    expect(await workerPass()()).toBeNull();
    expect(await wanted("again")).toMatchObject({ price: { amountMinor: 2_000 } });
    expect(await wanted("one")).toMatchObject({ price: { amountMinor: 2_500 } });

    const before = await wantedCount();
    await settle();
    expect(await wantedCount()).toBe(before);
  });

  it("leaves a new listing to its creation while that waits, whatever else asks for it", async () => {
    await onSale("one");
    await list("new");
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));

    // As when the wait of one source no longer holds the others.
    await append("inventory", "inventory.item-item-one", "inventory.item.adjusted", {
      itemId: "item-one",
      quantityDelta: -1,
    });
    await drain(facts.filter((runner) => runner.sourceContextName === "inventory"));
    await drain(reaction.filter((runner) => ["inventory", "channels"].includes(runner.sourceContextName)));
    expect(await composed("new")).toEqual([]);
    expect(await queued("new")).toBeNull();
    expect(await queued("one")).toMatchObject({ quantity: 9 });

    await settle();
    expect(await composed("new")).toEqual(["channels.channel-listing.desired-state-changed"]);
    expect(await queued("new")).toEqual({ kind: "publish", quantity: 10 });
    expect(await wanted("new")).toMatchObject({ categoryKey: "trading-cards" });
  });

  it("never queues a new listing whose category the seller left out, though the category comes late", async () => {
    reaction = createRunners(keepsCategory).filter((runner) => runner.projectionName === REACTION);
    await connect();
    await saveSettings();
    await settle();
    await list("new", { published: true, category: "figures" });
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));
    await drain(reaction.filter((runner) => ["inventory", "channels"].includes(runner.sourceContextName)));
    await settle();

    expect(await queued("new")).toBeNull();
    expect(await composed("new")).toEqual(["channels.channel-listing.publication-blocked"]);
  });

  it.each(["waiting", "stopped"] as const)(
    "takes a listing a channel already has down with the stock while its creation is %s",
    async (creation) => {
      await newListingBehind(creation);
      await connectTcgplayer("tcgplayer", 8, 1_800);
      await link("connection", "live-listing");
      await link("tcgplayer", tcgplayerListing);
      // What the seller confirmed for the first channel. The second shows less than there is, which can wait.
      expect(await asked("connection")).toMatchObject({ intent: "update", quantity: 10, price: 2_000 });
      expect(await asked("tcgplayer")).toBeNull();

      await append("marketplace", "marketplace.listing-new", "marketplace.listing.price-updated", {
        priceAmount: "25.00",
        priceCurrencyCode: "USD",
      });
      await adjust("item-new", -3);
      await goOnWithoutTheCreation();
      expect(await asked("connection")).toMatchObject({ intent: "update", quantity: 7, price: 2_000 });
      expect(await asked("tcgplayer")).toMatchObject({ intent: "update", quantity: 7, price: 1_800 });

      // Success asks for what is due next, which is still no higher price. More stock waits too.
      await succeed("connection");
      await succeed("tcgplayer");
      await adjust("item-new", 2);
      await goOnWithoutTheCreation();
      expect(await asked("connection")).toMatchObject({ quantity: 7, price: 2_000 });
      expect(await asked("tcgplayer")).toMatchObject({ quantity: 7, price: 1_800 });

      await append("inventory", "inventory.hold-hold-new", "inventory.hold.placed", {
        holdId: "hold-new",
        itemId: "item-new",
        quantity: 9,
      });
      await goOnWithoutTheCreation();
      expect(await asked("connection")).toMatchObject({ intent: "delist" });
      expect(await asked("tcgplayer")).toMatchObject({ intent: "delist" });

      await append("inventory", "inventory.hold-hold-new", "inventory.hold.released", { holdId: "hold-new" });
      if (creation === "stopped") await retryTheCard();
      await settle();
      expect(await asked("connection")).toMatchObject({ intent: "update", quantity: 9, price: 2_500 });
      expect(await asked("tcgplayer")).toMatchObject({ intent: "update", quantity: 9, price: 2_500 });
    },
  );

  it("takes a sold out listing nothing was sent for off sale while its creation waits", async () => {
    await newListingBehind("waiting");
    await connectTcgplayer("tcgplayer", 10, 1_800);
    await link("tcgplayer", tcgplayerListing);
    expect(await asked("tcgplayer")).toBeNull();

    await adjust("item-new", -10);
    await goOnWithoutTheCreation();
    expect(await asked("tcgplayer")).toMatchObject({ intent: "delist" });
  });

  it.each(["waiting", "stopped"] as const)(
    "takes a listing off a channel that is disconnected while its creation is %s",
    async (creation) => {
      await newListingBehind(creation);
      await link("connection", "live-listing");
      await succeed("connection");
      await append("channels", "channels.connection-connection", "channels.connection.disconnected", {
        connectionId: "connection",
      });
      await goOnWithoutTheCreation();
      expect(await asked("connection")).toMatchObject({ intent: "delist" });
    },
  );

  it("keeps every listing of the same stock safe, and other sellers going, while one listing's stream is stopped", async () => {
    await newListingBehind("stopped");
    await connectTcgplayer("tcgplayer", 10, 1_800);
    await link("connection", "live-listing");
    await link("tcgplayer", tcgplayerListing);
    // Another listing of the same stock, and a second seller's.
    await append("marketplace", "marketplace.listing-again", "marketplace.listing.created", listed("again", "new"));
    await append("marketplace", "marketplace.listing-again", "marketplace.listing.published", {});
    await connect("other-connection", "other-account");
    await saveSettings("other-connection");
    await list("other", { published: true, account: "other-account" });
    await goOnWithoutTheCreation();
    await link("connection", "other-live-listing", "again");
    expect(await asked("other-connection", "other")).toMatchObject({ intent: "publish", quantity: 10 });

    await adjust("item-new", -3);
    await adjust("item-other", -1);
    await goOnWithoutTheCreation();
    expect(await asked("connection")).toMatchObject({ quantity: 7 });
    expect(await asked("tcgplayer")).toMatchObject({ quantity: 7 });
    expect(await asked("connection", "again")).toMatchObject({ quantity: 7 });
    expect(await asked("other-connection", "other")).toMatchObject({ quantity: 9 });
    expect((await stoppedStreams()).map((row) => row.stream_id).sort()).toEqual([
      "catalog.item-card-new",
      "marketplace.listing-again",
      "marketplace.listing-new",
    ]);
  });

  /** A new listing whose card isn't written down: the reaction waits with its creation, or has stopped on it. */
  async function newListingBehind(creation: "waiting" | "stopped") {
    reaction = createRunners(keepsCategory).filter((runner) => runner.projectionName === REACTION);
    await connect();
    await saveSettings();
    await settle();
    if (creation === "stopped")
      await pools.channels.query(
        "ALTER TABLE channels_catalog_item_category_facts ADD CONSTRAINT refuse_card CHECK (catalog_item_id <> 'card-new')",
      );
    await list("new");
    await drain(reaction.filter((runner) => runner.sourceContextName === "catalog"));
    if (creation === "stopped") {
      await importCard("after");
      await settle();
    } else await drain(facts.filter((runner) => runner.sourceContextName !== "catalog"));
  }
  async function retryTheCard() {
    await pools.channels.query("ALTER TABLE channels_catalog_item_category_facts DROP CONSTRAINT refuse_card");
    const retry = (runners: readonly ContextSubscriptionRunner[], source: ContextName, streamId: string) =>
      runners.find((runner) => runner.sourceContextName === source)!.retryBlockedStream(streamId);
    await retry(facts, "catalog", "catalog.item-card-new");
    await retry(reaction, "marketplace", "marketplace.listing-new");
  }
  /**
   * Every other source of the group goes on, as it will once a wait or a stopped stream of one source no longer holds
   * the others. The worker of today stops at the first of them, so this runs the sources themselves.
   */
  async function goOnWithoutTheCreation() {
    const stopped = (await stoppedStreams()).length > 0;
    await drain(facts.filter((runner) => stopped || runner.sourceContextName !== "catalog"));
    await drain(reaction.filter((runner) => stopped || ["inventory", "channels"].includes(runner.sourceContextName)));
  }
  async function connectTcgplayer(connectionId: string, quantity: number, priceAmountMinor: number) {
    await connect(connectionId, "account", "tcgplayer");
    await saveSettings(connectionId);
    await goOnWithoutTheCreation();
    await pools.channels.query(
      `INSERT INTO channel_inventory_snapshots (snapshot_id,snapshot_generation,connection_id,provider_key,surface,
         parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
       VALUES ('snapshot',1,$1,'tcgplayer','live',1,'unverified',now(),now(),'ingest')`,
      [connectionId],
    );
    await pools.channels.query(
      `INSERT INTO channel_inventory_snapshot_rows (snapshot_id,snapshot_generation,connection_id,provider_key,surface,
         external_key,condition_text,total_quantity,pending_quantity_delta,price_amount_text,price_amount_minor,currency,
         reference_columns,row_number,ingested_at,captured_at,captured_at_source)
       VALUES ('snapshot',1,$1,'tcgplayer','live','product:1','Near Mint',$2,0,$3::text,$3::bigint,'USD','{}',2,now(),now(),'ingest')`,
      [connectionId, quantity, priceAmountMinor],
    );
  }
  async function link(connectionId: string, externalListingId: string, listingId = "new") {
    const input = { connectionId, listingId, inventoryItemId: "item-new", externalListingId };
    expect((await composition.linkExistingChannelListing(input, context)).kind).toBe("applied");
    await drain(facts.filter((runner) => runner.projectionName === "channel-owned-publication-state"));
  }
  async function adjust(itemId: string, quantityDelta: number) {
    await append("inventory", `inventory.item-${itemId}`, "inventory.item.adjusted", { itemId, quantityDelta });
  }
  /** The channel took what it was asked for last. */
  async function succeed(connectionId: string) {
    const last = (await lastAsked(connectionId, "new"))!;
    const recorded = await composition.recordChannelListingPublicationOutcome(
      {
        connectionId,
        channelListingId: last.channelListingId,
        operationId: `operation-${last.channelListingId}-${last.desiredStateSequence}`,
        reportedDesiredStateSequence: last.desiredStateSequence,
        reportedListingRevision: last.listingRevision,
        reportedDesiredStateHash: last.desiredStateHash,
        outcome: {
          kind: "succeeded",
          externalListingId: connectionId === "tcgplayer" ? tcgplayerListing : "live-listing",
        },
        expectedStreamVersion: last.desiredStateSequence,
      },
      context,
    );
    expect(recorded.kind).toBe("applied");
    await drain(facts.filter((runner) => runner.projectionName === "channel-owned-publication-state"));
  }
  async function lastAsked(connectionId: string, listing: string) {
    const result = await pools.channels.query<{
      payload: {
        channelListingId: string;
        desiredStateSequence: number;
        listingRevision: number;
        desiredStateHash: string;
        intent: string;
        draft?: { quantity: number; price: { amountMinor: number } };
      };
    }>(
      `SELECT payload FROM event_store_events WHERE event_type='channels.channel-listing.desired-state-changed'
         AND payload->>'connectionId'=$1 AND payload->>'listingId'=$2 ORDER BY global_position DESC LIMIT 1`,
      [connectionId, listing],
    );
    return result.rows[0]?.payload ?? null;
  }
  /** What a connection was asked to show for the listing last. */
  async function asked(connectionId: string, listing = "new") {
    const last = await lastAsked(connectionId, listing);
    return last && { intent: last.intent, quantity: last.draft?.quantity, price: last.draft?.price.amountMinor };
  }

  function createRunners(profile: ChannelCompositionProfile = syntheticProfile): readonly ContextSubscriptionRunner[] {
    const eventStore = createPostgresEventStore({ pool: pools.channels });
    composition = createChannelListingCompositionRuntime({
      eventStore,
      transactionalEventStore: eventStore,
      db: pools.channels,
      profiles: createChannelCompositionProfileRegistry([profile, ...tcgplayerCompositionProfiles]),
    });
    const services = {
      ...channelsModule.createServices(pools.channels, {
        channelSaleRecorder: async (): Promise<never> => {
          throw new Error("not reached");
        },
      }),
      listingComposition: composition,
    };
    return (channelsModule.buildSubscriptions?.(services) ?? [])
      .filter((entry) => [...FACTS, REACTION].includes(entry.projectionName))
      .map((entry) =>
        createSubscriptionRunner("channels", pools.channels, pools[entry.sourceContextName as ContextName], entry),
      );
  }

  /** One pass of the reaction as the worker runs it. Answers what it waits for, or null. */
  function workerPass(): () => Promise<string | null> {
    const groups = (channelsModule.projectionGroups ?? []).filter((group) => group.projectionName === REACTION);
    const [group] = resolveModuleProjectionGroups(
      [
        {
          contextName: "channels",
          pool: pools.channels,
          services: {},
          projectionHandlerSets: [],
          module: {
            ...channelsModule,
            eventSubscriptions: [],
            eventReactions: channelsModule.eventReactions?.filter((entry) => entry.reactionName === REACTION),
            buildProjectionGroups: () => groups,
          },
        },
      ],
      reaction,
    );
    const worker = createProjectionGroupWorkerRunner(group!);
    return async () => {
      try {
        await worker.runOnce();
        return null;
      } catch (error) {
        const held = projectionDependencyWaitEventId(error);
        if (held === null) throw error;
        return held;
      }
    };
  }
  async function importCard(card: string) {
    await append("catalog", `catalog.item-imported-${card}`, "catalog.catalog-item.category-assigned", {
      categoryId: "cards",
    });
  }
  /** What was decided about the listing's channel so far. */
  async function composed(listing: string) {
    const result = await pools.channels.query<{ event_type: string }>(
      `SELECT event_type FROM event_store_events
       WHERE event_type LIKE 'channels.channel-listing.%' AND payload->>'listingId'=$1 ORDER BY global_position`,
      [listing],
    );
    return result.rows.map((row) => row.event_type);
  }
  /** What the listing's channel is to be sent next. */
  async function queued(listing: string) {
    const result = await pools.channels.query<{ kind: string; quantity: number | null }>(
      `SELECT operation_kind AS kind, (payload->'draft'->>'quantity')::int AS quantity FROM channel_outbound_operations
       WHERE listing_id=$1 ORDER BY source_desired_state_sequence DESC LIMIT 1`,
      [listing],
    );
    return result.rows[0] ?? null;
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
  async function connect(connectionId = "connection", accountId = "account", providerKey = "synthetic-provider") {
    const connection = `channels.connection-${connectionId}`;
    const configuration = `channels.channel-publication-configuration-${connectionId}`;
    await append("channels", connection, "channels.connection.connected", {
      connectionId,
      accountId,
      providerKey,
      environment: "sandbox",
    });
    await append("channels", connection, "channels.connection.activated", { connectionId });
    const mappings = [
      ["category", "catalog-category:cards", "trading-cards"],
      ["condition", "selected-option:condition:near-mint", "near-mint"],
    ] as const;
    await append("channels", configuration, "channels.channel-publication-configuration.mapping-candidate-recorded", {
      connectionId,
      provenance: "compose-discovered",
      candidates: mappings.map(([dimension, sourceKey, targetKey]) => ({
        dimension,
        sourceKey,
        proposedTargetKey: targetKey,
        confidenceTier: "high",
        evidence: { listingId: "one", derivedFrom: "facts-first" },
      })),
    });
    for (const [dimension, sourceKey, targetKey] of mappings)
      await append("channels", configuration, "channels.channel-publication-configuration.mapping-review-decided", {
        connectionId,
        dimension,
        sourceKey,
        targetKey,
        confidenceTier: "manual",
        reviewStatus: "accepted",
        evidence: { listingId: "one", derivedFrom: "facts-first" },
      });
  }
  async function saveSettings(connectionId = "connection") {
    await append(
      "channels",
      `channels.channel-publication-configuration-${connectionId}`,
      "channels.channel-publication-configuration.settings-replaced",
      {
        connectionId,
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
  async function list(
    listing: string,
    options: Readonly<{ published: boolean; category?: string; account?: string }> = { published: true },
  ) {
    const catalogItem = `catalog.item-card-${listing}`;
    await append("catalog", catalogItem, "catalog.catalog-item.category-assigned", {
      categoryId: options.category ?? "cards",
    });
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
      accountId: options.account ?? "account",
      catalogItemId: `card-${listing}`,
      storageLocationId: "location",
      totalQuantity: 10,
    });
    await append(
      "marketplace",
      `marketplace.listing-${listing}`,
      "marketplace.listing.created",
      listed(listing, listing, options.account),
    );
    if (options.published)
      await append("marketplace", `marketplace.listing-${listing}`, "marketplace.listing.published", {});
  }
  function listed(listing: string, card: string, accountId = "account"): JsonObject {
    return {
      listingId: listing,
      accountId,
      inventoryItemId: `item-${card}`,
      catalogItemId: `card-${card}`,
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 100,
      selectedOptions: nearMint,
      itemTitle: "Synthetic card",
      itemSubtitle: null,
      productSummary: "Synthetic description",
      gradedCard: null,
    };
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
