import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK } from "../../listing-composition/domain/allocation";
import { createEbayListingLabels, type ListingLabelsView } from "../api/runtime";
import { labelFile } from "../domain/feed-file";
import { labelReadsPerDay } from "../domain/listing-labels";

const f = fixture("listing_labels");
const options = JSON.stringify([{ dimensionId: "condition", optionId: "nm" }]);
const number = (card: number) => String(110_000_000_000 + card);
const generous = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};

type Listing = {
  sku: string | null;
  quantity: number;
  price: string;
  format: string;
  product: string;
  kind?: "VariationListing";
};
type Outcome = "answers" | "lost-answer" | "never-arrives" | "refused" | "silent";

/** eBay's side: the seller's listings, and the files it was handed. */
function fakeEbay() {
  const listings = new Map<string, Listing>();
  const tasks = new Map<string, { file: string | null; status: string }>();
  const calls: string[] = [];
  const refusals = new Map<string, string>();
  const next: { upload: Outcome; create: "works" | "lost-answer" | "refused"; applies: boolean } = {
    upload: "answers",
    create: "works",
    applies: true,
  };
  /** What happens here while eBay makes the task. */
  const meanwhile: { creating: (() => Promise<unknown>) | null } = { creating: null };

  const post: EbayPost = async () => {
    calls.push("listings");
    const shown = [...listings].map(([listingId, { sku, quantity, price, format, product, kind }]) => ({
      listingId,
      listing: {
        __typename: kind ?? "SingleSkuListing",
        listingId,
        marketplace: "EBAY_US",
        listingOnHoldPolicies: null,
        listingTerms: { listingFormat: format, lotSize: null },
        sellerProduct: { title: "Card " + product, itemCondition: null },
        items: [
          {
            sku,
            itemSellerProduct: { productIdentifiers: { ebayProduct: { productId: product } } },
            itemTerms: {
              availability: { quantityAvailable: quantity },
              pricingTerms: { fixedPrice: { original: { value: price, currency: "USD" } } },
            },
          },
        ],
      },
    }));
    return {
      status: 200,
      body: {
        data: {
          sellerListingSearch: {
            activeListings: {
              __typename: "SellerListings",
              listings: shown.length ? shown : null,
              pagination: shown.length ? { nextCursor: null, totalElements: shown.length } : null,
            },
          },
        },
      },
    };
  };
  const take = (task: { file: string | null; status: string }, file: string) => {
    task.file = file;
    task.status = "COMPLETED";
    if (next.applies)
      for (const [, id, sku] of file.matchAll(/<ItemID>(\d+)<\/ItemID>\s*<SKU>(\w+)<\/SKU>/gu))
        if (!refusals.has(id!)) listings.get(id!)!.sku = sku!;
  };
  const transport = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const [, id, action] = new URL(String(input)).pathname.replace("/sell/feed/v1/task", "").split("/");
    calls.push(action ?? (id ? "status" : "create"));
    if (!id) {
      await meanwhile.creating?.();
      if (next.create === "refused") return Response.json({ errors: [{ errorId: 160001 }] }, { status: 400 });
      const taskId = "task-" + (tasks.size + 1);
      tasks.set(taskId, { file: null, status: "CREATED" });
      if (next.create === "lost-answer") throw new TypeError("synthetic lost answer");
      return new Response(null, { status: 202, headers: { location: String(input) + "/" + taskId } });
    }
    const task = tasks.get(id)!;
    if (action === "upload_file") {
      if (next.upload === "refused") return Response.json({ errors: [{ errorId: 160018 }] }, { status: 400 });
      if (next.upload === "never-arrives") throw new TypeError("synthetic network failure");
      if (task.file) throw new Error("A task takes one file.");
      take(task, await ((init!.body as FormData).get("file") as File).text());
      if (next.upload === "silent") task.status = "IN_PROCESS";
      if (next.upload === "lost-answer") throw new TypeError("synthetic lost answer");
      return new Response(null, { status: 200 });
    }
    if (!action) return Response.json({ taskId: id, status: task.status });
    const answers = [...task.file!.matchAll(/<ItemID>(\d+)<\/ItemID>/gu)].map(([, listingId]) => {
      const refusal = refusals.get(listingId!);
      return (
        "<ReviseFixedPriceItemResponse><CorrelationID>" +
        listingId +
        "</CorrelationID>" +
        (refusal
          ? "<Ack>Failure</Ack><Errors><LongMessage>" +
            refusal +
            "</LongMessage><SeverityCode>Error</SeverityCode></Errors>"
          : "<Ack>Success</Ack>") +
        "</ReviseFixedPriceItemResponse>"
      );
    });
    return new Response("<BulkDataExchangeResponses>" + answers.join("") + "</BulkDataExchangeResponses>");
  }) as typeof fetch;
  const files = () => [...tasks.values()].flatMap(({ file }) => file ?? []);
  return { listings, tasks, calls, refusals, next, meanwhile, post, transport, files };
}

/** A seller with cards in stock and one eBay listing without a custom label for each. */
async function shop(cards: number) {
  const db = f.db();
  await db.query(
    "TRUNCATE channels_inventory_item_facts,channels_listing_publication_facts,channels_connection_facts," +
      "channels_external_product_reference_facts,channels_channel_mappings,channels_ebay_listing_census_reservations",
  );
  const r = f.runtime();
  const { authorizationUrl } = await r.service.start(owner, true);
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  const target = { accountId: owner, connectionId };
  const setup = createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active",
      }),
    },
  });
  await setup.select(target, choice(0), context());
  await db.query(
    "INSERT INTO channels_connection_facts (connection_id,account_id,provider_key,environment,status,updated_at," +
      "connection_stream_version) VALUES ($1,$2,'ebay','sandbox','active',now(),1)",
    [connectionId, owner],
  );
  await db.query(
    "INSERT INTO channels_channel_mappings (connection_id,dimension,source_key,target_key,confidence_tier," +
      "review_status,provenance,evidence,updated_at,last_stream_version) VALUES ($1,'condition'," +
      "'selected-option:condition:nm','LIKE_NEW','manual','accepted','operator','{}',now(),1)",
    [connectionId],
  );
  const ebay = fakeEbay();
  for (let card = 1; card <= cards; card++) {
    const [item, product] = ["itm_" + card, "printing-" + card];
    await db.query(
      "INSERT INTO channels_inventory_item_facts (item_id,account_id,catalog_item_id,storage_location_id," +
        "total_quantity,updated_at,item_stream_version) VALUES ($1,$2,$3,'storage-1',1,now(),1)",
      [item, owner, product],
    );
    await db.query(
      "INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id," +
        "quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at," +
        "listing_stream_version) VALUES ($1,$2,$3,$4,1,$5,'condition:nm','active',$6,now(),1)",
      ["lst_" + card, owner, item, product, options, "Stock card " + card],
    );
    await db.query(
      "INSERT INTO channels_external_product_reference_facts (provider_key,external_key,catalog_item_id," +
        "selected_options,selected_option_key,link_state,updated_at,reference_stream_version) " +
        "VALUES ('ebay',$1,$2,$3,'condition:nm','linked',now(),1)",
      ["epid" + card, product, options],
    );
    ebay.listings.set(number(card), {
      sku: null,
      quantity: 1,
      price: "15.00",
      format: "FIXED_PRICE",
      product: "epid" + card,
    });
  }
  const hold = { held: false };
  const create = (change: Partial<Parameters<typeof createEbayListingLabels>[0]> = {}) =>
    createEbayListingLabels({
      db,
      ebayConnection: r.service,
      enabled: true,
      readHold: async () => ({ held: hold.held, sources: [] }) as never,
      resolveBuffer: async () => CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
      read: async () => ({ total: 0 }),
      post: ebay.post,
      transport: ebay.transport,
      censusLimits: generous,
      ...change,
    });
  const service = create();
  const view = async () => {
    const shown = await service.listingLabels(target);
    if (!shown.enabled) throw new Error("expected labels to be on");
    return shown;
  };
  const ask = (value: unknown) => service.listingLabels(target, { value, context: context() });
  const list = async () => {
    await ask({ intent: "read" });
    expect(await service.processListingLabels()).toBe(1);
    const shown = await view();
    if (!shown.list) throw new Error("expected a list, not " + JSON.stringify(shown));
    return { ...shown, list: shown.list };
  };
  type Shown = NonNullable<Extract<ListingLabelsView, { enabled: true }>["list"]>;
  const confirm = (shown: Shown, ...cards: number[]) =>
    ask({
      intent: "confirm",
      proof: shown.proof,
      listings: cards.map((card) => shown.choices.find(({ listingId }) => listingId === number(card))!.key),
    });
  /** Lets this much time pass for everything that waits. */
  const pass = async (seconds: number) => {
    await db.query(
      "UPDATE channels_ebay_label_runs SET due_at=due_at-make_interval(secs=>$1)," +
        "asked_at=asked_at-make_interval(secs=>$1),confirmed_at=confirmed_at-make_interval(secs=>$1)," +
        "checked_at=checked_at-make_interval(secs=>$1)," +
        "task_created_at=task_created_at-make_interval(secs=>$1),upload_at=upload_at-make_interval(secs=>$1)",
      [seconds],
    );
    await db.query("UPDATE channels_ebay_listing_labels SET look_at=look_at-make_interval(secs=>$1)", [seconds]);
  };
  const work = async () => {
    let done = 0;
    while (await service.processListingLabels()) if (++done > 20) throw new Error("the job does not come to rest");
    return done;
  };
  const statuses = async () =>
    Object.fromEntries((await view()).labels.map(({ listingId, status }) => [listingId, status]));
  /** How often the listings were read today, for labels and for the checks the seller asks for. */
  const reads = async () => {
    const { rows } = await db.query<{ labels: number; checks: number }>(
      "SELECT count(*) FILTER (WHERE binding_id LIKE 'labels:%')::integer AS labels," +
        "count(*) FILTER (WHERE binding_id NOT LIKE 'labels:%')::integer AS checks " +
        "FROM channels_ebay_listing_census_reservations",
    );
    return rows[0]!;
  };
  /** Uses up a day's reads, of labels or of the checks the seller asks for. */
  const useUp = (kind: "labels:" | "", count: number) =>
    db.query(
      "INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used) " +
        "SELECT gen_random_uuid(),$1||binding_id,'review',20,20 FROM channels_ebay_seller_bindings," +
        "generate_series(1,$2::integer) WHERE current_connection_id=$3",
      [kind, count, connectionId],
    );
  const calls = (step: string) => ebay.calls.filter((call) => call === step).length;
  const harness = { target, ebay, hold, create, service, view, ask, list, confirm, pass, work, statuses };
  return { db, ...r, ...harness, reads, useUp, calls };
}

describe("custom labels for listings a seller already has", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  beforeEach(() => {
    warn.mockClear();
    info.mockClear();
  });

  it("labels the one listing the seller confirms, changes nothing else, and says so once the listing shows it", async () => {
    const s = await shop(3);
    s.ebay.listings.get(number(3))!.sku = "their-own";
    expect(await s.view()).toMatchObject({ enabled: true, needs: null, stage: null, list: null, labels: [] });
    await s.ask({ intent: "read" });
    expect(await s.view()).toMatchObject({ stage: "reading", list: null });
    // Asking again while a list is on its way starts nothing new.
    await s.ask({ intent: "read" });
    expect(await s.service.processListingLabels()).toBe(1);
    const { list, stage } = await s.view();
    expect(stage).toBe("ready");
    expect(list).toMatchObject({ total: 2, skipped: [{ reason: "labelled", count: 1 }] });
    expect(list!.choices).toEqual([
      {
        key: expect.any(String),
        listingId: number(1),
        title: "Card epid1",
        quantity: 1,
        priceUsd: "15.00",
        itemTitle: "Stock card 1",
        itemSubtitle: null,
        label: "itm1",
      },
      expect.objectContaining({ listingId: number(2), label: "itm2" }),
    ]);
    // Nothing is sent for a list alone.
    expect(await s.work()).toBe(0);
    expect(s.ebay.calls).toEqual(["listings"]);

    const before = structuredClone(s.ebay.listings.get(number(1)));
    expect(await s.confirm(list!, 1)).toMatchObject({ stage: "confirmed", list: null, chosen: 1 });
    expect(await s.service.processListingLabels()).toBe(1);
    expect(s.ebay.files()).toEqual([labelFile([{ listingId: number(1), label: "itm1" }])]);
    expect(await s.statuses()).toEqual({ [number(1)]: "sending" });
    await s.pass(10);
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", chosen: 1, counts: [{ status: "accepted", count: 1 }] });
    expect(info.mock.calls).toEqual([
      [
        "[channels] eBay's status for a label file",
        {
          connectionId: s.target.connectionId,
          taskId: "task-1",
          status: "COMPLETED",
          secondsSinceTask: expect.any(Number),
          secondsSinceUpload: expect.any(Number),
        },
      ],
    ]);
    // eBay's word is not the end of it: the listing itself is read again.
    await s.pass(120);
    await s.work();
    expect(await s.view()).toMatchObject({
      labels: [{ listingId: number(1), title: "Card epid1", label: "itm1", status: "set", message: null }],
    });
    expect(s.ebay.listings.get(number(1))).toEqual({ ...before, sku: "itm1" });
    expect(s.ebay.listings.get(number(2))!.sku).toBeNull();
    expect(s.ebay.calls.filter((call) => call === "upload_file")).toHaveLength(1);
    await s.pass(86400);
    expect(await s.work()).toBe(0);
    expect((await s.list()).list).toMatchObject({ total: 1, skipped: [{ reason: "labelled", count: 2 }] });
  });

  it("takes a confirmation only for exactly the list the seller was shown", async () => {
    const s = await shop(2);
    await expect(s.ask({ intent: "confirm", proof: "a".repeat(64), listings: ["b".repeat(64)] })).rejects.toThrow(
      "generation-conflict",
    );
    const { list } = await s.list();
    await expect(s.confirm({ ...list, proof: "a".repeat(64) }, 1)).rejects.toThrow("generation-conflict");
    await expect(
      s.ask({ intent: "confirm", proof: list.proof, listings: [list.choices[0]!.key, "b".repeat(64)] }),
    ).rejects.toThrow("generation-conflict");
    await expect(s.ask({ intent: "confirm", proof: list.proof, listings: [] })).rejects.toThrow("invalid-selection");
    // A newer list replaces the one another tab still shows.
    s.ebay.listings.get(number(2))!.price = "20.00";
    await s.list();
    await expect(s.confirm(list, 1)).rejects.toThrow("generation-conflict");
    const newer = (await s.view()).list!;
    const [first, second] = await Promise.allSettled([s.confirm(newer, 1), s.confirm(newer, 1)]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    await s.work();
    expect(s.ebay.files()).toHaveLength(1);
  });

  it("leaves out a listing or a match that changed after the seller confirmed", async () => {
    const s = await shop(4);
    const { list } = await s.list();
    await s.confirm(list, 1, 2, 3, 4);
    s.ebay.listings.get(number(1))!.price = "16.00";
    s.ebay.listings.get(number(2))!.sku = "their-own";
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='itm_3'");
    await s.service.processListingLabels();
    expect(s.ebay.files()).toEqual([labelFile([{ listingId: number(4), label: "itm4" }])]);
    expect(await s.statuses()).toEqual({
      [number(1)]: "changed",
      [number(2)]: "changed",
      [number(3)]: "changed",
      [number(4)]: "sending",
    });
    expect(s.ebay.listings.get(number(2))!.sku).toBe("their-own");
  });

  it("makes no task when everything the seller confirmed has changed", async () => {
    const s = await shop(1);
    const { list } = await s.list();
    await s.confirm(list, 1);
    s.ebay.listings.delete(number(1));
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ status: "changed" }] });
    expect(s.ebay.calls).not.toContain("create");
  });

  it.each(["refused", "unread"] as const)(
    "still says a listing changed when the others are %s after that",
    async (end) => {
      const s = await shop(2);
      await s.confirm((await s.list()).list, 1, 2);
      s.ebay.listings.get(number(1))!.price = "16.00";
      s.ebay.next.create = "lost-answer";
      await s.service.processListingLabels();
      expect(await s.view()).toMatchObject({ stage: "confirmed", chosen: 1 });
      expect(await s.statuses()).toEqual({ [number(1)]: "changed" });
      // The listing is as the seller saw it again, but the page already said it was left out.
      s.ebay.listings.get(number(1))!.price = "15.00";
      s.ebay.next.create = "refused";
      if (end === "unread") await s.useUp("labels:", labelReadsPerDay);
      await s.pass(400);
      await s.service.processListingLabels();
      expect(await s.view()).toMatchObject(
        end === "unread" ? { stage: "failed", reason: "seller-daily" } : { stage: "done", reason: null },
      );
      expect(await s.statuses()).toEqual({ [number(1)]: "changed", [number(2)]: "not-sent" });
      expect(s.ebay.files()).toEqual([]);
    },
  );

  it("leaves a listing with one variation alone", async () => {
    const s = await shop(2);
    s.ebay.listings.get(number(1))!.kind = "VariationListing";
    const { list } = await s.list();
    expect(list).toMatchObject({
      choices: [{ listingId: number(2) }],
      skipped: [{ reason: "variations", count: 1, titles: ["Card epid1"] }],
    });
    await s.confirm(list, 2);
    s.ebay.listings.get(number(2))!.kind = "VariationListing";
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ listingId: number(2), status: "changed" }] });
    expect(s.calls("create")).toBe(0);
  });

  it("says why eBay refused one listing and labels the others", async () => {
    const s = await shop(2);
    s.ebay.refusals.set(number(1), "You can't revise a listing that ends within 12 hours.");
    const { list } = await s.list();
    await s.confirm(list, 1, 2);
    await s.work();
    await s.pass(10);
    await s.work();
    await s.pass(120);
    await s.work();
    const { labels } = await s.view();
    expect(Object.fromEntries(labels.map(({ listingId, status, message }) => [listingId, [status, message]]))).toEqual({
      [number(1)]: ["refused", "You can't revise a listing that ends within 12 hours."],
      [number(2)]: ["set", null],
    });
    // The seller may try a refused one again.
    expect((await s.list()).list.choices.map(({ listingId }) => listingId)).toEqual([number(1)]);
  });

  it("keeps eBay's reason when its words are cut at a character of two halves", async () => {
    const s = await shop(2);
    s.ebay.refusals.set(number(1), "a".repeat(299) + "\u{1f0cf} and more");
    await s.confirm((await s.list()).list, 1, 2);
    await s.work();
    await s.pass(10);
    await s.work();
    const { stage, labels } = await s.view();
    expect(stage).toBe("done");
    expect(Object.fromEntries(labels.map(({ listingId, status, message }) => [listingId, [status, message]]))).toEqual({
      [number(1)]: ["refused", "a".repeat(299)],
      [number(2)]: ["accepted", null],
    });
  });

  it("ends a list when what was kept of it is damaged, and reads the next one", async () => {
    const s = await shop(1);
    const down = s.create({ post: async () => Promise.reject(new TypeError("synthetic network failure")) });
    await s.ask({ intent: "read" });
    await down.processListingLabels();
    await s.db.query("UPDATE channels_ebay_label_runs SET checkpoint='{'");
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await s.view()).toMatchObject({ stage: "reading" });
      await s.pass(20);
      expect(await s.service.processListingLabels()).toBe(1);
    }
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "incomplete", list: null });
    expect(await s.service.processListingLabels()).toBe(0);
    expect(s.calls("listings")).toBe(0);
    expect((await s.list()).list.total).toBe(1);
  });

  it("sends nothing and says so when what was kept for a next try to send is damaged", async () => {
    const s = await shop(1);
    s.ebay.next.create = "lost-answer";
    await s.confirm((await s.list()).list, 1);
    await s.service.processListingLabels();
    s.ebay.next.create = "works";
    await s.db.query("UPDATE channels_ebay_label_runs SET checkpoint=left(checkpoint,40)");
    await s.pass(60);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await s.view()).toMatchObject({ stage: "confirmed" });
      expect(await s.service.processListingLabels()).toBe(1);
      await s.pass(20);
    }
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "incomplete" });
    expect(await s.statuses()).toEqual({ [number(1)]: "not-sent" });
    expect(await s.work()).toBe(0);
    expect([s.calls("create"), s.ebay.files()]).toEqual([1, []]);
  });

  it("looks a lost upload answer up through the task and never sends the file twice", async () => {
    const s = await shop(1);
    s.ebay.next.upload = "lost-answer";
    const { list } = await s.list();
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    expect(await s.statuses()).toEqual({ [number(1)]: "sending" });
    await s.pass(10);
    await s.work();
    expect(await s.statuses()).toEqual({ [number(1)]: "accepted" });
    expect(s.ebay.calls.filter((call) => call === "upload_file")).toHaveLength(1);
    expect(warn.mock.calls).toEqual([
      [
        expect.any(String),
        {
          connectionId: s.target.connectionId,
          taskId: "task-1",
          step: "upload",
          kind: "unavailable",
          status: null,
          errorIds: [],
        },
      ],
    ]);
  });

  it("calls a file that never arrived not sent, but only once its task can no longer take it", async () => {
    const s = await shop(1);
    s.ebay.next.upload = "never-arrives";
    const { list } = await s.list();
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    for (const minutes of [10, 20, 30]) {
      await s.pass(minutes * 60);
      expect(await s.service.processListingLabels()).toBe(1);
      expect(await s.statuses()).toEqual({ [number(1)]: "sending" });
    }
    await s.pass(600);
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ status: "not-sent" }] });
    expect(s.ebay.calls.filter((call) => call === "upload_file")).toHaveLength(1);
    expect(s.ebay.listings.get(number(1))!.sku).toBeNull();
    expect((await s.list()).list.total).toBe(1);
  });

  it("calls a label not known when eBay never answers, keeps the listing off new lists, and then finds it", async () => {
    const s = await shop(1);
    s.ebay.next.upload = "silent";
    s.ebay.next.applies = false;
    const { list } = await s.list();
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    await s.pass(3600);
    expect(await s.service.processListingLabels()).toBe(1);
    expect(await s.statuses()).toEqual({ [number(1)]: "sending" });
    await s.pass(24 * 3600);
    await s.service.processListingLabels();
    expect(await s.statuses()).toEqual({ [number(1)]: "unknown" });
    expect((await s.list()).list).toMatchObject({ total: 0, skipped: [{ reason: "waiting", count: 1 }] });
    s.ebay.listings.get(number(1))!.sku = "itm1";
    await s.pass(120);
    await s.work();
    expect(await s.statuses()).toEqual({ [number(1)]: "set" });
  });

  it("gives a label up only after four looks without it", async () => {
    const s = await shop(1);
    s.ebay.next.applies = false;
    const { list } = await s.list();
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    await s.pass(10);
    await s.service.processListingLabels();
    for (const seconds of [120, 600, 3600]) {
      await s.pass(seconds - 5);
      expect(await s.service.processListingLabels()).toBe(0);
      await s.pass(5);
      expect(await s.service.processListingLabels()).toBe(1);
      expect(await s.statuses()).toEqual({ [number(1)]: "accepted" });
    }
    await s.pass(6 * 3600);
    await s.service.processListingLabels();
    expect(await s.statuses()).toEqual({ [number(1)]: "not-set" });
    await s.pass(86400);
    expect(await s.service.processListingLabels()).toBe(0);
  });

  it("starts over with a new task when the first one's answer was lost", async () => {
    const s = await shop(1);
    s.ebay.next.create = "lost-answer";
    const { list } = await s.list();
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    expect(await s.view()).toMatchObject({ stage: "confirmed", labels: [] });
    s.ebay.next.create = "works";
    await s.pass(60);
    await s.service.processListingLabels();
    expect(s.ebay.files()).toHaveLength(1);
  });

  it("goes by the last full read for a next try soon after, but looks at stock again each time", async () => {
    const s = await shop(3);
    s.ebay.next.create = "lost-answer";
    await s.confirm((await s.list()).list, 1, 2, 3);
    await s.service.processListingLabels();
    expect([s.calls("listings"), await s.reads()]).toEqual([2, { labels: 2, checks: 0 }]);
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='itm_1'");
    await s.pass(120);
    await s.service.processListingLabels();
    expect([s.calls("listings"), await s.reads()]).toEqual([2, { labels: 2, checks: 0 }]);
    expect(await s.statuses()).toEqual({ [number(1)]: "changed" });
    // The read is too old by now, counted from when it was made and not from its last use.
    s.ebay.listings.get(number(2))!.sku = "their-own";
    s.ebay.next.create = "works";
    await s.pass(181);
    await s.service.processListingLabels();
    expect([s.calls("listings"), await s.reads()]).toEqual([3, { labels: 3, checks: 0 }]);
    expect(s.ebay.files()).toEqual([labelFile([{ listingId: number(3), label: "itm3" }])]);
    const { rows } = await s.db.query("SELECT checkpoint,checked_at FROM channels_ebay_label_runs");
    expect(rows).toEqual([{ checkpoint: null, checked_at: null }]);
  });

  it("keeps to a few reads a day of its own, whatever the seller's other checks used", async () => {
    const s = await shop(2);
    await s.useUp("", 24);
    await s.confirm((await s.list()).list, 1);
    await s.work();
    await s.pass(10);
    await s.work();
    await s.pass(120);
    await s.work();
    expect(await s.statuses()).toEqual({ [number(1)]: "set" });
    // One read for the list, one before the file and one to see the label.
    expect(await s.reads()).toEqual({ labels: 3, checks: 24 });
    await s.useUp("labels:", labelReadsPerDay - 3);
    await s.ask({ intent: "read" });
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "seller-daily", list: null });
    expect(s.calls("listings")).toBe(3);
    // What all sellers ask of eBay together counts the reads for labels too.
    await s.db.query("DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id LIKE 'labels:%'");
    await s.ask({ intent: "read" });
    await s.create({ censusLimits: { ...generous, appCallsPerDay: 24 * 20 + 32 } }).processListingLabels();
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "app-daily" });
  });

  it("counts only looks that read the listings", async () => {
    const s = await shop(1);
    s.ebay.next.applies = false;
    await s.confirm((await s.list()).list, 1);
    await s.work();
    await s.pass(10);
    await s.work();
    const looks = async () => (await s.db.query("SELECT looks FROM channels_ebay_listing_labels")).rows[0]!.looks;
    await s.useUp("labels:", labelReadsPerDay);
    const down = s.create({ post: async () => Promise.reject(new TypeError("synthetic network failure")) });
    await s.pass(120);
    expect(await s.service.processListingLabels()).toBe(1);
    expect([await looks(), s.calls("listings")]).toEqual([0, 2]);
    await s.db.query("DELETE FROM channels_ebay_listing_census_reservations");
    // Each look that does not work makes the wait for the next one longer.
    for (const hours of [1, 2, 4, 24, 24]) {
      await s.pass(hours * 3600 - 5);
      expect(await down.processListingLabels()).toBe(0);
      await s.pass(5);
      expect(await down.processListingLabels()).toBe(1);
    }
    expect([await looks(), await s.statuses()]).toEqual([0, { [number(1)]: "accepted" }]);
    await s.db.query("DELETE FROM channels_ebay_listing_census_reservations");
    await s.pass(24 * 3600);
    expect(await s.service.processListingLabels()).toBe(1);
    expect(await looks()).toBe(1);
    // One that works starts the waits over.
    await s.pass(600);
    expect(await down.processListingLabels()).toBe(1);
    for (const [seconds, count] of [
      [3600, 2],
      [3600, 3],
      [6 * 3600, 4],
    ] as const) {
      await s.pass(seconds);
      expect(await s.service.processListingLabels()).toBe(1);
      expect(await looks()).toBe(count);
    }
    expect(await s.statuses()).toEqual({ [number(1)]: "not-set" });
  });

  it("keeps most of a day's reads through a day without eBay, also for labels sent apart", async () => {
    const s = await shop(3);
    s.ebay.next.applies = false;
    for (const card of [1, 2]) {
      await s.confirm((await s.list()).list, card);
      await s.service.processListingLabels();
      await s.pass(10);
      await s.service.processListingLabels();
    }
    expect(await s.reads()).toEqual({ labels: 4, checks: 0 });
    await s.db.query(
      "UPDATE channels_ebay_listing_labels SET look_at=now()+CASE listing_id WHEN $1 THEN interval '10 minutes' " +
        "ELSE interval '30 minutes' END",
      [number(1)],
    );
    const down = s.create({ post: async () => Promise.reject(new TypeError("synthetic network failure")) });
    let tries = 0;
    for (let minutes = 0; minutes < 24 * 60; minutes += 10) {
      await s.pass(600);
      while (await down.processListingLabels()) tries++;
    }
    // After 10 minutes, and then 1, 2 and 4 hours apart, for both labels together.
    expect([tries, await s.reads()]).toEqual([4, { labels: 8, checks: 0 }]);
    expect((await s.list()).list.choices.map(({ listingId }) => listingId)).toEqual([number(3)]);
  });

  it.each(["create", "upload"] as const)("calls labels not sent when eBay refuses the %s step", async (step) => {
    const s = await shop(1);
    s.ebay.next[step] = "refused";
    await s.confirm((await s.list()).list, 1);
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ status: "not-sent" }] });
    expect(s.ebay.files()).toEqual([]);
  });

  it("sends nothing when the hour after the confirmation ends while the task is made", async () => {
    const s = await shop(1);
    await s.confirm((await s.list()).list, 1);
    s.ebay.meanwhile.creating = () =>
      s.db.query("UPDATE channels_ebay_label_runs SET confirmed_at=confirmed_at-interval '1 hour'");
    await s.service.processListingLabels();
    expect(s.calls("create")).toBe(1);
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ status: "not-sent" }] });
    expect(s.calls("upload_file")).toBe(0);
  });

  it("sends nothing when the seller disconnects eBay while the task is made", async () => {
    const s = await shop(1);
    await s.confirm((await s.list()).list, 1);
    s.ebay.meanwhile.creating = () => s.feed.disconnectChannelConnection(s.target, context());
    expect(await s.service.processListingLabels()).toBe(1);
    expect([s.calls("create"), s.calls("upload_file")]).toEqual([1, 0]);
    expect(await s.create().processListingLabels()).toBe(0);
    expect((await s.db.query("SELECT 1 FROM channels_ebay_label_runs")).rows).toEqual([]);
  });

  it("leaves the upload to the worker that took a run over after the listings were read again", async () => {
    const s = await shop(1);
    await s.confirm((await s.list()).list, 1);
    s.ebay.meanwhile.creating = async () => {
      s.ebay.meanwhile.creating = null;
      await s.db.query("UPDATE channels_ebay_label_runs SET due_at=now()");
      expect(await s.create().processListingLabels()).toBe(1);
    };
    expect(await s.service.processListingLabels()).toBe(1);
    expect([s.calls("create"), s.calls("upload_file"), s.ebay.files().length]).toEqual([2, 1, 1]);
    expect(await s.view()).toMatchObject({ stage: "sent", labels: [{ status: "sending" }] });
    await s.pass(10);
    await s.work();
    expect(await s.statuses()).toEqual({ [number(1)]: "accepted" });
  });

  it("sends nothing while changes to eBay are held, not even once a task is made, nor long after the seller asked", async () => {
    const s = await shop(1);
    const { list } = await s.list();
    await s.confirm(list, 1);
    s.hold.held = true;
    expect(await s.service.processListingLabels()).toBe(1);
    expect(s.ebay.calls).toEqual(["listings"]);
    expect(await s.view()).toMatchObject({ stage: "confirmed", labels: [] });
    s.hold.held = false;
    s.ebay.meanwhile.creating = async () => void (s.hold.held = true);
    await s.pass(120);
    await s.service.processListingLabels();
    expect(s.ebay.calls.at(-1)).toBe("create");
    expect(await s.view()).toMatchObject({ stage: "confirmed", labels: [] });
    s.hold.held = false;
    await s.pass(3600);
    await s.work();
    expect(await s.view()).toMatchObject({ stage: "done", labels: [{ status: "not-sent" }] });
    expect(s.ebay.files()).toEqual([]);
  });

  it("uploads a file once when two workers look at the same time", async () => {
    const s = await shop(2);
    await s.confirm((await s.list()).list, 1, 2);
    const both = [s.create(), s.create()].map((worker) => worker.processListingLabels());
    expect((await Promise.all(both)).sort()).toEqual([0, 1]);
    expect(s.ebay.files()).toHaveLength(1);
  });

  it("does not upload again after a worker died while it did", async () => {
    const s = await shop(1);
    await s.confirm((await s.list()).list, 1);
    // It never learns the answer and never comes back.
    const died = s.create({
      transport: async (...request) => {
        const answer = await s.ebay.transport(...request);
        return String(request[0]).endsWith("/upload_file") ? new Promise<never>(() => {}) : answer;
      },
    });
    void died.processListingLabels();
    await vi.waitFor(() => expect(s.ebay.files()).toHaveLength(1), 10_000);
    expect(await s.service.processListingLabels()).toBe(0);
    await s.pass(600);
    await s.work();
    expect(await s.statuses()).toEqual({ [number(1)]: "accepted" });
    expect(s.ebay.calls.filter((call) => call === "upload_file")).toHaveLength(1);
  });

  it("offers and sends nothing while it is turned off, but follows what eBay already has", async () => {
    const s = await shop(2);
    const off = s.create({ enabled: false });
    expect(await off.listingLabels(s.target)).toEqual({ enabled: false });
    for (const value of [{ intent: "read" }, { intent: "confirm", proof: "a".repeat(64), listings: ["a".repeat(64)] }])
      await expect(off.listingLabels(s.target, { value, context: context() })).rejects.toThrow("unavailable");
    await s.confirm((await s.list()).list, 1);
    // The worker's own switch decides: what the seller confirmed while the page was still on waits untouched.
    const run = () => s.db.query("SELECT stage,attempts,lease_id FROM channels_ebay_label_runs");
    const before = s.ebay.calls.length;
    expect(await off.processListingLabels()).toBe(0);
    await s.pass(600);
    expect(await off.processListingLabels()).toBe(0);
    expect((await run()).rows).toEqual([{ stage: "confirmed", attempts: 0, lease_id: null }]);
    expect(s.ebay.calls).toHaveLength(before);
    await s.service.processListingLabels();
    await s.pass(10);
    expect(await off.processListingLabels()).toBe(1);
    await s.pass(120);
    expect(await off.processListingLabels()).toBe(1);
    expect(await s.statuses()).toEqual({ [number(1)]: "set" });
  });

  it("says what stops a list: old access, an unreadable answer or a day's reads used up", async () => {
    const s = await shop(1);
    const spent = s.create({ censusLimits: { ...generous, appCallsPerDay: 0 } });
    await s.ask({ intent: "read" });
    await spent.processListingLabels();
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "app-daily", list: null });
    const unreadable = s.create({ post: async () => ({ status: 200, body: { data: null } }) });
    await s.ask({ intent: "read" });
    await unreadable.processListingLabels();
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "unreadable" });
    // eBay may only be slow, so that is tried again before the seller hears of it.
    const down = s.create({ post: async () => Promise.reject(new TypeError("synthetic network failure")) });
    await s.ask({ intent: "read" });
    await down.processListingLabels();
    expect(await s.view()).toMatchObject({ stage: "reading" });
    for (let attempt = 0; attempt < 3; attempt++) {
      await s.pass(20);
      await down.processListingLabels();
    }
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "incomplete" });
    await s.db.query("UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'inventoryPublication'");
    expect(await s.view()).toMatchObject({ needs: "access" });
    await expect(s.ask({ intent: "read" })).rejects.toThrow("read-only");
    expect(s.ebay.files()).toEqual([]);
  });

  it("keeps one seller's listings from another and forgets them when eBay is disconnected", async () => {
    const s = await shop(1);
    const { list } = await s.list();
    await expect(s.service.listingLabels({ ...s.target, accountId: "acc_other" })).rejects.toThrow();
    await expect(
      s.service.listingLabels(s.target, {
        context: context("acc_other"),
        value: { intent: "confirm", proof: list.proof, listings: [list.choices[0]!.key] },
      }),
    ).rejects.toThrow("invalid-selection");
    await s.confirm(list, 1);
    await s.service.processListingLabels();
    await s.feed.disconnectChannelConnection(s.target, context());
    expect(await s.create().processListingLabels()).toBe(0);
    for (const table of ["channels_ebay_label_runs", "channels_ebay_listing_labels"])
      expect((await s.db.query("SELECT 1 FROM " + table)).rows, table).toEqual([]);
    expect(s.ebay.calls.filter((call) => call === "upload_file")).toHaveLength(1);
  });

  it("keeps no answer of eBay's beyond its words for a refusal", async () => {
    const s = await shop(1);
    await s.confirm((await s.list()).list, 1);
    await s.work();
    await s.pass(10);
    await s.work();
    const rows = await s.db.query(
      "SELECT to_jsonb(run)::text AS row FROM channels_ebay_label_runs run UNION ALL " +
        "SELECT to_jsonb(label)::text FROM channels_ebay_listing_labels label",
    );
    expect(JSON.stringify(rows.rows)).not.toMatch(/Exchange|Revise|<|synthetic-(access|refresh|code)|Bearer/u);
  });
});
