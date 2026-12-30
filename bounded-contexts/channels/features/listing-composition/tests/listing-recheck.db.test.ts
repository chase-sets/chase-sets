import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accountScopedWorkerContext } from "../../../support/runtime-support/worker-jobs";
import { testContext } from "../../connections/tests/test-support";
import { module as channelsModule } from "../../../index";
import { createChannelListingRecheck } from "../api/listing-recheck";
import { createChannelListingCompositionRuntime, type ChannelListingCompositionServices } from "../api/runtime";
import { createChannelCompositionProfileRegistry } from "../domain/canonical";
import {
  buildChannelMarketplaceDesiredStateReactionHandlers,
  buildChannelOwnedDesiredStateReactionHandlers,
} from "../integrations/reactions";
import { createUnavailableListingCompositionServices } from "./service-stub";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Channels DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const SETTLED = "channels.channel-listing-reconciliation.run-settled";
const ENQUEUED = "channels.channel-listing-reconciliation.run-enqueued";

describeDb("checking every listing of a connection again", () => {
  let pools: Readonly<Record<"channels", PgTransactionalPool>>;
  let services: ChannelListingCompositionServices;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["channels"], "channel_listing_recheck");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    services = compositionOver(createPostgresEventStore({ pool: pools.channels }));
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("checks one connection a pass, and none while that check still runs", async () => {
    await connection("a");
    await connection("b");
    const recheck = createRecheck();

    expect(await recheck()).toEqual({ connectionId: "a", due: 2 });
    expect(await recheck()).toBeNull();
    expect(await events()).toEqual([["a", ENQUEUED]]);

    await settle("a");
    expect(await recheck()).toEqual({ connectionId: "b", due: 1 });
    await settle("b");
    expect(await recheck()).toBeNull();
  });

  it("checks a connection again a day later, the one checked longest ago first", async () => {
    await connection("a");
    await connection("b");
    const recheck = createRecheck();
    for (const id of ["a", "b"]) {
      await recheck();
      await settle(id);
    }
    await age("a", "23 hours");
    await age("b", "25 hours");
    expect(await recheck()).toEqual({ connectionId: "b", due: 1 });
    await settle("b");
    await age("a", "2 hours");
    expect(await recheck()).toEqual({ connectionId: "a", due: 1 });
  });

  it("leaves out connections that are not active or were never set up to publish", async () => {
    await connection("paused", { status: "paused" });
    await connection("ended", { status: "disconnected" });
    await connection("new", { status: "pending-setup" });
    await connection("unset", { settings: false });
    expect(await createRecheck()()).toBeNull();
    expect(await events()).toEqual([]);
  });

  it("does not let one check that never ends hold back the others for good", async () => {
    await connection("a");
    await connection("b");
    const recheck = createRecheck();
    await recheck();
    await age("a", "59 minutes");
    expect(await recheck()).toBeNull();
    await age("a", "2 minutes");
    expect(await recheck()).toEqual({ connectionId: "b", due: 1 });
  });

  it("appends nothing to a listing that is as it should be", async () => {
    await connection("a");
    for (let index = 0; index < 3; index += 1) await listing(`listing-${index}`);
    const recheck = createRecheck();
    await recheck();
    await settle("a");
    const before = await listingEvents();
    expect(before).toBe(3);

    await age("a", "25 hours");
    await recheck();
    await settle("a");
    expect(await listingEvents()).toBe(before);
  });

  it.each([
    [
      "the run",
      "channels.channel-listing-reconciliation-scope-",
      () => services.enqueueChannelListingDesiredStateBackfill({ connectionId: "a" }, testContext),
    ],
    [
      "a listing on it",
      "channels.channel-listing-",
      () => services.recordChannelListingDesiredState({ connectionId: "a", listingId: "listing-1" }, testContext),
    ],
  ])("tries a page again when another change got to %s first", async (_, prefix, other) => {
    await connection("a");
    await listing("listing-1");
    await createRecheck()();
    const store = createPostgresEventStore({ pool: pools.channels });
    let raced = false;
    const racing = compositionOver({
      ...store,
      appendToStream: async (input) => {
        if (!raced && input.streamId.startsWith(prefix)) {
          raced = true;
          await other();
        }
        return store.appendToStream(input);
      },
    });
    const drain = buildChannelOwnedDesiredStateReactionHandlers(racing, { enqueueDesiredState: async () => null })[
      ENQUEUED
    ]!;
    const event = { ...signal, type: ENQUEUED, data: { runId: await runId("a") } } as never;

    await expect(drain(event)).rejects.toSatisfy(isTransientProjectionError);
    expect((await events()).map(([, type]) => type)).not.toContain(SETTLED);
    await drain(event);
    await settle("a");
    expect((await events()).at(-1)).toEqual(["a", SETTLED]);
    expect(await listingEvents()).toBe(1);
  });

  function createRecheck() {
    return createChannelListingRecheck({
      db: pools.channels,
      listingComposition: services,
      enabled: true,
      context: accountScopedWorkerContext,
    }).recheckNext;
  }
  function compositionOver(eventStore: ReturnType<typeof createPostgresEventStore>) {
    return createChannelListingCompositionRuntime({
      db: pools.channels,
      eventStore,
      profiles: createChannelCompositionProfileRegistry(),
    });
  }
  async function connection(
    id: string,
    options: Readonly<{ status?: string; settings?: boolean }> = {},
  ): Promise<void> {
    const status = options.status ?? "active";
    await pools.channels.query(
      `INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,
         created_at_instant,projection_updated_at,last_stream_version)
       VALUES ($1,'account-synthetic','synthetic-provider','sandbox',$2,now()::text,now(),now(),1)`,
      [id, status],
    );
    await pools.channels.query(
      `INSERT INTO channels_connection_facts
         (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
       VALUES ($1,'account-synthetic','synthetic-provider','sandbox',$2,now(),1)`,
      [id, status],
    );
    if (options.settings ?? true)
      await pools.channels.query(
        `INSERT INTO channels_connection_publication_settings (connection_id,title_prefix,title_suffix,
           description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
         VALUES ($1,'','','','[]'::jsonb,'[]'::jsonb,now(),1)`,
        [id],
      );
  }
  async function listing(id: string): Promise<void> {
    await pools.channels.query(
      `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
          selected_options,selected_option_key,listing_status,pause_reason,item_title,item_subtitle,product_summary,
          graded_card,updated_at,listing_stream_version)
       VALUES ($1,'account-synthetic',$2,$3,'20.00','USD',1,'[]'::jsonb,'','active',NULL,'Synthetic',NULL,NULL,NULL,
         now(),1)`,
      [id, `item-${id}`, `catalog-${id}`],
    );
  }
  async function runId(connectionId: string): Promise<string> {
    const result = await pools.channels.query<{ run_id: string }>(
      `SELECT payload->>'runId' AS run_id FROM event_store_events
       WHERE event_type=$1 AND payload->>'connectionId'=$2 ORDER BY global_position DESC LIMIT 1`,
      [ENQUEUED, connectionId],
    );
    return result.rows[0]!.run_id;
  }
  async function settle(connectionId: string): Promise<void> {
    const id = await runId(connectionId);
    for (let page = 0; page < 10; page += 1)
      await services.drainChannelListingDesiredStateReconciliation({ runId: id, limit: 2 }, testContext);
  }
  /** Moves everything recorded for a connection's checks into the past. */
  async function age(connectionId: string, by: string): Promise<void> {
    await pools.channels.query(
      `UPDATE event_store_events SET recorded_at=recorded_at-$2::interval WHERE stream_id IN
         (SELECT stream_id FROM event_store_events WHERE event_type=$3 AND payload->>'connectionId'=$1)`,
      [connectionId, by, ENQUEUED],
    );
  }
  async function events(): Promise<readonly (readonly [string, string])[]> {
    const result = await pools.channels.query<{ connection_id: string; event_type: string }>(
      `SELECT first.payload->>'connectionId' AS connection_id,event.event_type FROM event_store_events event
       JOIN event_store_events first ON first.stream_id=event.stream_id AND first.stream_version=1
       WHERE event.stream_id LIKE 'channels.channel-listing-reconciliation-scope-%' ORDER BY event.global_position`,
    );
    return result.rows.map((row) => [row.connection_id, row.event_type] as const);
  }
  async function listingEvents(): Promise<number> {
    const result = await pools.channels.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM event_store_events WHERE event_type LIKE 'channels.channel-listing.%'",
    );
    return result.rows[0]!.count;
  }
});

const signal = {
  tenantId: testContext.tenantId,
  audit: testContext.audit,
  trace: undefined,
};

describe("a change that another one got ahead of", () => {
  const conflict = async () => ({ kind: "refused", code: "stream-version-conflict" }) as const;
  const db = { query: async () => ({ rows: [{ connection_id: "a" }], rowCount: 1 }) } as never;

  it("is handled again for a listing", async () => {
    const handlers = buildChannelMarketplaceDesiredStateReactionHandlers(db, {
      ...createUnavailableListingCompositionServices(),
      recordChannelListingDesiredState: conflict,
    });
    await expect(
      handlers["marketplace.listing.price-updated"]!({
        ...signal,
        type: "marketplace.listing.price-updated",
        streamId: "marketplace.listing-one",
        data: {},
      } as never),
    ).rejects.toSatisfy(isTransientProjectionError);
  });

  it("is handled again for a run", async () => {
    const handlers = buildChannelOwnedDesiredStateReactionHandlers(
      {
        ...createUnavailableListingCompositionServices(),
        enqueueChannelListingDesiredStateReconciliation: conflict,
      },
      { enqueueDesiredState: async () => null },
    );
    await expect(
      handlers["channels.connection.resumed"]!({
        ...signal,
        type: "channels.connection.resumed",
        data: { connectionId: "a" },
      } as never),
    ).rejects.toSatisfy(isTransientProjectionError);
  });

  it("is left alone when it was refused for another reason", async () => {
    const handlers = buildChannelMarketplaceDesiredStateReactionHandlers(db, {
      ...createUnavailableListingCompositionServices(),
      recordChannelListingDesiredState: async () => ({ kind: "refused", code: "unknown-link" }) as const,
    });
    await handlers["marketplace.listing.price-updated"]!({
      ...signal,
      type: "marketplace.listing.price-updated",
      streamId: "marketplace.listing-one",
      data: {},
    } as never);
  });
});
