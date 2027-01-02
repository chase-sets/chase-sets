import { createHash, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { recordEbayLink } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import type { Scan } from "../../ebay-connection/domain/listing-matches";
import { ebayVariation } from "../../ebay-connection/domain/sku";
import { startEbayStandIn, type EbayReply } from "../../ebay-connection/tests/ebay-stand-in";
import {
  DIED,
  alike,
  all,
  damageCredential,
  dueIn,
  everyRow,
  foldConnection,
  leased,
  mirrorSchemas,
  readFixture,
  requestText,
  scheduleOf,
  schemaPool,
  sellerContext,
  until,
  usd,
  withProbe,
  type Pass,
} from "../../ebay-connection/tests/native-parity-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { startEbayListingSales } from "../../ebay-orders/read-model/store";

const name = "channels_ebay_comparison_parity";
const job = "channels.ebay-listing-comparison";
const intervalMs = 60_000;
const roles = ["ebay_comparison_target_writer", "ebay_comparison_lease_writer"] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_comparison_native",
  "ebay_comparison_control",
  "incumbent_channels",
  "incumbent_control",
] as const;
type Side = Readonly<Record<"channels" | "control", PgTransactionalPool>>;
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
          [name, "channels-ebay-comparison-parity:" + marker, roles, major],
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
  const native: Side = { channels: databases[0]!, control: databases[1]! };
  const inc: Side = { channels: databases[2]!, control: databases[3]! };
  for (const { channels: target, control } of [native, inc]) {
    // Channels' whole deployed schema, its migrations included.
    await bootstrapContextDatabase(channels, target);
    await control.query(platformControlPlaneSchemaSql);
  }
  // A lock on a row needs UPDATE. No row of the first two tables is written.
  await native.channels
    .query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_comparison_native TO ebay_comparison_target_writer;
        GRANT UPDATE ON channel_connections,channels_ebay_seller_bindings,channels_ebay_sale_links TO ebay_comparison_target_writer;
        GRANT INSERT,UPDATE ON channels_ebay_listing_looks,event_store_streams TO ebay_comparison_target_writer;
        GRANT INSERT ON event_store_events TO ebay_comparison_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_comparison_target_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_comparison_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_comparison_lease_writer`);
  return { native, inc, passwords };
}

/** What a deployment has: an application, unless it lacks one. */
type Host = Readonly<{ application?: false }>;

function services({ channels: target }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("unexpected call");
    },
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: keyring,
    ebayListingComparisonEnabled: true,
  });
}

/** One run of the incumbent's job, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayListingComparisonRunners({
    services: { channels: services(side, host) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
  });
  expect(others).toEqual([]);
  // Without an application the worker has no such job.
  if (!runner) return "no job";
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-comparison-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

type Row = Readonly<Record<string, unknown>>;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** One of a seller's listings as eBay has it and as Chase Sets wants it: two for $15.00 on both sides. */
type Card = Readonly<{
  /** What eBay says otherwise about the offer, and about its listing. */
  offer?: Row;
  listing?: Row;
  /** What Chase Sets wants there. A price of null takes it off sale, and null is that it never said. */
  wants?: Readonly<{ price?: number | null; quantity?: number }> | null;
  state?: "published" | "failed" | "delisted" | "pending";
  /** How many the seller has, or null where nothing here says. */
  stock?: number | null;
  /** Whether the last listing check has it. */
  assigned?: false;
}>;
type Known = Readonly<{ number: number; seller: string; card: string }>;
const externalOf = ({ number }: Known) => String(110_000_000_000 + number);
const offerOf = ({ number }: Known) => String(900_000 + number);
const skuOf = ({ number }: Known) => "sku" + number;

/** eBay as this job knows it: it only reads one offer at a time. */
async function startEbay() {
  const offers = new Map<string, Row>();
  const ebay = await startEbayStandIn(({ method, url }) => {
    const offer = /^\/sell\/inventory\/v1\/offer\/([^/]+)$/u.exec(url.pathname)?.[1];
    if (method !== "GET" || offer === undefined) return undefined;
    return [offer, { gives: offers.get(offer) }];
  });
  return {
    ...ebay,
    /** What eBay has from now on under this offer. */
    has: (known: Known, offer: Row = {}, listing: Row = {}) =>
      offers.set(offerOf(known), {
        offerId: offerOf(known),
        sku: skuOf(known),
        status: "PUBLISHED",
        marketplaceId: "EBAY_US",
        format: "FIXED_PRICE",
        availableQuantity: 2,
        pricingSummary: { price: usd("15.00") },
        listing: { listingId: externalOf(known), listingStatus: "ACTIVE", soldQuantity: 0, ...listing },
        ...offer,
      }),
  };
}

// What a store decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = { event_store_events: ["global_position"] };
const kept = ({ channels: db }: Side) => everyRow(db, decided, (text) => text);
const secrets = /access-for-|refresh-|throwaway-app|Bearer/u;
const config = readFixture("CHANNELS_EBAY_LISTING_COMPARISON", name);
it.skipIf(!config)(
  "compares eBay's listings with a seller's natively, with the incumbent's requests, findings and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay listing comparison fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const passes = new Map<Side, readonly Pass[]>([native, inc].map((side) => [side, []]));
      const timed = async <T>(side: Side, work: () => Promise<T>) => {
        const start = Date.now();
        try {
          return await work();
        } finally {
          passes.set(side, [...passes.get(side)!, [start, Date.now()]]);
        }
      };
      const began = Date.now();
      const ago = (minutes: number) => new Date(began - minutes * 60_000);
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirrorSchemas(pools.admin, [["incumbent_channels", "ebay_comparison_native"]]);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection, and their listings by name. */
      const sellers = new Map<string, string>();
      const cards = new Map<string, Known>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      const cardOf = (seller: string, card: string) => cards.get(seller + " " + card)!;
      const cardsOf = (seller: string) => [...cards.values()].filter((known) => known.seller === seller);
      const scanStreamOf = async (seller: string) => {
        const [binding] = await all(
          inc.channels,
          "SELECT binding_id AS id FROM channels_ebay_seller_bindings WHERE account_id=$1",
          ["acc_" + seller],
        );
        return { bindingId: String(binding!.id), stream: "channels.ebay-listing-scan-" + String(binding!.id) };
      };
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (seller: string) => {
        const { channels: db } = inc;
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", sellerContext(account));
        sellers.set(seller, connectionId);
        await createEbaySellerSetupRuntime({
          db,
          eventStore: createPostgresEventStore({ pool: db }),
          ebayConnection,
          read: setupRead,
          storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
        }).select(targetOf(seller), choice(0), sellerContext(account));
        await foldConnection(db, connectionId);
      };
      /** What Chase Sets wants of a listing from now on, and it has reached eBay unless `state` says otherwise. */
      const wanting = async (
        known: Known,
        { price = 1500, quantity = 2 }: NonNullable<Card["wants"]>,
        state: Card["state"] = price === null ? "delisted" : "published",
      ) => {
        const { connectionId, accountId } = targetOf(known.seller);
        const { number } = known;
        const streamId = "channels.channel-listing-chl_" + number;
        const [head] = await all(
          inc.channels,
          "SELECT max(stream_version)::int AS version FROM event_store_events WHERE stream_id=$1",
          [streamId],
        );
        const version = Number(head!.version);
        const sequence = version + 1;
        const about = { channelListingId: "chl_" + number, listingRevision: sequence };
        const payload = {
          connectionId,
          listingId: "lst_" + number,
          desiredStateSequence: sequence,
          desiredStateHash: digest(number + " wants " + sequence),
          ...about,
          ...(price === null
            ? {
                intent: "delist",
                delist: {
                  ...about,
                  lastPublishedPrice: { amountMinor: 1500, currency: "USD" },
                  lastPublishedQuantity: 2,
                  delistReasons: ["listing-not-active"],
                },
              }
            : {
                intent: "update",
                draft: {
                  ...about,
                  title: known.card,
                  description: "synthetic",
                  categoryKey: "category",
                  conditionKey: "condition",
                  price: { amountMinor: price, currency: "USD" },
                  quantity,
                  attributes: [],
                },
              }),
        };
        await createPostgresEventStore({ pool: inc.channels }).appendToStream({
          streamId,
          expectedVersion: version,
          context: sellerContext(accountId),
          events: [{ eventType: "channels.channel-listing.desired-state-changed", payload }],
        });
        await inc.channels.query(
          `UPDATE channels_channel_listing_links SET last_desired_state_sequence=$2::bigint,last_desired_listing_revision=$2::bigint,
              last_desired_state_hash=$3,last_desired_intent=$4,last_desired_payload=$5::jsonb,publish_state=$6,last_stream_version=$2::bigint
              WHERE channel_listing_id=$1`,
          ["chl_" + number, sequence, payload.desiredStateHash, payload.intent, JSON.stringify(payload), state],
        );
      };
      /** A seller with these listings on eBay, all of which Chase Sets manages. */
      const selling = async (seller: string, listed: Readonly<Record<string, Card>>) => {
        await connected(seller);
        const { channels: db } = inc;
        const { accountId, connectionId } = targetOf(seller);
        const { bindingId, stream } = await scanStreamOf(seller);
        const eventStore = createPostgresEventStore({ pool: db });
        const links: Scan["assigned"][number][] = [];
        for (const [card, { offer, listing, wants = {}, state, stock = 2, assigned }] of Object.entries(listed)) {
          const number = cards.size + 1;
          const known: Known = { number, seller, card };
          cards.set(seller + " " + card, known);
          ebay.has(known, offer, listing);
          const link = linkOf(known, bindingId);
          await recordEbayLink(eventStore, db, sellerContext(accountId), link, false);
          if (assigned !== false) links.push({ ...link, managed: true });
          await startEbayListingSales(
            db,
            { ...link, accountId, countedFrom: ago(1440), salesFrom: ago(1440), soldBefore: 0 },
            new Date(began).toISOString(),
          );
          if (stock !== null) {
            await db.query(
              `INSERT INTO channels_inventory_item_facts
                (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
                VALUES ($1,$2,'printing','storage-1',$3,$4,1)`,
              [link.inventoryItemId, accountId, stock, ago(60)],
            );
            await db.query(
              `INSERT INTO channels_listing_publication_facts
                (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
                  selected_option_key,listing_status,item_title,item_subtitle,updated_at,listing_stream_version)
                VALUES ($1,$2,$3,'printing','15.00','USD',5,'[]','near-mint','active',$4,'Set',$5,1)`,
              [link.listingId, accountId, link.inventoryItemId, card, ago(60)],
            );
          }
          await db.query(
            `INSERT INTO channels_channel_listing_links
              (connection_id,listing_id,channel_listing_id,external_listing_id,external_offer_id,publish_state,updated_at,last_stream_version)
              VALUES ($1,$2,$3,$4,$5,$6,$7,1)`,
            [
              connectionId,
              link.listingId,
              link.channelListingId,
              link.externalListingId,
              link.externalOfferId,
              state ?? "published",
              ago(60),
            ],
          );
          if (wants) await wanting(known, wants, state);
        }
        const scan: Scan = {
          connectionId,
          bindingId,
          setupGeneration: 1,
          heldItems: ["itm_held"],
          heldProducts: [],
          unidentified: false,
          assigned: links,
          dismissed: [],
          proof: digest(seller),
          legacy: "complete",
        };
        await eventStore.appendToStream({
          streamId: stream,
          expectedVersion: "no_stream",
          context: sellerContext(accountId),
          events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
        });
      };
      const linkOf = (known: Known, bindingId: string) => ({
        connectionId: targetOf(known.seller).connectionId,
        bindingId,
        channelListingId: "chl_" + known.number,
        listingId: "lst_" + known.number,
        inventoryItemId: "itm_" + known.number,
        externalListingId: externalOf(known),
        externalOfferId: offerOf(known),
        variation: ebayVariation(skuOf(known)),
      });
      /** An order of a listing, as the order job keeps it. */
      const ordered = (
        known: Known,
        order: string,
        line: Readonly<{ state: string; checked?: boolean; days?: number }>,
      ) =>
        inc.channels.query(
          `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,
            variation,quantity,unit_price_amount,sold_at,state,checked_at,cancelled)
            VALUES($1,$2,'1',$3,$4,$5,1,'15.00',$6,$7,$8,false)`,
          [
            targetOf(known.seller).connectionId,
            order,
            "acc_" + known.seller,
            externalOf(known),
            ebayVariation(skuOf(known)),
            ago((line.days ?? 0) * 1440 + 30),
            line.state,
            line.checked ? ago(20) : null,
          ],
        );

      /** So much time has passed for these sellers, and nothing else is due. */
      const passed = async ({ channels: db }: Side, seconds: number, ...some: readonly string[]) => {
        const connections = some.map((seller) => targetOf(seller).connectionId);
        const far = new Date(began + 500 * 1440 * 60_000);
        // The others wait a thousand days longer, until it is their turn again.
        await db.query(
          `UPDATE channels_ebay_listing_looks SET due_at=due_at+make_interval(days=>CASE WHEN due_at<$1 THEN 1000 ELSE -1000 END)
              WHERE (due_at<$1)<>(connection_id=ANY($2))`,
          [far, connections],
        );
        await db.query(
          "UPDATE channels_ebay_listing_looks SET due_at=due_at-make_interval(secs=>$1) WHERE connection_id=ANY($2)",
          [seconds, connections],
        );
      };
      const quarter = 900;
      const hour = 3_600;
      const regular = 6 * hour;
      /** Each job goes on from what it kept itself. */
      const onward = async (seconds: number, ...some: readonly string[]) => {
        for (const side of [inc, native]) await passed(side, seconds, ...some);
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const side of [inc, native]) await side.channels.query(sql, values);
      };
      /** What the seller says to everything found of their listings. */
      const answers = (seller: string, answer: "keep" | "restore") =>
        onBoth("UPDATE channels_ebay_listing_looks SET answer=$2 WHERE connection_id=$1", [
          targetOf(seller).connectionId,
          answer,
        ]);

      type Values = Readonly<{ price: Readonly<{ amountMinor: number }>; quantity: number }>;
      const values = ({ price, quantity }: Values) => quantity + " at " + price.amountMinor;
      /** How a seller's listings stand after the last pass, those that say the same together. */
      const stands = async (side: Side, seller: string) => {
        const rows = await all(
          side.channels,
          `SELECT look.*,sale.ended_at FROM channels_ebay_sale_links sale
            LEFT JOIN channels_ebay_listing_looks look USING (connection_id,external_listing_id,variation)
            WHERE sale.connection_id=$1 ORDER BY sale.external_listing_id`,
          [targetOf(seller).connectionId],
        );
        const said = new Map<string, string[]>();
        for (const [n, row] of rows.entries()) {
          const found = row.finding ? (row.confirmed ? "confirmed" : "found") : row.compared_at ? "compared" : "unsaid";
          const text = [
            row.ended_at ? "ended," : "",
            found,
            row.answer ? "answered " + String(row.answer) : "",
            row.observed ? values(row.observed as Values) + " for " + values(row.wanted as Values) : "",
            row.due_at ? dueIn(passes.get(side)!.at(-1)!, row.due_at) : "never due",
          ]
            .filter(Boolean)
            .join(" ");
          said.set(text, [...(said.get(text) ?? []), cardsOf(seller)[n]!.card]);
        }
        const { stream } = await scanStreamOf(seller);
        const [scan] = await all(
          side.channels,
          "SELECT payload,stream_version::int AS version FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version DESC LIMIT 1",
          [stream],
        );
        const { assigned = [], heldItems = [] } = (scan?.payload ?? {}) as Partial<Scan>;
        const about = "check " + scan?.version + " has " + assigned.length + ", held " + heldItems.length;
        return [
          ...[...said].map(
            ([text, names]) => (names.length > 4 ? names.length + " listings" : names.join("+")) + ": " + text,
          ),
          ...(Number(scan?.version) > 1 ? [about] : []),
        ];
      };

      const comeDue = async () => {
        for (const { control } of [native, inc])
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
        owner: "ebay-comparison-native",
        base: ebay.base,
        ...(host.application === false ? {} : { client, secret, ruName }),
        keyring: sealing,
      });
      const logins = (["target", "control"] as const).map((input, i) => [input, roles[i]!, passwords[i]!] as const);
      await withProbe({ fixture: config, logins, inputOf, heard }, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        const runs = async (tag: string, host: Host, happens: Happens) => {
          const ran = await timed(native, () => happens(native, () => probe(host)));
          // Nothing of a seller's or of eBay's words, and no key.
          expect(heard.join("\n"), tag).not.toMatch(secrets);
          for (const line of heard.splice(0)) expect(line, tag).toMatch(/^\[channels\] /u);
          return ran;
        };
        const about = async (seller: string | readonly string[]) => {
          const found: string[] = [];
          for (const name of [seller].flat()) found.push(...(await stands(native, name)));
          return found;
        };
        /** The native job and the incumbent's over the same rows. */
        const pass = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const ran = await runs(tag, host, happens);
          const asked = ebay.asked();
          const processed = await timed(inc, () => happens(inc, () => incumbent(inc, host)));
          // Five are asked for at once, so their order says nothing.
          const texts = [asked, ebay.asked()].map((asked) => asked.map(requestText).sort()) as [string[], string[]];
          alike(tag + " requests", texts, [passes.get(native)!, passes.get(inc)!]);
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], [passes.get(native)!, passes.get(inc)!]);
          expect(ours.join("\n"), tag).not.toMatch(/access-for-/u);
          const schedule = await scheduleOf(native.control, job);
          if (host.application !== false) expect(schedule, tag).toBe(await scheduleOf(inc.control, job));
          note(tag, ran, schedule, "asked " + asked.length, processed, ...(await about(seller)));
        };
        /** The native job by itself. */
        const alone = async (tag: string, seller: string | readonly string[], happens = nothing) => {
          await comeDue();
          const ran = await runs(tag, {}, happens);
          const asked = "asked " + ebay.asked().length;
          note(tag, ran, await scheduleOf(native.control, job), asked, ...(await about(seller)));
        };
        /** Both begin with a seller's listings. A pass that follows none finds them. */
        const ready = async (...some: readonly string[]) => {
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_looks (connection_id,external_listing_id,variation,due_at)
              SELECT connection_id,external_listing_id,variation,$1 FROM channels_ebay_sale_links WHERE ended_at IS NULL
              ON CONFLICT DO NOTHING`,
            [ago(1)],
          );
          await passed(inc, 0, ...some);
          await copy();
        };
        const first = async (tag: string, seller: string) => {
          await ready(seller);
          await pass(tag, seller);
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await copy();
        await pass("a-nobody");
        note("a-not-due", await probe(), await incumbent(inc));
        await selling("a", { card: {} });
        await copy();
        await pass("a-without-an-application", "a", { application: false });
        await copy();
        await pass("a-with-one", "a");
        await pass("a-nothing-due", "a");
        console.info("a: the schedule");

        // What someone changed on eBay is told once two looks agree, and forgotten when it is gone.
        await selling("b", { card: {} });
        const b = cardOf("b", "card");
        await first("b-same", "b");
        ebay.has(b, { pricingSummary: { price: usd("12.00") } });
        await onward(regular, "b");
        await pass("b-found", "b");
        await onward(quarter, "b");
        await pass("b-confirmed", "b");
        await answers("b", "keep");
        await onward(regular, "b");
        await pass("b-kept", "b");
        await answers("b", "restore");
        await onward(regular, "b");
        await pass("b-restored-in-vain", "b");
        ebay.has(b, { availableQuantity: 4, pricingSummary: { price: usd("12.00") } });
        await onward(quarter, "b");
        await pass("b-another", "b");
        ebay.has(b);
        await onward(quarter, "b");
        await pass("b-gone", "b");
        // A new price here is a difference until it arrives.
        await wanting(b, { price: 1700 });
        await passed(inc, regular, "b");
        await copy();
        await pass("b-new-price", "b");
        console.info("b: a change on eBay");

        // Every kind of listing, looked at twice.
        const nine = { availableQuantity: 9 };
        const over = { offer: { status: "UNPUBLISHED" }, listing: { listingStatus: "ENDED" } } as const;
        await selling("c", {
          same: {},
          cheaper: { offer: { pricingSummary: { price: usd("14.99") } } },
          "in-tens": { offer: { pricingSummary: { price: usd("15.0") } } },
          more: { offer: { availableQuantity: 3 } },
          none: { offer: { availableQuantity: 0 }, listing: { listingStatus: "OUT_OF_STOCK" } },
          uncounted: { offer: { availableQuantity: null } },
          unpriced: { offer: { pricingSummary: {} } },
          euro: { offer: { pricingSummary: { price: { value: "15.00", currency: "EUR" } } } },
          sold: { offer: { availableQuantity: 1 }, listing: { soldQuantity: 1 } },
          "sold-uncounted": { offer: { availableQuantity: 1 }, listing: { soldQuantity: null } },
          "sold-and-read": { offer: { availableQuantity: 1 }, listing: { soldQuantity: 1 } },
          "sold-and-in-check": { offer: { availableQuantity: 1 }, listing: { soldQuantity: 1 } },
          "sold-and-recorded": { offer: { availableQuantity: 1 }, listing: { soldQuantity: 1 }, stock: 1 },
          "sold-before": { offer: { availableQuantity: 1 } },
          "sold-long-ago": { listing: { soldQuantity: 1 } },
          fewer: { stock: 1 },
          "off-sale": { wants: { price: null }, offer: { availableQuantity: 0 } },
          "back-on-sale": { wants: { price: null }, offer: { availableQuantity: 3 } },
          "off-and-ended": { wants: { price: null }, ...over },
          "other-sku": { offer: { ...nine, sku: "someone-elses" } },
          "no-sku": { offer: { ...nine, sku: null } },
          abroad: { offer: { ...nine, marketplaceId: "EBAY_GB" } },
          auction: { offer: { ...nine, format: "AUCTION" } },
          held: { listing: { listingOnHold: true }, offer: nine },
          odd: { listing: { listingStatus: "INACTIVE" }, offer: nine },
          unsent: { state: "failed", offer: nine },
          unasked: { state: "pending", offer: nine },
          unwanted: { wants: null, offer: nine },
          unknown: { stock: null, offer: nine },
          busy: { offer: nine },
          sent: { offer: nine },
        });
        await ordered(cardOf("c", "sold-and-read"), "order-read", { state: "pending" });
        await ordered(cardOf("c", "sold-and-in-check"), "order-in-check", { state: "in-check", checked: true });
        await ordered(cardOf("c", "sold-and-recorded"), "order-recorded", { state: "recorded" });
        await ordered(cardOf("c", "sold-before"), "order-before", { state: "pending", days: 3 });
        const sending = (card: string, status: string) =>
          inc.channels.query(
            `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
                source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,source_event_id,source_stream_id,
                source_stream_version,source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,terminal_at)
              SELECT $1,$2,$3,$4,'update',1,1,'{}',repeat('a',64),$5,1,at,'evt_'||$1,'stream',1,1,repeat('b',64),at,at,
                CASE WHEN $5='succeeded' THEN at END FROM (SELECT $6::timestamptz AS at) o`,
            [
              "op-" + card,
              targetOf("c").connectionId,
              "chl_" + cardOf("c", card).number,
              "lst_" + cardOf("c", card).number,
              status,
              ago(5),
            ],
          );
        await sending("busy", "pending");
        await sending("sent", "succeeded");
        await inc.channels.query(
          "UPDATE channels_ebay_sale_links SET unexplained=1,unexplained_since=$2 WHERE external_listing_id=$1",
          [externalOf(cardOf("c", "sold-long-ago")), ago(8 * 1440)],
        );
        await first("c-every-kind", "c");
        await onward(quarter, "c");
        await pass("c-again", "c");
        console.info("c: every kind of listing");

        // A listing that ended is recorded once two looks agree, and nothing new is listed for one that is up again.
        const twice = async (tag: string, seller: string) => {
          await first(tag, seller);
          await onward(quarter, seller);
          await pass(tag + "-twice", seller);
        };
        await selling("d-ended", { gone: over, stays: {} });
        await twice("d-ended", "d-ended");
        await onward(regular, "d-ended");
        await pass("d-ended-after", "d-ended");
        await selling("d-by-ebay", { gone: { listing: { listingStatus: "EBAY_ENDED" } } });
        await twice("d-by-ebay", "d-by-ebay");
        await selling("d-relisted", { again: { listing: { listingId: "555" } }, stays: {} });
        await twice("d-relisted", "d-relisted");
        await selling("d-sold", { gone: { ...over, listing: { listingStatus: "ENDED", soldQuantity: 2 } } });
        await twice("d-sold", "d-sold");
        await selling("d-unassigned", { gone: { ...over, assigned: false }, stays: {} });
        await twice("d-unassigned", "d-unassigned");
        // A check that runs and a stream that says it ended already stand in the way.
        await selling("d-checking", { gone: over });
        const checking = targetOf("d-checking");
        await inc.channels.query(
          `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state,due_at,deadline_at)
            VALUES ($1,$2,$3,'fence','checking',$4,$4)`,
          [(await scanStreamOf("d-checking")).bindingId, checking.accountId, checking.connectionId, ago(1)],
        );
        await twice("d-checking", "d-checking");
        await onBoth("UPDATE channels_ebay_listing_checks SET state='complete'");
        await onward(quarter, "d-checking");
        await pass("d-checked", "d-checking");
        await selling("d-already", { gone: over });
        await recordEbayLink(
          createPostgresEventStore({ pool: inc.channels }),
          inc.channels,
          sellerContext("acc_d-already"),
          linkOf(cardOf("d-already", "gone"), (await scanStreamOf("d-already")).bindingId),
          true,
        );
        await twice("d-already", "d-already");
        // Two at once, of which the first is answered first.
        await selling("d-two", { one: over, two: over, stays: {} });
        ebay.says({ [offerOf(cardOf("d-two", "two"))]: [{ first: () => pause(700) }] });
        await twice("d-two", "d-two");
        ebay.says({});
        console.info("d: listings that ended");

        // eBay refuses or does not answer.
        const refusal = (errorId: number) => ({ errors: [{ errorId }] });
        const wrong: Readonly<Record<string, EbayReply>> = {
          down: { status: 503, gives: {} },
          lapsed: { status: 401, gives: refusal(1001) },
          slow: { status: 408, gives: {} },
          system: { status: 400, gives: refusal(25_001) },
          forbidden: { status: 403, gives: refusal(1100) },
          missing: { status: 404, gives: refusal(25_713) },
          "missing-by-number": { status: 400, gives: refusal(25_713) },
          refused: { status: 400, gives: refusal(1002) },
          garbled: { gives: "{" },
          empty: { gives: "" },
          elsewhere: { status: 307, headers: { location: "http://127.0.0.1:9/offer" } },
          "hung-up": { hangsUp: true },
        };
        await selling("e", Object.fromEntries(Object.keys(wrong).map((card) => [card, {}])));
        ebay.says(
          Object.fromEntries(Object.entries(wrong).map(([card, reply]) => [offerOf(cardOf("e", card)), [reply]])),
        );
        await first("e-refused", "e");
        ebay.says({});
        await onward(hour, "e");
        await pass("e-an-hour-later", "e");
        // Asked for fewer calls, the job leaves the seller alone for an hour.
        const many = (count: number, card: Card = {}) =>
          Object.fromEntries(Array.from({ length: count }, (_, n) => ["card-" + n, card]));
        const limits = async (tag: string, seller: string) => {
          const [one, ...others] = cardsOf(seller).slice(0, 5);
          ebay.says({
            [offerOf(one!)]: [{ status: 429, gives: {}, first: () => pause(300) }],
            ...Object.fromEntries(others.map((known) => [offerOf(known), [{ first: () => pause(900) }]])),
          });
          await pass(tag, seller);
          ebay.says({});
        };
        await selling("e-limited", many(8));
        await ready("e-limited");
        await limits("e-limited", "e-limited");
        await onward(hour, "e-limited");
        await pass("e-limited-later", "e-limited");
        // An end found in the same pass is still recorded.
        await selling("e-limited-ended", { asked: {}, gone: over, ...many(5) });
        await first("e-limited-ended", "e-limited-ended");
        await onward(regular, "e-limited-ended");
        await limits("e-limited-ended-twice", "e-limited-ended");
        // Without a grant that can be used nothing is asked.
        await selling("e-denied", many(2));
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'sellerSetup' WHERE account_id='acc_e-denied'",
        );
        await first("e-denied", "e-denied");
        await selling("e-damaged", many(1));
        await damageCredential(inc.channels, keyring, targetOf("e-damaged").connectionId);
        await first("e-damaged", "e-damaged");
        await selling("e-silent", many(1));
        ebay.says({ [offerOf(cardOf("e-silent", "card-0"))]: [{ first: () => new Promise(() => undefined) }] });
        await first("e-silent", "e-silent");
        ebay.says({});
        console.info("e: when eBay does not say");

        // One seller at a time, fifty listings of theirs at most, and only where the Connection can be asked.
        await selling("f-one", many(2));
        await selling("f-two", many(52));
        await ready("f-one", "f-two");
        const later =
          "UPDATE channels_ebay_listing_looks SET due_at=due_at+interval '30 seconds' WHERE connection_id=$1";
        await onBoth(later, [targetOf("f-two").connectionId]);
        for (const turn of ["f-first", "f-second", "f-third"]) await pass(turn, ["f-one", "f-two"]);
        await selling("f-paused", many(1));
        await selling("f-production", many(1));
        const connection = (seller: string, change: string) =>
          inc.channels.query("UPDATE channel_connections SET " + change + " WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ]);
        await connection("f-paused", "status='paused'");
        await connection("f-production", "environment='production'");
        await ready("f-paused", "f-production");
        await pass("f-not-now", ["f-paused", "f-production"]);
        // A listing whose wanted state cannot be read fails by itself.
        await selling("f-torn", { torn: {}, whole: {} });
        await inc.channels.query(
          "UPDATE channels_channel_listing_links SET last_desired_payload=last_desired_payload-'draft' WHERE channel_listing_id=$1",
          ["chl_" + cardOf("f-torn", "torn").number],
        );
        await first("f-torn", "f-torn");
        console.info("f: whose turn it is");

        // A slow eBay ends the native pass sooner. What it did not come to is due at once.
        await selling("g", many(24));
        await ready("g");
        ebay.says(Object.fromEntries(cardsOf("g").map((known) => [offerOf(known), [{ first: () => pause(8_000) }]])));
        await alone("g-slow", "g");
        ebay.says({});
        await alone("g-the-rest", "g");
        await copy();
        console.info("g: a slow eBay");

        // A worker that dies, or loses its lease or a session, leaves nothing half done.
        const died = (run: Promise<string>) =>
          run.catch((error: Error) => {
            if (error.message !== DIED) throw error;
            return "died";
          });
        /** Whoever ran before is gone, with its sessions, its lease and what it had claimed. */
        const gone = async (seller: string) => {
          await until(
            pools.admin,
            "the sessions end",
            "SELECT WHERE NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename=ANY($1::text[]))",
            [roles],
          );
          await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", ["job:" + job]);
          ebay.says({});
          await passed(native, regular, seller);
        };
        /** A worker that dies while a write of its own takes a while. */
        const during =
          (table: string, when: string): Happens =>
          async ({ channels: db }, run) => {
            await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
            const ran = died(run());
            await until(pools.admin, "the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
            kill();
            const came = await ran;
            await db.query(`DROP TRIGGER slow ON ${table}; DROP FUNCTION slow()`);
            return came;
          };
        const whileAsked =
          (seller: string, first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ [offerOf(cardsOf(seller)[0]!)]: [{ first }] });
            return died(run());
          };
        // By then the other listing has been asked about too.
        const bothAsked = () => pause(2_000);
        const dies = async () => {
          await bothAsked();
          kill();
        };
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            ["job:" + job],
          );
          // The holder renews every second.
          await pause(2_500);
        };
        const cutting = async () => {
          await bothAsked();
          await pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [
            roles[0],
          ]);
        };
        let released: Promise<unknown> = Promise.resolve();
        /** Keeps the looks from everybody for so long. */
        const holding = (milliseconds: number) => async () => {
          const rival = await native.channels.connect();
          await rival.query("BEGIN");
          await rival.query("LOCK TABLE channels_ebay_listing_looks IN ACCESS EXCLUSIVE MODE");
          released = pause(milliseconds).then(async () => {
            await rival.query("COMMIT");
            rival.release();
          });
        };
        const stopping: Readonly<Record<string, (seller: string) => Happens>> = {
          "h-claiming": () => during("channels_ebay_listing_looks", "NEW.due_at>now()+interval '5 hours'"),
          "h-asked": (seller) => whileAsked(seller, dies),
          "h-recording": () => during("channels_ebay_sale_links", "NEW.ended_at IS NOT NULL"),
          "h-stolen": (seller) => whileAsked(seller, stealing),
          "h-cut": (seller) => whileAsked(seller, cutting),
          "h-locked": (seller) => whileAsked(seller, holding(2_000)),
          "h-locked-out": (seller) => whileAsked(seller, holding(8_000)),
        };
        for (const [seller, happens] of Object.entries(stopping)) {
          await selling(seller, { gone: over, stays: {} });
          await ready(seller);
          await alone(seller + "-found", seller);
          await passed(native, regular, seller);
          await alone(seller, seller, happens(seller));
          await released;
          await gone(seller);
          await alone(seller + "-mended", seller);
          await copy();
        }
        console.info("h: deaths, leases and sessions");

        // What one runtime found the other confirms, and both at once look at no listing twice.
        const shared: Side = { ...native, control: inc.control };
        const goesOn = async (tag: string, seller: string) => {
          await comeDue();
          const came = await timed(native, () => incumbent(shared));
          note(tag, came, "asked " + ebay.asked().length, ...(await stands(native, seller)));
        };
        for (const seller of ["i-handed-over", "i-handed-back"]) {
          await selling(seller, { gone: over, cheaper: { offer: { pricingSummary: { price: usd("9.00") } } } });
          await ready(seller);
          const turns = [() => alone(seller + "-native", seller), () => goesOn(seller + "-incumbent", seller)];
          for (const turn of seller === "i-handed-over" ? turns : turns.reverse()) {
            await turn();
            await passed(native, quarter, seller);
          }
        }
        await copy();
        await selling("i-one", many(6));
        await selling("i-two", many(6));
        await ready("i-one", "i-two");
        await comeDue();
        await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        const requests = ebay.asked().map(({ about }) => about);
        expect(new Set(requests).size).toBe(requests.length);
        // Whoever came second had the other seller, or came while nothing was left of the first one's.
        expect(requests.length % 6).toBe(0);
        heard.length = 0;
        console.info("i: both runtimes");
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  1_200_000,
);

const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-nobody=ran 0 0 0 | interval completed | asked 0 | processed 0",
  "a-not-due=not due | processed 0",
  "a-without-an-application=not due | interval completed | asked 0 | no job | card: unsaid never due",
  "a-with-one=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: compared due in 21600 s",
  "a-nothing-due=ran 0 0 0 | interval completed | asked 0 | processed 0 | card: compared due later",
  "b-same=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: compared due in 21600 s",
  "b-found=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: found 2 at 1200 for 2 at 1500 due in 900 s",
  "b-confirmed=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: confirmed 2 at 1200 for 2 at 1500 due in 21600 s",
  "b-kept=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: confirmed answered keep 2 at 1200 for 2 at 1500 due in 21600 s",
  "b-restored-in-vain=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: found 2 at 1200 for 2 at 1500 due in 900 s",
  "b-another=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: found 4 at 1200 for 2 at 1500 due in 900 s",
  "b-gone=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: compared due in 21600 s",
  "b-new-price=ran 1 1 1 | interval completed | asked 1 | processed 1 | card: found 2 at 1500 for 2 at 1700 due in 900 s",
  "c-every-kind=ran 30 30 29 | interval completed | asked 29 | processed 30 | 9 listings: compared due in 21600 s | cheaper: found 2 at 1499 for 2 at 1500 due in 900 s | more: found 3 at 1500 for 2 at 1500 due in 900 s | none: found 0 at 1500 for 2 at 1500 due in 900 s | 12 listings: unsaid due in 21600 s | sold-uncounted+sold-and-in-check: found 1 at 1500 for 2 at 1500 due in 900 s | fewer: found 2 at 1500 for 1 at 1500 due in 900 s | back-on-sale: found 3 at 1500 for 0 at 1500 due in 900 s | unasked: unsaid due | busy: unsaid due in 900 s | sent: found 9 at 1500 for 2 at 1500 due in 900 s",
  "c-again=ran 9 9 8 | interval completed | asked 8 | processed 9 | 9 listings: compared due later | cheaper: confirmed 2 at 1499 for 2 at 1500 due in 21600 s | more: confirmed 3 at 1500 for 2 at 1500 due in 21600 s | none: confirmed 0 at 1500 for 2 at 1500 due in 21600 s | 12 listings: unsaid due later | sold-uncounted+sold-and-in-check: confirmed 1 at 1500 for 2 at 1500 due in 21600 s | fewer: confirmed 2 at 1500 for 1 at 1500 due in 21600 s | back-on-sale: confirmed 3 at 1500 for 0 at 1500 due in 21600 s | unasked: unsaid due | busy: unsaid due in 900 s | sent: confirmed 9 at 1500 for 2 at 1500 due in 21600 s",
  "d-ended=ran 2 2 2 | interval completed | asked 2 | processed 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "d-ended-twice=ran 2 2 2 | interval completed | asked 1 | processed 1 | gone: ended, compared due in 21600 s | stays: compared due later | check 2 has 1, held 1",
  "d-ended-after=ran 1 1 1 | interval completed | asked 1 | processed 1 | gone: ended, compared due | stays: compared due in 21600 s | check 2 has 1, held 1",
  "d-by-ebay=ran 1 1 1 | interval completed | asked 1 | processed 1 | gone: found due in 900 s",
  "d-by-ebay-twice=ran 2 2 2 | interval completed | asked 1 | processed 1 | gone: ended, compared due in 21600 s | check 2 has 0, held 1",
  "d-relisted=ran 2 2 2 | interval completed | asked 2 | processed 2 | again: found due in 900 s | stays: compared due in 21600 s",
  "d-relisted-twice=ran 2 2 2 | interval completed | asked 1 | processed 1 | again: ended, compared due in 21600 s | stays: compared due later | check 2 has 1, held 2",
  "d-sold=ran 1 1 1 | interval completed | asked 1 | processed 1 | gone: unsaid due in 21600 s",
  "d-sold-twice=ran 0 0 0 | interval completed | asked 0 | processed 0 | gone: unsaid due later",
  "d-unassigned=ran 2 2 2 | interval completed | asked 2 | processed 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "d-unassigned-twice=ran 2 2 2 | interval completed | asked 1 | processed 1 | gone: confirmed due in 21600 s | stays: compared due later",
  "d-checking=ran 1 1 1 | interval completed | asked 1 | processed 1 | gone: found due in 900 s",
  "d-checking-twice=ran 2 2 1 | interval completed | asked 1 | processed 1 | gone: confirmed due in 900 s",
  "d-checked=ran 2 2 2 | interval completed | asked 1 | processed 1 | gone: ended, compared due in 21600 s | check 2 has 0, held 1",
  "d-already=ran 1 1 1 | interval completed | asked 1 | processed 1 | gone: found due in 900 s",
  "d-already-twice=ran 2 2 1 | interval completed | asked 1 | processed 1 | gone: confirmed due in 900 s",
  "d-two=ran 3 3 3 | interval completed | asked 3 | processed 3 | one+two: found due in 900 s | stays: compared due in 21600 s",
  "d-two-twice=ran 3 3 3 | interval completed | asked 2 | processed 2 | one+two: ended, compared due in 21600 s | stays: compared due later | check 2 has 1, held 1",
  "e-refused=ran 12 12 0 | interval completed | asked 12 | processed 12 | 8 listings: unsaid due in 3600 s | forbidden+missing+missing-by-number+refused: unsaid due in 21600 s",
  "e-an-hour-later=ran 8 8 8 | interval completed | asked 8 | processed 8 | 8 listings: compared due in 21600 s | forbidden+missing+missing-by-number+refused: unsaid due later",
  "e-limited=ran 4 4 4 | interval completed | asked 5 | processed 8 | card-0+card-5+card-6+card-7: unsaid due in 3600 s | card-1+card-2+card-3+card-4: compared due in 21600 s",
  "e-limited-later=ran 4 4 4 | interval completed | asked 4 | processed 4 | card-0+card-5+card-6+card-7: compared due in 21600 s | card-1+card-2+card-3+card-4: compared due later",
  "e-limited-ended=ran 7 7 7 | interval completed | asked 7 | processed 7 | 6 listings: compared due in 21600 s | gone: found due in 900 s",
  "e-limited-ended-twice=ran 5 5 5 | interval completed | asked 5 | processed 7 | asked+card-3+card-4: compared due in 3600 s | gone: ended, compared due in 21600 s | card-0+card-1+card-2: compared due in 21600 s | check 2 has 6, held 1",
  "e-denied=ran 0 0 0 | interval completed | asked 0 | processed 2 | card-0+card-1: unsaid due in 3600 s",
  "e-damaged=ran 0 0 0 | interval completed | asked 0 | processed 1 | card-0: unsaid due in 3600 s",
  "e-silent=ran 1 1 0 | interval completed | asked 1 | processed 1 | card-0: unsaid due in 3600 s",
  "f-first=ran 2 2 2 | interval completed | asked 2 | processed 2 | card-0+card-1: compared due in 21600 s | 52 listings: unsaid due",
  "f-second=ran 50 50 50 | interval completed | asked 50 | processed 50 | card-0+card-1: compared due later | 50 listings: compared due in 21600 s | card-50+card-51: unsaid due",
  "f-third=ran 2 2 2 | interval completed | asked 2 | processed 2 | card-0+card-1: compared due later | 50 listings: compared due later | card-50+card-51: compared due in 21600 s",
  "f-not-now=ran 0 0 0 | interval completed | asked 0 | processed 0 | card-0: unsaid due | card-0: unsaid due",
  "f-torn=ran 2 1 1 | interval unfinished | asked 2 | failed: Cannot read properties of undefined (reading 'price') | torn: unsaid due in 21600 s | whole: compared due in 21600 s",
  "g-slow=ran 20 20 20 | interval completed | asked 20 | 20 listings: compared due in 21600 s | card-20+card-21+card-22+card-23: unsaid due in 0 s",
  "g-the-rest=ran 4 4 4 | interval completed | asked 4 | 20 listings: compared due later | card-20+card-21+card-22+card-23: compared due in 21600 s",
  "h-claiming-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-claiming=died | interval unfinished | asked 0 | gone: found due | stays: compared due",
  "h-claiming-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-asked-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-asked=died | interval unfinished | asked 2 | gone: found due in 21600 s | stays: compared due in 21600 s",
  "h-asked-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-recording-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-recording=died | interval unfinished | asked 2 | gone: confirmed due in 21600 s | stays: compared due in 21600 s",
  "h-recording-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-stolen-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-stolen=lease lost | interval unfinished | asked 2 | gone: found due in 21600 s | stays: compared due in 21600 s",
  "h-stolen-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-cut-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-cut=drain unconfirmed | interval unfinished | asked 2 | gone: found due in 21600 s | stays: compared due in 21600 s",
  "h-cut-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-locked-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-locked=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-locked-mended=ran 1 1 1 | interval completed | asked 1 | gone: ended, compared due | stays: compared due in 21600 s | check 2 has 1, held 1",
  "h-locked-out-found=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | stays: compared due in 21600 s",
  "h-locked-out=ran 2 1 1 | interval unfinished | asked 2 | gone: found due in 21600 s | stays: compared due in 21600 s",
  "h-locked-out-mended=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | stays: compared due in 21600 s | check 2 has 1, held 1",
  "i-handed-over-native=ran 2 2 2 | interval completed | asked 2 | gone: found due in 900 s | cheaper: found 2 at 900 for 2 at 1500 due in 900 s",
  "i-handed-over-incumbent=processed 2 | asked 2 | gone: ended, compared due in 21600 s | cheaper: confirmed 2 at 900 for 2 at 1500 due in 21600 s | check 2 has 1, held 1",
  "i-handed-back-incumbent=processed 2 | asked 2 | gone: found due in 900 s | cheaper: found 2 at 900 for 2 at 1500 due in 900 s",
  "i-handed-back-native=ran 3 3 3 | interval completed | asked 2 | gone: ended, compared due in 21600 s | cheaper: confirmed 2 at 900 for 2 at 1500 due in 21600 s | check 2 has 1, held 1",
];
