import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { eventSubscriptionSchemaSql } from "@chase-sets/bounded-context-runtime";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceServices } from "../../../support/runtime-support/services";
import type {
  CreateListingCommand,
  MarketplaceListingCommand,
  PublishListingCommand,
} from "../../listings/domain/domain";
import { listingTestCommand } from "../../listings/tests/listing-attempt-test-support";
import { buildMarketplaceListingProjectionHandlers } from "../../listings/read-model/projection";
import { createMarketplaceChannelInboundClampRuntime } from "../api/runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["marketplace"] as const;
const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};

/** One requested Listing whose item other Listings share. */
const rebuildRun = {
  accountId: "acc_seller",
  connectionId: "connection-tcg",
  runId: "run-rebuild",
  listingIds: ["lst_requested"],
} as const;

describeDb("manual-sync-dark-inbound-clamp and recovery", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_channel_inbound_clamp",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
    await pools.marketplace.query(eventSubscriptionSchemaSql);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("expands one genuine requested Listing Item to every active account Listing and restores only unchanged ownership", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      pauseListing: services.listings.pauseListing,
      readAuthoritativeListing: services.listings.readAuthoritativeListing,
      readInboundDarkPause: services.listings.readInboundDarkPause,
      endInboundDarkPause: services.listings.endInboundDarkPause,
      publishListing: async ({ accountId, listingId, expectedVersion }, eventContext) => {
        const result = await services.listings.commandHandler({
          streamId: `marketplace.listing-${listingId}`,
          expectedVersion: expectedVersion ?? (await streamVersion(pools.marketplace, listingId)),
          command: publishListingCommand,
          context: eventContext,
        });
        expect(result.state.accountId).toBe(accountId);
        return { listingId, version: result.version };
      },
    });
    const input = {
      accountId: "acc_seller",
      connectionId: "connection-tcg",
      runId: "run-one",
      listingIds: ["lst_requested"],
    } as const;
    await expect(clamp.engage(input, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    });
    expect((await services.listings.loadListingState("lst_requested")).status).toBe("paused");
    expect((await services.listings.loadListingState("lst_sibling")).status).toBe("paused");
    const pausedVersions = await Promise.all([
      streamVersion(pools.marketplace, "lst_requested"),
      streamVersion(pools.marketplace, "lst_sibling"),
    ]);
    await expect(clamp.engage(input, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    });
    await expect(
      Promise.all([streamVersion(pools.marketplace, "lst_requested"), streamVersion(pools.marketplace, "lst_sibling")]),
    ).resolves.toEqual(pausedVersions);

    await expect(clamp.recover(input, context)).resolves.toEqual({
      kind: "released",
      examinedListingCount: 2,
      releasedListingCount: 2,
      retainedListingCount: 0,
      recoveryListingCount: 0,
      heldListingCount: 0,
    });
    expect((await services.listings.loadListingState("lst_requested")).status).toBe("active");
    expect((await services.listings.loadListingState("lst_sibling")).status).toBe("active");
  });

  it.each([
    ["is missing", "DELETE FROM marketplace_listing_pages WHERE listing_id = ANY($1::text[])", ["lst_sibling"]],
    [
      "still shows an old status",
      "UPDATE marketplace_listing_pages SET status='draft' WHERE listing_id = ANY($1::text[])",
      ["lst_sibling"],
    ],
    [
      "is missing for every Listing",
      "DELETE FROM marketplace_listing_pages WHERE listing_id = ANY($1::text[])",
      ["lst_requested", "lst_sibling"],
    ],
  ])("pauses every Listing of the item while a page row %s", async (_case, rebuildSql, listingIds) => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
    await pools.marketplace.query(rebuildSql, [listingIds]);

    await expect(services.channelInboundClamp.engage(rebuildRun, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    });
    expect((await services.listings.loadListingState("lst_requested")).status).toBe("paused");
    expect((await services.listings.loadListingState("lst_sibling")).status).toBe("paused");
  });

  it("leaves Listings alone that are not on sale, whatever their page row says", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_seller_paused", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_other_item", "itm_other");
    await commandListing(pools.marketplace, services, "lst_seller_paused", { type: "PauseListing", reason: "seller" });
    const pausedVersion = await streamVersion(pools.marketplace, "lst_seller_paused");

    await expect(services.channelInboundClamp.engage(rebuildRun, context)).resolves.toMatchObject({
      kind: "engaged",
      affectedListingCount: 1,
      clampedListingCount: 1,
    });
    expect(await streamVersion(pools.marketplace, "lst_seller_paused")).toBe(pausedVersion);
    expect((await services.listings.loadListingState("lst_other_item")).status).toBe("active");
    expect(await readOwners(pools.marketplace, "lst_seller_paused")).toEqual([]);
  });

  it("is not done while one Listing cannot be read, pauses the others, and finishes on the next try", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
    let unreadable = true;
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      ...services.listings,
      readAuthoritativeListing: async (params) => {
        if (unreadable && params.listingId === "lst_sibling") throw new Error("synthetic read outage");
        return services.listings.readAuthoritativeListing(params);
      },
    });

    await expect(clamp.engage(rebuildRun, context)).resolves.toEqual({
      kind: "recovery",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 1,
      recoveryListingCount: 1,
    });
    expect((await services.listings.loadListingState("lst_requested")).status).toBe("paused");
    unreadable = false;
    await expect(clamp.engage(rebuildRun, context)).resolves.toMatchObject({
      kind: "engaged",
      affectedListingCount: 2,
      clampedListingCount: 2,
    });
    expect((await services.listings.loadListingState("lst_sibling")).status).toBe("paused");
  });

  it.each(["created", "put back on sale"] as const)(
    "is not done when another Listing of the item is %s while the first is being paused",
    async (change) => {
      const services = createMarketplaceServices(pools.marketplace);
      await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
      if (change === "put back on sale") {
        await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
        await commandListing(pools.marketplace, services, "lst_sibling", { type: "PauseListing", reason: "seller" });
      }
      let changed = false;
      const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
        ...services.listings,
        pauseListing: async (params, eventContext) => {
          const paused = await services.listings.pauseListing(params, eventContext);
          if (!changed) {
            changed = true;
            if (change === "created") await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
            else await commandListing(pools.marketplace, services, "lst_sibling", publishListingCommand);
          }
          return paused;
        },
      });

      await expect(clamp.engage(rebuildRun, context)).resolves.toMatchObject({
        kind: "recovery",
        clampedListingCount: 1,
        recoveryListingCount: 1,
      });
      await expect(clamp.engage(rebuildRun, context)).resolves.toMatchObject({
        kind: "engaged",
        clampedListingCount: 2,
      });
      expect((await services.listings.loadListingState("lst_sibling")).status).toBe("paused");
    },
  );

  it("puts back everything it paused during a rebuild once the page rows are there again", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await seedActiveListing(pools.marketplace, services, "lst_sibling", "itm_shared");
    await pools.marketplace.query("DELETE FROM marketplace_listing_pages");
    await services.channelInboundClamp.engage(rebuildRun, context);

    // Not yet: the run keeps its pauses and can be asked again.
    await expect(services.channelInboundClamp.recover(rebuildRun, context)).rejects.toMatchObject({
      code: "listing-membership-incomplete",
    });
    expect(await readOwners(pools.marketplace, "lst_sibling")).toEqual([
      expect.objectContaining({ run_id: rebuildRun.runId, state: "engaged" }),
    ]);

    for (const listingId of ["lst_requested", "lst_sibling"])
      await projectListingEventsAfter(pools.marketplace, listingId, 0);
    await expect(services.channelInboundClamp.recover(rebuildRun, context)).resolves.toMatchObject({
      kind: "released",
      releasedListingCount: 2,
      heldListingCount: 0,
    });
    expect((await services.listings.loadListingState("lst_sibling")).status).toBe("active");
  });
  it("asks whether the item sells elsewhere when its seller puts it on sale, and not to put back what it paused", async () => {
    const mayGoOnSale = vi.fn(async () => false);
    const services = createMarketplaceServices(pools.marketplace, { outsideListingAuthority: { mayGoOnSale } });
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    await services.channelInboundClamp.engage(rebuildRun, context);
    const paused = await streamVersion(pools.marketplace, "lst_requested");
    const publish = () =>
      services.listings.publishListing(
        listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_requested" }),
        context,
      );

    await expect(publish()).rejects.toMatchObject({ code: "listed-elsewhere" });
    expect(mayGoOnSale).toHaveBeenCalledExactlyOnceWith({ accountId: "acc_seller", inventoryItemId: "itm_shared" });
    // Without an answer it stays off sale too.
    mayGoOnSale.mockRejectedValueOnce(new Error("secret"));
    await expect(publish()).rejects.toMatchObject({ name: "OutsideListingUnavailableError" });
    expect(await streamVersion(pools.marketplace, "lst_requested")).toBe(paused);

    mayGoOnSale.mockClear();
    await services.channelInboundClamp.recover(rebuildRun, context);
    expect((await services.listings.loadListingState("lst_requested")).status).toBe("active");
    expect(mayGoOnSale).not.toHaveBeenCalled();
  });

  it("retains a newer seller pause as recovery and repeated recovery is inert", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_one");
    const clamp = services.channelInboundClamp;
    const input = {
      accountId: "acc_seller",
      connectionId: "connection-tcg",
      runId: "run-seller-intent",
      listingIds: ["lst_requested"],
    } as const;
    await clamp.engage(input, context);
    await services.listings.commandHandler({
      streamId: "marketplace.listing-lst_requested",
      expectedVersion: await streamVersion(pools.marketplace, "lst_requested"),
      command: { type: "PauseListing", reason: "seller" },
      context,
    });
    const first = await clamp.recover(input, context);
    expect(first).toMatchObject({ kind: "recovery", recoveryListingCount: 1, releasedListingCount: 0 });
    expect(await services.listings.loadListingState("lst_requested")).toMatchObject({
      status: "paused",
      pauseReason: "seller",
    });
    await expect(clamp.recover(input, context)).resolves.toMatchObject({
      examinedListingCount: 0,
      releasedListingCount: 0,
    });
  });

  it("second-run-engage-skips-edited-clamp-paused-listing", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_revert_edited", "itm_revert_edited");
    await seedActiveListing(pools.marketplace, services, "lst_revert_held", "itm_revert_held");
    const clamp = services.channelInboundClamp;
    const runOne = {
      accountId: "acc_seller",
      connectionId: "connection-tcg",
      runId: "run-canary",
      listingIds: ["lst_revert_edited", "lst_revert_held"],
    } as const;
    await expect(clamp.engage(runOne, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 2,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    });
    const edited = await services.listings.loadListingState("lst_revert_edited");
    await services.listings.commandHandler({
      streamId: "marketplace.listing-lst_revert_edited",
      expectedVersion: await streamVersion(pools.marketplace, "lst_revert_edited"),
      command: {
        type: "UpdateListingPrice",
        priceAmount: "12.00",
        priceCurrencyCode: "USD",
        feeLocks: edited.feeLocks,
      },
      context,
    });
    await projectListingEventsAfter(pools.marketplace, "lst_revert_edited", 2);
    await projectListingEventsAfter(pools.marketplace, "lst_revert_held", 2);
    await expect(
      pools.marketplace.query(
        "SELECT listing_id,status,price_amount FROM marketplace_listing_pages ORDER BY listing_id",
      ),
    ).resolves.toMatchObject({
      rows: [
        { listing_id: "lst_revert_edited", status: "paused", price_amount: "12.00" },
        { listing_id: "lst_revert_held", status: "paused", price_amount: "10.00" },
      ],
    });
    const editedVersion = await streamVersion(pools.marketplace, "lst_revert_edited");
    expect(await listingEventTypes(pools.marketplace, "lst_revert_edited")).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.published",
      "marketplace.listing.paused",
      "marketplace.listing.price-updated",
    ]);

    const runTwo = { ...runOne, runId: "run-revert" } as const;
    await expect(clamp.engage(runTwo, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 2,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    });
    await expect(streamVersion(pools.marketplace, "lst_revert_edited")).resolves.toBe(editedVersion);
    expect(await listingEventTypes(pools.marketplace, "lst_revert_edited")).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.published",
      "marketplace.listing.paused",
      "marketplace.listing.price-updated",
    ]);
    await expect(services.listings.loadListingState("lst_revert_edited")).resolves.toMatchObject({
      status: "paused",
      pauseReason: "channel-inbound-dark",
      priceAmount: "12.00",
    });
    expect(await readOwners(pools.marketplace, "lst_revert_edited")).toEqual([
      expect.objectContaining({ run_id: "run-canary", state: "engaged", paused_stream_version: 3 }),
    ]);
    expect(await readOwners(pools.marketplace, "lst_revert_held")).toEqual([
      expect.objectContaining({ run_id: "run-canary", state: "engaged", paused_stream_version: 3 }),
      expect.objectContaining({ run_id: "run-revert", state: "engaged", paused_stream_version: 3 }),
    ]);
  });

  it("records every dark-inbound owner at one paused version and releases only after the final owner", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_shared_owner", "itm_shared_owner");
    const clamp = services.channelInboundClamp;
    const ownerA = {
      accountId: "acc_seller",
      connectionId: "connection-synthetic-a",
      runId: "run-synthetic-a",
      listingIds: ["lst_shared_owner"],
    } as const;
    const ownerB = {
      accountId: "acc_seller",
      connectionId: "connection-synthetic-b",
      runId: "run-synthetic-b",
      listingIds: ["lst_shared_owner"],
    } as const;

    const beforePauseVersion = await streamVersion(pools.marketplace, "lst_shared_owner");
    await expect(clamp.engage(ownerA, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    });
    const pausedVersion = await streamVersion(pools.marketplace, "lst_shared_owner");
    expect(pausedVersion).toBe(beforePauseVersion + 1);

    await expect(clamp.engage(ownerB, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    });
    expect(await streamVersion(pools.marketplace, "lst_shared_owner")).toBe(pausedVersion);
    await expect(readOwners(pools.marketplace, "lst_shared_owner")).resolves.toEqual([
      {
        connection_id: ownerA.connectionId,
        run_id: ownerA.runId,
        state: "engaged",
        observed_stream_version: beforePauseVersion,
        paused_stream_version: pausedVersion,
      },
      {
        connection_id: ownerB.connectionId,
        run_id: ownerB.runId,
        state: "engaged",
        observed_stream_version: beforePauseVersion,
        paused_stream_version: pausedVersion,
      },
    ]);

    await expect(clamp.recover(ownerA, context)).resolves.toEqual({
      kind: "released",
      examinedListingCount: 1,
      releasedListingCount: 1,
      retainedListingCount: 1,
      recoveryListingCount: 0,
      heldListingCount: 0,
    });
    expect(await streamVersion(pools.marketplace, "lst_shared_owner")).toBe(pausedVersion);
    expect(await services.listings.loadListingState("lst_shared_owner")).toMatchObject({
      status: "paused",
      pauseReason: "channel-inbound-dark",
    });

    await expect(clamp.recover(ownerB, context)).resolves.toEqual({
      kind: "released",
      examinedListingCount: 1,
      releasedListingCount: 1,
      retainedListingCount: 0,
      recoveryListingCount: 0,
      heldListingCount: 0,
    });
    expect(await streamVersion(pools.marketplace, "lst_shared_owner")).toBe(pausedVersion + 2);
    expect((await services.listings.loadListingState("lst_shared_owner")).status).toBe("active");
    await expect(listingEventTypes(pools.marketplace, "lst_shared_owner")).resolves.toEqual([
      "marketplace.listing.created",
      "marketplace.listing.published",
      "marketplace.listing.paused",
      "marketplace.listing.evidence-requirements-refreshed",
      "marketplace.listing.published",
    ]);
  });

  it("keeps the final owner engaged until an uncertain publication can be retried", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_publication_failure", "itm_publication_failure");
    const publishListing = vi.fn(services.listings.publishListing).mockImplementationOnce(async () => {
      throw new Error("synthetic publication failure");
    });
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      pauseListing: services.listings.pauseListing,
      readAuthoritativeListing: services.listings.readAuthoritativeListing,
      readInboundDarkPause: services.listings.readInboundDarkPause,
      endInboundDarkPause: services.listings.endInboundDarkPause,
      publishListing,
    });
    const input = {
      accountId: "acc_seller",
      connectionId: "connection-publication-failure",
      runId: "run-publication-failure",
      listingIds: ["lst_publication_failure"],
    } as const;

    await expect(clamp.engage(input, context)).resolves.toMatchObject({ kind: "engaged", clampedListingCount: 1 });
    const pausedVersion = await streamVersion(pools.marketplace, input.listingIds[0]);
    await expect(clamp.recover(input, context)).resolves.toEqual({
      kind: "recovery",
      examinedListingCount: 1,
      releasedListingCount: 0,
      retainedListingCount: 0,
      recoveryListingCount: 1,
      heldListingCount: 1,
    });
    expect(publishListing).toHaveBeenCalledOnce();
    expect(await services.listings.loadListingState("lst_publication_failure")).toMatchObject({
      status: "paused",
      pauseReason: "channel-inbound-dark",
    });
    await expect(
      pools.marketplace.query(
        `SELECT state,paused_stream_version FROM marketplace_channel_inbound_clamps
          WHERE connection_id=$1 AND run_id=$2 AND listing_id=$3`,
        [input.connectionId, input.runId, input.listingIds[0]],
      ),
    ).resolves.toMatchObject({ rows: [{ state: "engaged", paused_stream_version: String(pausedVersion) }] });

    await expect(clamp.recover(input, context)).resolves.toEqual({
      kind: "released",
      examinedListingCount: 1,
      releasedListingCount: 1,
      retainedListingCount: 0,
      recoveryListingCount: 0,
      heldListingCount: 0,
    });
    expect(publishListing).toHaveBeenCalledTimes(2);
    expect(publishListing.mock.calls[1]).toEqual(publishListing.mock.calls[0]);
    expect((await services.listings.loadListingState(input.listingIds[0])).status).toBe("active");
  });

  it("never pauses again what a run let go, and a release that ends late leaves it to the next run", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    for (const listingId of ["lst_requested", "lst_sibling"])
      await seedActiveListing(pools.marketplace, services, listingId, "itm_shared");
    const publishListing = vi.fn(services.listings.publishListing);
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      ...services.listings,
      publishListing: async (params, eventContext) => {
        if (params.listingId === "lst_sibling" && publishListing.mock.calls.length < 2)
          throw new Error("synthetic publication failure");
        return publishListing(params, eventContext);
      },
    });
    const run = (runId: string) => ({
      accountId: "acc_seller",
      connectionId: "connection-names",
      runId,
      listingIds: ["lst_requested", "lst_sibling"],
    });
    const statuses = async () => [
      (await services.listings.loadListingState("lst_requested")).status,
      (await services.listings.loadListingState("lst_sibling")).status,
    ];
    expect((await clamp.engage(run("first"), context)).kind).toBe("engaged");
    expect(await clamp.recover(run("first"), context)).toMatchObject({ kind: "recovery", heldListingCount: 1 });
    expect(await statuses()).toEqual(["active", "paused"]);

    expect((await clamp.engage(run("first"), context)).kind).toBe("recovery");
    expect(await statuses()).toEqual(["active", "paused"]);
    expect(await clamp.engage(run("second"), context)).toMatchObject({ kind: "engaged", clampedListingCount: 2 });
    expect(await statuses()).toEqual(["paused", "paused"]);

    await clamp.recover(run("first"), context);
    expect(await statuses()).toEqual(["paused", "paused"]);
    expect(publishListing).toHaveBeenCalledOnce();
    expect(await clamp.recover(run("second"), context)).toMatchObject({ kind: "released", heldListingCount: 0 });
    expect(await statuses()).toEqual(["active", "active"]);
  });

  it("leaves it to another run to pause what an older release puts back behind a run", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    for (const listingId of ["lst_requested", "lst_sibling"])
      await seedActiveListing(pools.marketplace, services, listingId, "itm_shared");
    const run = (runId: string) => ({
      accountId: "acc_seller",
      connectionId: "connection-stalled",
      runId,
      listingIds: ["lst_requested", "lst_sibling"],
    });
    const clamp = services.channelInboundClamp;
    let second: unknown;
    const stalled = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      ...services.listings,
      publishListing: async (params, eventContext) => {
        if (params.listingId === "lst_sibling") second = await clamp.engage(run("second"), context);
        return services.listings.publishListing(params, eventContext);
      },
    });
    const statuses = async () => [
      (await services.listings.loadListingState("lst_requested")).status,
      (await services.listings.loadListingState("lst_sibling")).status,
    ];
    await clamp.engage(run("first"), context);
    await stalled.recover(run("first"), context);
    expect(second).toMatchObject({ kind: "engaged", clampedListingCount: 2 });
    expect(await statuses()).toEqual(["paused", "active"]);

    expect((await clamp.engage(run("second"), context)).kind).toBe("recovery");
    expect(await statuses()).toEqual(["paused", "active"]);
    expect((await clamp.engage(run("third"), context)).kind).toBe("engaged");
    expect(await statuses()).toEqual(["paused", "paused"]);

    for (const runId of ["first", "second", "third"]) await clamp.recover(run(runId), context);
    expect(await statuses()).toEqual(["active", "active"]);
  });

  it("refuses duplicate and foreign requested membership without pausing either account", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_owned", "itm_owned");
    await seedActiveListing(pools.marketplace, services, "lst_foreign", "itm_foreign", "acc_foreign");
    const ownedVersion = await streamVersion(pools.marketplace, "lst_owned");
    const foreignVersion = await streamVersion(pools.marketplace, "lst_foreign");

    await expect(
      services.channelInboundClamp.engage(
        {
          accountId: "acc_seller",
          connectionId: "connection-synthetic",
          runId: "run-duplicate",
          listingIds: ["lst_owned", "lst_owned"],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(
      services.channelInboundClamp.engage(
        {
          accountId: "acc_seller",
          connectionId: "connection-synthetic",
          runId: "run-foreign",
          listingIds: ["lst_foreign"],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "listing-membership-incomplete" });
    expect(await streamVersion(pools.marketplace, "lst_owned")).toBe(ownedVersion);
    expect(await streamVersion(pools.marketplace, "lst_foreign")).toBe(foreignVersion);
    await expect(pools.marketplace.query("SELECT 1 FROM marketplace_channel_inbound_clamps")).resolves.toMatchObject({
      rows: [],
    });
  });

  it("pages 251 already-clamped shared-Item Listings and acquires complete current ownership without repausing", async () => {
    await pools.marketplace.query(
      `INSERT INTO event_store_streams (stream_id,current_version,updated_at)
       SELECT 'marketplace.listing-listing-' || lpad(value::text,4,'0'),2,now()
         FROM generate_series(0,250) AS value`,
    );
    await pools.marketplace.query(
      `INSERT INTO event_store_events
       (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,
        occurred_at,recorded_at,performed_by_user_id,for_account_id)
       SELECT 'created-' || value,'marketplace.listing-listing-' || lpad(value::text,4,'0'),1,
              'tnt_test','marketplace','listing','marketplace.listing.created',
              jsonb_build_object('listingId','listing-' || lpad(value::text,4,'0'),'accountId','acc_seller',
                                 'inventoryItemId','itm_paged'),
              now(),now(),'usr_test','acc_seller'
         FROM generate_series(0,250) AS value`,
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_listing_pages
       (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,
        price_currency_code,listing_stream_version,marketplace_sales_fee_unit_amount,seller_net_unit_amount,
        fee_quote_fingerprint,quantity_cap,evidence_requirements,status,updated_at)
       SELECT 'listing-' || lpad(value::text,4,'0'),'acc_seller','itm_paged','cat_test','cat_test::',
              '10.00','USD',2,'1.00','9.00','fee_test',1,$1,'paused',now()
         FROM generate_series(0,250) AS value`,
      [JSON.stringify(evidenceRequirements)],
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_channel_inbound_clamps
       (account_id,connection_id,run_id,listing_id,inventory_item_id,state,observed_stream_version,
        paused_stream_version,observed_updated_at,created_at,updated_at)
       SELECT 'acc_seller','connection-synthetic-a','run-synthetic-a',
              'listing-' || lpad(value::text,4,'0'),'itm_paged','engaged',1,2,now(),now(),now()
         FROM generate_series(0,250) AS value`,
    );
    const pauseListing = vi.fn();
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      pauseListing: pauseListing as never,
      readAuthoritativeListing: vi.fn(),
      readInboundDarkPause: async () => ({ version: 2, since: 2, soldOut: false }),
      endInboundDarkPause: vi.fn(),
      publishListing: vi.fn(),
    });
    const input = {
      accountId: "acc_seller",
      connectionId: "connection-synthetic-b",
      runId: "run-synthetic-b",
      listingIds: ["listing-0000"],
    } as const;

    await expect(clamp.engage(input, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 251,
      clampedListingCount: 251,
      recoveryListingCount: 0,
    });
    expect(pauseListing).not.toHaveBeenCalled();
    await expect(
      pools.marketplace.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM marketplace_channel_inbound_clamps
          WHERE connection_id=$1 AND run_id=$2 AND state='engaged' AND paused_stream_version=2`,
        [input.connectionId, input.runId],
      ),
    ).resolves.toMatchObject({ rows: [{ total: "251" }] });
  });

  it("keeps a partial safe write clamped and retryable when another Listing cannot pause", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_partial_a", "itm_partial");
    await seedActiveListing(pools.marketplace, services, "lst_partial_b", "itm_partial");
    let sellerWrites = 0;
    const pauseListing: typeof services.listings.pauseListing = async (params, eventContext) => {
      if (params.listingId === "lst_partial_b" && sellerWrites === 0) {
        sellerWrites += 1;
        await commandListing(pools.marketplace, services, "lst_partial_b", { type: "PauseListing", reason: "seller" });
        await commandListing(pools.marketplace, services, "lst_partial_b", publishListingCommand);
      }
      return services.listings.pauseListing(params, eventContext);
    };
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      pauseListing,
      readAuthoritativeListing: services.listings.readAuthoritativeListing,
      readInboundDarkPause: services.listings.readInboundDarkPause,
      endInboundDarkPause: services.listings.endInboundDarkPause,
      publishListing: services.listings.publishListing,
    });
    const input = {
      accountId: "acc_seller",
      connectionId: "connection-partial",
      runId: "run-partial",
      listingIds: ["lst_partial_a"],
    } as const;

    await expect(clamp.engage(input, context)).resolves.toEqual({
      kind: "recovery",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 1,
      recoveryListingCount: 1,
    });
    expect(await services.listings.loadListingState("lst_partial_a")).toMatchObject({
      status: "paused",
      pauseReason: "channel-inbound-dark",
    });
    expect((await services.listings.loadListingState("lst_partial_b")).status).toBe("active");
    await expect(
      pools.marketplace.query(
        `SELECT listing_id,state FROM marketplace_channel_inbound_clamps
          WHERE connection_id=$1 AND run_id=$2 ORDER BY listing_id`,
        [input.connectionId, input.runId],
      ),
    ).resolves.toMatchObject({
      rows: [{ listing_id: "lst_partial_a", state: "engaged" }],
    });

    await expect(clamp.engage(input, context)).resolves.toEqual({
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    });
    expect((await services.listings.loadListingState("lst_partial_b")).status).toBe("paused");
    const [owner] = await readOwners(pools.marketplace, "lst_partial_b");
    expect(owner).toMatchObject({
      state: "engaged",
      paused_stream_version: await streamVersion(pools.marketplace, "lst_partial_b"),
    });

    await expect(clamp.recover(input, context)).resolves.toMatchObject({ kind: "released", heldListingCount: 0 });
    expect((await services.listings.loadListingState("lst_partial_a")).status).toBe("active");
    expect((await services.listings.loadListingState("lst_partial_b")).status).toBe("active");
  });

  it("does not claim a Listing its seller paused just before the sync could", async () => {
    const services = createMarketplaceServices(pools.marketplace);
    await seedActiveListing(pools.marketplace, services, "lst_requested", "itm_shared");
    let paused = false;
    const clamp = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
      ...services.listings,
      pauseListing: async (params, eventContext) => {
        if (!paused) {
          paused = true;
          await commandListing(pools.marketplace, services, params.listingId, {
            type: "PauseListing",
            reason: "seller",
          });
        }
        return services.listings.pauseListing(params, eventContext);
      },
    });

    await expect(clamp.engage(rebuildRun, context)).resolves.toMatchObject({
      kind: "recovery",
      clampedListingCount: 0,
    });
    await expect(clamp.engage(rebuildRun, context)).resolves.toMatchObject({
      kind: "engaged",
      clampedListingCount: 0,
      recoveryListingCount: 0,
    });
    expect(await readOwners(pools.marketplace, "lst_requested")).toEqual([]);
    await clamp.recover(rebuildRun, context);
    expect(await services.listings.loadListingState("lst_requested")).toMatchObject({
      status: "paused",
      pauseReason: "seller",
    });
  });

  describe("a pause that another try or another sync may undo", () => {
    const listingId = "lst_shared_pause";
    const run = (name: string) => ({
      accountId: "acc_seller",
      connectionId: `connection-${name}`,
      runId: `run-${name}`,
      listingIds: [listingId],
    });
    type Listings = ReturnType<typeof createMarketplaceServices>["listings"];

    async function shared() {
      const pool = pools.marketplace;
      const services = createMarketplaceServices(pool);
      await seedActiveListing(pool, services, listingId, "itm_shared_pause");
      const { listings } = services;
      return {
        services,
        listings,
        clamp: services.channelInboundClamp,
        clampWith: (overrides: Partial<Listings>) =>
          createMarketplaceChannelInboundClampRuntime(pool, { ...listings, ...overrides }),
        status: async () => (await listings.loadListingState(listingId)).status,
        states: async () => (await readOwners(pool, listingId)).map((owner) => owner.state),
        /** The pause landed, and the process stopped before the run recorded it. */
        pauseUnrecorded: async (input: ReturnType<typeof run>) => {
          await services.channelInboundClamp.engage(input, context);
          await pool.query(
            `UPDATE marketplace_channel_inbound_clamps SET state='pending',paused_stream_version=NULL
              WHERE connection_id=$1 AND run_id=$2`,
            [input.connectionId, input.runId],
          );
        },
      };
    }

    it("shares a pause that another sync made and never recorded", async () => {
      const f = await shared();
      await f.pauseUnrecorded(run("a"));
      const version = await streamVersion(pools.marketplace, listingId);

      await expect(f.clamp.engage(run("b"), context)).resolves.toMatchObject({
        kind: "engaged",
        clampedListingCount: 1,
      });
      expect(await f.states()).toEqual(["engaged", "engaged"]);
      expect(await streamVersion(pools.marketplace, listingId)).toBe(version);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({
        kind: "released",
        retainedListingCount: 1,
      });
      expect(await f.status()).toBe("paused");
      await expect(f.clamp.recover(run("b"), context)).resolves.toMatchObject({
        kind: "released",
        retainedListingCount: 0,
      });
      expect(await f.status()).toBe("active");
    });

    it("is not done while it can't tell whether another sync's pause landed", async () => {
      const f = await shared();
      await f.pauseUnrecorded(run("a"));
      const unanswered = f.clampWith({
        pauseListing: async () => {
          throw Object.assign(new Error("synthetic unreadable receipt"), { code: "history_incomplete" });
        },
      });
      await expect(unanswered.engage(run("b"), context)).resolves.toMatchObject({
        kind: "recovery",
        clampedListingCount: 0,
        recoveryListingCount: 1,
      });
      expect(await f.states()).toEqual(["pending"]);
      await expect(f.clamp.engage(run("b"), context)).resolves.toMatchObject({ kind: "engaged" });
      expect(await f.states()).toEqual(["engaged", "engaged"]);
    });

    it("is not done when another sync pauses the listing while this one is reading it", async () => {
      const f = await shared();
      let raced = false;
      const late = f.clampWith({
        readAuthoritativeListing: async (params) => {
          if (!raced) {
            raced = true;
            await f.pauseUnrecorded(run("a"));
          }
          return f.listings.readAuthoritativeListing(params);
        },
      });
      await expect(late.engage(run("b"), context)).resolves.toMatchObject({ kind: "recovery" });
      await expect(late.engage(run("b"), context)).resolves.toMatchObject({ kind: "engaged", clampedListingCount: 1 });
      expect(await f.states()).toEqual(["engaged", "engaged"]);
    });

    it("is not done when an order moves another sync's pause while this one is reading it", async () => {
      const f = await shared();
      await f.clamp.engage(run("a"), context);
      const pause = (await f.listings.readInboundDarkPause({ accountId: "acc_seller", listingId }))!;
      // What a reader finds between the order and the moment the record follows it.
      await pools.marketplace.query(
        "UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1",
        [`marketplace.listing-${listingId}`],
      );
      const moved = f.clampWith({
        readAuthoritativeListing: async (params) => {
          const listing = await f.listings.readAuthoritativeListing(params);
          return { ...listing, version: pause.version + 1 } as typeof listing;
        },
        readInboundDarkPause: vi
          .fn()
          .mockRejectedValueOnce(new Error("synthetic read outage"))
          .mockResolvedValue({ ...pause, version: pause.version + 1 }),
      });
      await expect(moved.engage(run("b"), context)).resolves.toMatchObject({ kind: "recovery" });
    });

    it("takes over a pause that landed after the run that asked for it had ended", async () => {
      const f = await shared();
      const late = f.clampWith({
        pauseListing: async (params, eventContext) => {
          await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ kind: "released" });
          const paused = await f.listings.pauseListing(params, eventContext);
          await expect(f.clamp.engage(run("b"), context)).resolves.toMatchObject({
            kind: "engaged",
            clampedListingCount: 1,
          });
          return paused;
        },
      });
      await late.engage(run("a"), context);
      expect(await f.states()).toEqual(["engaged", "engaged"]);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ retainedListingCount: 1 });
      expect(await f.status()).toBe("paused");
      await expect(f.clamp.recover(run("b"), context)).resolves.toMatchObject({ kind: "released" });
      expect(await f.status()).toBe("active");
    });

    it("never pauses for a run whose record belongs to an overlapping try", async () => {
      const f = await shared();
      const gate = () => {
        let open = () => {};
        const opened = new Promise<void>((resolve) => (open = resolve));
        return { open, opened };
      };
      const secondHasRead = gate();
      const firstHasRecorded = gate();
      let waited = false;
      const second = f.clampWith({
        readAuthoritativeListing: async (params) => {
          const listing = await f.listings.readAuthoritativeListing(params);
          if (!waited) {
            waited = true;
            secondHasRead.open();
            await firstHasRecorded.opened;
          }
          return listing;
        },
      });
      const secondTries: ReturnType<typeof second.engage>[] = [];
      const first = f.clampWith({
        readAuthoritativeListing: async (params) => {
          const listing = await f.listings.readAuthoritativeListing(params);
          if (secondTries.length === 0) {
            // The price changes, and a second try starts from the new version.
            const { feeLocks } = await f.listings.loadListingState(listingId);
            await commandListing(pools.marketplace, f.services, listingId, {
              type: "UpdateListingPrice",
              priceAmount: "12.00",
              priceCurrencyCode: "USD",
              feeLocks,
            });
            secondTries.push(second.engage(run("a"), context));
            await secondHasRead.opened;
          }
          return listing;
        },
        pauseListing: async (params, eventContext) => {
          firstHasRecorded.open();
          await secondTries[0];
          return f.listings.pauseListing(params, eventContext);
        },
      });

      await expect(first.engage(run("a"), context)).resolves.toMatchObject({ kind: "recovery" });
      await expect(secondTries[0]).resolves.toMatchObject({ kind: "recovery" });

      // Off sale only with an owner that puts it back.
      expect([await f.status(), await f.states()]).toEqual(["active", []]);
      await expect(f.clamp.engage(run("a"), context)).resolves.toMatchObject({
        kind: "engaged",
        clampedListingCount: 1,
      });
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ kind: "released" });
      expect(await f.status()).toBe("active");
    });
  });

  describe("a listing whose units sell while a sync holds it paused", () => {
    const listingId = "lst_selling";
    const run = (name: string) => ({
      accountId: "acc_seller",
      connectionId: `connection-${name}`,
      runId: `run-${name}`,
      listingIds: [listingId],
    });
    const released = { kind: "released", releasedListingCount: 1, recoveryListingCount: 0, heldListingCount: 0 };

    async function selling(units: number) {
      const pool = pools.marketplace;
      const services = createMarketplaceServices(pool, {
        commercialTermsResolver: {
          resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
            accountId,
            accountType: "business",
            basisAmount: amount,
            marketplaceSalesFeeUnitAmount: "0.50",
            sellerNetUnitAmount: "9.50",
            scheduleId: "cts_test",
            agreementId: null,
            resolvedAt: "2026-10-28T00:00:00.000Z",
          }),
        } as never,
      });
      const { listings } = services;
      await seedActiveListing(pool, services, listingId, "itm_selling");
      let projected = await streamVersion(pool, listingId);
      const project = async () => {
        await projectListingEventsAfter(pool, listingId, projected);
        projected = await streamVersion(pool, listingId);
      };
      const setQuantity = async (quantityCap: number) => {
        const quote = await listings.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
        await listings.updateListingQuantityCap(
          {
            ...listingTestCommand("listing.update-quantity", { accountId: "acc_seller", listingId, quantityCap }),
            feeQuoteFingerprint: quote.fee_quote_fingerprint,
          },
          context,
        );
        await project();
      };
      if (units > 1) await setQuantity(units);
      return {
        services,
        clamp: services.channelInboundClamp,
        engage: async (input: ReturnType<typeof run>) => {
          const result = await services.channelInboundClamp.engage(input, context);
          await project();
          return result;
        },
        setQuantity,
        sell: async (orderId: string) => {
          await listings.sellListingQuantity({ listingId, orderId, units: 1 });
          await project();
        },
        cancel: async (orderId: string) => {
          await listings.returnListingQuantity({ listingId, orderId });
          await project();
        },
        pause: async () => {
          await listings.pauseListing(
            listingTestCommand("listing.pause", { accountId: "acc_seller", listingId }),
            context,
          );
          await project();
        },
        editPrice: async () => {
          const { feeLocks } = await listings.loadListingState(listingId);
          await listings.commandHandler({
            streamId: `marketplace.listing-${listingId}`,
            command: { type: "UpdateListingPrice", priceAmount: "12.00", priceCurrencyCode: "USD", feeLocks },
            context,
          });
          await project();
        },
        shown: async () => {
          const { status, pauseReason, pauseReasonBeforeSold, quantityCap } =
            await listings.loadListingState(listingId);
          return [status, pauseReason, pauseReasonBeforeSold, quantityCap];
        },
        states: async () => (await readOwners(pool, listingId)).map((owner) => owner.state),
      };
    }

    it("lets a sold-out listing go when the sync ends, and a new quantity then puts it on sale", async () => {
      const f = await selling(1);
      await f.engage(run("a"));
      await f.sell("ord_a");
      expect(await f.shown()).toEqual(["paused", "quantity-sold", "channel-inbound-dark", 1]);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", null, 1]);
      expect(await f.states()).toEqual(["released"]);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ examinedListingCount: 0 });
      await f.setQuantity(3);
      expect(await f.shown()).toEqual(["active", null, null, 3]);
    });

    it("puts a listing on sale with the quantity its seller set before the sync ended", async () => {
      const f = await selling(1);
      await f.engage(run("a"));
      await f.sell("ord_a");
      await f.setQuantity(3);
      expect(await f.shown()).toEqual(["paused", "channel-inbound-dark", null, 3]);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["active", null, null, 3]);
    });

    it.each(["before", "after"] as const)(
      "puts a listing on sale with units a cancelled order gave back %s the sync ended",
      async (when) => {
        const f = await selling(1);
        await f.engage(run("a"));
        await f.sell("ord_a");
        if (when === "before") await f.cancel("ord_a");
        await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
        if (when === "after") await f.cancel("ord_a");
        expect(await f.shown()).toEqual(["active", null, null, 1]);
      },
    );

    it("puts a partly sold listing on sale with what is left", async () => {
      const f = await selling(3);
      await f.engage(run("a"));
      await f.sell("ord_a");
      await expect(f.engage(run("a"))).resolves.toMatchObject({ kind: "engaged", clampedListingCount: 1 });
      await f.sell("ord_b");
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["active", null, null, 1]);
    });

    it("holds a listing that an order takes a unit from while the sync is starting", async () => {
      const f = await selling(2);
      const { listings } = f.services;
      const raced = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
        ...listings,
        pauseListing: async (params, eventContext) => {
          const paused = await listings.pauseListing(params, eventContext);
          await f.sell("ord_a");
          return paused;
        },
      });
      await expect(raced.engage(run("a"), context)).resolves.toMatchObject({ kind: "engaged", clampedListingCount: 1 });
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["active", null, null, 1]);
    });

    it("puts back a partly sold listing whose pause was never recorded", async () => {
      const f = await selling(2);
      await f.engage(run("a"));
      await pools.marketplace.query(
        "UPDATE marketplace_channel_inbound_clamps SET state='pending', paused_stream_version=NULL",
      );
      await f.sell("ord_a");
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["active", null, null, 1]);
    });

    it("keeps a pause of the seller's own", async () => {
      const f = await selling(1);
      await f.engage(run("a"));
      await f.sell("ord_a");
      await f.pause();
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", "seller", 1]);
      await f.setQuantity(2);
      expect(await f.shown()).toEqual(["paused", "seller", null, 2]);
    });

    it("lets a sold-out listing go whose price changed while the sync ran", async () => {
      const f = await selling(1);
      await f.engage(run("a"));
      await f.editPrice();
      await f.sell("ord_a");
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", null, 1]);
    });

    it.each([
      ["sold out", 1],
      ["partly sold", 2],
    ] as const)("holds a %s listing until the last of two syncs ends", async (_, units) => {
      const f = await selling(units);
      await f.engage(run("a"));
      await f.sell("ord_a");
      // The second sync starts after the sale and still finds the listing held.
      await expect(f.engage(run("b"))).resolves.toMatchObject({ kind: "engaged", clampedListingCount: 1 });
      const held = await f.shown();
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ ...released, retainedListingCount: 1 });
      expect(await f.shown()).toEqual(held);
      if (units === 1) {
        await f.setQuantity(1);
        expect(await f.shown()).toEqual(["paused", "channel-inbound-dark", null, 1]);
      }
      await expect(f.clamp.recover(run("b"), context)).resolves.toMatchObject({ ...released, retainedListingCount: 0 });
      expect(await f.shown()).toEqual(["active", null, null, 1]);
      expect(await f.states()).toEqual(["released", "released"]);
    });

    it("shares a held listing that sold a unit with a second sync while its page row is missing", async () => {
      const f = await selling(2);
      await f.engage(run("a"));
      await f.sell("ord_a");
      await pools.marketplace.query("DELETE FROM marketplace_listing_pages");
      await expect(f.clamp.engage(run("b"), context)).resolves.toMatchObject({
        kind: "engaged",
        clampedListingCount: 1,
      });
      expect(await f.states()).toEqual(["engaged", "engaged"]);
    });

    it("lets go of a listing its seller withdrew while the sync ran", async () => {
      const f = await selling(2);
      await f.engage(run("a"));
      await commandListing(pools.marketplace, f.services, listingId, { type: "WithdrawListing" });
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ heldListingCount: 0 });
      expect(await f.shown()).toEqual(["withdrawn", null, null, 2]);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ examinedListingCount: 0 });
    });

    it("puts a listing back on sale once a release that was refused can go through", async () => {
      const f = await selling(2);
      await f.engage(run("a"));
      const stock = (units: number) =>
        pools.marketplace.query("UPDATE marketplace_supply_items SET total_quantity=$1", [units]);
      const before = (await listingEventTypes(pools.marketplace, listingId)).length;
      await stock(0);
      for (let pass = 0; pass < 3; pass += 1) {
        await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({
          kind: "recovery",
          heldListingCount: 1,
        });
        expect(await f.shown()).toEqual(["paused", "channel-inbound-dark", null, 2]);
      }
      // What it needs is recorded once, however often it is asked.
      expect((await listingEventTypes(pools.marketplace, listingId)).slice(before)).toEqual([
        "marketplace.listing.evidence-requirements-refreshed",
      ]);
      await stock(2);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(["active", null, null, 2]);
    });

    it("leaves a listing off sale whose price its seller changed after a refused release", async () => {
      const f = await selling(2);
      await f.engage(run("a"));
      await pools.marketplace.query("UPDATE marketplace_supply_items SET total_quantity=0");
      await f.clamp.recover(run("a"), context);
      await f.editPrice();
      await pools.marketplace.query("UPDATE marketplace_supply_items SET total_quantity=2");
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject({ releasedListingCount: 0 });
      expect(await f.shown()).toEqual(["paused", "channel-inbound-dark", null, 2]);
    });

    it("finishes a release that stopped before it let the sold-out listing go", async () => {
      const f = await selling(1);
      await f.engage(run("a"));
      await f.sell("ord_a");
      const { listings } = f.services;
      const stopped = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
        ...listings,
        endInboundDarkPause: async (params, eventContext) => {
          await listings.endInboundDarkPause(params, eventContext);
          throw new Error("synthetic lost response");
        },
      });
      await expect(stopped.recover(run("a"), context)).resolves.toMatchObject({
        kind: "recovery",
        heldListingCount: 1,
      });
      const version = await streamVersion(pools.marketplace, listingId);
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await streamVersion(pools.marketplace, listingId)).toBe(version);
      await f.setQuantity(1);
      expect(await f.shown()).toEqual(["active", null, null, 1]);
    });

    it.each([
      ["the last unit", 1, ["paused", "quantity-sold", null, 1]],
      ["one of its units", 2, ["active", null, null, 1]],
    ] as const)("tries again when an order takes %s during the release", async (_, units, shown) => {
      const f = await selling(units);
      await f.engage(run("a"));
      const { listings } = f.services;
      const raced = createMarketplaceChannelInboundClampRuntime(pools.marketplace, {
        ...listings,
        publishListing: async (params, eventContext) => {
          await f.sell("ord_a");
          return listings.publishListing(params, eventContext);
        },
      });
      await expect(raced.recover(run("a"), context)).resolves.toMatchObject({ kind: "recovery", heldListingCount: 1 });
      await expect(f.clamp.recover(run("a"), context)).resolves.toMatchObject(released);
      expect(await f.shown()).toEqual(shown);
    });
  });
});

async function readOwners(pool: PgTransactionalPool, listingId: string) {
  const result = await pool.query<{
    connection_id: string;
    run_id: string;
    state: string;
    observed_stream_version: string | number;
    paused_stream_version: string | number | null;
  }>(
    `SELECT connection_id,run_id,state,observed_stream_version,paused_stream_version
       FROM marketplace_channel_inbound_clamps
      WHERE listing_id=$1
      ORDER BY connection_id,run_id`,
    [listingId],
  );
  return result.rows.map((row) => ({
    ...row,
    observed_stream_version: Number(row.observed_stream_version),
    paused_stream_version: row.paused_stream_version === null ? null : Number(row.paused_stream_version),
  }));
}

async function seedActiveListing(
  pool: PgTransactionalPool,
  services: ReturnType<typeof createMarketplaceServices>,
  listingId: string,
  inventoryItemId: string,
  accountId = "acc_seller",
) {
  const storageLocationId = `loc_channel_clamp_fixture_${accountId}`;
  await pool.query(
    `INSERT INTO marketplace_supply_locations
      (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived,updated_at)
     VALUES ($1,$2,'Channel clamp fixture','CHI','{}'::jsonb,false,now())
     ON CONFLICT (storage_location_id) DO NOTHING`,
    [storageLocationId, accountId],
  );
  await pool.query(
    `INSERT INTO marketplace_supply_items
      (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,graded_card,storage_location_id,
       total_quantity,acquisition_cost_amount,last_stream_version,updated_at)
     VALUES ($1,$2,'cat_test','cat_test::','[]'::jsonb,NULL,$3,100,NULL,1,now())
     ON CONFLICT (item_id) DO NOTHING`,
    [inventoryItemId, accountId, storageLocationId],
  );
  const created = await services.listings.commandHandler({
    streamId: `marketplace.listing-${listingId}`,
    command: createListingCommand(listingId, inventoryItemId, accountId),
    context: contextFor(accountId),
  });
  const published = await services.listings.commandHandler({
    streamId: `marketplace.listing-${listingId}`,
    expectedVersion: created.version,
    command: publishListingCommand,
    context: contextFor(accountId),
  });
  await pool.query(
    `INSERT INTO marketplace_listing_pages
      (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,
       price_currency_code,listing_stream_version,marketplace_sales_fee_unit_amount,seller_net_unit_amount,
       fee_quote_fingerprint,quantity_cap,evidence_requirements,status,updated_at)
     VALUES ($1,$2,$3,'cat_test','cat_test::','10.00','USD',$4,'1.00','9.00','fee_test',1,$5,'active',now())`,
    [listingId, accountId, inventoryItemId, published.version, JSON.stringify(evidenceRequirements)],
  );
}

async function commandListing(
  pool: PgTransactionalPool,
  services: ReturnType<typeof createMarketplaceServices>,
  listingId: string,
  command: MarketplaceListingCommand,
) {
  await services.listings.commandHandler({
    streamId: `marketplace.listing-${listingId}`,
    expectedVersion: await streamVersion(pool, listingId),
    command,
    context,
  });
}

async function streamVersion(pool: PgTransactionalPool, listingId: string) {
  const result = await pool.query<{ current_version: string | number }>(
    "SELECT current_version FROM event_store_streams WHERE stream_id=$1",
    [`marketplace.listing-${listingId}`],
  );
  return Number(result.rows[0]?.current_version);
}

async function projectListingEventsAfter(pool: PgTransactionalPool, listingId: string, projectedVersion: number) {
  const project = buildMarketplaceListingProjectionHandlers(pool);
  const result = await pool.query<{
    event_id: string;
    event_type: string;
    stream_id: string;
    stream_version: string | number;
    global_position: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT event_id,event_type,stream_id,stream_version,global_position::text,payload
       FROM event_store_events WHERE stream_id=$1 AND stream_version>$2 ORDER BY stream_version`,
    [`marketplace.listing-${listingId}`, projectedVersion],
  );
  for (const row of result.rows) {
    await project[row.event_type]!(
      buildTransportEvent(row.event_type, row.payload, {
        id: row.event_id,
        streamId: row.stream_id,
        streamVersion: Number(row.stream_version),
        globalPosition: row.global_position,
      }),
    );
  }
}

async function listingEventTypes(pool: PgTransactionalPool, listingId: string) {
  const result = await pool.query<{ event_type: string }>(
    "SELECT event_type FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
    [`marketplace.listing-${listingId}`],
  );
  return result.rows.map((row) => row.event_type);
}

const evidenceRequirements = {
  policyId: null,
  policyVersion: null,
  policyHash: "sha256:policy",
  evaluatedAt: "2026-09-10T12:00:00.000Z",
  requirementHash: "sha256:requirements",
  matchedRuleIds: [],
  explanationCodes: [],
  requirements: { minimumPhotoCount: 0, requiredSlots: [], sellerTrustRequirements: [], buyerAcknowledgment: "none" },
} as const;

const publishListingCommand = {
  type: "PublishListing",
  publishedAt: "2026-05-09T14:00:00.000Z",
  readiness: {
    ready: true,
    requirementHash: evidenceRequirements.requirementHash,
    unmetCodes: [],
    coverage: { complete: true, unmetCodes: [], slots: [], activePhotoCount: 0, minimumPhotoCount: 0 },
  },
} satisfies PublishListingCommand;

function createListingCommand(
  listingId: string,
  inventoryItemId: string,
  accountId = "acc_seller",
): CreateListingCommand {
  return {
    type: "CreateListing",
    listingId: listingId as never,
    accountId: accountId as never,
    inventoryItemId,
    catalogItemId: "cat_test",
    productId: "cat_test::" as never,
    itemLanguageCode: "en",
    itemTitle: "Test Card",
    itemSubtitle: null,
    selectedOptions: [],
    productSummary: null,
    productMeasureSnapshot: {
      catalogItemId: "cat_test",
      productId: "cat_test::",
      selectedOptions: [],
      measureVersion: "pm_test_v1",
      unitLengthInches: 3.5,
      unitWidthInches: 2.5,
      unitHeightInches: 0.01,
      unitWeightOunces: 0.1,
      physicalFlags: ["bendable"],
      stackBehavior: "stackable-thickness",
      source: "profile",
      confidence: "measured",
    },
    storageLocationName: "Main",
    shipFromCode: "CHI",
    shipFromAddress: {
      name: "Seller",
      company: null,
      line1: "1 Main St",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
      phone: null,
      email: null,
    },
    priceAmount: "10.00",
    priceCurrencyCode: "USD",
    feeLock: {
      unitCount: 1,
      terms: {
        marketplaceSalesFeePercentageBps: 500,
        marketplaceSalesFeeFixedAmount: "0.00",
        marketplaceSalesFeeCapAmount: "25.00",
        shippingAllowancePercentageBps: 500,
        termsScheduleId: "cts_standard",
        termsAgreementId: null,
        termsResolvedAt: "2026-09-10T12:00:00.000Z",
      },
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "9.00",
      feeQuoteFingerprint: "fee_test",
    },
    quantityCap: 1,
    evidenceRequirements,
  };
}

function contextFor(accountId: string): EventStoreContext {
  return {
    tenantId: context.tenantId,
    audit: { performedByUserId: context.audit.performedByUserId, forAccountId: accountId as never },
  };
}
