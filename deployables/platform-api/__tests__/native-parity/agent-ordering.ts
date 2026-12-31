import { sameKept } from "./agent-call-logs";
import { call, expected, read, same } from "./agent-calls";
import { during, minted, throughMemberships } from "./agent-operators";
import {
  content,
  counts,
  internal,
  is,
  misfitting,
  nobody,
  pagesOf,
  said,
  statusOf,
  unavailable,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { bought, guest, guestOrder, policies, policy, purchases, reviews, sold } from "./ordering-fixtures";

const listOrders = "ordering.list-orders";
const getOrder = "ordering.get-order";
const listPolicies = "ordering.list-postage-policies";
const getPolicy = "ordering.get-postage-policy";
const previewPolicy = "ordering.preview-postage-policy";
const orderAt = (accountId: string, orderId: string) => `chase-sets://ordering/${accountId}/orders/${orderId}`;

const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const missing = "Order not found.";
const its = { accountId: owner };
const order = (n: number) => id("ord", n);

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = statusOf(
      bench,
      name,
      "orders.view",
      "dev.ucp.shopping.order:read",
      "dev.ucp.shopping.checkout:manage",
    );
    for (const accountId of [owner, stranger]) {
      const orderId = order(purchases.refunded);
      for (const [what, ask] of [
        ["purchases", call(listOrders, { accountId }, headers)],
        ["sales", call(listOrders, { accountId, side: "sale", limit: 2 }, headers)],
        ["an order", call(getOrder, { accountId, orderId }, headers)],
        ["the address of an order", read(orderAt(accountId, orderId), headers)],
      ] as const) {
        const title = `${what} of ${accountId} for ${name}`;
        const answers = await same(compare, title, status, ask);
        const words = what.startsWith("the address") ? another.replace("tool", "resource") : another;
        if (may === null) expected(bench, title, answers, nobody);
        else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : words);
      }
    }
    for (const [tool, given] of [
      [listPolicies, {}],
      [getPolicy, { id: ownId(policies.now) }],
      [previewPolicy, { policy: {} }],
    ] as const) {
      const title = `${tool} for ${name}`;
      const answers = await same(compare, title, may === null ? 401 : 200, call(tool, given, headers));
      expected(bench, title, answers, may === null ? nobody : unavailable);
    }
  }
  await sameKept(bench, "what was kept of every caller", 200);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const one = { ...its, orderId: order(purchases.refunded) };
  await misfitting(bench, { [listOrders]: its, [getOrder]: one }, headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    for (const [tool, fit] of [
      [listOrders, its],
      [getOrder, one],
    ] as const) {
      const what = `${tool} of ${JSON.stringify(accountId)}`;
      await said(bench, what, call(tool, { ...fit, accountId }, headers), another);
    }
  for (const [orderId, words] of [
    ["", "orderId must start with ord_."],
    ["nothing", "orderId must start with ord_."],
    [order(purchases.refunded).toUpperCase(), "orderId must start with ord_."],
    [` ${order(purchases.refunded)} `, null],
    ["ord_", missing],
    ["ord_a b/c", missing],
    ["ord_a\u0000b", internal],
  ] as const) {
    const what = `the order ${JSON.stringify(orderId)}`;
    await said(bench, what, call(getOrder, { ...its, orderId }, headers), words);
  }
  await sameKept(bench, "what was kept of what does not fit", 19);
}

export async function listed(bench: Bench) {
  const page = async (caller: CallerName, given: Row, right: string | readonly number[] | null) => {
    const { headers } = bench.fixture.callers[caller];
    const accountId = caller === "stranger" || caller === "recovery" ? accounts[caller] : owner;
    const what = `the orders of ${caller} given ${JSON.stringify(given)}`;
    const ask = call(listOrders, { accountId, ...given }, headers);
    const told = content(await said(bench, what, ask, typeof right === "string" ? right : null));
    if (right === null || typeof right === "string") return;
    is(bench, what, counts(told), right);
    is(bench, what, [told?.accountId, told?.side], [accountId, given.side ?? "purchase"]);
  };
  for (const [side, total] of [
    [undefined, bought],
    ["purchase", bought],
    ["sale", sold],
  ] as const) {
    const given = side === undefined ? {} : { side };
    await page("owner", given, [50, total, 50]);
    await page("viewer", given, [50, total, 50]);
    await page("stranger", { ...given, limit: 250 }, null);
    await page("recovery", given, side === "sale" ? [0, 0, 0] : [50, 56, 50]);
    for (const [asked, right] of pagesOf(total, 250)) await page("owner", { ...given, ...asked }, right);
  }
  await sameKept(bench, "what was kept of lists", 39);
}

export async function single(bench: Bench) {
  const by: Readonly<Record<string, string>> = { owner, stranger, "checkout guest": guest };
  const asked = async (caller: CallerName, n: number, side: string | null, words = side === null ? missing : null) => {
    const { headers } = bench.fixture.callers[caller];
    const [accountId, orderId] = [by[caller]!, order(n)];
    for (const [what, ask] of [
      ["order", call(getOrder, { accountId, orderId }, headers)],
      ["address of order", read(orderAt(accountId, orderId), headers)],
    ] as const) {
      const title = `the ${what} ${n} for ${caller}`;
      const told = content(await said(bench, title, ask, words));
      if (words !== null) continue;
      is(bench, title, [told?.accountId, told?.side], [accountId, side]);
      const whole = (told?.order ?? {}) as Row;
      is(bench, title, [whole.order_id, "reviewOutcome" in whole], [orderId, false]);
      // Only who sold it is told what it earns.
      is(bench, title, "seller_payout_amount" in whole, side === "sale");
    }
  };
  for (const n of Object.values(purchases)) {
    await asked("owner", n, "purchase");
    // Whoever is on both sides of an order is told of what they bought.
    if (n !== purchases.unnamed && n !== purchases.unknown && n !== purchases.own) await asked("stranger", n, "sale");
  }
  for (const n of [101, 102, 110, reviews.open]) await asked("owner", n, "sale");
  await asked("stranger", purchases.own, null);
  await asked("owner", guestOrder, null);
  await asked("owner", 9_999, null);
  // Nobody has granted a guest what it takes to call a tool for orders.
  const { headers } = bench.fixture.callers["checkout guest"];
  const guests = call(getOrder, { accountId: by["checkout guest"], orderId: order(guestOrder) }, headers);
  await same(bench.compare, "a guest's own order", 200, guests);

  const { headers: mine } = bench.fixture.callers.owner;
  for (const [orderId, words] of [
    ["nothing", missing],
    ["%20", missing],
    [`%20${order(purchases.refunded)}`, missing],
    ["CS-201", missing],
    ["%F0%9F%90%89", missing],
    ["%00", internal],
  ] as const)
    await said(bench, `the address of the order ${orderId}`, read(orderAt(owner, orderId), mine), words);
  for (const uri of [orderAt(owner, ""), orderAt("", order(1))])
    await same(bench.compare, `the address ${uri}`, 200, read(uri, mine));
  const more = read(`${orderAt(owner, order(1))}/more`, mine);
  await same(bench.compare, "an address below an order", 200, more, { relayed: true });
  await sameKept(bench, "what was kept of orders", 80);
}

/** The ids a tool takes. Those the policies were stored with are not of them. */
const ownId = (n: number) => policy(n).replace("pol_", "opp_");
const terms = {
  policyVersion: "postage-parity",
  maxLetterUnits: 8,
  maxLetterWeightOunces: 3.5,
  maxLetterThicknessInches: 0.25,
  maxLetterDeclaredValueAmount: 50,
  letterEnvelopeWeightOunces: 0.4,
  parcelPackagingWeightOunces: 2,
  parcelRequiredShippingOptions: ["expedited", "priority"],
  letterRequiredPhysicalFlags: [],
  parcelRequiredPhysicalFlags: ["rigid", "metal"],
  signatureRequiredShippingOptions: [],
  signatureRequiredDeclaredValueAmount: 250,
  signatureRequiredPhysicalFlags: [],
  insuranceRequiredDeclaredValueAmount: null,
};

/** What is stored of postage, on both sides. */
async function stored({ databases }: Bench) {
  const counted = sides.map(async (side) => {
    const { rows } = await databases.on(side, "ordering").query<{ told: string }>(
      `SELECT concat_ws(' ', (SELECT count(*) FROM event_store_events), (SELECT count(*) FROM event_store_streams),
          (SELECT count(*) FROM ordering_postage_policy_pages),
          (SELECT count(*) FROM ordering_postage_policy_history)) AS told`,
    );
    return rows[0]!.told;
  });
  return (await Promise.all(counted)).join(", ");
}

/** Whoever operates the platform reads how parcels are sent, and tries what a policy would come to. */
export async function operating(bench: Bench) {
  for (const side of sides)
    for (const table of ["ordering_postage_policy_pages", "ordering_postage_policy_history"])
      await bench.databases
        .on(side, "ordering")
        .query(`UPDATE ${table} SET policy_id = replace(policy_id, 'pol_', 'opp_')`);
  const before = await stored(bench);
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const [tool, given] of [
        [listPolicies, {}],
        [getPolicy, { id: ownId(policies.now) }],
        [previewPolicy, { policy: terms }],
      ] as const) {
        const what = `${tool} for the ${name} ${when}`;
        const words = operates && name !== "agent without operations" ? null : unavailable;
        await said(bench, what, call(tool, given, headers), words);
      }
    if (when === during) {
      await kept(bench, callers["platform admin"]!);
      await tried(bench, callers["platform admin"]!);
    }
    await sameKept(bench, `what was kept of operators ${when}`);
  });
  is(bench, "what is stored after what was tried", await stored(bench), before);
}

async function kept(bench: Bench, headers: Ask["headers"]) {
  const all = Object.keys(policies).length;
  for (const [given, right] of [[{}, [all, all, all]] as const, ...pagesOf(all, 250)]) {
    const what = `postage policies given ${JSON.stringify(given)}`;
    const words = typeof right === "string" ? right : null;
    const told = content(await said(bench, what, call(listPolicies, given, headers), words));
    if (words === null) is(bench, what, counts(told), right);
  }
  for (const given of [undefined, null, [], { more: 1 }, { limit: "3" }, { limit: null }])
    await same(bench.compare, `postage policies by ${JSON.stringify(given)}`, 200, call(listPolicies, given, headers));
  for (const n of Object.values(policies)) {
    const what = `the postage policy ${n}`;
    const told = content(await said(bench, what, call(getPolicy, { id: ownId(n) }, headers), null));
    is(bench, what, (told?.policy as Row | undefined)?.policy_id, ownId(n));
  }
  for (const [given, words] of [
    [{ id: ` ${ownId(policies.now)} ` }, null],
    [{ id: ownId(99) }, "Postage policy not found."],
    [{ id: policy(policies.now) }, "id must start with opp_."],
    [{ id: "" }, "id must start with opp_."],
    [{ id: "opp_a\u0000b" }, internal],
  ] as const)
    await said(bench, `a postage policy given ${JSON.stringify(given)}`, call(getPolicy, given, headers), words);
  await same(bench.compare, "a postage policy without an id", 200, call(getPolicy, {}, headers));

  const [pages, away] = ["ordering_postage_policy_pages", "ordering_postage_policy_pages_away"];
  await rename(bench, pages, away);
  await said(bench, "postage policies nobody can read", call(listPolicies, {}, headers), internal);
  await said(bench, "a policy nobody can read", call(getPolicy, { id: ownId(policies.now) }, headers), internal);
  await rename(bench, away, pages);
}

async function tried(bench: Bench, headers: Ask["headers"]) {
  const strings = (name: string) => `${name} must contain strings.`;
  const flags = ["rigid", "bendable", "metal", "jumbo", "irregular", "foil"];
  for (const [name, given, words = null] of [
    ["nothing else", { policy: terms }],
    ["a policy that says nothing", { policy: {} }],
    ["a parcel", { policy: terms, shippingOption: "priority", quantity: 3 }],
    ["what is dear", { policy: terms, itemSubtotalAmount: " 900.5 " }],
    ["a blank amount", { policy: terms, itemSubtotalAmount: " " }],
    ["an amount that is none", { policy: terms, itemSubtotalAmount: "much" }],
    ["no value that needs a signature", { policy: { ...terms, signatureRequiredDeclaredValueAmount: null } }],
    ["what is insured", { policy: { ...terms, insuranceRequiredDeclaredValueAmount: 20 }, itemSubtotalAmount: "20" }],
    [
      "names beside spaces",
      { policy: { ...terms, parcelRequiredPhysicalFlags: [" metal "] }, physicalFlags: ["metal"] },
    ],
    ["a version beside spaces", { policy: { ...terms, policyVersion: " x " } }],
    ["a blank version", { policy: { ...terms, policyVersion: " " } }],
    ["every flag", { policy: terms, physicalFlags: flags }],
    [
      "each flag twice, beside spaces",
      { policy: terms, physicalFlags: [...flags, ...flags.map((flag) => ` ${flag}`)] },
    ],
    ["no flags", { policy: terms, physicalFlags: [] }],
    ["a flag nobody knows", { policy: terms, physicalFlags: ["odd"] }],
    ["a blank flag", { policy: terms, physicalFlags: ["rigid", " "] }, strings("physicalFlags")],
    [
      "a blank name in a policy",
      {
        policy: { ...terms, parcelRequiredPhysicalFlags: [""], letterRequiredPhysicalFlags: [" "] },
        physicalFlags: [""],
      },
      strings("letterRequiredPhysicalFlags"),
    ],
    [
      "a blank option in a policy",
      { policy: { ...terms, signatureRequiredShippingOptions: ["standard", ""] } },
      strings("signatureRequiredShippingOptions"),
    ],
    [
      "measures",
      { policy: terms, unitLengthInches: 12, unitWidthInches: 9.5, unitHeightInches: 1, unitWeightOunces: 16 },
    ],
    ...[0, 1, 8, 9, 100, 2.5, -1, 1e300].map((quantity) => [`${quantity} of it`, { policy: terms, quantity }] as const),
  ] as readonly (readonly [string, Row, (string | null)?])[])
    await said(bench, `a policy tried with ${name}`, call(previewPolicy, given, headers), words);
  for (const given of [
    undefined,
    {},
    { policy: null },
    { policy: [] },
    { policy: { ...terms, more: 1 } },
    { policy: { ...terms, maxLetterUnits: "8" } },
    { policy: { ...terms, parcelRequiredPhysicalFlags: "metal" } },
    { policy: { ...terms, parcelRequiredPhysicalFlags: [1] } },
    { policy: terms, shippingOption: "never" },
    { policy: terms, quantity: null },
    { policy: terms, itemSubtotalAmount: 5 },
  ])
    await same(bench.compare, `a policy tried by ${JSON.stringify(given)}`, 200, call(previewPolicy, given, headers));
}

async function rename({ databases }: Bench, from: string, to: string) {
  for (const side of sides) await databases.on(side, "ordering").query(`ALTER TABLE ${from} RENAME TO ${to}`);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  const asks: Readonly<Record<string, Ask>> = {
    list: call(listOrders, its, headers),
    order: call(getOrder, { ...its, orderId: order(purchases.refunded) }, headers),
    address: read(orderAt(owner, order(purchases.refunded)), headers),
    preview: call(previewPolicy, { policy: terms }, headers),
  };
  await same(compare, "a change of a policy", 200, call("ordering.create-postage-policy", {}, headers), relay);
  for (const [name, setting, left] of [
    ["without Ordering", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    ["with purchases left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/purchases" }, ["list"]],
    ["with sales left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/sales" }, ["list"]],
    [
      "with one sale left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/sales/{id}" },
      ["order", "address"],
    ],
    // The preview is sent a body, so its route counts as a change here.
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "ordering:writes" }, ["preview"]],
  ] as const) {
    await restart(setting);
    for (const [what, ask] of Object.entries(asks))
      await same(compare, `the ${what} ${name}`, 200, ask, (left as readonly string[]).includes(what) ? relay : {});
  }
  await restart();
  await sameKept(bench, "what was kept under every setting", 21);
}

/** Where they cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const [pages, away] = ["ordering_order_pages", "ordering_order_pages_away"];
  await rename(bench, pages, away);
  for (const [name, ask] of Object.entries({
    purchases: call(listOrders, its, headers),
    sales: call(listOrders, { ...its, side: "sale" }, headers),
    "an order": call(getOrder, { ...its, orderId: order(purchases.refunded) }, headers),
    "the address of an order": read(orderAt(owner, order(purchases.refunded)), headers),
  }))
    await said(bench, `${name} nobody can read`, ask, internal);
  await rename(bench, away, pages);
  await sameKept(bench, "what was kept of failures", 4);
}

/** No log says who somebody is, how they are reached or what only one side of an order may see. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
