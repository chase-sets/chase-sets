import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn, type EbayAnswer, type EbayAsked } from "../../ebay-connection/tests/ebay-stand-in";
import {
  DIED,
  alike,
  all,
  cursorExpired,
  cursorOf,
  damageCredential,
  day,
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
  type Made,
  type Pass,
} from "../../ebay-connection/tests/native-parity-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import type { StockList } from "../domain/listing-stock";
import { ebayListingStockWaitingSql } from "../read-model/waiting-stock";

const name = "channels_ebay_stock_parity";
const job = "job:channels.ebay-listing-stock.lane-1";
const intervalMs = 60_000;
const roles = ["ebay_stock_target_writer", "ebay_stock_lease_writer"] as const;
// Each side has every database of its own.
const schemas = ["ebay_stock_native", "ebay_stock_control", "incumbent_channels", "incumbent_control"] as const;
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
          [name, "channels-ebay-stock-parity:" + marker, roles, major],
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
  await native.channels.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_stock_native TO ebay_stock_target_writer;
        GRANT UPDATE ON channel_connections,channels_ebay_seller_bindings TO ebay_stock_target_writer;
        GRANT UPDATE,DELETE ON channels_ebay_stock_runs TO ebay_stock_target_writer;
        GRANT DELETE ON channels_ebay_listing_stock TO ebay_stock_target_writer;
        GRANT INSERT,UPDATE ON channels_ebay_listing_census_reservations,channel_connection_health,channel_connection_attention,
          event_store_streams TO ebay_stock_target_writer;
        GRANT INSERT ON event_store_events TO ebay_stock_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_stock_target_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_stock_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_stock_lease_writer`);
  return { native, inc, passwords };
}

/** What a deployment has: an application, unless it lacks one, and lists, unless they are off. */
type Host = Readonly<{ application?: false; lists?: false }>;

function services({ channels: target }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  const unexpected = async () => {
    throw new Error("unexpected call");
  };
  return channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: unexpected,
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: keyring,
    ebayListingStockEnabled: host.lists !== false,
    // The seller's page asks what Inventory has. No pass of the job does.
    listedSlabs: { readKnownSlabs: async () => [], listedSlabItemId: () => "unexpected", addListedSlab: unexpected },
  });
}

/** One run of the incumbent's lane, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayListingStockRunners({
    services: { channels: services(side, host) },
  });
  expect(others).toEqual([]);
  // Without an application the worker has no such lane.
  if (!runner) return "no lane";
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-stock-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

type Row = Readonly<Record<string, unknown>>;
type Called = Readonly<{ seller: string; said: unknown }>;

/** eBay as this job knows it: it only searches a seller's listings. */
async function startEbay() {
  const shops = new Map<string, readonly Elsewhere[]>();
  /** How many listings eBay names at once, for a seller who does not get all of them. */
  const paged = new Map<string, number>();
  const refuses = new Map<string, (asked: Called) => EbayAnswer | undefined>();
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    if (method !== "POST" || url.pathname !== "/graphql") return undefined;
    const asked = { seller: sellerOf(headers), said: JSON.parse(body) as unknown };
    const { seller, said } = asked;
    const usual = { gives: searched(shops.get(seller) ?? [], said, paged.get(seller)) };
    return [seller, refuses.get(seller)?.(asked) ?? usual];
  });
  return {
    ...ebay,
    paged,
    /** What eBay answers to a seller's search instead. */
    refuses: (seller: string, answer?: EbayAnswer, when: (asked: Called) => boolean = () => true) => {
      if (answer) refuses.set(seller, (asked) => (when(asked) ? answer : undefined));
      else refuses.delete(seller);
    },
    /** What a seller has there from now on, beside what they had. */
    has: (seller: string, listing: Elsewhere) => shops.set(seller, [...(shops.get(seller) ?? []), listing]),
  };
}
/** Requests in short: how often each seller's listings were searched. */
function sought(asked: readonly EbayAsked[]) {
  const times = new Map<string, number>();
  for (const { headers } of asked) times.set(sellerOf(headers), (times.get(sellerOf(headers)) ?? 0) + 1);
  return [...times].map(([seller, count]) => seller + " searched " + count).join(", ");
}

// What a store or chance decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["global_position"],
  channels_ebay_stock_runs: ["lease_id"],
};
const kept = ({ channels: db }: Side) =>
  everyRow(db, decided, (text) =>
    // The order of the listings eBay calls single says nothing.
    text.replace(
      /(\\"single\\":\[)([^\]]*)\]/gu,
      (_, start, ids) => start + String(ids).split(",").sort().join() + "]",
    ),
  );

/** eBay's words for who graded a card, the grade and its certificate. */
const slab = (certificate: string | null, grade = "275022", company = "275010") => ({
  itemCondition: {
    conditionDescriptors: [
      ["27501", company, null],
      ["27502", grade, null],
      ...(certificate === null ? [] : [["27503", null, certificate]]),
    ].map(([id, value, additionalInformation]) => ({
      conditionDescriptor: { conditionDescriptorId: id },
      conditionDescriptorValues: value === null ? null : [{ conditionDescriptorValueId: value }],
      additionalInformation,
    })),
  },
});
const secrets = /access-for-|refresh-|throwaway-app|Bearer/u;
const config = readFixture("CHANNELS_EBAY_LISTING_STOCK", name);
it.skipIf(!config)(
  "lists natively which of a seller's eBay listings can become inventory, with the incumbent's requests and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay listing stock fixture");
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
      /** A time of the fixture's own, the same on both sides. */
      const ago = (minutes: number) => new Date(began - minutes * 60_000);
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirrorSchemas(pools.admin, [["incumbent_channels", "ebay_stock_native"]]);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      const setsUp = async (side: Side, seller: string, generation: number) => {
        const { channels: db } = side;
        await createEbaySellerSetupRuntime({
          db,
          eventStore: createPostgresEventStore({ pool: db }),
          ebayConnection: services(side).ebayConnection!,
          read: setupRead,
          storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
        }).select(targetOf(seller), choice(generation), sellerContext("acc_" + seller));
      };
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (seller: string) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", sellerContext(account));
        sellers.set(seller, connectionId);
        await setsUp(inc, seller, 0);
        await foldConnection(inc.channels, connectionId);
      };
      const lacks = (side: Side, seller: string, access: "inventoryPublication" | "listingCensus") =>
        side.channels.query(
          "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-$2::text WHERE account_id=$1",
          ["acc_" + seller, access],
        );
      /** What each listing is called here, by the number eBay gave it. */
      const cards = new Map<string, string>();
      type Sold = Readonly<{
        /** What eBay says about the card. A PSA 9 with a certificate of its own unless it says so. */
        card?: Row;
        made?: Made | readonly Made[];
        changes?: Row;
      }>;
      /** A seller with these cards on eBay. */
      const selling = async (seller: string, listed: Readonly<Record<string, Sold>>) => {
        await connected(seller);
        for (const [card, { card: said, made = {}, changes }] of Object.entries(listed)) {
          const number = String(110_000_000_000 + cards.size);
          cards.set(number, card);
          const about = said ?? slab(String(80_000_000 + cards.size));
          ebay.has(
            seller,
            elsewhere(number, card, made, { sellerProduct: { title: card + " on eBay", ...about }, ...changes }),
          );
        }
      };

      /** Nothing else is due, and for these sellers so much time has passed. */
      const passed = async ({ channels: db }: Side, seconds: number, ...some: readonly string[]) => {
        const connections = some.map((seller) => targetOf(seller).connectionId);
        const far = new Date(began + 500 * day);
        // The others wait a thousand days longer, until it is their turn again.
        await db.query(
          `UPDATE channels_ebay_stock_runs SET due_at=due_at+make_interval(days=>CASE WHEN due_at<$1 THEN 1000 ELSE -1000 END)
              WHERE (due_at<$1)<>(connection_id=ANY($2))`,
          [far, connections],
        );
        await db.query(
          `UPDATE channels_ebay_stock_runs SET due_at=due_at-make_interval(secs=>$1),asked_at=asked_at-make_interval(secs=>$1),
              read_at=read_at-make_interval(secs=>$1) WHERE connection_id=ANY($2)`,
          [seconds, connections],
        );
      };
      /** So much time has passed for these sellers, and nothing else is due. */
      const later = async (seconds: number, ...some: readonly string[]) => {
        await passed(inc, seconds, ...some);
        await copy();
      };
      /** The same, where each job goes on from what it kept itself. */
      const onward = async (seconds: number, ...some: readonly string[]) => {
        for (const side of [inc, native]) await passed(side, seconds, ...some);
      };
      const runOf = async ({ channels: db }: Side, seller: string) =>
        (
          await all(db, "SELECT * FROM channels_ebay_stock_runs WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ])
        )[0];
      /** The seller asks for a list. */
      const reads = async (side: Side, seller: string) => {
        const target = targetOf(seller);
        await timed(side, () =>
          services(side).ebayListingStock.listingStock(target, {
            value: { intent: "read" },
            context: sellerContext(target.accountId),
          }),
        );
        await passed(side, 0, seller);
      };

      const parts = (...some: readonly unknown[]) => some.filter(Boolean).join(" ");
      /** How a seller's list stands. */
      const stands = async (side: Side, seller: string) => {
        const { accountId } = targetOf(seller);
        const run = await runOf(side, seller);
        const list = run?.stage === "ready" ? (run.list as StockList) : undefined;
        const budget = await all(
          side.channels,
          `SELECT used||' of '||calls AS is FROM channels_ebay_listing_census_reservations
            WHERE binding_id IN (SELECT 'stock:'||binding_id FROM channels_ebay_seller_bindings WHERE account_id=$1) ORDER BY reserved_at`,
          [accountId],
        );
        return [
          run
            ? parts(
                run.stage,
                run.reason,
                run.checkpoint && "read partly",
                run.due_at && "tried " + run.attempts + ", " + dueIn(passes.get(side)!.at(-1)!, run.due_at),
              )
            : "no run",
          list
            ? parts(
                "can add",
                list.choices.length,
                ...list.choices.map(
                  ({ listingId, company, grades }) =>
                    cards.get(listingId) + " (" + company + " " + grades.map(({ label }) => label).join(" or ") + ")",
                ),
              )
            : "",
          list ? list.skipped.map(({ reason, count }) => reason + " " + count).join(", ") : "",
          budget.length ? "calls " + budget.map(({ is }) => is).join("+") : "",
        ];
      };

      const comeDue = () =>
        native.control.query(
          `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
            WHERE runner_name=$1 AND next_run_at>now()`,
          [job],
        );
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.filter(Boolean).join(" | "));
        console.info(said.at(-1));
      };

      /** What the native job wrote to its log since the last look. */
      const heard: string[] = [];
      const { id: client, secret, ruName } = application;
      const sealing = JSON.stringify({
        activeKeyId: keyring.activeKeyId,
        keys: [...keyring.keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      const inputOf = (host: Host = {}) => ({
        interval: intervalMs,
        owner: "ebay-stock-native",
        base: ebay.base,
        ...(host.application === false ? {} : { client, secret, ruName }),
        keyring: sealing,
        enabled: host.lists !== false,
      });
      const logins = (["target", "control"] as const).map((input, i) => [input, roles[i]!, passwords[i]!] as const);
      await withProbe({ fixture: config, logins, inputOf, heard }, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        /** What happens to a side while its job runs. */
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        /** The native job's pass. The worker leaves one out when nothing waits, so whatever it takes up was found. */
        const runs = async (tag: string, host: Host, happens: Happens) => {
          const waits = await all(native.channels, ebayListingStockWaitingSql, [host.lists !== false]);
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const idle = ran.startsWith("ran 0 ") || ran.startsWith("not due") || ran === "contended";
          expect(waits.length > 0 || idle, tag).toBe(true);
          // Nothing of a seller's or of eBay's words, and no key.
          expect(heard.join("\n"), tag).not.toMatch(secrets);
          for (const line of heard.splice(0)) expect(line, tag).toMatch(/^\[channels\] /u);
          return ran;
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
          const texts = [asked, ebay.asked()].map((asked) => asked.map(requestText)) as [string[], string[]];
          alike(tag + " requests", texts, [passes.get(native)!, passes.get(inc)!]);
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], [passes.get(native)!, passes.get(inc)!]);
          expect(ours.join("\n"), tag).not.toMatch(/access-for-/u);
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await scheduleOf(native.control, job), sought(asked), processed, ...about);
        };
        /** The native job by itself. */
        const alone = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const ran = await runs(tag, host, happens);
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await scheduleOf(native.control, job), sought(ebay.asked()), ...about);
        };
        const refusal = (errorId: number) => ({ errors: [{ errorId }] });
        const lists = async (tag: string, seller: string, happens = nothing) => {
          await reads(inc, seller);
          await copy();
          return pass(tag, seller, {}, happens);
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await copy();
        await pass("a-nobody");
        note("a-not-due", await probe());
        await selling("a", { card: {} });
        await reads(inc, "a");
        await copy();
        // Without an eBay application a list waits, whoever has the job.
        await pass("a-without-an-application", "a", { application: false });
        await copy();
        await pass("a-with-one", "a");
        console.info("a: the schedule");

        // The seller is shown which listings can become inventory and why others cannot.
        const terms = (listingFormat: string, lotSize: number | null) => ({
          listingTerms: { listingFormat, lotSize },
        });
        await selling("b", {
          plain: {},
          ten: { card: slab("81234567", "275020", "275013") },
          number: { card: slab("7777-7777") },
          "same-number": { card: slab("77777777", "275022", "275015") },
          twin: { card: slab("66666666") },
          "twin-auction": { card: slab("6666 6666"), changes: terms("AUCTION", null) },
          "lot-of-one": { changes: terms("FIXED_PRICE", 1) },
          lot: { changes: terms("FIXED_PRICE", 4) },
          abroad: { changes: { marketplace: "EBAY_GB" } },
          stopped: { changes: { listingOnHoldPolicies: { __typename: "ListingOnHoldPolicies" } } },
          varied: { changes: { __typename: "VariationListing" } },
          several: { made: [{ sku: "S-1" }, { sku: "S-2" }] },
          raw: { card: elsewhere("", "", {}).listing!.sellerProduct as Row },
          uncertified: { card: slab(null) },
          unnumbered: { card: slab("N/A") },
          "unknown-company": { card: slab("55555555", "275022", "1") },
          "two-of-them": { made: { quantity: 2 } },
          "sold-out": { made: { quantity: 0 } },
          free: { made: { price: "0.00" } },
          undescribed: { card: { title: null, itemCondition: null } },
        });
        await lists("b-list", "b");
        // Asked again, everything is read again.
        await lists("b-list-again", "b");
        await pass("b-nothing-left", "b");
        await selling("b-empty", {});
        await lists("b-empty", "b-empty");
        // eBay calls AGS and FCG "Other", and each company has grades of its own.
        const other = (certificate: string, points = "275022") => ({ card: slab(certificate, points, "2750123") });
        await selling("b-other", {
          ags: other("90000001"),
          "fcg9.5": other("90000002", "275021"),
          "ags or fcg": other("90000003"),
          bags: other("90000004"),
          rcg: { card: slab("90000005", "275020", "2750117") },
          bccg: { card: slab("90000006", "275022", "275011") },
          // Two companies' slabs have one number, and one listing that could be either of two.
          "ags twin": other("90000007"),
          "fcg twin": other("90000007"),
          "ags again": other("90000008"),
          again: other("90000008"),
        });
        await lists("b-other", "b-other");
        console.info("b: what can become inventory");

        // A list that cannot be read is tried again, and then the seller hears why.
        const down = { status: 503, gives: {} };
        await selling("c-down", { card: {} });
        await reads(inc, "c-down");
        await copy();
        ebay.refuses("c-down", down);
        for (const attempt of [1, 2, 3, 4]) {
          await pass("c-down-" + attempt, "c-down");
          await later(20, "c-down");
        }
        const wrong: Readonly<Record<string, EbayAnswer>> = {
          "c-lapsed": { status: 401, gives: refusal(1001) },
          "c-limited": { status: 429, gives: {} },
          "c-refused": { status: 400, gives: refusal(1002) },
          "c-unreadable": { gives: { data: null } },
          "c-garbled": { gives: "{" },
          "c-elsewhere": { status: 307, headers: { location: "http://127.0.0.1:9/graphql" } },
        };
        for (const [seller, answer] of Object.entries(wrong)) {
          await selling(seller, { card: {} });
          ebay.refuses(seller, answer);
          await lists(seller, seller);
        }
        await selling("c-lost", { card: {} });
        ebay.says({ "c-lost": [{ hangsUp: true }] });
        await lists("c-lost", "c-lost");
        ebay.says({});
        // What was read is kept, and getting further starts the count of tries again.
        const five = { one: {}, two: {}, three: {}, four: { changes: { __typename: "VariationListing" } }, five: {} };
        await selling("c-pages", five);
        ebay.paged.set("c-pages", 2);
        ebay.refuses("c-pages", down, ({ said }) => cursorOf(said) === "after-4");
        await lists("c-pages", "c-pages");
        await onward(20, "c-pages");
        await pass("c-pages-no-further", "c-pages");
        ebay.refuses("c-pages");
        await onward(20, "c-pages");
        await pass("c-pages-read", "c-pages");
        // A cursor that ran out starts the listings over.
        await selling("c-cursor", five);
        ebay.paged.set("c-cursor", 2);
        ebay.refuses("c-cursor", { gives: cursorExpired }, ({ said }) => cursorOf(said) === "after-2");
        await lists("c-cursor", "c-cursor");
        ebay.refuses("c-cursor");
        await onward(20, "c-cursor");
        await pass("c-cursor-read", "c-cursor");
        // Nobody waits longer than a quarter of an hour for a list.
        await selling("c-late", { card: {} });
        await reads(inc, "c-late");
        await later(901, "c-late");
        await pass("c-late", "c-late");
        // One that began in time gives back the calls it reserved.
        await selling("c-late-reading", { card: {} });
        ebay.refuses("c-late-reading", down);
        await lists("c-late-reading", "c-late-reading");
        await later(901, "c-late-reading");
        await pass("c-late-given-up", "c-late-reading");
        // The seller has to renew their access to be read, and needs none to publish.
        await selling("c-no-census", { card: {} });
        await reads(inc, "c-no-census");
        await lacks(inc, "c-no-census", "listingCensus");
        await copy();
        await pass("c-no-census", "c-no-census");
        await selling("c-read-only", { card: {} });
        await reads(inc, "c-read-only");
        await lacks(inc, "c-read-only", "inventoryPublication");
        await copy();
        await pass("c-read-only", "c-read-only");
        await selling("c-damaged", { card: {} });
        await reads(inc, "c-damaged");
        await damageCredential(inc.channels, keyring, targetOf("c-damaged").connectionId);
        await copy();
        await pass("c-damaged", "c-damaged");
        // The seller changes their setup while eBay is read.
        await selling("c-changed", { card: {} });
        ebay.says({ "c-changed": [{ first: () => setsUp(asking, "c-changed", 1) }] });
        await lists("c-changed", "c-changed");
        ebay.says({});
        /** So many reads were made today, each of so many calls. */
        const spent = async (binding: string, count: number, calls: number) => {
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,reserved_at,calls,used)
              SELECT gen_random_uuid(),$1,'review',$2::timestamptz+n*interval '1 second',$4,$4 FROM generate_series(1,$3::int) n`,
            [binding, ago(120), count, calls],
          );
          await copy();
        };
        // Lists have a few reads a day of their own, and all sellers together may ask eBay for so much.
        for (const [seller, count] of [
          ["c-one-left", 5],
          ["c-seller-daily", 6],
        ] as const) {
          await selling(seller, { card: {} });
          await reads(inc, seller);
          const [binding] = await all(
            inc.channels,
            "SELECT 'stock:'||binding_id AS id FROM channels_ebay_seller_bindings WHERE account_id=$1",
            ["acc_" + seller],
          );
          await spent(String(binding!.id), count, 10);
          await pass(seller, seller);
        }
        await selling("c-app-daily", { card: {} });
        await reads(inc, "c-app-daily");
        await spent("everybody", 1, 1990);
        await pass("c-app-daily", "c-app-daily");
        await inc.channels.query("DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id='everybody'");
        await copy();
        // A paused Connection waits, and so does one of the other eBay environment.
        await selling("c-paused", { card: {} });
        await reads(inc, "c-paused");
        const facts = (change: string) =>
          inc.channels.query("UPDATE channels_connection_facts SET " + change + " WHERE connection_id=$1", [
            targetOf("c-paused").connectionId,
          ]);
        await facts("status='paused'");
        await copy();
        await pass("c-paused", "c-paused");
        await facts("status='active',environment='production'");
        await copy();
        await pass("c-production", "c-paused");
        // Whoever waits longest is first.
        for (const seller of ["c-second", "c-first"]) {
          await selling(seller, { card: {} });
          await reads(inc, seller);
        }
        await passed(inc, 5, "c-first", "c-second");
        await inc.channels.query(
          "UPDATE channels_ebay_stock_runs SET due_at=due_at-interval '1 minute' WHERE connection_id=$1",
          [targetOf("c-first").connectionId],
        );
        await copy();
        await pass("c-turn-1", ["c-first", "c-second"]);
        await pass("c-turn-2", ["c-first", "c-second"]);
        console.info("c: lists that stay out");

        // Turned off, eBay is not read.
        const off: Host = { lists: false };
        await selling("d", { card: {} });
        await reads(inc, "d");
        await copy();
        await pass("d-off", "d", off);
        await pass("d-on", "d");
        console.info("d: turned off");

        // What belongs to a connection that ended is forgotten, and so are old results.
        const confirmed = (seller: string, card: string, status: "waiting" | "added" | "refused", days: number) =>
          inc.channels.query(
            `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
              storage_location_id,status,reason,item_id,draft_id,asked_at,position,updated_at)
              VALUES ($1,$2,$3,'{}','cat_a','grade_a','storage-1',$4,$5,$6,$7,$8,0,$8)`,
            [
              targetOf(seller).connectionId,
              card,
              "acc_" + seller,
              status,
              status === "refused" ? "location" : null,
              status === "added" ? "itm_" + card : null,
              status === "added" ? "lst_" + card : null,
              ago(days * 1440),
            ],
          );
        const waiting = async (...at: readonly string[]) => {
          const found: string[] = [];
          for (const time of at) {
            const asked = ebayListingStockWaitingSql.replaceAll("now()", "$2::timestamptz");
            const rows = await all(native.channels, asked, [true, time]);
            found.push(time.slice(11, 19) + (rows.length ? " something" : " nothing"));
          }
          return found.join(", ");
        };
        // Yesterday, when nobody's list was due yet.
        const yesterday = new Date(began - day).toISOString().slice(0, 11);
        const times = ["00:09:59", "00:10:00", "00:10:04", "00:10:05"].map((time) => yesterday + time + "Z");
        const left = async () => {
          const rows = await all(
            native.channels,
            "SELECT listing_id AS id FROM channels_ebay_listing_stock ORDER BY 1",
          );
          return "kept " + (rows.map(({ id }) => id).join(" ") || "none");
        };
        await selling("e", {});
        await confirmed("e", "e-new", "waiting", 1);
        await confirmed("e", "e-added", "added", 89);
        await copy();
        note("e-nothing-to-forget", await waiting(...times));
        await pass("e-kept");
        note("e-kept", await left());
        await confirmed("e", "e-old", "added", 92);
        await confirmed("e", "e-old-refused", "refused", 92);
        await copy();
        note("e-old", await waiting(...times));
        await pass("e-old-forgotten");
        note("e-old-forgotten", await left());
        const ended = async (seller: string) => {
          await inc.channels.query(
            "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE account_id=$1",
            ["acc_" + seller],
          );
          await copy();
        };
        await selling("e-ended", { card: {} });
        await lists("e-listed", "e-ended");
        await ended("e-ended");
        note("e-ended", await waiting(...times));
        // Off, the job still forgets.
        await pass("e-ended-forgotten", "e-ended", off);
        await ended("e");
        note("e-over", await waiting(...times));
        await pass("e-over-forgotten");
        note("e-over-forgotten", await left());
        console.info("e: what is forgotten");

        // What was kept of a list and cannot be read ends it after a few tries, and its calls are given back.
        const spoiled = {
          "f-torn": "checkpoint=left(checkpoint,1)",
          "f-strange": `checkpoint='{"legacy":{"page":"one"},"single":[]}'`,
        };
        for (const [seller, change] of Object.entries(spoiled)) {
          await selling(seller, five);
          ebay.paged.set(seller, 2);
          ebay.refuses(seller, down, ({ said }) => cursorOf(said) === "after-2");
          await lists(seller, seller);
          ebay.refuses(seller);
          await native.channels.query("UPDATE channels_ebay_stock_runs SET " + change + " WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ]);
          for (const tried of [2, 3, 4]) {
            await passed(native, 20, seller);
            await alone(seller + "-" + tried, seller);
          }
        }
        await copy();
        console.info("f: damaged rows");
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
          await passed(native, 180, seller);
        };
        /** A worker that dies while a write of its own takes a while. */
        const during =
          (when: string): Happens =>
          async ({ channels: db }, run) => {
            await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE INSERT OR UPDATE ON channels_ebay_stock_runs FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
            const ran = died(run());
            await until(pools.admin, "the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
            kill();
            const came = await ran;
            await db.query("DROP TRIGGER slow ON channels_ebay_stock_runs; DROP FUNCTION slow()");
            return came;
          };
        const whileAsked =
          (seller: string, first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ [seller]: [{ first }] });
            return died(run());
          };
        const dies = async () => kill();
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            ["job:" + job],
          );
          // The holder renews every second.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        };
        const cutting = () =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [roles[0]]);
        let released: Promise<unknown> = Promise.resolve();
        /** Keeps the runs from everybody for so long. */
        const holding = (milliseconds: number) => async () => {
          const rival = await native.channels.connect();
          await rival.query("BEGIN");
          await rival.query("LOCK TABLE channels_ebay_stock_runs IN ACCESS EXCLUSIVE MODE");
          released = new Promise((resolve) => setTimeout(resolve, milliseconds)).then(async () => {
            await rival.query("COMMIT");
            rival.release();
          });
        };
        /** Another worker takes the list over. */
        const taken = () => native.channels.query("UPDATE channels_ebay_stock_runs SET lease_id=gen_random_uuid()");
        const stopping: Readonly<Record<string, (seller: string) => Happens>> = {
          "g-starting": () => during("NEW.census_reservation IS NOT NULL AND NEW.checkpoint IS NULL"),
          "g-asked": (seller) => whileAsked(seller, dies),
          "g-halfway": () => during("NEW.checkpoint IS NOT NULL"),
          "g-recording": () => during("NEW.stage='ready'"),
          "g-stolen": (seller) => whileAsked(seller, stealing),
          "g-cut": (seller) => whileAsked(seller, cutting),
          "g-locked": (seller) => whileAsked(seller, holding(2_000)),
          "g-locked-out": (seller) => whileAsked(seller, holding(8_000)),
          "g-taken": (seller) => whileAsked(seller, taken),
        };
        for (const [seller, happens] of Object.entries(stopping)) {
          await selling(seller, five);
          ebay.paged.set(seller, 2);
          await reads(inc, seller);
          await copy();
          await alone(seller, seller, {}, happens(seller));
          await released;
          await gone(seller);
          await alone(seller + "-mended", seller);
          await copy();
        }
        console.info("g: deaths, leases and sessions");

        // Each runtime goes on with a list the other half read.
        const goesOn = async (tag: string, seller: string) => {
          const came = await timed(native, () => incumbent(native));
          note(tag, came, sought(ebay.asked()), ...(await stands(native, seller)));
        };
        for (const seller of ["h-handed-over", "h-handed-back"]) {
          await selling(seller, five);
          ebay.paged.set(seller, 2);
          ebay.refuses(seller, down, ({ said }) => cursorOf(said) === "after-4");
          await reads(inc, seller);
          await copy();
          const turns = [() => alone(seller + "-native", seller), () => goesOn(seller + "-incumbent", seller)];
          for (const turn of seller === "h-handed-over" ? turns : turns.reverse()) {
            await turn();
            ebay.refuses(seller);
            await passed(native, 20, seller);
          }
        }
        await copy();
        // Both runtimes at once over the same databases take up different sellers, and one list is read once.
        const shared: Side = { ...native, control: inc.control };
        const atOnce = async (tag: string, ...rivals: readonly string[]) => {
          for (const seller of rivals) {
            await selling(seller, { card: {} });
            await reads(inc, seller);
          }
          await later(0, ...rivals);
          await comeDue();
          const came = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
          expect(ebay.asked(), tag).toHaveLength(rivals.length);
          for (const seller of rivals) note(tag + "-" + seller, ...(await stands(native, seller)));
          await copy();
          return came;
        };
        note("h-at-once", ...(await atOnce("h", "h-one", "h-two")));
        await atOnce("h", "h-single");
        heard.length = 0;
        console.info("h: both runtimes");

        // An eBay that never answers does not keep a list beyond its time.
        await selling("i-silent", { card: {} });
        await reads(inc, "i-silent");
        await copy();
        ebay.says({ "i-silent": [{ first: () => new Promise(() => undefined) }] });
        const silent = Date.now();
        await pass("i-silent", "i-silent");
        expect(Date.now() - silent).toBeGreaterThan(118_000);
        console.info("i: a silent eBay");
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

// Measured, and read against the rules above. Both runtimes left the same rows and asked eBay the same.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-nobody=ran 0 0 0 | interval completed | processed 0",
  "a-not-due=not due",
  "a-without-an-application=not due | interval completed | no lane | reading tried 0, due",
  "a-with-one=ran 1 1 1 | interval completed | a searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "b-list=ran 1 1 1 | interval completed | b searched 1 | processed 1 | ready | can add 5 plain (PSA Mint 9) ten (BGS Gem Mint 10 or Pristine 10) number (PSA Mint 9) same-number (CGC Mint 9) lot-of-one (PSA Mint 9) | duplicate 1, format 1, lot 1, marketplace 1, on-hold 1, variations 2, not-a-slab 4, grading 1, quantity 2, price 1 | calls 1 of 1",
  "b-list-again=ran 1 1 1 | interval completed | b searched 1 | processed 1 | ready | can add 5 plain (PSA Mint 9) ten (BGS Gem Mint 10 or Pristine 10) number (PSA Mint 9) same-number (CGC Mint 9) lot-of-one (PSA Mint 9) | duplicate 1, format 1, lot 1, marketplace 1, on-hold 1, variations 2, not-a-slab 4, grading 1, quantity 2, price 1 | calls 1 of 1+1 of 1",
  "b-nothing-left=ran 0 0 0 | interval completed | processed 0 | ready | can add 5 plain (PSA Mint 9) ten (BGS Gem Mint 10 or Pristine 10) number (PSA Mint 9) same-number (CGC Mint 9) lot-of-one (PSA Mint 9) | duplicate 1, format 1, lot 1, marketplace 1, on-hold 1, variations 2, not-a-slab 4, grading 1, quantity 2, price 1 | calls 1 of 1+1 of 1",
  "b-empty=ran 1 1 1 | interval completed | b-empty searched 1 | processed 1 | ready | can add | calls 1 of 1",
  "b-other=ran 1 1 1 | interval completed | b-other searched 1 | processed 1 | ready | can add 6 ags (AGS 9) fcg9.5 (FCG 9.5) rcg (RCG 10 or Crown Jewel 10) bccg (BCCG 9) ags twin (AGS 9) fcg twin (FCG 9) | grading 3, duplicate 1 | calls 1 of 1",
  "c-down-1=ran 1 1 0 | interval completed | c-down searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-down-2=ran 1 1 0 | interval completed | c-down searched 1 | processed 1 | reading tried 2, due in 20 s | calls 2 of 33",
  "c-down-3=ran 1 1 0 | interval completed | c-down searched 1 | processed 1 | reading tried 3, due in 20 s | calls 3 of 33",
  "c-down-4=ran 1 1 0 | interval completed | c-down searched 1 | processed 1 | failed incomplete | calls 4 of 4",
  "c-lapsed=ran 1 1 0 | interval completed | c-lapsed searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-limited=ran 1 1 0 | interval completed | c-limited searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-refused=ran 1 1 0 | interval completed | c-refused searched 1 | processed 1 | failed unreadable | calls 1 of 1",
  "c-unreadable=ran 1 1 0 | interval completed | c-unreadable searched 1 | processed 1 | failed unreadable | calls 1 of 1",
  "c-garbled=ran 1 1 0 | interval completed | c-garbled searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-elsewhere=ran 1 1 0 | interval completed | c-elsewhere searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-lost=ran 1 1 0 | interval completed | c-lost searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-pages=ran 1 1 0 | interval completed | c-pages searched 3 | processed 1 | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "c-pages-no-further=ran 1 1 0 | interval completed | c-pages searched 1 | processed 1 | reading read partly tried 2, due in 20 s | calls 4 of 33",
  "c-pages-read=ran 1 1 1 | interval completed | c-pages searched 1 | processed 1 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 5 of 5",
  "c-cursor=ran 1 1 0 | interval completed | c-cursor searched 2 | processed 1 | reading read partly tried 1, due in 20 s | calls 2 of 33",
  "c-cursor-read=ran 1 1 1 | interval completed | c-cursor searched 3 | processed 1 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 5 of 5",
  "c-late=ran 1 1 0 | interval completed | processed 1 | failed incomplete",
  "c-late-reading=ran 1 1 0 | interval completed | c-late-reading searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
  "c-late-given-up=ran 1 1 0 | interval completed | processed 1 | failed incomplete | calls 1 of 1",
  "c-no-census=ran 1 1 0 | interval completed | processed 1 | failed access",
  "c-read-only=ran 1 1 1 | interval completed | c-read-only searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "c-damaged=ran 1 1 0 | interval completed | processed 1 | failed access",
  "c-changed=ran 1 1 1 | interval completed | c-changed searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "c-one-left=ran 1 1 1 | interval completed | c-one-left searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 10 of 10+10 of 10+10 of 10+10 of 10+10 of 10+1 of 1",
  "c-seller-daily=ran 1 1 0 | interval completed | processed 1 | failed seller-daily | calls 10 of 10+10 of 10+10 of 10+10 of 10+10 of 10+10 of 10",
  "c-app-daily=ran 1 1 0 | interval completed | processed 1 | failed app-daily",
  "c-paused=ran 0 0 0 | interval completed | processed 0 | reading tried 0, due",
  "c-production=ran 0 0 0 | interval completed | processed 0 | reading tried 0, due",
  "c-turn-1=ran 1 1 1 | interval completed | c-first searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1 | reading tried 0, due",
  "c-turn-2=ran 1 1 1 | interval completed | c-second searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "d-off=ran 0 0 0 | interval completed | processed 0 | reading tried 0, due",
  "d-on=ran 1 1 1 | interval completed | d searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "e-nothing-to-forget=00:09:59 nothing, 00:10:00 nothing, 00:10:04 nothing, 00:10:05 nothing",
  "e-kept=ran 0 0 0 | interval completed | processed 0",
  "e-kept=kept e-added e-new",
  "e-old=00:09:59 nothing, 00:10:00 something, 00:10:04 something, 00:10:05 nothing",
  "e-old-forgotten=ran 0 0 0 | interval completed | processed 0",
  "e-old-forgotten=kept e-added e-new",
  "e-listed=ran 1 1 1 | interval completed | e-ended searched 1 | processed 1 | ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "e-ended=00:09:59 nothing, 00:10:00 something, 00:10:04 something, 00:10:05 nothing",
  "e-ended-forgotten=ran 0 0 0 | interval completed | processed 0 | no run | calls 1 of 1",
  "e-over=00:09:59 nothing, 00:10:00 something, 00:10:04 something, 00:10:05 nothing",
  "e-over-forgotten=ran 0 0 0 | interval completed | processed 0",
  "e-over-forgotten=kept none",
  "f-torn=ran 1 1 0 | interval completed | f-torn searched 2 | processed 1 | reading read partly tried 1, due in 20 s | calls 2 of 33",
  "f-torn-2=ran 1 1 0 | interval completed | reading read partly tried 2, due in 20 s | calls 2 of 33",
  "f-torn-3=ran 1 1 0 | interval completed | reading read partly tried 3, due in 20 s | calls 2 of 33",
  "f-torn-4=ran 1 1 0 | interval completed | failed incomplete | calls 2 of 2",
  "f-strange=ran 1 1 0 | interval completed | f-strange searched 2 | processed 1 | reading read partly tried 1, due in 20 s | calls 2 of 33",
  "f-strange-2=ran 1 1 0 | interval completed | reading read partly tried 2, due in 20 s | calls 2 of 33",
  "f-strange-3=ran 1 1 0 | interval completed | reading read partly tried 3, due in 20 s | calls 2 of 33",
  "f-strange-4=ran 1 1 0 | interval completed | failed incomplete | calls 2 of 2",
  "g-starting=died | interval unfinished | reading tried 1, due in 180 s",
  "g-starting-mended=ran 1 1 1 | interval completed | g-starting searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 3 of 3",
  "g-asked=died | interval unfinished | g-asked searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-asked-mended=ran 1 1 1 | interval completed | g-asked searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "g-halfway=died | interval unfinished | g-halfway searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-halfway-mended=ran 1 1 1 | interval completed | g-halfway searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "g-recording=died | interval unfinished | g-recording searched 3 | reading read partly tried 1, due in 180 s | calls 3 of 33",
  "g-recording-mended=ran 1 1 1 | interval completed | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 3 of 3",
  "g-stolen=lease lost | interval unfinished | g-stolen searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-stolen-mended=ran 1 1 1 | interval completed | g-stolen searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "g-cut=drain unconfirmed | interval unfinished | g-cut searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-cut-mended=ran 1 1 1 | interval completed | g-cut searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "g-locked=ran 1 1 1 | interval completed | g-locked searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 3 of 3",
  "g-locked-mended=ran 0 0 0 | interval completed | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 3 of 3",
  "g-locked-out=ran 1 0 0 | interval unfinished | g-locked-out searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-locked-out-mended=ran 1 1 1 | interval completed | g-locked-out searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "g-taken=ran 1 1 0 | interval completed | g-taken searched 1 | reading tried 1, due in 180 s | calls 1 of 33",
  "g-taken-mended=ran 1 1 1 | interval completed | g-taken searched 3 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "h-handed-over-native=ran 1 1 0 | interval completed | h-handed-over searched 3 | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "h-handed-over-incumbent=processed 1 | h-handed-over searched 1 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "h-handed-back-incumbent=processed 1 | h-handed-back searched 3 | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "h-handed-back-native=ran 1 1 1 | interval completed | h-handed-back searched 1 | ready | can add 4 one (PSA Mint 9) two (PSA Mint 9) three (PSA Mint 9) five (PSA Mint 9) | variations 1 | calls 4 of 4",
  "h-h-one=ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "h-h-two=ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "h-at-once=ran 1 1 1 | processed 1",
  "h-h-single=ready | can add 1 card (PSA Mint 9) | calls 1 of 1",
  "i-silent=ran 1 1 0 | interval completed | i-silent searched 1 | processed 1 | reading tried 1, due in 20 s | calls 1 of 33",
];
