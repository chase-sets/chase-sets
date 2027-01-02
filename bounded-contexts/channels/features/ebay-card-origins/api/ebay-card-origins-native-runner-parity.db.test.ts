import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import {
  createMarketplaceChannelInboundClampCapability,
  type MarketplaceServices,
} from "@chase-sets/marketplace/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn, type EbayAnswer } from "../../ebay-connection/tests/ebay-stand-in";
import {
  DIED,
  alike,
  all,
  cursorOf,
  damageCredential,
  dueIn,
  elsewhere,
  everyRow,
  foldConnection,
  leased,
  mirrorSchemas,
  readFixture,
  requestText,
  scheduleOf,
  schemaPool,
  searched,
  sellerContext,
  sellerOf,
  until,
  withProbe,
  type Elsewhere,
  type Pass,
} from "../../ebay-connection/tests/native-parity-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { ebayCardOriginsWaitingSql } from "../read-model/waiting-cards";

const name = "channels_ebay_card_origins_parity";
const job = "channels.ebay-card-origins";
const intervalMs = 30_000;
const roles = [
  "ebay_card_origins_target_writer",
  "ebay_card_origins_lease_writer",
  "ebay_card_origins_marketplace_writer",
] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_card_origins_native",
  "ebay_card_origins_control",
  "ebay_card_origins_native_marketplace",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_marketplace",
] as const;
type Side = Readonly<Record<"channels" | "control" | "market", PgTransactionalPool>>;
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keyring = {
  activeKeyId: "sealed",
  keys: new Map([
    ["sealed", randomBytes(32)],
    [ebaySubjectRootKeyId, randomBytes(32)],
  ]),
};

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "channels-ebay-card-origins-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const databases = schemas.map((schema) => schemaPool(raw, schema));
  const side = (from: number): Side => ({
    channels: databases[from]!,
    control: databases[from + 1]!,
    market: databases[from + 2]!,
  });
  const [native, inc] = [side(0), side(3)];
  for (const { channels: target, control, market } of [native, inc]) {
    // Both contexts' whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(marketplaceModule, market);
    await control.query(platformControlPlaneSchemaSql);
    await market.query(
      "INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture') ON CONFLICT DO NOTHING",
    );
  }
  await native.channels
    .query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_card_origins_native TO ebay_card_origins_target_writer;
        GRANT INSERT,UPDATE,DELETE ON channels_ebay_card_origins TO ebay_card_origins_target_writer;
        GRANT UPDATE ON channel_connections,channels_ebay_seller_bindings TO ebay_card_origins_target_writer;
        GRANT INSERT ON channels_ebay_order_reads,event_store_events TO ebay_card_origins_target_writer;
        GRANT INSERT,UPDATE ON channels_ebay_listing_census_reservations,channel_connection_health,channel_connection_attention,
          event_store_streams TO ebay_card_origins_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_card_origins_target_writer`);
  await native.market
    .query(`GRANT SELECT ON marketplace_listing_pages,marketplace_supply_items,marketplace_supply_locations,marketplace_supply_holds,
          platform_policy_documents,platform_policy_document_history,marketplace_catalog_items,marketplace_account_pages,
          event_projection_group_generations,event_subscription_checkpoints,event_projection_recovery_markers,
          event_subscription_applications,event_projection_blocked_streams,event_configuration_store_identity TO ebay_card_origins_marketplace_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON marketplace_channel_inbound_clamps TO ebay_card_origins_marketplace_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO ebay_card_origins_marketplace_writer;
        GRANT SELECT,INSERT ON event_store_events TO ebay_card_origins_marketplace_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO ebay_card_origins_marketplace_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_card_origins_marketplace_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_card_origins_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_card_origins_lease_writer`);
  return { native, inc, passwords };
}

/** What a deployment has: an application, unless it lacks one, and whether its commits are told of. */
type Host = Readonly<{ application?: false; wakes?: true }>;

/** The worker's own services over one side's databases. */
function composed({ channels: target, market }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  const marketplace = marketplaceModule.createServices(createProjectionAwarePool(market), {});
  const services = channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("unexpected call");
    },
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: keyring,
    marketplaceChannelInboundClamp: createMarketplaceChannelInboundClampCapability(true, () => marketplace),
  });
  return { channels: services, marketplace };
}

/** One run of the incumbent's job in a process of its own, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayCardOriginRunners({
    services: { channels: composed(side, host).channels },
    controlPlane: createPostgresPlatformControlPlane(side.control),
  });
  expect(others).toEqual([]);
  // Without an application the worker has no such job.
  if (!runner) return "no job";
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-card-origins-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

/** eBay as this job knows it: it only searches a seller's listings. */
async function startEbay() {
  const shops = new Map<string, readonly Elsewhere[]>();
  /** How many listings eBay names at once, for a seller who does not get all of them. */
  const paged = new Map<string, number>();
  const refuses = new Map<string, Readonly<{ answer: EbayAnswer; from?: string }>>();
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    if (method !== "POST" || url.pathname !== "/graphql") return undefined;
    const [who, said] = [sellerOf(headers), JSON.parse(body) as unknown];
    const refused = refuses.get(who);
    if (refused && cursorOf(said) === refused.from) return [who, refused.answer];
    return [who, { gives: searched(shops.get(who) ?? [], said, paged.get(who)) }];
  });
  return { ...ebay, shops, paged, refuses };
}

const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
// What a store decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = { event_store_events: ["global_position"] };

/** A card that was added from an eBay listing, and its one listing here unless it says otherwise. */
type Card = Readonly<{
  /** Since when its eBay listing is gone, was managed, and was answered by the seller, in minutes. */
  missing?: number;
  managed?: number;
  confirmed?: number;
  /** Whether Chase Sets manages it on eBay now. */
  linked?: true;
  /** How many of its item there are. */
  stock?: number;
  /** Whether it was never put on sale here. */
  draft?: true;
  /** Whether only Channels knows its listing. */
  unheard?: true;
  /** When its eBay listing last sold, in minutes. */
  sold?: number;
  /** Whether it was added within the last day. */
  today?: true;
  /** Whether Inventory has none of it. */
  gone?: true;
  /** How many eBay shows of it. It shows none of the others. */
  there?: number | null;
}>;
type ListingCommand = Parameters<MarketplaceServices["listings"]["commandHandler"]>[0]["command"];

const config = readFixture("CHANNELS_EBAY_CARD_ORIGINS", name);
it.skipIf(!config)(
  "keeps cards off sale natively whose eBay listing is gone, with the incumbent's pauses, returns, waits and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay card origins fixture");
    // The incumbent writes a line for each card it could not settle, and for a look that did not finish.
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const passes = new Map<Side, readonly Pass[]>([native, inc].map((side) => [side, []]));
      /** Whose pass is asking eBay. */
      let asking: Side = native;
      const timed = async <T>(side: Side, work: () => Promise<T>) => {
        const start = Date.now();
        asking = side;
        try {
          return await work();
        } finally {
          passes.set(side, [...passes.get(side)!, [start, Date.now()]]);
        }
      };
      const began = Date.now();
      const ago = (minutes: number) => new Date(began - minutes * 60_000).toISOString();
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirrorSchemas(pools.admin, [
          ["incumbent_channels", "ebay_card_origins_native"],
          ["incumbent_marketplace", "ebay_card_origins_native_marketplace"],
        ]);
        passes.set(native, passes.get(inc)!);
      };

      const evidenceRequirements = {
        policyId: null,
        policyVersion: null,
        policyHash: "sha256:policy",
        evaluatedAt: ago(4320),
        requirementHash: "sha256:requirements",
        matchedRuleIds: [],
        explanationCodes: [],
        requirements: {
          minimumPhotoCount: 0,
          requiredSlots: [],
          sellerTrustRequirements: [],
          buyerAcknowledgment: "none",
        },
      } as const;
      const feeLock = {
        unitCount: 1,
        terms: {
          marketplaceSalesFeePercentageBps: 500,
          marketplaceSalesFeeFixedAmount: "0.00",
          marketplaceSalesFeeCapAmount: "25.00",
          shippingAllowancePercentageBps: 500,
          termsScheduleId: "cts_standard",
          termsAgreementId: null,
          termsResolvedAt: ago(4320),
        },
        marketplaceSalesFeeUnitAmount: "1.00",
        sellerNetUnitAmount: "9.00",
        feeQuoteFingerprint: "fee",
      };
      const commanded = async (side: Side, seller: string, id: string, command: ListingCommand) => {
        const streamId = "marketplace.listing-" + id;
        const [{ version } = { version: 0 }] = await all(
          side.market,
          "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id=$1",
          [streamId],
        );
        const known = Number(version) > 0 ? { expectedVersion: Number(version) } : {};
        return composed(side).marketplace.listings.commandHandler({
          streamId,
          ...known,
          command,
          context: sellerContext("acc_" + seller),
        });
      };
      const publish: ListingCommand = {
        type: "PublishListing",
        publishedAt: ago(4320),
        readiness: {
          ready: true,
          requirementHash: evidenceRequirements.requirementHash,
          unmetCodes: [],
          coverage: { complete: true, unmetCodes: [], slots: [], activePhotoCount: 0, minimumPhotoCount: 0 },
        },
      };
      /** Channels' own copy of a listing, as its Marketplace facts first tell it. */
      const fact = (seller: string, item: string, id: string, status: string) =>
        inc.channels.query(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
            VALUES ($1,$2,$3,'card',1,'[]','',$4,$5,1)`,
          [id, "acc_" + seller, item, status, ago(4320)],
        );
      /** A listing of an item, on sale here unless it is a draft. */
      const listed = async (seller: string, item: string, id: string, { stock = 3, draft }: Card = {}) => {
        const account = "acc_" + seller;
        const { market } = inc;
        await market.query(
          `INSERT INTO marketplace_supply_locations
            (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived,updated_at)
            VALUES ($1,$2,'Shelf','CHI','{}',false,$3) ON CONFLICT DO NOTHING`,
          ["shelf-" + seller, account, ago(4320)],
        );
        await market.query(
          `INSERT INTO marketplace_supply_items
            (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,total_quantity,last_stream_version,updated_at)
            VALUES ($1,$2,'card','card::','[]',$3,$4,1,$5) ON CONFLICT DO NOTHING`,
          [item, account, "shelf-" + seller, stock, ago(4320)],
        );
        const product = { catalogItemId: "card", productId: "card::", selectedOptions: [] };
        let { version } = await commanded(inc, seller, id, {
          type: "CreateListing",
          listingId: id as never,
          accountId: account as never,
          inventoryItemId: item,
          catalogItemId: "card" as never,
          productId: "card::" as never,
          itemLanguageCode: "en",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          productMeasureSnapshot: {
            ...product,
            measureVersion: "v1",
            unitLengthInches: 3.5,
            unitWidthInches: 2.5,
            unitHeightInches: 0.01,
            unitWeightOunces: 0.1,
            physicalFlags: ["bendable"],
            stackBehavior: "stackable-thickness",
            source: "profile",
            confidence: "measured",
          },
          storageLocationName: "Shelf",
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
          feeLock,
          quantityCap: 1,
          evidenceRequirements,
        });
        if (!draft) ({ version } = await commanded(inc, seller, id, publish));
        await market.query(
          `INSERT INTO marketplace_listing_pages
            (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,listing_stream_version,
              marketplace_sales_fee_unit_amount,seller_net_unit_amount,fee_quote_fingerprint,quantity_cap,evidence_requirements,status,updated_at)
            VALUES ($1,$2,$3,'card','card::','10.00','USD',$4,'1.00','9.00','fee',1,$5,$6,$7)`,
          [id, account, item, version, JSON.stringify(evidenceRequirements), draft ? "draft" : "active", ago(4320)],
        );
        await fact(seller, item, id, draft ? "draft" : "active");
      };
      /** A seller whose eBay account is known here, and connected unless it says otherwise. */
      const seller = (who: string, connected = true) =>
        inc.channels.query(
          `INSERT INTO channels_ebay_seller_bindings
            (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,ciphertext,tag,current_connection_id,credential_reference,capabilities)
            VALUES ($1,$2,'sandbox',$3,'root',decode(repeat('00',12),'hex'),'\\x00',decode(repeat('00',16),'hex'),$4,$5,'{}')`,
          [
            "binding-" + who,
            "acc_" + who,
            "v1:ebay-subject-root-v1:" + Buffer.from(who).toString("hex").padStart(64, "0"),
            connected ? "connection-" + who : null,
            connected ? "credential-" + who : null,
          ],
        );
      const itemOf = (who: string, card: string) => who + "-" + card;
      const listingOf = (who: string, card: string) => "lst_" + itemOf(who, card);
      /** The number eBay gave a card's listing there. */
      const numbers = new Map<string, string>();
      const numberOf = (who: string, card: string) => {
        const item = itemOf(who, card);
        if (!numbers.has(item)) numbers.set(item, String(110_000_000_000 + numbers.size));
        return numbers.get(item)!;
      };
      /** Who signed in at eBay. The others are known here and no more. */
      const signedIn = new Map<string, Readonly<{ connectionId: string; bindingId: string }>>();
      const connectionOf = (who: string) => signedIn.get(who)?.connectionId ?? "connection-" + who;
      const bindingOf = (who: string) => signedIn.get(who)?.bindingId ?? "binding-" + who;
      /** A seller signs in at eBay and sells from one place of theirs. */
      const connected = async (who: string) => {
        const accountId = "acc_" + who;
        ebay.grants({ subject: "subject-" + who, refresh: "refresh-" + who });
        const ebayConnection = composed(inc).channels.ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(accountId, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(accountId, state, "code", sellerContext(accountId));
        await createEbaySellerSetupRuntime({
          db: inc.channels,
          eventStore: createPostgresEventStore({ pool: inc.channels }),
          ebayConnection,
          read: setupRead,
          storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
        }).select({ accountId, connectionId }, choice(0), sellerContext(accountId));
        await foldConnection(inc.channels, connectionId);
        const [binding] = await all(
          inc.channels,
          "SELECT binding_id AS id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
          [connectionId],
        );
        signedIn.set(who, { connectionId, bindingId: String(binding!.id) });
      };
      const linked = (who: string, card: string) =>
        inc.channels.query(
          `INSERT INTO channels_ebay_sale_links
            (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from)
            VALUES ($1,$2,'sku',$3,$4,$5,$6,$6)`,
          [connectionOf(who), numberOf(who, card), "acc_" + who, listingOf(who, card), itemOf(who, card), ago(60)],
        );
      /** Cards of a seller that were added from eBay, each due since an hour. */
      const added = async (who: string, cards: Readonly<Record<string, Card>>) => {
        for (const [card, about] of Object.entries(cards)) {
          const at = (minutes?: number) => (minutes === undefined ? null : ago(minutes));
          await inc.channels.query(
            `INSERT INTO channels_ebay_card_origins
              (account_id,item_id,binding_id,external_listing_id,added_at,missing_at,managed_at,confirmed_at,retry_at,sold_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              "acc_" + who,
              itemOf(who, card),
              bindingOf(who),
              numberOf(who, card),
              ago(about.today ? 1200 : 2880),
              at(about.missing),
              at(about.managed),
              at(about.confirmed),
              ago(60),
              at(about.sold),
            ],
          );
          if (signedIn.has(who))
            await inc.channels.query(
              `INSERT INTO channels_inventory_item_facts
                (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version) VALUES ($1,$2,'card',$3,$4,1)`,
              [itemOf(who, card), "acc_" + who, about.gone ? 0 : 1, ago(4320)],
            );
          const { there } = about;
          if (there !== undefined)
            ebay.shops.set(who, [
              ...(ebay.shops.get(who) ?? []),
              elsewhere(numberOf(who, card), card + " on eBay", { quantity: there }),
            ]);
          if (about.linked) await linked(who, card);
          if (about.unheard) await fact(who, itemOf(who, card), listingOf(who, card), "active");
          else await listed(who, itemOf(who, card), listingOf(who, card), about);
        }
      };
      /** Channels hears what became of every listing. */
      const heardOf = async (...sides: readonly Side[]) => {
        for (const side of sides) {
          const { listings } = composed(side).marketplace;
          for (const { id, account } of await all(
            side.channels,
            "SELECT listing_id AS id,account_id AS account FROM channels_listing_publication_facts",
          )) {
            const listing = await listings.readAuthoritativeListing({
              accountId: String(account),
              listingId: String(id),
            });
            if (listing.kind === "present")
              await side.channels.query(
                "UPDATE channels_listing_publication_facts SET listing_status=$2 WHERE listing_id=$1",
                [id, listing.state.status],
              );
          }
        }
      };
      /** So much time has passed. */
      const later = async (side: Side, seconds: number) => {
        await side.channels.query(
          "UPDATE channels_ebay_card_origins SET retry_at=retry_at-make_interval(secs=>$1),held_at=held_at-make_interval(secs=>$1)",
          [seconds],
        );
      };
      const answered = (side: Side, who: string, ...cards: readonly string[]) =>
        side.channels.query(
          "UPDATE channels_ebay_card_origins SET confirmed_at=now(),retry_at=now(),attempts=0 WHERE item_id=ANY($1)",
          [cards.map((card) => itemOf(who, card))],
        );
      /** Their eBay listings are gone once more. */
      const missed = (side: Side, who: string, ...cards: readonly string[]) =>
        side.channels.query(
          "UPDATE channels_ebay_card_origins SET missing_at=now(),confirmed_at=NULL,retry_at=now(),attempts=0 WHERE item_id=ANY($1)",
          [cards.map((card) => itemOf(who, card))],
        );
      /** Ends a seller's part: nothing of theirs is due any more. */
      const settled = async (...sides: readonly Side[]) => {
        for (const side of sides)
          await side.channels.query("UPDATE channels_ebay_card_origins SET retry_at=retry_at+interval '1000 days'");
      };

      /** How each card of a seller stands on one side after its last pass, those that say the same together. */
      const stands = async (side: Side, who: string) => {
        const cards = await all(
          side.channels,
          `SELECT item_id AS id,cardinality(hold_ids) AS pauses,held_at IS NOT NULL AS held,retry_at AS due
            FROM channels_ebay_card_origins WHERE account_id=$1 ORDER BY item_id`,
          ["acc_" + who],
        );
        const said = new Map<string, string[]>();
        for (const { id, pauses, held, due } of cards) {
          const last = await all(
            side.market,
            `SELECT substr(made.stream_id,21) AS id,split_part(event.event_type,'.',3) AS is,
                (SELECT string_agg(clamp.state,'+' ORDER BY clamp.created_at,clamp.run_id) FROM marketplace_channel_inbound_clamps clamp
                  WHERE clamp.listing_id=substr(made.stream_id,21)) AS runs
              FROM event_store_events made CROSS JOIN LATERAL (SELECT event_type FROM event_store_events
                WHERE stream_id=made.stream_id ORDER BY stream_version DESC LIMIT 1) event
              WHERE made.event_type='marketplace.listing.created' AND made.payload->>'inventoryItemId'=$1 ORDER BY 1`,
            [id],
          );
          const text = [
            last.map(({ is, runs }) => String(is) + (runs ? " (" + String(runs) + ")" : "")).join(" and ") || "unheard",
            Number(pauses) ? String(pauses) + (held ? " made" : " asked") : "",
            (due as Date).getTime() > Date.now() + 86_400_000 * 100 ? "" : dueIn(passes.get(side)!.at(-1)!, due),
          ]
            .filter(Boolean)
            .join(", ");
          said.set(text, [...(said.get(text) ?? []), String(id).slice(who.length + 1)]);
        }
        return [...said].map(
          ([text, names]) => (names.length > 4 ? names.length + " cards" : names.join("+")) + ": " + text,
        );
      };
      /** What the looks at a seller's eBay listings left. */
      const looked = async (side: Side, who: string) => {
        const [binding] = await all(
          side.channels,
          `SELECT cards_check_due_at AS due,cards_read_at IS NOT NULL AS read,
              (SELECT string_agg(used||' of '||calls,'+' ORDER BY reserved_at) FROM channels_ebay_listing_census_reservations
                WHERE binding_id='cards:'||binding.binding_id) AS calls,
              (SELECT count(*)::int FROM channels_ebay_order_reads reads WHERE reads.account_id=binding.account_id) AS orders
            FROM channels_ebay_seller_bindings binding WHERE binding.account_id=$1`,
          ["acc_" + who],
        );
        const { due, read, calls, orders } = binding!;
        const cards = new Map<string, string[]>();
        for (const { id, is } of await all(
          side.channels,
          `SELECT item_id AS id,CASE WHEN missing_at IS NULL THEN 'not missing' ELSE 'missing' END
              ||CASE WHEN seen_at IS NULL THEN '' ELSE ' seen' END||CASE WHEN managed_at IS NULL THEN '' ELSE ' managed' END
              ||CASE WHEN confirmed_at IS NULL THEN '' ELSE ' answered' END AS is
            FROM channels_ebay_card_origins WHERE account_id=$1 ORDER BY item_id`,
          ["acc_" + who],
        ))
          cards.set(String(is), [...(cards.get(String(is)) ?? []), String(id).slice(who.length + 1)]);
        return [
          [
            who,
            due ? "looks " + dueIn(passes.get(side)!.at(-1)!, due) : "never looks",
            read ? "read" : "",
            calls ? "calls " + String(calls) : "",
            orders ? "orders are read" : "",
          ]
            .filter(Boolean)
            .join(", "),
          ...[...cards].map(([is, names]) => names.join("+") + " " + is),
        ];
      };
      // Each side names its pauses itself. They are told apart by which one of its card each is.
      const pauses = new Map<string, string>();
      const plain = (text: string) =>
        text
          .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, (id) => pauses.get(id) ?? id)
          .replace(/(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{48}|[0-9a-f]{32})(?![0-9a-f])/gu, "digest");
      const kept = async (side: Side) => {
        for (const { id, named } of await all(
          side.channels,
          `SELECT pause.id::text AS id,'pause '||pause.n||' of '||origin.item_id AS named
            FROM channels_ebay_card_origins origin CROSS JOIN LATERAL unnest(origin.hold_ids) WITH ORDINALITY pause(id,n)`,
        ))
          pauses.set(String(id), String(named));
        const market = await everyRow(side.market, decided, plain);
        // A listing that goes back on sale has the same events in both, in two orders. See the crate's README.
        const [{ n } = { n: 0 }] = await all(side.market, "SELECT count(*)::int AS n FROM event_store_events");
        const rows = market.slice(0, market.length - Number(n));
        return [...(await everyRow(side.channels, decided, plain)), ...rows, ...market.slice(rows.length).sort()];
      };
      /** What the incumbent kept may be `older`: from the pass before. */
      const same = async (tag: string, older = false) => {
        const others = passes.get(inc)!;
        const since = others.map(([start, end], k): Pass => [older && k ? others[k - 1]![0] : start, end]);
        alike(tag, [await kept(native), await kept(inc)], [passes.get(native)!, since]);
      };

      const comeDue = async (...sides: readonly Side[]) => {
        for (const { control } of sides)
          await control.query(
            `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
              WHERE runner_name=$1 AND next_run_at>now()`,
            [job],
          );
      };
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.filter(Boolean).join(" | "));
        console.info(said.at(-1));
      };
      const heard: string[] = [];
      const { id: client, secret, ruName } = application;
      const sealing = JSON.stringify({
        activeKeyId: keyring.activeKeyId,
        keys: [...keyring.keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      const inputOf = (host: Host = {}) => ({
        interval: intervalMs,
        owner: "ebay-card-origins-native",
        base: ebay.base,
        ...(host.application === false ? {} : { client, secret, ruName }),
        ...(host.wakes ? { wakes: true } : {}),
        keyring: sealing,
      });
      const logins = (["target", "control", "marketplace"] as const).map(
        (input, i) => [input, roles[i]!, passwords[i]!] as const,
      );
      await withProbe({ fixture: config, logins, inputOf, heard }, async (probe, kill) => {
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        /** The native job's pass. The worker leaves one out when nothing waits, so whatever it takes up was found. */
        const ours = async (host: Host = {}, happens = nothing) => {
          const waits = await all(native.channels, ebayCardOriginsWaitingSql);
          const ran = await timed(native, () => happens(native, () => probe(host)));
          expect(waits.length > 0 || ran === "not due" || ran.startsWith("ran 0 ")).toBe(true);
          return ran;
        };
        const theirs = (host: Host = {}, happens = nothing) =>
          timed(inc, () => happens(inc, () => incumbent(inc, host)));
        const about = async (who: string) => (who ? await stands(native, who) : []);
        /** The native job and the incumbent's over the same rows. */
        const pass = async (tag: string, who = "", host: Host = {}, happens = nothing) => {
          await copy();
          await comeDue(native, inc);
          const ran = await ours(host, happens);
          const processed = await theirs(host, happens);
          await same(tag);
          const schedule = await scheduleOf(native.control, job);
          if (ran !== "not due") expect(schedule, tag).toBe(await scheduleOf(inc.control, job));
          note(tag, ran, schedule, processed, ...(await about(who)));
        };
        /** The native job by itself, over what it kept itself. */
        const alone = async (tag: string, who: string, happens = nothing) => {
          await comeDue(native);
          const ran = await ours({}, happens);
          note(tag, ran, await scheduleOf(native.control, job), ...(await about(who)));
        };

        // a: when there is a pass at all.
        await copy();
        expect(await all(native.channels, ebayCardOriginsWaitingSql)).toEqual([]);
        await pass("a-nobody");
        await seller("a");
        await added("a", { gone: { missing: 30 } });
        await copy();
        const contended = await leased(native.control, "job:" + job, "another-worker", () => probe());
        note("a-contended", contended, ...(await about("a")));
        await pass("a-without-an-application", "a", { application: false });
        await pass("a-first", "a");
        note("a-not-due", await ours(), await theirs());
        await settled(inc);
        console.info("a: schedule");

        // b: what the sweep forgets and notes.
        await seller("b");
        await seller("b-closed");
        await seller("b-left", false);
        await added("b-closed", { gone: { missing: 30, unheard: true } });
        await added("b-left", { answered: { missing: 30, confirmed: 20 } });
        await inc.channels.query("INSERT INTO channels_ebay_closed_accounts VALUES ('acc_b-closed')");
        await inc.channels.query(
          `UPDATE channels_ebay_seller_bindings SET subject_fingerprint=NULL,subject_key_id=NULL,iv=NULL,ciphertext=NULL,tag=NULL
            WHERE binding_id='binding-b-left'`,
        );
        for (const card of ["noted", "noted-managed", "waiting"])
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_stock
              (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,storage_location_id,status,item_id,draft_id,position,updated_at)
              VALUES ('connection-b',$1,'acc_b','{}','card','grade','shelf-b',$2,$3,$4,1,$5)`,
            [
              numberOf("b", card),
              card === "waiting" ? "waiting" : "added",
              card === "waiting" ? null : itemOf("b", card),
              card === "waiting" ? null : listingOf("b", card),
              ago(90),
            ],
          );
        await linked("b", "noted-managed");
        await pass("b-swept", "b");
        for (const who of ["b-closed", "b-left"]) note(who, ...(await about(who)));
        expect(
          await all(
            native.channels,
            "SELECT item_id,external_listing_id FROM channels_ebay_card_origins WHERE external_listing_id IS NULL",
          ),
        ).toEqual([{ item_id: "b-left-answered", external_listing_id: null }]);
        await settled(inc);
        console.info("b: sweep");

        // c: whose listings leave sale.
        await seller("c");
        await seller("c-apart", false);
        await added("c", {
          gone: { missing: 30 },
          seen: {},
          "gone-managed": { missing: 30, linked: true },
          answered: { missing: 30, confirmed: 20 },
          "never-on-sale": { missing: 30, draft: true },
          several: { missing: 30 },
        });
        await listed("c", "c-several", "lst_c-several-2");
        await listed("c", "c-several", "lst_c-several-3", { draft: true });
        await added("c-apart", {
          unknown: {},
          counted: { managed: 120 },
          "counted-gone": { managed: 120, missing: 30 },
        });
        await pass("c-paused", "c");
        note("c-apart", ...(await about("c-apart")));
        // Channels has not heard of the pause yet, and the job does not ask again.
        await pass("c-at-once", "c");
        await heardOf(inc);
        await later(inc, 600);
        await pass("c-later", "c");
        await settled(inc);
        console.info("c: who leaves sale");

        // d: a listing nobody can settle, facts that are being rebuilt, and how long each waits.
        await seller("d");
        await added("d", { unheard: { missing: 30, unheard: true }, rebuilt: { missing: 30 } });
        await pass("d-1", "d");
        await heardOf(inc);
        await answered(inc, "d", "rebuilt");
        await inc.channels.query("DELETE FROM channels_listing_publication_facts WHERE listing_id='lst_d-rebuilt'");
        for (const [tries, seconds] of [60, 120, 240, 480, 960, 1920, 3600].entries()) {
          await later(inc, seconds);
          await pass("d-" + (tries + 2), "d");
        }
        await fact("d", "d-rebuilt", "lst_d-rebuilt", "paused");
        await later(inc, 3600);
        await pass("d-told", "d");
        await settled(inc);
        console.info("d: waits");

        // e: what goes back on sale once the seller has answered.
        await seller("e");
        const cards = ["back", "paused-by-seller", "sold-out", "withdrawn", "no-stock", "pageless"];
        await added("e", Object.fromEntries(cards.map((card) => [card, { missing: 30 }])));
        await pass("e-paused", "e");
        await commanded(inc, "e", "lst_e-paused-by-seller", { type: "PauseListing", reason: "seller" });
        await commanded(inc, "e", "lst_e-sold-out", { type: "SellListingQuantity", orderId: "e-order", units: 1 });
        await commanded(inc, "e", "lst_e-withdrawn", { type: "WithdrawListing" });
        await inc.market.query("UPDATE marketplace_supply_items SET total_quantity=0 WHERE item_id='e-no-stock'");
        await inc.market.query("DELETE FROM marketplace_listing_pages WHERE listing_id='lst_e-pageless'");
        await heardOf(inc);
        await answered(inc, "e", ...cards);
        await pass("e-back", "e");
        await inc.market.query("UPDATE marketplace_supply_items SET total_quantity=3 WHERE item_id='e-no-stock'");
        await later(inc, 120);
        await pass("e-again", "e");
        await settled(inc);
        console.info("e: back on sale");

        // f: a listing that was put on sale again after its pause.
        await seller("f");
        await added("f", { again: { missing: 30 } });
        await pass("f-paused", "f");
        await commanded(inc, "f", "lst_f-again", publish);
        await heardOf(inc);
        await later(inc, 240);
        await pass("f-too-soon", "f");
        await later(inc, 120);
        await pass("f-another-pause", "f");
        await heardOf(inc);
        await answered(inc, "f", "again");
        await pass("f-back", "f");
        await settled(inc);
        console.info("f: on sale again");

        // g: a manual sync holds the listing too, or may.
        await seller("g");
        await added("g", { shared: { missing: 30 }, unsaid: { missing: 30 }, "theirs-after": { missing: 30 } });
        const syncing = (run: string, card: string) => ({
          accountId: "acc_g",
          connectionId: "connection-g",
          runId: run,
          listingIds: [listingOf("g", card)],
        });
        const { channelInboundClamp } = composed(inc).marketplace;
        for (const [run, card] of [
          ["sync-1", "shared"],
          ["sync-2", "unsaid"],
        ] as const)
          expect(await channelInboundClamp.engage(syncing(run, card), sellerContext("acc_g"))).toMatchObject({
            kind: "engaged",
          });
        await inc.market.query(
          "UPDATE marketplace_channel_inbound_clamps SET state='pending',paused_stream_version=NULL WHERE run_id='sync-2'",
        );
        await pass("g-shared", "g");
        await channelInboundClamp.engage(syncing("sync-3", "theirs-after"), sellerContext("acc_g"));
        await heardOf(inc);
        await answered(inc, "g", "shared", "unsaid", "theirs-after");
        await pass("g-still-held", "g");
        await settled(inc);
        console.info("g: beside a sync");

        // h: how many cards a pass takes up, and which first.
        await seller("h");
        await added(
          "h",
          Object.fromEntries(Array.from({ length: 52 }, (_, n) => [String(n).padStart(2, "0"), { missing: 30 }])),
        );
        await inc.channels.query(
          "UPDATE channels_ebay_card_origins SET retry_at=retry_at-interval '1 minute' WHERE item_id='h-51'",
        );
        await pass("h-first", "h");
        await pass("h-second", "h");
        await settled(inc);
        console.info("h: many cards");

        // i: what a pass could not do the next one does, by the same pause.
        type Hindrance = readonly [database: "channels" | "market", table: string, when: string];
        /** Refuses one write, or slows it. */
        const hindered =
          (database: "channels" | "market", table: string, when: string, body: string): Happens =>
          async (side, run) => {
            await side[database]
              .query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN NEW; END $$;
              CREATE TRIGGER hinder BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION hinder()`);
            try {
              return await run();
            } finally {
              await side[database].query(`DROP TRIGGER hinder ON ${table}; DROP FUNCTION hinder()`);
            }
          };
        const refusing = (database: "channels" | "market", table: string, when: string) =>
          hindered(database, table, when, "RAISE EXCEPTION 'refused'");
        const pausing: Hindrance = ["market", "event_store_events", "NEW.event_type='marketplace.listing.paused'"];
        const making: Hindrance = ["market", "marketplace_channel_inbound_clamps", "NEW.state='engaged'"];
        const finishing: Hindrance = ["channels", "channels_ebay_card_origins", "NEW.attempts=0"];
        for (const [tag, refused] of [
          ["i-pausing", pausing],
          ["i-making", making],
          ["i-finishing", finishing],
        ] as const) {
          await seller(tag);
          await added(tag, { gone: { missing: 30 } });
          await copy();
          await comeDue(native, inc);
          const came = [await ours({}, refusing(...refused)), await theirs({}, refusing(...refused))];
          note(tag, ...came, ...(await about(tag)));
          note(tag + "-incumbent", ...(await stands(inc, tag)));
          // Each goes on from what it kept itself.
          for (const side of [native, inc]) await later(side, 60);
          await comeDue(native, inc);
          note(tag + "-mended", await ours(), await theirs(), ...(await about(tag)));
          // The incumbent may have kept in its first pass what the native job takes back with the rest and writes anew.
          await same(tag, true);
          await settled(inc);
        }

        // One that is gone again while its listings go back is paused at once, by another pause.
        await seller("i-begun");
        await added("i-begun", { gone: { missing: 30 } });
        await listed("i-begun", "i-begun-gone", "lst_i-begun-gone-2");
        await pass("i-begun-paused", "i-begun");
        const second: Hindrance = [
          "market",
          "event_store_events",
          "NEW.event_type='marketplace.listing.published' AND NEW.stream_id='marketplace.listing-lst_i-begun-gone-2'",
        ];
        for (const [tag, comes, happens] of [
          ["i-begun-returns", answered, refusing(...second)],
          ["i-begun-again", missed, nothing],
          ["i-begun-back", answered, nothing],
        ] as const) {
          await heardOf(native, inc);
          for (const side of [native, inc]) await comes(side, "i-begun", "gone");
          await comeDue(native, inc);
          note(tag, await ours({}, happens), await theirs({}, happens), ...(await about("i-begun")));
          // A listing that can't go back has its refreshed evidence on record here, and nothing with the native job.
          note(tag + "-incumbent", ...(await stands(inc, "i-begun")));
        }
        await settled(inc);

        const died = (run: Promise<string>) =>
          run.catch((error: unknown) => {
            if (error instanceof Error && error.message === DIED) return "died";
            throw error;
          });
        /** Something happens while a write takes a while. */
        const meanwhile =
          (slow: Hindrance, happens: () => unknown): Happens =>
          (side, run) =>
            hindered(...slow, "PERFORM pg_sleep(4)")(side, async () => {
              const came = died(run());
              await until(pools.admin, "the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
              await happens();
              return came;
            });
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            ["job:" + job],
          );
        };
        const cutting = (role: string) => () =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [role]);
        const stopping: Readonly<Record<string, Happens>> = {
          "j-died-pausing": meanwhile(pausing, kill),
          "j-died-finishing": meanwhile(finishing, kill),
          "j-stolen": meanwhile(pausing, stealing),
          "j-cut": meanwhile(pausing, cutting(roles[2])),
          "j-cut-finishing": meanwhile(finishing, cutting(roles[0])),
          // The seller takes it off sale at the same moment.
          "j-seller": (side, run) =>
            meanwhile(["market", "marketplace_channel_inbound_clamps", "NEW.state='pending'"], async () =>
              commanded(native, "j-seller", "lst_j-seller-gone", { type: "PauseListing", reason: "seller" }),
            )(side, run),
        };
        for (const [who, happens] of Object.entries(stopping)) {
          await seller(who);
          await added(who, { gone: { missing: 30 } });
          await copy();
          await alone(who, who, happens);
          // What was cut off may still be going on.
          await pause(4_500);
          await native.control.query("DELETE FROM platform_control_leases");
          await later(native, 60);
          await alone(who + "-mended", who);
          await heardOf(native);
          await answered(native, who, "gone");
          await alone(who + "-back", who);
          await settled(inc);
        }
        console.info("j: deaths, leases and sessions");

        // k: what one runtime paused the other puts back, and both at once pause nothing twice.
        const shared: Side = { ...native, control: inc.control };
        const goesOn = async (tag: string, who: string, happens = nothing) => {
          await comeDue(inc);
          const came = await timed(native, () => happens(native, () => incumbent(shared)));
          note(tag, came, ...(await stands(native, who)));
        };
        for (const who of ["k-handed-over", "k-handed-back"]) {
          await seller(who);
          await added(who, { gone: { missing: 30 }, sold: { missing: 30 } });
          await copy();
          const turns = [
            (tag: string) => alone(tag + "-native", who),
            (tag: string) => goesOn(tag + "-incumbent", who),
          ];
          if (who === "k-handed-back") turns.reverse();
          await turns[0]!(who + "-pauses");
          await commanded(native, who, `lst_${who}-sold`, { type: "SellListingQuantity", orderId: who, units: 1 });
          await heardOf(native);
          await answered(native, who, "gone", "sold");
          await turns[1]!(who + "-returns");
          await settled(inc);
        }
        // The incumbent recorded that it was about to pause, and no more.
        for (const [who, refused] of [
          ["k-about-to", pausing],
          ["k-unrecorded", making],
        ] as const) {
          await seller(who);
          await added(who, { gone: { missing: 30 } });
          await copy();
          await goesOn(who, who, refusing(...refused));
          await later(native, 60);
          await alone(who + "-native", who);
          await settled(inc);
        }
        // A release that one began and did not finish counts for the other, also after a pause that never finished.
        const releasing: Hindrance = [
          "channels",
          "channels_ebay_card_origins",
          "NEW.attempts=0 AND NEW.hold_ids='{}' AND NEW.confirmed_at IS NOT NULL AND NEW.item_id LIKE 'k-begun%'",
        ];
        for (const who of ["k-begun-by-incumbent", "k-begun-by-native"]) {
          await seller(who);
          await added(who, { gone: { missing: 30 } });
          await copy();
          const turns = [
            (tag: string, happens?: Happens) => alone(tag + "-native", who, happens),
            (tag: string, happens?: Happens) => goesOn(tag + "-incumbent", who, happens),
          ];
          if (who === "k-begun-by-native") turns.reverse();
          await turns[0]!(who + "-pauses", refusing(...making));
          await heardOf(native);
          await answered(native, who, "gone");
          await turns[1]!(who + "-returns", refusing(...releasing));
          await heardOf(native);
          await missed(native, who, "gone");
          await turns[0]!(who + "-again");
          await heardOf(native);
          await answered(native, who, "gone");
          await turns[1]!(who + "-back");
          await settled(inc);
        }
        await seller("k-both");
        await added("k-both", Object.fromEntries(Array.from({ length: 12 }, (_, n) => ["card-" + n, { missing: 30 }])));
        await copy();
        await comeDue(native, inc);
        await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        note("k-both", ...(await about("k-both")));
        expect(
          await all(
            native.market,
            `SELECT count(*)::int AS pauses,count(DISTINCT stream_id)::int AS listings FROM event_store_events
              WHERE event_type='marketplace.listing.paused' AND stream_id LIKE 'marketplace.listing-lst_k-both-%'`,
          ),
        ).toEqual([{ pauses: 12, listings: 12 }]);
        await settled(inc);
        console.info("k: both runtimes");

        // l: whoever waits for Marketplace hears of a pause.
        const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
          on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
        };
        try {
          const told: string[] = [];
          listener.on("notification", ({ payload }) => told.push(payload ?? ""));
          await listener.query("LISTEN platform_event_store_commits");
          await seller("l");
          await added("l", { gone: { missing: 30 } });
          await copy();
          await comeDue(native);
          note("l-told", await ours({ wakes: true }), ...(await about("l")));
          await listener.query("SELECT 1");
          expect(told.length).toBeGreaterThan(0);
          for (const payload of told)
            expect(JSON.parse(payload)).toMatchObject({ payload: { sourceContextName: "marketplace" } });
        } finally {
          listener.release();
        }

        // m: the daily look at the eBay listings that are not managed here. Nobody above had one.
        expect(ebay.asked()).toEqual([]);
        /** Requests in short: how often each seller's listings were searched. */
        const sought = (asked: ReturnType<typeof ebay.asked>) => {
          const times = new Map<string, number>();
          for (const { headers } of asked) times.set(sellerOf(headers), (times.get(sellerOf(headers)) ?? 0) + 1);
          return [...times].map(([who, count]) => who + " searched " + count).join(", ") || "nobody searched";
        };
        /** Why a look did not finish, by what the native job and then the incumbent wrote since the last one. */
        const unfinished = (from: number, warnedFrom: number) => {
          const ofOurs = heard.slice(from).flatMap((line) => / the daily look .* reason=(.+)$/u.exec(line)?.[1] ?? []);
          const ofTheirs = warned.mock.calls
            .slice(warnedFrom)
            .filter(([line]) => String(line).includes(" the daily look "))
            .map(([, about]) => String((about as { reason: unknown }).reason));
          return ofOurs.length || ofTheirs.length
            ? "unfinished for " + ofOurs.join() + ", incumbent for " + ofTheirs.join()
            : "";
        };
        /** Both jobs' looks over the same rows, with the same requests. Then nothing of the cards is due. */
        const look = async (tag: string, who: string | readonly string[], happens = nothing) => {
          await copy();
          await comeDue(native, inc);
          const [from, warnedFrom] = [heard.length, warned.mock.calls.length];
          const ran = await ours({}, happens);
          const asked = ebay.asked();
          const processed = await theirs({}, happens);
          const texts = [asked, ebay.asked()].map((asked) => asked.map(requestText)) as [string[], string[]];
          alike(tag + " requests", texts, [passes.get(native)!, passes.get(inc)!]);
          await same(tag);
          const schedule = await scheduleOf(native.control, job);
          expect(schedule, tag).toBe(await scheduleOf(inc.control, job));
          const left: string[] = [];
          for (const someone of [who].flat()) left.push(...(await looked(native, someone)));
          note(tag, ran, schedule, sought(asked), processed, unfinished(from, warnedFrom), ...left);
        };
        const comesDue = (side: Side, minutes: number, ...some: readonly string[]) =>
          side.channels.query(
            "UPDATE channels_ebay_seller_bindings SET cards_check_due_at=$2 WHERE current_connection_id=ANY($1)",
            [some.map(connectionOf), ago(minutes)],
          );
        const one = { card: { there: 1, unheard: true } } as const;
        const signsIn = async (who: string, cards: Readonly<Record<string, Card>> = one) => {
          await connected(who);
          await added(who, cards);
        };

        await signsIn("m", {
          there: { there: 1 },
          several: { there: 3 },
          none: { there: 0 },
          gone: {},
          unread: { there: null },
          managed: { linked: true },
          today: { today: true },
          "missing-there": { missing: 30, there: 1 },
          "answered-gone": { missing: 30, confirmed: 20 },
          "answered-there": { missing: 30, confirmed: 20, there: 1 },
          "sold-lately": { missing: 10, sold: 10, there: 1 },
          "sold-before": { missing: 90, sold: 90, there: 1 },
        });
        await look("m-looked", "m");
        note("m-looked-cards", ...(await about("m")));
        // What is missing leaves sale in the next pass, which asks eBay nothing.
        await look("m-next", "m");
        note("m-next-cards", ...(await about("m")));
        await heardOf(inc);
        await comesDue(inc, 1, "m");
        await look("m-next-day", "m");
        await settled(inc);

        // Every page is read, or nothing is taken from it.
        const three = { a: { there: 1 }, b: { there: 1 }, c: { there: 1 }, gone: {} };
        const unheard = (cards: Readonly<Record<string, Card>>): Readonly<Record<string, Card>> =>
          Object.fromEntries(Object.entries(cards).map(([card, about]) => [card, { ...about, unheard: true }]));
        await signsIn("m-pages", unheard(three));
        ebay.paged.set("m-pages", 2);
        await look("m-pages", "m-pages");
        await settled(inc);
        await signsIn("m-half", unheard(three));
        ebay.paged.set("m-half", 2);
        ebay.refuses.set("m-half", { answer: { status: 503, gives: {} }, from: "after-2" });
        await look("m-half", "m-half");
        // The next try is in three hours.
        await look("m-half-waits", "m-half");
        ebay.refuses.delete("m-half");
        await comesDue(inc, 1, "m-half");
        await look("m-half-read", "m-half");
        await settled(inc);
        await signsIn("m-nothing-there", unheard({ gone: {}, other: {} }));
        await look("m-nothing-there", "m-nothing-there");
        await settled(inc);
        console.info("m: what a look says");

        // Who needs no look.
        const resting: Readonly<Record<string, Card>> = {
          "m-added-today": { ...one.card, today: true },
          "m-none-in-stock": { ...one.card, gone: true },
          "m-managed": { ...one.card, linked: true },
          "m-answered": { ...one.card, missing: 30, confirmed: 20 },
          "m-missing": { ...one.card, missing: 30 },
          "m-no-access": one.card,
          "m-production": one.card,
          "m-disconnected": { ...one.card, confirmed: 20 },
          "m-tomorrow": one.card,
        };
        for (const [who, card] of Object.entries(resting)) await signsIn(who, { card });
        await settled(inc);
        for (const [who, change] of [
          ["m-no-access", "capabilities=capabilities-'listingCensus'"],
          ["m-production", "environment='production'"],
          ["m-disconnected", "current_connection_id=NULL,credential_reference=NULL"],
        ] as const)
          await inc.channels.query("UPDATE channels_ebay_seller_bindings SET " + change + " WHERE binding_id=$1", [
            bindingOf(who),
          ]);
        await comesDue(inc, -1440, "m-tomorrow");
        await look("m-nobody", Object.keys(resting));
        // Whoever waits longest is first, one seller a pass. Somebody who never had a look goes before them.
        for (const who of ["m-third", "m-second", "m-first"]) await signsIn(who);
        await comesDue(inc, 5, "m-third");
        await comesDue(inc, 10, "m-second");
        for (const turn of [1, 2, 3]) await look("m-turn-" + turn, ["m-first", "m-second", "m-third"]);
        // A seller whose card was just added from a listing has their orders read from now on.
        await signsIn("m-orders");
        await inc.channels.query(
          `INSERT INTO channels_ebay_listing_stock
            (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,storage_location_id,status,item_id,draft_id,position,updated_at)
            VALUES ($1,$2,'acc_m-orders','{}','card','grade','shelf',$3,$4,$5,1,$6)`,
          [
            connectionOf("m-orders"),
            numberOf("m-orders", "card"),
            "added",
            itemOf("m-orders", "card"),
            listingOf("m-orders", "card"),
            ago(2880),
          ],
        );
        await look("m-orders", "m-orders");
        await settled(inc);
        console.info("m: whose turn it is");

        // How often a seller is looked for, and how much of what eBay allows a day that may take.
        const spent = (binding: string, count: number, calls: number) =>
          inc.channels.query(
            `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,reserved_at,calls,used)
              SELECT gen_random_uuid(),$1,'review',$2::timestamptz+n*interval '1 second',$4,$4 FROM generate_series(1,$3::int) n`,
            [binding, ago(120), count, calls],
          );
        for (const [who, count, calls] of [
          ["m-long-once", 1, 20],
          ["m-long-twice", 2, 10],
          ["m-short-seven", 7, 1],
          ["m-short-eight", 8, 1],
        ] as const) {
          await signsIn(who);
          await spent("cards:" + bindingOf(who), count, calls);
          await look(who, who);
        }
        for (const [who, calls] of [
          ["m-app-left", 967],
          ["m-app-spent", 968],
        ] as const) {
          await signsIn(who);
          await inc.channels.query("DELETE FROM channels_ebay_listing_census_reservations");
          await spent("everybody", 1, calls);
          await look(who, who);
        }
        await inc.channels.query("DELETE FROM channels_ebay_listing_census_reservations");
        console.info("m: how often");

        // What cannot be read says nothing.
        const wrong: Readonly<Record<string, EbayAnswer>> = {
          "m-lapsed": { status: 401, gives: { errors: [{ errorId: 1001 }] } },
          "m-limited": { status: 429, gives: {} },
          "m-refused": { status: 400, gives: { errors: [{ errorId: 1002 }] } },
          "m-unreadable": { gives: { data: null } },
          "m-garbled": { gives: "{" },
        };
        for (const [who, answer] of Object.entries(wrong)) {
          await signsIn(who, unheard({ gone: {} }));
          ebay.refuses.set(who, { answer });
          await look(who, who);
        }
        await signsIn("m-lost", unheard({ gone: {} }));
        ebay.says({ "m-lost": [{ hangsUp: true }] });
        await look("m-lost", "m-lost");
        // eBay takes longer than a look may.
        await signsIn("m-slow", unheard({ gone: {} }));
        ebay.says({ "m-slow": [{ first: () => pause(63_000) }] });
        await look("m-slow", "m-slow");
        ebay.says({});
        await signsIn("m-damaged", unheard({ gone: {} }));
        await damageCredential(inc.channels, keyring, connectionOf("m-damaged"));
        await look("m-damaged", "m-damaged");
        console.info("m: looks that say nothing");

        // A listing eBay was asked to move may be nowhere for a while.
        for (const [who, days] of [
          ["m-moving", 0],
          ["m-moved-before", 2],
        ] as const) {
          await signsIn(who, unheard({ moved: {}, gone: {} }));
          const streamId = "channels.ebay-listing-scan-" + bindingOf(who);
          await createPostgresEventStore({ pool: inc.channels }).appendToStream({
            streamId,
            expectedVersion: "no_stream",
            context: sellerContext("acc_" + who),
            events: [
              {
                eventType: "channels.ebay-listing-scan.completed",
                payload: {
                  connectionId: connectionOf(who),
                  bindingId: bindingOf(who),
                  setupGeneration: 1,
                  heldItems: [],
                  heldProducts: [],
                  unidentified: false,
                  assigned: [],
                  dismissed: [],
                  proof: "a-proof",
                  legacy: "complete",
                  adopted: [numberOf(who, "moved")],
                },
              },
            ],
          });
          await inc.channels.query(
            "UPDATE event_store_events SET recorded_at=recorded_at-make_interval(days=>$2) WHERE stream_id=$1",
            [streamId, days],
          );
          await look(who, who);
          await settled(inc);
        }
        // Something happens while eBay is asked: a check that began later ends first, or the seller disconnects.
        const meantime: Readonly<Record<string, string>> = {
          "m-overtaken": "cards_read_at=now()+interval '1 hour'",
          "m-left": "current_connection_id=NULL,credential_reference=NULL",
        };
        for (const [who, change] of Object.entries(meantime)) {
          await signsIn(who, unheard({ gone: {} }));
          const first = () =>
            asking.channels.query("UPDATE channels_ebay_seller_bindings SET " + change + " WHERE binding_id=$1", [
              bindingOf(who),
            ]);
          ebay.says({ [who]: [{ first }] });
          await look(who, who);
          ebay.says({});
          await settled(inc);
        }
        console.info("m: what a look leaves alone");

        /** The native look by itself, over what it kept itself. */
        const looksAlone = async (tag: string, who: string, first?: () => unknown) => {
          await comeDue(native);
          const from = heard.length;
          if (first) ebay.says({ [who]: [{ first: async () => first() }] });
          const ran = await timed(native, () => died(probe()));
          ebay.says({});
          const left = await looked(native, who);
          note(
            tag,
            ran,
            await scheduleOf(native.control, job),
            sought(ebay.asked()),
            unfinished(from, warned.mock.calls.length),
            ...left,
          );
        };
        const ends: Readonly<Record<string, () => unknown>> = {
          "m-died": kill,
          // The holder renews every second.
          "m-stolen": async () => {
            await stealing();
            await pause(2_500);
          },
          "m-cut": cutting(roles[0]),
        };
        for (const [who, first] of Object.entries(ends)) {
          await signsIn(who, unheard({ gone: {} }));
          await copy();
          await looksAlone(who, who, first);
          await until(
            pools.admin,
            "the sessions end",
            "SELECT WHERE NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename=ANY($1::text[]))",
            [roles],
          );
          await native.control.query("DELETE FROM platform_control_leases");
          await comesDue(native, 1, who);
          await looksAlone(who + "-mended", who);
          await settled(inc);
          await comesDue(inc, -1440, who);
        }
        // Whichever runtime looked, the other has nothing to ask that day.
        for (const who of ["m-native-first", "m-incumbent-first"]) {
          await signsIn(who, unheard({ gone: {} }));
          await copy();
          const turns = [
            () => looksAlone(who + "-native", who),
            async () => {
              await goesOn(who + "-incumbent", who);
              note(who + "-asked", sought(ebay.asked()), ...(await looked(native, who)));
            },
          ];
          if (who === "m-incumbent-first") turns.reverse();
          for (const turn of turns) {
            await turn();
            // So that what one runtime set is told from what the next pass could have.
            await pause(100);
          }
          await settled(inc);
          await comesDue(inc, -1440, who);
        }
        // Nothing of a seller's, of the application's or of eBay's.
        expect(heard.join("\n")).not.toMatch(/acc_|lst_|throwaway-app|access-for-|refresh-|on eBay/u);
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      await ebay.close();
      warned.mockRestore();
      await closeMultiContextTestPools(pools);
    }
  },
  1_800_000,
);

const RECEIPTS: readonly string[] = [
  "a-nobody=ran 0 0 0 | interval completed | processed 0",
  "a-contended=contended | gone: published, due",
  "a-without-an-application=not due | interval completed | no job | gone: published, due",
  "a-first=ran 1 1 1 | interval completed | processed 1 | gone: paused (engaged), 1 made, due in 0 s",
  "a-not-due=not due | processed 0",
  "b-swept=ran 0 0 0 | interval completed | processed 0 | noted+noted-managed: unheard, due in 0 s",
  "b-closed=",
  "b-left=answered: published, due",
  "c-paused=ran 4 4 4 | interval completed | processed 4 | answered+gone-managed+seen: published, due | gone: paused (engaged), 1 made, due in 0 s | never-on-sale: created, due | several: paused (engaged) and paused (engaged) and created, 1 made, due in 0 s",
  "c-apart=counted: published, due | counted-gone+unknown: paused (engaged), 1 made, due in 0 s",
  "c-at-once=ran 0 0 0 | interval completed | processed 0 | answered+gone-managed+seen: published, due | gone: paused (engaged), 1 made, due | never-on-sale: created, due | several: paused (engaged) and paused (engaged) and created, 1 made, due",
  "c-later=ran 0 0 0 | interval completed | processed 0 | answered+gone-managed+seen: published, due | gone: paused (engaged), 1 made, due | never-on-sale: created, due | several: paused (engaged) and paused (engaged) and created, 1 made, due",
  "d-1=ran 2 1 1 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 0 s | unheard: unheard, 1 asked, due in 60 s",
  "d-2=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 60 s | unheard: unheard, 1 asked, due in 120 s",
  "d-3=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 120 s | unheard: unheard, 1 asked, due in 240 s",
  "d-4=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 240 s | unheard: unheard, 2 asked, due in 480 s",
  "d-5=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 480 s | unheard: unheard, 2 asked, due in 960 s",
  "d-6=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 960 s | unheard: unheard, 2 asked, due in 1920 s",
  "d-7=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 1920 s | unheard: unheard, 2 asked, due in 3600 s",
  "d-8=ran 2 1 0 | interval completed | processed 2 | rebuilt: paused (engaged), 1 made, due in 3600 s | unheard: unheard, 3 asked, due in 3600 s",
  "d-told=ran 2 1 1 | interval completed | processed 2 | rebuilt: published (released), due in 0 s | unheard: unheard, 3 asked, due in 3600 s",
  "e-paused=ran 6 6 6 | interval completed | processed 6 | 6 cards: paused (engaged), 1 made, due in 0 s",
  "e-back=ran 6 5 4 | interval completed | processed 6 | back: published (released), due in 0 s | no-stock: evidence-requirements-refreshed (engaged), 1 made, due in 60 s | pageless: paused (engaged), 1 made, due in 60 s | paused-by-seller: paused (recovery), due in 0 s | sold-out: paused (released), due in 0 s | withdrawn: withdrawn (released), due in 0 s",
  "e-again=ran 2 1 1 | interval completed | processed 2 | back: published (released), due | no-stock: published (released), due in 0 s | pageless: paused (engaged), 1 made, due in 120 s | paused-by-seller: paused (recovery), due | sold-out: paused (released), due | withdrawn: withdrawn (released), due",
  "f-paused=ran 1 1 1 | interval completed | processed 1 | again: paused (engaged), 1 made, due in 0 s",
  "f-too-soon=ran 0 0 0 | interval completed | processed 0 | again: published (engaged), 1 made, due",
  "f-another-pause=ran 1 1 1 | interval completed | processed 1 | again: paused (engaged+engaged), 2 made, due in 0 s",
  "f-back=ran 1 1 1 | interval completed | processed 1 | again: published (recovery+released), due in 0 s",
  "g-shared=ran 3 3 3 | interval completed | processed 3 | shared+unsaid: paused (engaged+engaged), 1 made, due in 0 s | theirs-after: paused (engaged), 1 made, due in 0 s",
  "g-still-held=ran 3 3 3 | interval completed | processed 3 | shared+unsaid: paused (engaged+released), due in 0 s | theirs-after: paused (released+engaged), due in 0 s",
  "h-first=ran 50 50 50 | interval completed | processed 50 | 50 cards: paused (engaged), 1 made, due in 0 s | 49+50: published, due",
  "h-second=ran 2 2 2 | interval completed | processed 2 | 50 cards: paused (engaged), 1 made, due | 49+50: paused (engaged), 1 made, due in 0 s",
  "i-pausing=ran 1 1 0 | processed 1 | gone: published, 1 asked, due in 60 s",
  "i-pausing-incumbent=gone: published (pending), 1 asked, due in 60 s",
  "i-pausing-mended=ran 1 1 1 | processed 1 | gone: paused (engaged), 1 made, due in 0 s",
  "i-making=ran 1 1 0 | processed 1 | gone: published, 1 asked, due in 60 s",
  "i-making-incumbent=gone: paused (pending), 1 asked, due in 60 s",
  "i-making-mended=ran 1 1 1 | processed 1 | gone: paused (engaged), 1 made, due in 0 s",
  "i-finishing=item refused | failed: refused | gone: published, due",
  "i-finishing-incumbent=gone: published, due",
  "i-finishing-mended=ran 1 1 1 | processed 1 | gone: paused (engaged), 1 made, due in 0 s",
  "i-begun-paused=ran 1 1 1 | interval completed | processed 1 | gone: paused (engaged) and paused (engaged), 1 made, due in 0 s",
  "i-begun-returns=ran 1 0 0 | processed 1 | gone: published (released) and paused (engaged), 1 made, due in 60 s",
  "i-begun-returns-incumbent=gone: published (released) and evidence-requirements-refreshed (engaged), 1 made, due in 60 s",
  "i-begun-again=ran 1 1 1 | processed 1 | gone: paused (released+engaged) and paused (engaged+engaged), 2 made, due in 0 s",
  "i-begun-again-incumbent=gone: paused (released+engaged) and evidence-requirements-refreshed (engaged+engaged), 2 made, due in 0 s",
  "i-begun-back=ran 1 1 1 | processed 1 | gone: published (released+released) and published (released+released), due in 0 s",
  "i-begun-back-incumbent=gone: published (released+released) and published (released+released), due in 0 s",
  "j-died-pausing=died | interval unfinished | gone: published, 1 asked, due in 60 s",
  "j-died-pausing-mended=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "j-died-pausing-back=ran 1 1 1 | interval completed | gone: published (released), due in 0 s",
  "j-died-finishing=died | interval unfinished | gone: published, due",
  "j-died-finishing-mended=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "j-died-finishing-back=ran 1 1 1 | interval completed | gone: published (released), due in 0 s",
  "j-stolen=lease lost | interval unfinished | gone: published, 1 asked, due in 60 s",
  "j-stolen-mended=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "j-stolen-back=ran 1 1 1 | interval completed | gone: published (released), due in 0 s",
  "j-cut=ran 1 1 0 | interval completed | gone: published, 1 asked, due in 60 s",
  "j-cut-mended=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "j-cut-back=ran 1 1 1 | interval completed | gone: published (released), due in 0 s",
  "j-cut-finishing=drain unconfirmed | interval unfinished | gone: published, due",
  "j-cut-finishing-mended=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "j-cut-finishing-back=ran 1 1 1 | interval completed | gone: published (released), due in 0 s",
  "j-seller=ran 1 1 0 | interval completed | gone: paused, 1 asked, due in 60 s",
  "j-seller-mended=ran 1 1 1 | interval completed | gone: paused, 1 made, due in 0 s",
  "j-seller-back=ran 1 1 1 | interval completed | gone: paused, due in 0 s",
  "k-handed-over-pauses-native=ran 2 2 2 | interval completed | gone+sold: paused (engaged), 1 made, due in 0 s",
  "k-handed-over-returns-incumbent=processed 2 | gone: published (released), due in 0 s | sold: paused (released), due in 0 s",
  "k-handed-back-pauses-incumbent=processed 2 | gone+sold: paused (engaged), 1 made, due in 0 s",
  "k-handed-back-returns-native=ran 2 2 2 | interval completed | gone: published (released), due in 0 s | sold: paused (released), due in 0 s",
  "k-about-to=processed 1 | gone: published (pending), 1 asked, due in 60 s",
  "k-about-to-native=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "k-unrecorded=processed 1 | gone: paused (pending), 1 asked, due in 60 s",
  "k-unrecorded-native=ran 1 1 1 | interval completed | gone: paused (engaged), 1 made, due in 0 s",
  "k-begun-by-incumbent-pauses-native=ran 1 1 0 | interval completed | gone: published, 1 asked, due in 60 s",
  "k-begun-by-incumbent-returns-incumbent=processed 1 | gone: published, 1 made, due in 60 s",
  "k-begun-by-incumbent-again-native=ran 1 1 1 | interval completed | gone: paused (engaged), 2 made, due in 0 s",
  "k-begun-by-incumbent-back-incumbent=processed 1 | gone: published (released), due in 0 s",
  "k-begun-by-native-pauses-incumbent=processed 1 | gone: paused (pending), 1 asked, due in 60 s",
  "k-begun-by-native-returns-native=ran 1 0 0 | interval completed | gone: published (released), 1 made, due in 60 s",
  "k-begun-by-native-again-incumbent=processed 1 | gone: paused (released+engaged), 2 made, due in 0 s",
  "k-begun-by-native-back-native=ran 1 1 1 | interval completed | gone: published (released+released), due in 0 s",
  "k-both=12 cards: paused (engaged), 1 made, due in 0 s",
  "l-told=ran 1 1 1 | gone: paused (engaged), 1 made, due in 0 s",
  "m-looked=ran 5 5 5 | interval completed | m searched 1 | processed 4 | m, looks due in 86400 s, read, calls 1 of 1 | answered-gone missing answered | answered-there+missing-there+several+sold-before+there not missing seen | gone+none+sold-lately+today missing | managed not missing managed | unread not missing",
  "m-looked-cards=8 cards: published, due in 0 s | missing-there+sold-before+sold-lately: paused (engaged), 1 made, due in 0 s | unread: published, due",
  "m-next=ran 3 3 3 | interval completed | nobody searched | processed 3 | m, looks due later, read, calls 1 of 1 | answered-gone missing answered | answered-there+missing-there+several+sold-before+there not missing seen | gone+none+sold-lately+today missing | managed not missing managed | unread not missing",
  "m-next-cards=6 cards: published, due | gone+none+today: paused (engaged), 1 made, due in 0 s | missing-there+sold-before+sold-lately: paused (engaged), 1 made, due",
  "m-next-day=ran 1 1 1 | interval completed | m searched 1 | processed 0 | m, looks due in 86400 s, read, calls 1 of 1+1 of 1 | answered-gone missing answered | answered-there+missing-there+several+sold-before+there not missing seen | gone+none+sold-lately+today missing | managed not missing managed | unread not missing",
  "m-pages=ran 1 1 1 | interval completed | m-pages searched 2 | processed 0 | m-pages, looks due in 86400 s, read, calls 2 of 2 | a+b+c not missing seen | gone missing",
  "m-half=ran 1 1 0 | interval completed | m-half searched 2 | processed 0 | unfinished for incomplete, incumbent for incomplete | m-half, looks due in 10800 s, calls 2 of 2 | a+b+c+gone not missing",
  "m-half-waits=ran 0 0 0 | interval completed | nobody searched | processed 0 | m-half, looks due later, calls 2 of 2 | a+b+c+gone not missing",
  "m-half-read=ran 1 1 1 | interval completed | m-half searched 2 | processed 0 | m-half, looks due in 86400 s, read, calls 2 of 2+2 of 2 | a+b+c not missing seen | gone missing",
  "m-nothing-there=ran 1 1 1 | interval completed | m-nothing-there searched 1 | processed 0 | m-nothing-there, looks due in 86400 s, read, calls 1 of 1 | gone+other missing",
  "m-nobody=ran 0 0 0 | interval completed | nobody searched | processed 0 | m-added-today, never looks | card not missing | m-none-in-stock, never looks | card not missing | m-managed, never looks | card not missing | m-answered, never looks | card missing answered | m-missing, never looks | card missing | m-no-access, never looks | card not missing | m-production, never looks | card not missing | m-disconnected, never looks | card not missing answered | m-tomorrow, looks due later | card not missing",
  "m-turn-1=ran 1 1 1 | interval completed | m-first searched 1 | processed 0 | m-first, looks due in 86400 s, read, calls 1 of 1 | card not missing seen | m-second, looks due | card not missing | m-third, looks due | card not missing",
  "m-turn-2=ran 1 1 1 | interval completed | m-second searched 1 | processed 0 | m-first, looks due later, read, calls 1 of 1 | card not missing seen | m-second, looks due in 86400 s, read, calls 1 of 1 | card not missing seen | m-third, looks due | card not missing",
  "m-turn-3=ran 1 1 1 | interval completed | m-third searched 1 | processed 0 | m-first, looks due later, read, calls 1 of 1 | card not missing seen | m-second, looks due later, read, calls 1 of 1 | card not missing seen | m-third, looks due in 86400 s, read, calls 1 of 1 | card not missing seen",
  "m-orders=ran 1 1 1 | interval completed | m-orders searched 1 | processed 0 | m-orders, looks due in 86400 s, read, calls 1 of 1, orders are read | card not missing seen",
  "m-long-once=ran 1 1 1 | interval completed | m-long-once searched 1 | processed 0 | m-long-once, looks due in 86400 s, read, calls 20 of 20+1 of 1 | card not missing seen",
  "m-long-twice=ran 1 1 0 | interval completed | nobody searched | processed 0 | unfinished for seller-daily, incumbent for census-deferred | m-long-twice, looks due in 10800 s, calls 10 of 10+10 of 10 | card not missing",
  "m-short-seven=ran 1 1 1 | interval completed | m-short-seven searched 1 | processed 0 | m-short-seven, looks due in 86400 s, read, calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1 | card not missing seen",
  "m-short-eight=ran 1 1 0 | interval completed | nobody searched | processed 0 | unfinished for seller-daily, incumbent for census-deferred | m-short-eight, looks due in 10800 s, calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1 | card not missing",
  "m-app-left=ran 1 1 1 | interval completed | m-app-left searched 1 | processed 0 | m-app-left, looks due in 86400 s, read, calls 1 of 1 | card not missing seen",
  "m-app-spent=ran 1 1 0 | interval completed | nobody searched | processed 0 | unfinished for app-daily, incumbent for census-deferred | m-app-spent, looks due in 10800 s | card not missing",
  "m-lapsed=ran 1 1 0 | interval completed | m-lapsed searched 1 | processed 0 | unfinished for incomplete, incumbent for EbaySetupAuthenticationDenied | m-lapsed, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-limited=ran 1 1 0 | interval completed | m-limited searched 1 | processed 0 | unfinished for incomplete, incumbent for incomplete | m-limited, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-refused=ran 1 1 0 | interval completed | m-refused searched 1 | processed 0 | unfinished for unreadable, incumbent for legacy-unreadable | m-refused, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-unreadable=ran 1 1 0 | interval completed | m-unreadable searched 1 | processed 0 | unfinished for unreadable, incumbent for legacy-unreadable | m-unreadable, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-garbled=ran 1 1 0 | interval completed | m-garbled searched 1 | processed 0 | unfinished for incomplete, incumbent for invalid-provider-response | m-garbled, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-lost=ran 1 1 0 | interval completed | m-lost searched 1 | processed 0 | unfinished for incomplete, incumbent for TypeError | m-lost, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-slow=ran 1 1 0 | interval completed | m-slow searched 1 | processed 0 | unfinished for incomplete, incumbent for TimeoutError | m-slow, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-damaged=ran 1 1 0 | interval completed | nobody searched | processed 0 | unfinished for access, incumbent for ChannelCredentialError | m-damaged, looks due in 10800 s | gone not missing",
  "m-moving=ran 1 1 1 | interval completed | m-moving searched 1 | processed 0 | m-moving, looks due in 86400 s, read, calls 1 of 1 | gone missing | moved not missing",
  "m-moved-before=ran 1 1 1 | interval completed | m-moved-before searched 1 | processed 0 | m-moved-before, looks due in 86400 s, read, calls 1 of 1 | gone+moved missing",
  "m-overtaken=ran 1 1 1 | interval completed | m-overtaken searched 1 | processed 0 | m-overtaken, looks due in 10800 s, read, calls 1 of 1 | gone not missing",
  "m-left=ran 1 1 0 | interval completed | m-left searched 1 | processed 0 | unfinished for access, incumbent for stale-authorization | m-left, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-died=died | interval unfinished | m-died searched 1 | m-died, looks due in 10800 s, calls 1 of 33 | gone not missing",
  "m-died-mended=ran 1 1 1 | interval completed | m-died searched 1 | m-died, looks due in 86400 s, read, calls 1 of 33+1 of 1 | gone missing",
  "m-stolen=lease lost | interval unfinished | m-stolen searched 1 | m-stolen, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-stolen-mended=ran 1 1 1 | interval completed | m-stolen searched 1 | m-stolen, looks due in 86400 s, read, calls 1 of 1+1 of 1 | gone missing",
  "m-cut=drain unconfirmed | interval unfinished | m-cut searched 1 | m-cut, looks due in 10800 s, calls 1 of 1 | gone not missing",
  "m-cut-mended=ran 1 1 1 | interval completed | m-cut searched 1 | m-cut, looks due in 86400 s, read, calls 1 of 1+1 of 1 | gone missing",
  "m-native-first-native=ran 1 1 1 | interval completed | m-native-first searched 1 | m-native-first, looks due in 86400 s, read, calls 1 of 1 | gone missing",
  "m-native-first-incumbent=processed 1 | gone: unheard, 1 asked, due in 60 s",
  "m-native-first-asked=nobody searched | m-native-first, looks due later, read, calls 1 of 1 | gone missing",
  "m-incumbent-first-incumbent=processed 0 | gone: unheard, due in 0 s",
  "m-incumbent-first-asked=m-incumbent-first searched 1 | m-incumbent-first, looks due in 86400 s, read, calls 1 of 1 | gone missing",
  "m-incumbent-first-native=ran 1 0 0 | interval completed | nobody searched | m-incumbent-first, looks due later, read, calls 1 of 1 | gone missing",
];
