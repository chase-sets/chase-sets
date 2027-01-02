import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { FulfillmentApiEnv } from "../../../api";
import type { ChannelPickList, ChannelPickPorts } from "../api/pick-contract";
import { createChannelPickRoutes } from "../api/pick-route";
import { createPickSession, countEvents, readPickSort } from "../api/pick-session";
import { channelFulfillmentRecordId } from "../domain/record";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { createChannelPickReader } from "../read-model/pick-orders";
import { accepted, largeObservation, ports, unlinkedLine } from "./fixtures";

const actor = {
  accountId: accepted.accountId,
  tenantId: "tnt_identity",
  sessionId: "sess_1",
  membershipId: "mem_1",
  userId: "usr_1",
  permissions: ["fulfillment.view"],
  roleKey: "owner",
};
const type = "channels.order-fulfillment-observation.accepted";
const tenant = "tnt_channels_worker";
const audit = { performedByUserId: "usr_worker", forAccountId: accepted.accountId };
const base = "/account/sales/channel-picks";

function setup(unrepairable?: string) {
  const { eventStore: store } = createInMemoryEventStore();
  const resolvers = ports();
  resolvers.productMeasureResolver.mockImplementation(async (ids) =>
    ids.map((productId) => ({
      product_id: productId,
      measure_snapshot: {
        productId,
        catalogItemId: "cat_1",
        measureVersion: "v1",
        selectedOptions: [],
        unitLengthInches: 3,
        unitWidthInches: 2,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: [],
        stackBehavior: "stackable-height",
        source: "profile",
        confidence: "measured",
      },
    })),
  );
  const receive = buildChannelObservationHandlers(store, store.appendToStream, resolvers);
  const ids: string[] = [];
  const candidates: ChannelOrderFulfillmentAcceptedPayload[] = [];
  let failed = false;
  const query = vi.fn(async (_sql: string, values: readonly unknown[]) => {
    if (_sql.includes("AS missing")) {
      const events = await store.readAll();
      return {
        rows: (values[0] as string[]).flatMap((id) =>
          events
            .filter((event) => event.streamId === "fulfillment.channel-fulfillment-record-" + id)
            .map(({ payload }) => payload as ChannelFulfillmentRecordSnapshot)
            .filter(({ exceptions }) => exceptions?.join() === "missing-product-measures")
            .map(({ packagePlan }) => ({ id, missing: packagePlan.missingProductIds })),
        ),
      };
    }
    if (_sql.includes("channel-pick-sort.chosen")) {
      const [streamId, account, tenantId] = values;
      const last = (await store.readAll()).filter((event) => event.streamId === streamId).at(-1);
      return {
        rows: last && last.forAccountId === account && last.tenantId === tenantId ? [{ sort: last.payload.sort }] : [],
      };
    }
    if (_sql.includes("FROM unnest($1::text[]) AS selected")) {
      const events = await store.readAll();
      return {
        rows: (values[0] as string[]).map((id) => {
          const last = events.filter((e) => e.streamId === "fulfillment.channel-pick-session-" + id).at(-1);
          return {
            id,
            record_version: events.filter((e) => e.streamId === "fulfillment.channel-fulfillment-record-" + id).length,
            version: last?.streamVersion ?? 0,
            payload: last && last.forAccountId === values[1] && last.tenantId === values[2] ? last.payload : null,
          };
        }),
      };
    }
    const [seller, requested] = values as [string, string[]];
    if (_sql.includes("SET pick_summary=jsonb_build_object('repairFailedAt'")) {
      if (failed || !unrepairable || !requested.includes(unrepairable)) return { rows: [] };
      failed = true;
      return { rows: [{ id: unrepairable }] };
    }
    if (_sql.includes("pick_summary AS summary")) {
      const events = await store.readAll();
      const scope = values[2] as string[] | null;
      return {
        rows:
          seller !== actor.accountId
            ? []
            : ids.flatMap<{ id: string; summary: unknown }>((id) => {
                if (unrepairable === id) return [{ id, summary: null, failed, in_scope: scope?.includes("loc_1") }];
                const history = events.filter(
                  (event) => event.streamId === "fulfillment.channel-fulfillment-record-" + id,
                );
                if (!requested.includes(id) || history.some((event) => event.eventType.endsWith(".dispatched")))
                  return [];
                const record = readChannelRecordSnapshot(history) as ChannelFulfillmentRecordSnapshot;
                if (scope && record.lines.some((line) => !scope.includes(line.storageLocationId))) return [];
                const last = events
                  .filter(
                    (e) =>
                      e.streamId === "fulfillment.channel-pick-session-" + id &&
                      e.tenantId === values[3] &&
                      e.forAccountId === seller,
                  )
                  .at(-1);
                return [
                  {
                    id,
                    batch: last?.payload.batch,
                    size: last?.payload.size,
                    position: last?.globalPosition,
                    summary: {
                      recordId: id,
                      connectionId: record.connectionId,
                      providerKey: record.providerKey,
                      externalOrderReference: record.externalOrderReference,
                      orderedAt: record.orderedAt,
                      lines: record.lines,
                      packageId: record.exceptions.length ? null : record.packagePlan.packages[0]?.packageId,
                    },
                  },
                ];
              }),
      };
    }
    return {
      rows:
        seller !== actor.accountId
          ? []
          : ids
              .filter((id) => requested.includes(id))
              .map((id) => ({ channel_fulfillment_record_id: id, tenant_id: tenant })),
    };
  });
  const sales = vi.fn<ChannelPickPorts["channelPickSaleResolver"]>(async (_, lines) =>
    lines.map((line) => ({
      sku: line.inventoryItemId === "inv_2" ? "102" : "101",
      refusedQuantity: line.externalOrderReference === "short" ? 1 : 0,
    })),
  );
  const products = vi.fn<ChannelPickPorts["channelPickProductResolver"]>(async (_, inputs) =>
    inputs.map((product) => ({
      ...product,
      condition: "Near Mint",
      printing: product.sku === "101" ? "Foil" : "Normal",
      language: "English",
    })),
  );
  const held = vi.fn<NonNullable<ChannelPickPorts["channelPickHeldResolver"]>>(async () => []);
  const reader = createChannelPickReader({ query: query as PgQueryable["query"] }, store, {
    ...resolvers,
    channelPickHeldResolver: held,
    channelPickSaleResolver: sales,
    channelPickReadyResolver: async () => candidates,
    channelPickProductResolver: products,
  });
  const accept = async (data: ChannelOrderFulfillmentAcceptedPayload = accepted) => {
    await receive[type]!(buildTransportEvent(type, data, { tenantId: tenant, audit }));
    const id = channelFulfillmentRecordId(data);
    ids.push(id);
    candidates.push(data);
    return id;
  };
  type Actor = (typeof actor & { locationScope?: string[] }) | null;
  const app = (current: Actor = actor) =>
    new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", current);
        c.set(
          "context",
          current
            ? {
                tenantId: current.tenantId as never,
                audit: { performedByUserId: current.userId as never, forAccountId: current.accountId as never },
              }
            : null,
        );
        await next();
      })
      .route(
        base,
        createChannelPickRoutes({
          ...reader,
          session: createPickSession({ query: query as PgQueryable["query"] }, store, reader),
          sort: (access, context) => readPickSort({ query: query as PgQueryable["query"] }, access, context),
        }),
      );
  const preview = (body: unknown, current: Actor = actor) =>
    app(current).request(base + "/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const session = (
    body: unknown,
    current: Actor = { ...actor, permissions: ["fulfillment.view", "fulfillment.manage"] },
  ) =>
    app(current).request(base + "/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { app, accept, preview, reader, sales, products, held, query, store, resolvers, ids, session };
}

describe("seller channel picks", () => {
  it("names orders held until the seller acts, only to someone who sees every location", async () => {
    const { accept, app, held } = setup();
    await accept();
    held.mockResolvedValue([
      { externalOrderReference: "eb-1", reason: "cancel-requested" },
      { externalOrderReference: "eb-2", reason: "check-sale" },
      { externalOrderReference: "eb-3", reason: "on-ebay" },
    ]);
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({
      orderCount: 1,
      blockedCount: 3,
      blocked: [
        { externalOrderReference: "eb-1", nextAction: "Answer the request on eBay." },
        { externalOrderReference: "eb-2", nextAction: "Open your eBay connection to review it." },
        { externalOrderReference: "eb-3", nextAction: "Finish it on eBay." },
      ],
    });
    expect(held).toHaveBeenCalledExactlyOnceWith(accepted.accountId);
    const scoped = await app({ ...actor, locationScope: ["loc_1"] }).request(base + "/ready");
    expect(await scoped.json()).toMatchObject({ orderCount: 1, blockedCount: 0, blocked: [] });
    expect(held).toHaveBeenCalledOnce();
  });

  it("picks an item that has no printing or language, and waits only for one not confirmed yet", async () => {
    const { accept, app, products } = setup();
    await accept();
    const variant = (printing: string | null, language: string | null) =>
      products.mockImplementation(async (_, inputs) =>
        inputs.map((product) => ({ ...product, condition: "", printing, language })),
      );
    variant("", "");
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({
      orderCount: 1,
      readyCount: 1,
      readyQuantity: 2,
      blockedCount: 0,
    });
    // One order is never both ready and waiting for a fix.
    variant(null, "");
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({
      orderCount: 1,
      readyCount: 0,
      readyQuantity: 0,
      blockedCount: 1,
    });
    variant("", null);
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({ blockedCount: 1 });
  });

  it("picks a card that is not linked to stock by what its listing says, beside the seller's own cards", async () => {
    const { accept, app, session, products } = setup();
    const linked = { ...accepted.lines[0]!, inventoryItemId: "inv_2" };
    const recordIds = [await accept({ ...accepted, lines: [linked, unlinkedLine()] })];
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({
      orderCount: 1,
      blockedCount: 0,
      quantity: 3,
      items: [{ quantity: 3 }],
    });
    const list = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
    expect(list).toMatchObject({ status: "ready", blockedCount: 0, quantity: 3 });
    const row = list.rows.find((entry) => entry.unlinked)!;
    expect(row).toMatchObject({
      sku: "101",
      catalogItemId: null,
      productId: null,
      itemTitle: "Umbreon",
      setName: "Neo Discovery",
      number: "13/75",
      condition: "Near Mint",
      printing: "",
      language: "",
      blocker: null,
      allocations: [{ inventoryItemId: null, quantity: 1 }],
    });
    expect(list.rows.find((entry) => !entry.unlinked)).toMatchObject({ productId: "prod_1", printing: "Normal" });
    // Only the seller's own Products are looked up.
    expect(products.mock.calls.flatMap(([, asked]) => asked.map(({ productId }) => productId))).toEqual([
      "prod_1",
      "prod_1",
    ]);
    const counts = list.rows.map(({ rowId, quantity }) => ({ rowId, pickedQuantity: quantity, shortageQuantity: 0 }));
    expect(await (await session({ recordIds, counts, revision: list.revision })).json()).toMatchObject({
      status: "picked",
      readyToPack: true,
    });
  });

  it("says why an item of unknown size cannot be packed here, and only when that is the reason", async () => {
    const { accept, app, resolvers } = setup();
    const sealed = unlinkedLine({ condition: "Unopened", singleCard: false });
    await accept({ ...accepted, externalOrderReference: "sealed", lines: [accepted.lines[0]!, sealed] });
    resolvers.productMeasureResolver.mockResolvedValueOnce([]);
    await accept({ ...accepted, externalOrderReference: "unmeasured", lines: [accepted.lines[0]!, unlinkedLine()] });
    expect(await (await app().request(base + "/ready")).json()).toMatchObject({
      orderCount: 0,
      blockedCount: 2,
      blocked: [
        {
          externalOrderReference: "sealed",
          reason: "An item in this order isn't linked to your stock, so its size is unknown.",
          nextAction: "Pack and ship this order on TCGplayer.",
        },
        { externalOrderReference: "unmeasured", reason: "This order does not have a complete package plan." },
      ],
    });
  });

  it("restores a shortage and package split across devices, without overwriting another count or writing packing facts", async () => {
    const { accept, app, session, store } = setup();
    const recordIds = [await accept(), await accept({ ...accepted, externalOrderReference: "second" })];
    const initial = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
    const counts = [{ rowId: initial.rows[0]!.rowId, pickedQuantity: 3, shortageQuantity: 1 }];
    const request = { recordIds, counts, revision: initial.revision };
    expect((await session(request, actor)).status).toBe(403);
    expect((await session({ ...request, revision: undefined })).status).toBe(400);
    const unknown = { rowId: "f".repeat(64), pickedQuantity: 0, shortageQuantity: 0 };
    expect((await session({ ...request, counts: [unknown] })).status).toBe(400);
    expect((await session({ ...request, detail: "all" })).status).toBe(400);
    expect((await session({ ...request, replace: false })).status).toBe(400);
    expect((await session({ recordIds, replace: true })).status).toBe(400);
    expect((await session({ ...request, counts: [{ ...counts[0], pickedQuantity: 4 }] })).status).toBe(400);
    const saved = (await (await session(request)).json()) as ChannelPickList & { revision: string };
    expect(saved).toMatchObject({ pickedQuantity: 3, shortageQuantity: 1, remainingQuantity: 0, readyToPack: false });
    expect(saved.revision).not.toBe(initial.revision);
    expect((await session(request)).status).toBe(200);
    const other = { ...actor, userId: "usr_other", sessionId: "another" };
    const page = await (await app(other).request(base + "/ready")).json();
    expect(page).toMatchObject({ resume: [{ recordIds, references: ["synthetic-order", "second"] }] });
    const resumed = await (await session({ recordIds: [...recordIds].reverse() }, other)).json();
    expect(resumed).toMatchObject({
      revision: saved.revision,
      shortageQuantity: 1,
      rows: [{ allocations: [{ quantity: 2 }, { quantity: 2 }] }],
    });
    expect((await session({ ...request, counts: [{ ...counts[0], pickedQuantity: 2 }] })).status).toBe(409);
    const history = await store.readAll();
    expect(
      history
        .slice(2)
        .map((e) => e.eventType)
        .sort(),
    ).toEqual(["fulfillment.channel-pick-session.counted", "fulfillment.channel-pick-session.joined"]);
    expect(history.slice(2).every((e) => e.performedByUserId === actor.userId)).toBe(true);
    expect(JSON.stringify(history.slice(2))).not.toMatch(/shipTo|shipFrom|Recipient|Address|postalCode|saleKey/);
  });
  it("saves nothing for a list that has not been counted yet", async () => {
    const { accept, app, session, store } = setup();
    const recordIds = [await accept()];
    const initial = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
    const before = (await store.readAll()).length;
    const counts = initial.rows.map((row) => ({ rowId: row.rowId, pickedQuantity: 0, shortageQuantity: 0 }));
    const untouched = await session({ recordIds, counts, revision: initial.revision });
    expect(untouched.status).toBe(200);
    expect(await untouched.json()).toMatchObject({ revision: initial.revision, pickedQuantity: 0 });
    expect((await store.readAll()).length).toBe(before);
    expect(await (await app(actor).request(base + "/ready")).json()).toMatchObject({ resume: [] });
  });
  it("starts no saved list while counts still match the server's defaults, including refused shortages", async () => {
    const { accept, app, session, store } = setup();
    const recordIds = [await accept({ ...accepted, externalOrderReference: "short" })];
    const initial = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
    expect(initial.rows[0]).toMatchObject({ refusedQuantity: 1, shortageQuantity: 1, pickedQuantity: 0 });
    const before = (await store.readAll()).length;
    const defaults = initial.rows.map(({ rowId, pickedQuantity, shortageQuantity }) => ({
      rowId,
      pickedQuantity,
      shortageQuantity,
    }));
    // A search or a view change posts the defaults, or nothing at all: neither is the seller's edit.
    for (const counts of [defaults, []]) {
      const response = await session({ recordIds, counts, revision: initial.revision });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ revision: initial.revision, shortageQuantity: 1 });
    }
    expect((await store.readAll()).length).toBe(before);
    expect(await (await app(actor).request(base + "/ready")).json()).toMatchObject({ resume: [] });
  });
  it("saves only the rows a picker changed and keeps every other saved count", async () => {
    const { accept, session } = setup();
    const line = accepted.lines[0]!;
    const recordIds = [
      await accept({
        ...accepted,
        lines: [
          line,
          {
            ...line,
            inventoryItemId: "inv_2",
            productId: "prod_2",
            saleKey: { ...line.saleKey, orderLineIdentity: "other" },
          },
        ],
      }),
    ];
    type Saved = ChannelPickList & { revision: string };
    const initial = (await (await session({ recordIds })).json()) as Saved;
    const [first, second] = initial.rows.map((row) => row.rowId);
    const count = (rowId: string | undefined) => ({ rowId, pickedQuantity: 1, shortageQuantity: 0 });
    const one = (await (
      await session({ recordIds, counts: [count(first)], revision: initial.revision })
    ).json()) as Saved;
    expect(one.rows.map((row) => row.pickedQuantity)).toEqual([1, 0]);
    const two = (await (await session({ recordIds, counts: [count(second)], revision: one.revision })).json()) as Saved;
    expect(two.rows.map((row) => row.pickedQuantity)).toEqual([1, 1]);
    const resumed = (await (await session({ recordIds })).json()) as Saved;
    expect(resumed).toMatchObject({ revision: two.revision, pickedQuantity: 2 });
  });
  it("never lets a stale or unannounced save split another saved list, and replaces one only when told", async () => {
    const { accept, app, session } = setup();
    type Saved = ChannelPickList & { revision: string; replacesSaved?: boolean };
    const read = async (recordIds: string[]) => (await (await session({ recordIds })).json()) as Saved;
    const counts = (list: Saved, picked: number) =>
      list.rows.map((row) => ({ rowId: row.rowId, pickedQuantity: picked, shortageQuantity: row.shortageQuantity }));
    const save = (recordIds: string[], list: Saved, picked: number, replace?: true) =>
      session({ recordIds, counts: counts(list, picked), revision: list.revision, ...(replace ? { replace } : {}) });
    const a = await accept();
    const b = await accept({ ...accepted, externalOrderReference: "second" });
    const both = [a, b];
    const opened = await read([b]);
    const saved = (await (await save(both, await read(both), 1)).json()) as Saved;
    // Opened before B joined the list: refused, so the list stays whole.
    expect((await save([b], opened, 1, true)).status).toBe(409);
    const told = await read([b]);
    expect(told).toMatchObject({ replacesSaved: true, pickedQuantity: 0 });
    // A save of the whole list changes only its first order's stream, yet B's page goes stale too.
    const again = (await (await save(both, saved, 2)).json()) as Saved;
    expect(again).toMatchObject({ pickedQuantity: 2, quantity: 4 });
    expect(again).not.toHaveProperty("replacesSaved");
    expect((await save([b], told, 1, true)).status).toBe(409);
    const current = await read([b]);
    const unannounced = await save([b], current, 1);
    expect(unannounced.status).toBe(409);
    expect(await unannounced.json()).toMatchObject({ error: { code: "selection_in_use" } });
    expect(await (await app(actor).request(base + "/ready")).json()).toMatchObject({ resume: [{ recordIds: both }] });
    expect(await read(both)).toMatchObject({ pickedQuantity: 2 });
    const replaced = await save([b], current, 1, true);
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).not.toHaveProperty("replacesSaved");
    // The whole list's last page cannot save over the replacement, and nothing restores half of it.
    expect((await save(both, again, 3)).status).toBe(409);
    expect(await (await app(actor).request(base + "/ready")).json()).toMatchObject({ resume: [{ recordIds: [b] }] });
    expect(await read(both)).toMatchObject({ pickedQuantity: 0, replacesSaved: true });
    expect(await read([b])).toMatchObject({ pickedQuantity: 1 });
  });
  it("leaves an order out of every saved list once the list it was on is replaced without it", async () => {
    const { accept, session } = setup();
    type Saved = ChannelPickList & { revision: string; replacesSaved?: boolean };
    const read = async (recordIds: string[]) => (await (await session({ recordIds })).json()) as Saved;
    const save = (recordIds: string[], list: Saved, replace?: true) =>
      session({
        recordIds,
        counts: list.rows.map((row) => ({ rowId: row.rowId, pickedQuantity: 1, shortageQuantity: 0 })),
        revision: list.revision,
        ...(replace ? { replace } : {}),
      });
    const a = await accept();
    const b = await accept({ ...accepted, externalOrderReference: "second" });
    expect((await save([a, b], await read([a, b]))).status).toBe(200);
    const alone = await read([a]);
    expect(alone).toMatchObject({ replacesSaved: true });
    expect((await save([a], alone, true)).status).toBe(200);
    const left = await read([b]);
    expect(left).not.toHaveProperty("replacesSaved");
    expect(left).toMatchObject({ pickedQuantity: 0 });
    expect((await save([b], left)).status).toBe(200);
    expect(await read([a])).toMatchObject({ pickedQuantity: 1 });
  });
  it("refuses a count made before its item changed rather than erasing the saved count", async () => {
    const { accept, session } = setup();
    type Saved = ChannelPickList & { revision: string };
    const recordIds = [await accept()];
    const initial = (await (await session({ recordIds })).json()) as Saved;
    const rowId = initial.rows[0]!.rowId;
    const count = (id: string, pickedQuantity: number) => [{ rowId: id, pickedQuantity, shortageQuantity: 0 }];
    const saved = (await (
      await session({ recordIds, counts: count(rowId, 2), revision: initial.revision })
    ).json()) as Saved;
    expect(saved).toMatchObject({ pickedQuantity: 2 });
    // The same work under other evidence: a page drawn before the item was corrected.
    const before = rowId.slice(0, 32) + "0".repeat(32);
    const refused = await session({ recordIds, counts: count(before, 0), revision: saved.revision });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "rows_changed" } });
    expect(await (await session({ recordIds })).json()).toMatchObject({ revision: saved.revision, pickedQuantity: 2 });
  });
  it("never restores a partially visible group and resets progress after changed evidence or selection", async () => {
    const { accept, app, session, products } = setup();
    const recordIds = [
      await accept(),
      await accept({
        ...accepted,
        externalOrderReference: "other",
        lines: [{ ...accepted.lines[0]!, storageLocationId: "loc_2" }],
      }),
    ];
    const initial = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
    const counts = initial.rows.map((row) => ({ rowId: row.rowId, pickedQuantity: 2, shortageQuantity: 0 }));
    expect((await session({ recordIds, counts, revision: initial.revision })).status).toBe(200);
    const restricted = { ...actor, locationScope: ["loc_1"] };
    expect((await session({ recordIds }, restricted)).status).toBe(409);
    expect((await session({ recordIds }, { ...actor, accountId: "different" })).status).toBe(409);
    expect((await app(restricted).request(base + "/ready")).status).toBe(200);
    expect(await (await app(restricted).request(base + "/ready")).json()).toMatchObject({ resume: [] });
    expect(await (await session({ recordIds: [recordIds[0]] })).json()).toMatchObject({ pickedQuantity: 0 });
    products.mockImplementation(async (_, inputs) =>
      inputs.map((p) => ({ ...p, printing: "Normal", condition: "Near Mint", language: "English" })),
    );
    expect(await (await session({ recordIds })).json()).toMatchObject({ pickedQuantity: 0, readyToPack: false });
  });
  it("keeps even the largest pick update below the event size and read page limits", () => {
    const events = countEvents(
      "batch",
      Array.from({ length: 100 }, (_, i) => "cfr_" + String(i).padStart(64, "f")),
      Array.from({ length: 50000 }, (_, i) => ({
        rowId: String(i).padStart(64, "0"),
        pickedQuantity: Number.MAX_SAFE_INTEGER,
        shortageQuantity: Number.MAX_SAFE_INTEGER,
      })),
    );
    expect(events.length).toBeLessThanOrEqual(500);
    expect(events.every((e) => Buffer.byteLength(JSON.stringify(e.payload)) <= 65536)).toBe(true);
    expect(events.at(-1)?.payload.parts).toBe(events.length - 1);
  });
  describe("sorts within each location", () => {
    /** Each card's own set and number, by product. */
    const cards: Record<string, { itemTitle: string; setName: string | null; number: string | null }> = {
      prod_a: { itemTitle: "Zapdos", setName: "Fossil", number: "2/62" },
      prod_b: { itemTitle: "Articuno", setName: "Fossil", number: "10/62" },
      prod_c: { itemTitle: "Fossil Booster Pack", setName: "Fossil", number: null },
      prod_d: { itemTitle: "Pikachu", setName: "Jungle", number: "60/64" },
      prod_e: { itemTitle: "Binder", setName: null, number: null },
    };
    const byNumber = ["Zapdos", "Articuno", "Fossil Booster Pack", "Pikachu", "Binder"];
    const byName = ["Articuno", "Binder", "Fossil Booster Pack", "Pikachu", "Zapdos"];
    type Saved = ChannelPickList & { revision: string };
    async function shelf() {
      const test = setup();
      const line = accepted.lines[0]!;
      test.sales.mockImplementation(async (_, lines) => lines.map(() => ({ sku: "101", refusedQuantity: 0 })));
      test.products.mockImplementation(async (_, inputs) =>
        inputs.map((product) => {
          const { setName, number } = cards[product.productId]!;
          return { ...product, condition: "Near Mint", printing: "Normal", language: "English", setName, number };
        }),
      );
      const location = await test.resolvers.storageLocationShipFromResolver("loc_1", actor.accountId);
      test.resolvers.storageLocationShipFromResolver.mockImplementation(async (id) => ({
        ...location!,
        name: id === "loc_2" ? "Shelf 1" : "Shelf 2",
      }));
      const lineOf = (productId: string, storageLocationId = "loc_1") => ({
        ...line,
        productId,
        storageLocationId,
        itemTitle: cards[productId]!.itemTitle,
        saleKey: { ...line.saleKey, orderLineIdentity: productId + storageLocationId },
      });
      const recordIds = [
        await test.accept({
          ...accepted,
          lines: [
            ...["prod_e", "prod_d", "prod_c", "prod_b", "prod_a"].map((id) => lineOf(id)),
            lineOf("prod_e", "loc_2"),
          ],
        }),
      ];
      const read = async (body: object = {}, current?: Parameters<typeof test.session>[1]) =>
        (await (await test.session({ recordIds, ...body }, current)).json()) as Saved;
      return { ...test, recordIds, read };
    }
    const titles = (list: ChannelPickList, bin = "Shelf 2") =>
      list.rows.filter((row) => row.bin === bin).map((row) => row.itemTitle);

    it("by set and natural number unless the picker prefers names, always one location at a time", async () => {
      const { read, preview, recordIds, store } = await shelf();
      const list = await read();
      expect(list.sort).toBe("set");
      expect(list.rows[0]).toMatchObject({ bin: "Shelf 1", itemTitle: "Binder", setName: null, number: null });
      expect(titles(list)).toEqual(byNumber);
      expect(list.rows[1]).toMatchObject({ setName: "Fossil", number: "2/62", condition: "Near Mint" });
      const before = (await store.readAll()).length;
      const named = (await (await preview({ recordIds, sort: "name" })).json()) as ChannelPickList;
      expect(named).toMatchObject({ sort: "name", rows: [{ bin: "Shelf 1" }, {}, {}, {}, {}, {}] });
      expect(titles(named)).toEqual(byName);
      // Previewing a sort, and asking for the one already in use, keep nothing.
      await read({ sort: "set" });
      expect((await store.readAll()).length).toBe(before);
      expect((await preview({ recordIds, sort: "price" })).status).toBe(400);
    });

    it("the way each person last chose, on every read, whoever else picks for the seller", async () => {
      const { read, preview, recordIds, store } = await shelf();
      expect(titles(await read({ sort: "name" }))).toEqual(byName);
      expect(titles(await read())).toEqual(byName);
      expect(titles((await (await preview({ recordIds })).json()) as ChannelPickList)).toEqual(byName);
      expect(titles(await read({}, { ...actor, userId: "usr_2" }))).toEqual(byNumber);
      expect(titles(await read({ sort: "set" }))).toEqual(byNumber);
      expect(await read()).toMatchObject({ sort: "set" });
      const chosen = (await store.readAll()).filter(
        (event) => event.eventType === "fulfillment.channel-pick-sort.chosen",
      );
      expect(chosen.map((event) => event.payload)).toEqual([{ sort: "name" }, { sort: "set" }]);
    });

    it("keeps saved counts when the sort changes, and still takes a repeated save", async () => {
      const { read, recordIds, session } = await shelf();
      const list = await read();
      const zapdos = list.rows.find((row) => row.itemTitle === "Zapdos")!;
      const counts = [{ rowId: zapdos.rowId, pickedQuantity: 1, shortageQuantity: 1 }];
      const save = { recordIds, counts, revision: list.revision };
      expect((await session(save)).status).toBe(200);
      const named = await read({ sort: "name" });
      expect(titles(named)).toEqual(byName);
      expect(named).toMatchObject({ pickedQuantity: 1, shortageQuantity: 1 });
      expect(named.rows.at(-1)).toMatchObject({ rowId: zapdos.rowId, pickedQuantity: 1, shortageQuantity: 1 });
      const repeated = await session(save);
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toMatchObject({ revision: named.revision, pickedQuantity: 1 });
    });
  });

  it("groups exact variants by shelf in natural order, with every order and package allocation and no buyer data", async () => {
    const { accept, preview, resolvers, products } = setup();
    const line = accepted.lines[0]!;
    const recordIds = [
      await accept(),
      await accept({ ...accepted, externalOrderReference: "short" }),
      await accept({
        ...accepted,
        externalOrderReference: "other",
        lines: [
          { ...line, storageLocationId: "loc_2" },
          {
            ...line,
            inventoryItemId: "inv_2",
            productId: "prod_2",
            saleKey: { ...line.saleKey, orderLineIdentity: "other" },
          },
        ],
      }),
    ];
    const location = await resolvers.storageLocationShipFromResolver("loc_1", actor.accountId);
    resolvers.storageLocationShipFromResolver.mockImplementation(async (id) => ({
      ...location!,
      name: id === "loc_2" ? "Shelf 10" : "Shelf 2",
    }));
    const summary = (await (await preview({ recordIds })).json()) as ChannelPickList;
    expect(summary).toMatchObject({
      orderCount: 3,
      packageCount: 3,
      rowCount: 3,
      status: "short",
      remainingQuantity: 7,
      nextAction: "Review missing items before packing.",
    });
    expect(summary.rows[0]?.shortage).toMatchObject({
      reason: "There was not enough stock when this order was recorded.",
    });
    // Where each copy goes is a decision fact, so every row carries it without asking.
    expect(summary.rows.map((row) => row.allocations.length)).toEqual([2, 1, 1]);
    expect((await preview({ recordIds, detail: "all" })).status).toBe(400);
    const response = await preview({ recordIds });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const result = (await response.json()) as ChannelPickList;
    expect(result).toMatchObject({ quantity: 8, shortageQuantity: 1, pickedQuantity: 0, readyToPack: false });
    expect(result.rows.map((row) => [row.bin, row.sku, row.printing, row.quantity])).toEqual([
      ["Shelf 2", "101", "Foil", 4],
      ["Shelf 2", "102", "Normal", 2],
      ["Shelf 10", "101", "Foil", 2],
    ]);
    expect(result.rows[0]).toMatchObject({
      language: "English",
      condition: "Near Mint",
      refusedQuantity: 1,
      orderReferences: ["synthetic-order", "short"],
      allocations: [
        { recordId: recordIds[0], packageId: expect.any(String), quantity: 2 },
        { recordId: recordIds[1], externalOrderReference: "short", quantity: 2, refusedQuantity: 1 },
      ],
    });
    expect(products.mock.calls[0]![0]).toBe(actor.accountId);
    expect(products.mock.calls[0]![1]).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/Recipient|shipTo|shipFrom|Address|postalCode|250.00|saleKey/);
    expect(
      (await preview({ recordIds, counts: [{ rowId: result.rows[0]!.rowId, pickedQuantity: 4, shortageQuantity: 0 }] }))
        .status,
    ).toBe(400);
  });

  it("keeps two printings of one card on two rows, and each says which it is", async () => {
    const { accept, preview, products, sales, resolvers } = setup();
    const itemOf = (productId: string) => productId.replace("prod", "cat");
    const measured = resolvers.productMeasureResolver.getMockImplementation()!;
    resolvers.productMeasureResolver.mockImplementation(async (ids) =>
      (await measured(ids)).map((row) => ({
        ...row,
        measure_snapshot: { ...row.measure_snapshot!, catalogItemId: itemOf(row.product_id) },
      })),
    );
    // eBay's rows have no SKU, so only the item tells the two apart.
    sales.mockImplementation(async (_, lines) => lines.map(() => ({ sku: "", refusedQuantity: 0 })));
    products.mockImplementation(async (_, inputs) =>
      inputs.map((product) => ({
        ...product,
        condition: "Near Mint",
        printing: product.catalogItemId === "cat_1" ? "Standard Set" : "Parallel Set - Reverse Foil",
        language: "English",
      })),
    );
    const line = accepted.lines[0]!;
    const lines = ["prod_1", "prod_2"].map((productId) => ({
      ...line,
      itemTitle: "Abra",
      productId,
      catalogItemId: itemOf(productId),
      saleKey: { ...line.saleKey, orderLineIdentity: productId },
    }));
    const recordIds = [await accept({ ...accepted, lines })];
    const { rows } = (await (await preview({ recordIds })).json()) as ChannelPickList;
    expect(rows.map((row) => [row.itemTitle, row.sku, row.printing, row.quantity]).sort()).toEqual([
      ["Abra", "", "Parallel Set - Reverse Foil", 2],
      ["Abra", "", "Standard Set", 2],
    ]);
  });

  it("reports picker shortages and progress only against this selection, never as a packing write", async () => {
    const { accept, preview, store } = setup();
    const recordIds = [await accept()];
    const { rows } = (await (await preview({ recordIds })).json()) as ChannelPickList;
    const count = { rowId: rows[0]!.rowId, pickedQuantity: 1, shortageQuantity: 1 };
    const progress = async (counts: unknown[]) => preview({ recordIds, counts });
    expect(await (await progress([count])).json()).toMatchObject({
      pickedQuantity: 1,
      shortageQuantity: 1,
      readyToPack: false,
    });
    expect(await (await progress([{ ...count, pickedQuantity: 2, shortageQuantity: 0 }])).json()).toMatchObject({
      readyToPack: true,
    });
    expect((await progress([{ ...count, pickedQuantity: 2 }])).status).toBe(400);
    expect((await progress([count, count])).status).toBe(400);
    expect(await store.readAll()).toHaveLength(1);
    recordIds.push(await accept({ ...accepted, externalOrderReference: "added" }));
    expect((await progress([count])).status).toBe(400);
  });

  it("requires the seller permission and rejects forged scope, duplicates and unbounded selections before reading", async () => {
    const { preview, query } = setup();
    const id = channelFulfillmentRecordId(accepted);
    expect((await preview({}, null)).status).toBe(401);
    expect((await preview({}, { ...actor, permissions: [] })).status).toBe(403);
    for (const body of [
      { recordIds: [] },
      { recordIds: [id, id] },
      { recordIds: ["bad"] },
      { recordIds: [id], locationScope: ["loc_1"] },
      { recordIds: Array.from({ length: 101 }, (_, i) => "cfr_" + String(i).padStart(64, "0")) },
    ]) {
      expect((await preview(body)).status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("never exposes any part of a mixed-location package or another seller's record through either read", async () => {
    const { accept, preview, app, sales } = setup();
    const line = accepted.lines[0]!;
    const id = await accept({
      ...accepted,
      lines: [line, { ...line, storageLocationId: "loc_2", saleKey: { ...line.saleKey, orderLineIdentity: "line-2" } }],
    });
    for (const current of [
      { ...actor, accountId: "other" },
      { ...actor, locationScope: ["loc_1"] },
      { ...actor, locationScope: [] },
    ]) {
      expect(await (await app(current).request(base + "/ready?locationScope=loc_2")).json()).toMatchObject({
        blocked: [],
        items: [],
        nextCursor: null,
      });
      expect((await preview({ recordIds: [id] }, current)).status).toBe(409);
    }
    expect(sales).not.toHaveBeenCalled();
    expect((await preview({ recordIds: [id] }, { ...actor, locationScope: ["loc_1", "loc_2"] })).status).toBe(200);
  });

  it.each(["cancelled", "dispatched", "delivered", "quarantined", "provider-change-flagged"])(
    "excludes %s on the next read without returning partial picks",
    async (suffix) => {
      const { accept, preview, store } = setup();
      const recordIds = [await accept(), await accept({ ...accepted, externalOrderReference: "second" })];
      const first = (await store.readAll())[0]!;
      const append = async (kind: string) =>
        store.appendToStream({
          streamId: first.streamId,
          expectedVersion: "any",
          context: {
            tenantId: first.tenantId,
            audit: { forAccountId: first.forAccountId, performedByUserId: first.performedByUserId },
          },
          events: [
            {
              eventType: "fulfillment.channel-fulfillment-record." + kind,
              payload: { channelFulfillmentRecordId: recordIds[0]! },
            },
          ],
        });
      await append("label-attached");
      expect((await preview({ recordIds })).status).toBe(200);
      await append(suffix);
      expect((await preview({ recordIds })).status).toBe(409);
    },
  );

  it("excludes unresolved origins, missing measures, stale provider readiness and mismatched products", async () => {
    const { accept, preview, sales, products, resolvers, reader } = setup();
    const recordIds = [await accept()];
    sales.mockResolvedValueOnce([null]);
    expect((await preview({ recordIds })).status).toBe(409);
    products.mockResolvedValueOnce([]);
    expect((await preview({ recordIds })).status).toBe(409);
    resolvers.productMeasureResolver.mockResolvedValueOnce([]);
    const noPlan = await accept({ ...accepted, externalOrderReference: "no-plan" });
    resolvers.storageLocationShipFromResolver.mockResolvedValueOnce(null);
    const noOrigin = await accept({ ...accepted, externalOrderReference: "no-origin" });
    for (const id of [noOrigin, noPlan]) expect((await preview({ recordIds: [id] })).status).toBe(409);
    expect(await reader.listReady(actor)).toMatchObject({
      blockedCount: 2,
      blocked: [
        {
          reason: "This order does not have a complete package plan.",
          nextAction: "Review the order's shipping details.",
        },
        {
          reason: "This order does not have a complete package plan.",
          nextAction: "Review the order's shipping details.",
        },
      ],
    });
  });

  it("keeps an exact SKU and condition visible without accepting an unverified printing for packing", async () => {
    const { accept, preview, products } = setup();
    products.mockImplementation(async (_, inputs) =>
      inputs.map((product) => ({ ...product, condition: "Near Mint", printing: null, language: "English" })),
    );
    const recordIds = [await accept()];
    const { rows } = (await (await preview({ recordIds })).json()) as ChannelPickList;
    const result = await (
      await preview({ recordIds, counts: [{ rowId: rows[0]!.rowId, pickedQuantity: 2, shortageQuantity: 0 }] })
    ).json();
    expect(result).toMatchObject({
      blockedCount: 1,
      status: "blocked",
      readyToPack: false,
      rows: [{ sku: "101", condition: "Near Mint", blocker: { reason: "The printing is not confirmed." } }],
    });
  });

  it("requires a fresh count after missing, corrected, or re-promoted SKU evidence", async () => {
    const { accept, products, preview } = setup();
    const recordIds = [await accept()];
    const read = async (printing: string | null, evidenceVersion: string, old?: string) => {
      products.mockImplementationOnce(async (_, inputs) =>
        inputs.map((product) => ({
          ...product,
          condition: "Near Mint",
          printing,
          language: "English",
          evidenceVersion,
        })),
      );
      const counts = old ? [{ rowId: old, pickedQuantity: 2, shortageQuantity: 0 }] : [];
      const response = await preview({ recordIds, counts });
      expect(response.status).toBe(200);
      return (await response.json()) as ChannelPickList;
    };
    const unknown = await read(null, "unknown");
    const normal = await read("Normal", "v1", unknown.rows[0]!.rowId);
    const foil = await read("Foil", "v1", normal.rows[0]!.rowId);
    const refreshed = await read("Foil", "v2", foil.rows[0]!.rowId);
    for (const list of [normal, foil, refreshed]) {
      expect(list).toMatchObject({ pickedQuantity: 0, readyToPack: false });
      expect(list.rows[0]).not.toHaveProperty("evidenceVersion");
    }
    expect(await read("Foil", "v2", refreshed.rows[0]!.rowId)).toMatchObject({ pickedQuantity: 2, readyToPack: true });
  });

  it("keeps an unrepairable order out of the usable selection and hides it without verified location access", async () => {
    const id = channelFulfillmentRecordId(accepted);
    const { app, accept, preview } = setup(id);
    await accept();
    const other = await accept({ ...accepted, externalOrderReference: "other" });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const page = await (await app().request(base + "/ready")).json();
      expect(page).toMatchObject({
        orderCount: 1,
        blockedCount: 1,
        items: [{ recordId: other }],
        blocked: [{ externalOrderReference: "synthetic-order", contactSupport: true }],
      });
      expect(warning).toHaveBeenCalledWith(expect.any(String), { recordId: id });
      expect((await preview({ recordIds: [other] })).status).toBe(200);
      const restricted = await (await app({ ...actor, locationScope: ["loc_1"] }).request(base + "/ready")).json();
      expect(restricted).toMatchObject({ orderCount: 1, blockedCount: 0, blocked: [], needsOwner: true });
      expect(JSON.stringify(restricted)).not.toContain("synthetic-order");
      const unrelated = await (await app({ ...actor, locationScope: ["loc_2"] }).request(base + "/ready")).json();
      expect(unrelated).not.toHaveProperty("needsOwner");
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });
  it("retries only a queue with more unattempted summaries", async () => {
    const missing = Array.from({ length: 51 }, (_, i) => ({ id: "missing-" + i, summary: null }));
    const failed = missing
      .slice(0, 50)
      .map((row) => ({ ...row, failed: true, summary: { repairFailedAt: "2026-12-14T10:00:00Z" } }));
    const remaining = [...failed, missing[50]];
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: missing })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: failed })
      .mockResolvedValueOnce({ rows: remaining })
      .mockResolvedValueOnce({ rows: remaining })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: failed });
    const reader = createChannelPickReader({ query }, createInMemoryEventStore().eventStore, {
      channelPickReadyResolver: async () => [accepted],
      channelPickSaleResolver: async () => [],
      channelPickProductResolver: async () => [],
    });
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        await next();
      })
      .route(base, createChannelPickRoutes(reader));
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await app.request(base + "/ready");
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("3");
      expect(await response.json()).toEqual({
        error: { code: "pick_summary_catching_up" },
      });
      expect(query.mock.calls[1]![1][1]).toHaveLength(50);
      expect((await app.request(base + "/ready")).status).toBe(200);
      expect(query.mock.calls[5]![1][1]).toEqual(["missing-50"]);
      expect(log).toHaveBeenCalledTimes(50);
    } finally {
      log.mockRestore();
    }
  });

  it("counts and pages only eligible work across more than one batch without revealing hidden counts", async () => {
    const { accept, reader } = setup();
    for (let i = 0; i < 51; i++) await accept({ ...accepted, externalOrderReference: "batch-" + i });
    const page = await reader.listReady(actor);
    if (!page || "error" in page || !page.nextCursor) throw new Error("Missing next page");
    expect(page.items).toHaveLength(50);
    expect(page.orderCount).toBe(51);
    expect(page.quantity).toBe(102);
    expect(await reader.listReady(actor, page.nextCursor)).toMatchObject({
      orderCount: 51,
      items: [{ externalOrderReference: "batch-50" }],
      nextCursor: null,
    });
    for (const locationScope of [[], ["elsewhere"]])
      expect(await reader.listReady({ ...actor, locationScope })).toEqual({
        resume: [],
        items: [],
        blocked: [],
        quantity: 0,
        orderCount: 0,
        blockedCount: 0,
        readyCount: 0,
        readyQuantity: 0,
        nextCursor: null,
      });
  });

  it("binds the cursor to the seller and scope, caps blocker detail and never replays streams for totals", async () => {
    const { accept, reader, store, query, products } = setup();
    const scoped = { ...actor, locationScope: ["loc_1"] };
    for (let i = 0; i < 101; i++)
      await accept({
        ...accepted,
        externalOrderReference: "zone-" + i,
        lines: [{ ...accepted.lines[0]!, storageLocationId: i < 10 ? "loc_2" : "loc_1" }],
      });
    products.mockImplementation(async (_, inputs) =>
      inputs.map((product) => ({ ...product, condition: "Near Mint", printing: null, language: null })),
    );
    const replay = vi.spyOn(store, "readStream");
    const page = await reader.listReady(scoped);
    if (!page || "error" in page || !page.nextCursor) throw new Error("Missing page boundary");
    expect(page).toMatchObject({ orderCount: 91, blockedCount: 91, quantity: 182, readyCount: 0, readyQuantity: 0 });
    expect(page.items).toHaveLength(50);
    expect(page.blocked).toHaveLength(50);
    expect(query).toHaveBeenCalledTimes(1);
    for (const other of [
      { ...scoped, locationScope: ["loc_1", "loc_2"] },
      { ...scoped, accountId: "other" },
    ])
      expect(await reader.listReady(other, page.nextCursor)).toEqual({ error: "selection_unavailable" });
    expect(await reader.listReady(scoped, "a".repeat(128))).toEqual({ error: "selection_unavailable" });
    expect(query).toHaveBeenCalledTimes(1);
    expect(replay).not.toHaveBeenCalled();
  });

  it("puts an eligible multipart record on the first visible page after fifty dispatched orders", async () => {
    const { accept, reader, store } = setup();
    for (let i = 0; i < 50; i++) {
      await accept({ ...accepted, externalOrderReference: "shipped-" + i });
      const event = (await store.readAll()).at(-1)!;
      await store.appendToStream({
        streamId: event.streamId,
        expectedVersion: "any",
        context: {
          tenantId: event.tenantId,
          audit: { forAccountId: event.forAccountId, performedByUserId: event.performedByUserId },
        },
        events: [{ eventType: "fulfillment.channel-fulfillment-record.dispatched", payload: {} }],
      });
    }
    const id = await accept(largeObservation(500));
    expect(await reader.listReady(actor)).toMatchObject({
      items: [{ recordId: id, quantity: 1000 }],
      nextCursor: null,
    });
    const list = await reader.select(actor, { recordIds: [id] });
    expect(list).toMatchObject({ quantity: 1000 });
  });

  it("does not say that the counts changed when this save may be stored", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { accept, session, store } = setup();
      const recordIds = [await accept()];
      const list = (await (await session({ recordIds })).json()) as ChannelPickList & { revision: string };
      const counts = list.rows.map(({ rowId, quantity }) => ({ rowId, pickedQuantity: quantity, shortageQuantity: 0 }));
      vi.spyOn(store, "appendToStreams").mockRejectedValueOnce(await lostCommitAnswer());
      expect((await session({ recordIds, counts, revision: list.revision })).status).toBe(500);
    } finally {
      logged.mockRestore();
    }
  });
});
