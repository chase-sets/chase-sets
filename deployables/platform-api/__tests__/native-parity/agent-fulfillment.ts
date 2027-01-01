import { sameKept } from "./agent-call-logs";
import { call, expected, read, same, told } from "./agent-calls";
import { before, during, throughMemberships } from "./agent-operators";
import {
  content,
  counts,
  internal,
  is,
  misfitting,
  nobody,
  said,
  statusOf,
  unavailable,
  underSettings,
  without,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Answer, Ask } from "./compare";
import { agentToken, alike, bought, parcels, sellerWords, sold } from "./fulfillment-fixtures";
import { facilities, parcels as returns } from "./fulfillment-returns";

export { logs } from "./agent-reads";

const listShipments = "fulfillment.list-shipments";
const getTracking = "fulfillment.get-tracking";
const getPreferences = "fulfillment.get-channel-shipping-preferences";
const getQueue = "fulfillment.get-return-intake-queue";
const resolve = "fulfillment.resolve-return-intake";
const shipmentAt = (accountId: string, shipmentId: string) =>
  `chase-sets://fulfillment/${accountId}/shipments/${shipmentId}`;

const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const missing = "Shipment not found.";
const its = { accountId: owner };
const shipment = (n: number) => id("shp", n);
const full = shipment(parcels.full);

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = statusOf(bench, name, "fulfillment.view", "fulfillment:read");
    for (const accountId of [owner, stranger])
      for (const [what, ask] of [
        ["what was bought", call(listShipments, { accountId }, headers)],
        ["what was sold", call(listShipments, { accountId, side: "sale" }, headers)],
        ["a parcel", call(getTracking, { accountId, shipmentId: full }, headers)],
        ["the address of a parcel", read(shipmentAt(accountId, full), headers)],
        ["how they ship", call(getPreferences, { accountId }, headers)],
      ] as const) {
        const title = `${what} of ${accountId} for ${name}`;
        const answers = await same(compare, title, status, ask);
        const words = what.startsWith("the address") ? another.replace("tool", "resource") : another;
        if (may === null) expected(bench, title, answers, nobody);
        else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : words);
      }
    for (const [tool, given] of [
      [getQueue, { facilityId: facilities.tidy }],
      [resolve, { facilityId: facilities.busy, identifier: id("rsh", returns.full) }],
    ] as const) {
      const title = `${tool} for ${name}`;
      const answers = await same(compare, title, may === null ? 401 : 200, call(tool, given, headers));
      // Identity says here from the start that this one operates the platform.
      const words = name === "platform admin" ? null : unavailable;
      expected(bench, title, answers, may === null ? nobody : words);
    }
  }
  // An agent that was granted what is sent and nothing else.
  const headers = { authorization: `Bearer ${agentToken}` };
  for (const ask of [
    call(listShipments, its, headers),
    call(getTracking, { ...its, shipmentId: full }, headers),
    read(shipmentAt(owner, full), headers),
    call(getPreferences, its, headers),
  ])
    await said(bench, `what an agent of parcels asks: ${JSON.stringify(ask.body)}`, ask, null);
  await said(bench, "what is no agent's", call(getQueue, { facilityId: facilities.tidy }, headers), unavailable);
  await sameKept(bench, "what was kept of every caller", 200);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const one = { ...its, shipmentId: full };
  await misfitting(bench, { [listShipments]: its, [getTracking]: one, [getPreferences]: its }, headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    for (const [tool, fit] of [
      [listShipments, its],
      [getTracking, one],
      [getPreferences, its],
    ] as const) {
      const what = `${tool} of ${JSON.stringify(accountId)}`;
      await said(bench, what, call(tool, { ...fit, accountId }, headers), another);
    }
  for (const [shipmentId, words] of [
    ["", "shipmentId must start with shp_."],
    ["nothing", "shipmentId must start with shp_."],
    [full.toUpperCase(), "shipmentId must start with shp_."],
    [` ${full} `, null],
    ["shp_", missing],
    ["shp_a b/c", missing],
    ["shp_a\u0000b", internal],
  ] as const) {
    const what = `the shipment ${JSON.stringify(shipmentId)}`;
    await said(bench, what, call(getTracking, { ...its, shipmentId }, headers), words);
  }
  await sameKept(bench, "what was kept of what does not fit", 25);
}

export async function listed(bench: Bench) {
  for (const [caller, side, right] of [
    ["owner", undefined, [50, bought, 50]],
    ["owner", "purchase", [50, bought, 50]],
    ["owner", "sale", [50, sold, 50]],
    ["manager", "sale", [50, sold, 50]],
    ["stranger", "purchase", [0, 0, 0]],
    ["stranger", "sale", null],
    ["recovery", "purchase", null],
    ["recovery", "sale", [0, 0, 0]],
  ] as const) {
    const { headers } = bench.fixture.callers[caller];
    const accountId = caller === "stranger" || caller === "recovery" ? accounts[caller] : owner;
    const what = `the ${side ?? "usual side"} of ${caller}`;
    const ask = call(listShipments, { accountId, ...(side === undefined ? {} : { side }) }, headers);
    const answers = await said(bench, what, ask, null);
    const page = content(answers);
    is(bench, what, [page?.accountId, page?.side], [accountId, side ?? "purchase"]);
    if (right !== null) is(bench, what, counts(page), right);
    // What is the seller's own reaches no buyer.
    if (side !== "sale") is(bench, what, answers.native.text.includes(sellerWords), false);
  }
  await sameKept(bench, "what was kept of lists", 8);
}

export async function single(bench: Bench) {
  const asked = async (caller: "owner" | "stranger", shipmentId: string, side: "purchase" | "sale" | null) => {
    const { headers } = bench.fixture.callers[caller];
    const accountId = accounts[caller];
    const words = side === null ? missing : null;
    const uri = shipmentAt(accountId, encodeURIComponent(shipmentId));
    const tracked = `the parcel ${shipmentId} for ${caller}`;
    const answers = await said(bench, tracked, call(getTracking, { accountId, shipmentId }, headers), words);
    const addressed = `the address of ${shipmentId} for ${caller}`;
    const whole = await said(bench, addressed, read(uri, headers), words);
    if (side === null) return;
    const parcel = content(answers);
    is(bench, tracked, [parcel?.accountId, parcel?.shipmentId], [accountId, shipmentId]);
    is(bench, tracked, parcel?.resourceUri, uri);
    is(bench, addressed, content(whole)?.shipment_id, shipmentId);
    if (side === "purchase")
      for (const { native } of [answers, whole]) is(bench, addressed, native.text.includes(sellerWords), false);
  };
  for (const n of Object.values(parcels)) {
    await asked("owner", shipment(n), "purchase");
    if (n !== parcels.own && n !== parcels.unknown) await asked("stranger", shipment(n), "sale");
  }
  for (const one of [shipment(101), ...alike]) await asked("owner", one, "sale");
  await asked("stranger", shipment(parcels.own), null);
  await asked("stranger", shipment(101), null);
  await asked("owner", shipment(9_999), null);

  const { headers } = bench.fixture.callers.owner;
  for (const [name, words] of [
    ["nothing", missing],
    ["%20", missing],
    [`%20${full}`, missing],
    ["SHP-201", missing],
    ["%F0%9F%90%89", missing],
    ["%00", internal],
  ] as const)
    await said(bench, `the address of the shipment ${name}`, read(shipmentAt(owner, name), headers), words);
  for (const uri of [shipmentAt(owner, ""), shipmentAt("", full)])
    await same(bench.compare, `the address ${uri}`, 200, read(uri, headers));
  const more = read(`${shipmentAt(owner, full)}/more`, headers);
  await same(bench.compare, "an address below a shipment", 200, more, { relayed: true });
  await sameKept(bench, "what was kept of shipments", 60);
}

/** What was saved of how an account ships, held to the postage policy in force. */
export async function preferences(bench: Bench) {
  const { fixture } = bench;
  const asked = (caller: "owner" | "stranger" | "recovery") =>
    call(getPreferences, { accountId: accounts[caller] }, fixture.callers[caller].headers);
  for (const caller of ["owner", "stranger", "recovery"] as const) {
    const what = `how ${caller} ships`;
    const kept = content(await said(bench, what, asked(caller), null));
    is(bench, what, [kept?.accountId, typeof kept?.preferences], [accounts[caller], "object"]);
  }
  const unread = "We couldn't load your shipping settings right now. Try again in a moment.";
  await without(bench, "ordering", "ordering_postage_policy_pages", () =>
    said(bench, "how the owner ships by a policy nobody can read", asked("owner"), unread),
  );
  await without(bench, "fulfillment", "event_store_events", () =>
    said(bench, "what the owner saved and nobody can read", asked("owner"), internal),
  );
  await sameKept(bench, "what was kept of how they ship", 5);
}

/** How long the oldest parcel has waited is worked out on each side, and is left out. */
const ageless = (answer: Answer) =>
  told({ ...answer, text: answer.text.replace(/(oldest_delivered_not_intaken_age_seconds\\*":)[0-9.]+/gu, "$1 0") });

/** Whoever operates the platform reads what arrives at a facility, and which return a parcel is. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const [tool, given] of [
        [getQueue, { facilityId: facilities.tidy }],
        [resolve, { facilityId: facilities.busy, identifier: id("rsh", returns.full) }],
      ] as const) {
        const may = (operates || when === before) && name !== "agent without operations";
        const words = may ? null : unavailable;
        await said(bench, `${tool} for the ${name} ${when}`, call(tool, given, headers), words);
      }
    if (when === during) {
      await arriving(bench, callers["platform admin"]!);
      await found(bench, callers["platform admin"]!);
    }
    await sameKept(bench, `what was kept of operators ${when}`);
  });
}

async function arriving(bench: Bench, headers: Ask["headers"]) {
  const { busy, tidy, unnamed, none } = facilities;
  const queue = (facilityId: string) => call(getQueue, { facilityId }, headers);
  const what = "a busy facility";
  const page = content(await same(bench.compare, what, 200, queue(busy), { told: ageless }));
  const { items, unidentified } = (page ?? {}) as Partial<Record<"items" | "unidentified", readonly Row[]>>;
  is(bench, what, [page?.facilityId, items?.length, unidentified?.length], [busy, 13, 5]);
  for (const facility of [unnamed, none, ` ${tidy}\t`, "'", "🐉"])
    await said(bench, `what arrives at ${JSON.stringify(facility)}`, queue(facility), null);
  for (const [facility, words] of [
    ["", "facilityId is required."],
    [" \u3000", "facilityId is required."],
    ["a\u0000b", internal],
  ] as const)
    await said(bench, `what arrives at ${JSON.stringify(facility)}`, queue(facility), words);
  for (const given of [undefined, null, {}, { facilityId: 5 }, { facilityId: tidy, limit: 1 }])
    await same(bench.compare, `what arrives at ${JSON.stringify(given)}`, 200, call(getQueue, given, headers));
  await without(bench, "fulfillment", "fulfillment_return_shipment_operator_pages", async () => {
    await said(bench, "arrivals nobody can read", queue(tidy), internal);
    const one = { facilityId: busy, identifier: id("rsh", returns.full) };
    await said(bench, "a return nobody can read", call(resolve, one, headers), internal);
  });
}

/** That there is no such return, or more than one, is an answer and no failure. */
async function found(bench: Bench, headers: Ask["headers"]) {
  const { busy, tidy, odd } = facilities;
  for (const [name, facilityId, identifier, outcome] of [
    ["one with everything", busy, id("rsh", returns.full), "resolved"],
    ["spaces around it", ` ${busy} `, ` ${id("rsh", returns.full)}\t`, "resolved"],
    ["one taken in", busy, id("rsh", returns.corrected), "resolved"],
    ["one without a history", busy, id("rsh", returns.bare), "resolved"],
    ["one that was cancelled", busy, "parity-cancelled", "resolved"],
    ["one of another facility", tidy, id("rsh", returns.full), "not-found"],
    ["no such return", busy, id("rsh", 9_999), "not-found"],
    ["an odd name", busy, "🐉'\\", "not-found"],
    ["a number two have", busy, "parity-twice", "ambiguous"],
    ["an id that is the number of another", busy, id("rsh", returns.first), "ambiguous"],
  ] as const) {
    const answers = await said(bench, name, call(resolve, { facilityId, identifier }, headers), null);
    is(bench, name, content(answers)?.outcome, outcome);
  }
  for (const [name, facilityId, identifier, words] of [
    ["a blank facility", " ", "parity-twice", "facilityId is required."],
    ["nothing at all", "", "", "facilityId is required."],
    ["a blank identifier", busy, " \u3000", "identifier is required."],
    ["a zero byte", busy, "\u0000", internal],
    ["a history nobody can read", odd, id("rsh", returns.metadata), internal],
    ["a history without a beginning", odd, id("rsh", returns.empty), internal],
  ] as const)
    await said(bench, name, call(resolve, { facilityId, identifier }, headers), words);
  for (const given of [undefined, {}, { facilityId: busy }, { facilityId: busy, identifier: 5 }])
    await same(bench.compare, `a return given ${JSON.stringify(given)}`, 200, call(resolve, given, headers));
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const asks: Readonly<Record<string, Ask>> = {
    list: call(listShipments, its, headers),
    parcel: call(getTracking, { ...its, shipmentId: full }, headers),
    address: read(shipmentAt(owner, full), headers),
    preferences: call(getPreferences, its, headers),
    queue: call(getQueue, { facilityId: facilities.tidy }, headers),
    return: call(resolve, { facilityId: facilities.busy, identifier: "parity-twice" }, headers),
  };
  const relay = { relayed: true };
  await same(bench.compare, "a label", 200, call("fulfillment.void-label", {}, headers), relay);
  const account = "GET /api/marketplace/account";
  const operations = "GET /api/marketplace/operations/return-intake";
  const except = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: route });
  await underSettings(bench, asks, [
    ["without Fulfillment", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    ["with what was bought left", except(`${account}/shipments`), ["list"]],
    ["with what was sold left", except(`${account}/sales/shipments`), ["list"]],
    ["with one bought left", except(`${account}/shipments/{id}`), ["parcel", "address"]],
    ["with one sold left", except(`${account}/sales/shipments/{id}`), ["parcel", "address"]],
    ["with preferences left", except(`${account}/sales/channel-shipping-preferences`), ["preferences"]],
    ["with arrivals left", except(operations), ["queue"]],
    ["with one return left", except(`${operations}/resolve`), ["return"]],
    ["with every change left", except("fulfillment:writes"), []],
  ]);
  await sameKept(bench, "what was kept under every setting", 50);
}

/** Where they cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await without(bench, "fulfillment", "fulfillment_shipment_pages", async () => {
    for (const [name, ask] of Object.entries({
      "what was bought": call(listShipments, its, headers),
      "what was sold": call(listShipments, { ...its, side: "sale" }, headers),
      "a parcel": call(getTracking, { ...its, shipmentId: full }, headers),
      "the address of a parcel": read(shipmentAt(owner, full), headers),
    }))
      await said(bench, `${name}, which nobody can read`, ask, internal);
  });
  await sameKept(bench, "what was kept of failures", 4);
}
