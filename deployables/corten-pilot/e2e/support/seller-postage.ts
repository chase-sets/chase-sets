import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { syntheticSeller, withLocalMarketplace } from "./local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

const root = "/api/marketplace/account/sales/channel-postage/";
const id = (digit: string) => "cfr_" + digit.repeat(64);
const address = (name: string, line1: string, line2?: string) => ({
  name,
  line1,
  ...(line2 ? { line2 } : {}),
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
});
const shipFrom = {
  name: "Northside Cards",
  line1: "2 Shop St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
// Two orders to the same address on the same connection share a letter; the third is a parcel.
const orders = [
  {
    recordId: id("a"),
    externalOrderReference: "1234",
    together: true,
    letter: true,
    shipTo: address("Jordan Lee", "418 W Erie St", "Apt 3B"),
    lines: [{ itemTitle: "Charizard ex - Obsidian Flames", quantity: 1 }],
  },
  {
    recordId: id("b"),
    externalOrderReference: "1240",
    together: true,
    letter: true,
    shipTo: address("Jordan Lee", "418 W Erie St", "Apt 3B"),
    lines: [{ itemTitle: "Pikachu - Base Set", quantity: 2 }],
  },
  {
    recordId: id("c"),
    externalOrderReference: "1251",
    together: false,
    letter: false,
    shipTo: address("Sam Ortiz", "77 N Wacker Dr"),
    lines: [{ itemTitle: "Umbreon VMAX - Evolving Skies", quantity: 1 }],
  },
];
type Order = (typeof orders)[number];
type Package = {
  recordId: string;
  externalOrderReference: string;
  orders: { recordId: string; externalOrderReference: string }[];
  combined: boolean;
  mailpiece: "letter" | "parcel";
  service: string;
  amountCents: number;
  currency: "USD";
  notes: string[];
};
type State = "waiting" | "bought" | "checking" | "not-bought";
type Confirmed = {
  attempt: string;
  digest: string;
  recordIds: string[];
  separate: string[];
  packages: Package[];
  states: Map<string, State>;
  /** Why this batch is one more label for an order that had one. */
  another?: string;
  /** The batch whose label this one replaces. */
  replaces?: string;
  /** Another label's purchase that never started, with a price too old to buy at. */
  expired?: boolean;
};

// Only the platform API is a stand-in. It answers as Fulfillment's channel postage does: a review
// freezes which orders share a package and their price under a digest; a confirmation records that
// once and buys at most one package per request, so the page continues by itself; a package is
// charged at most once, however often its batch is confirmed again; and a purchase whose answer was
// lost stays "checking" until Check label finds the label the provider already bought. `charges`
// lists every label paid for, so a second charge for any package fails the test.
//
// One more label for an order that has one is reviewed and confirmed on its own. Its digest names
// why it is bought and the labels the order had, so of every confirmation made from the same labels
// one buys: the same one sent again reads its batch, and any other is answered with a new review.
// With `stopFirstAnother` the first of them is confirmed and its purchase never starts, as when the
// request stops there: it can be bought while its price holds, and dropped at any time.
function postageApi({ loseFirstAnswer = false, stopFirstAnother = false } = {}) {
  const charges: string[] = [];
  const batches = new Map<string, Confirmed>();
  let lose = loseFirstAnswer;
  let stop = stopFirstAnother;
  const byId = new Map(orders.map((order) => [order.recordId, order]));
  const pkg = (members: Order[]): Package => {
    const [lead] = members as [Order, ...Order[]];
    const letter = members.every((order) => order.letter);
    return {
      recordId: lead.recordId,
      externalOrderReference: lead.externalOrderReference,
      orders: members.map(({ recordId, externalOrderReference }) => ({ recordId, externalOrderReference })),
      combined: members.length > 1,
      mailpiece: letter ? "letter" : "parcel",
      service: letter ? "First" : "GroundAdvantage",
      amountCents: letter ? 73 : 499,
      currency: "USD",
      notes: letter
        ? []
        : ["Order " + lead.externalOrderReference + " is worth too much for a letter, so it ships tracked."],
    };
  };
  const stateOf = (recordId: string) => {
    for (const batch of batches.values())
      for (const p of batch.packages)
        if (p.orders.some((order) => order.recordId === recordId)) {
          const state = batch.states.get(p.recordId)!;
          if (state !== "waiting" && state !== "not-bought") return state;
        }
    return null;
  };
  function review(recordIds: string[], separate: string[]) {
    const apart = new Set(separate);
    const chosen = recordIds.map((recordId) => byId.get(recordId)!).filter((order) => !stateOf(order.recordId));
    const excluded = recordIds
      .filter((recordId) => stateOf(recordId))
      .map((recordId) => ({
        code: "labeled",
        externalOrderReference: byId.get(recordId)!.externalOrderReference,
        reason: "This order already has a label.",
        nextAction: "Print it from its batch.",
      }));
    const together = chosen.filter((order) => order.together);
    // Shipping one order of a package on its own ships each of its orders on its own.
    if (together.some((order) => apart.has(order.recordId))) for (const order of together) apart.add(order.recordId);
    const packages: Package[] = [];
    for (const order of chosen) {
      if (order.together && together.length > 1 && !apart.has(order.recordId)) {
        if (order === together[0]) packages.push(pkg(together));
      } else packages.push(pkg([order]));
    }
    const digest = createHash("sha256")
      .update(JSON.stringify(packages.map((p) => [p.orders.map((order) => order.recordId), p.service, p.amountCents])))
      .digest("hex");
    const combined = packages.filter((p) => p.combined);
    const services = new Map<string, { service: string; count: number; totalCents: number }>();
    for (const p of packages) {
      const line = services.get(p.service) ?? { service: p.service, count: 0, totalCents: 0 };
      line.count++;
      line.totalCents += p.amountCents;
      services.set(p.service, line);
    }
    const totalCents = packages.reduce((sum, p) => sum + p.amountCents, 0);
    return {
      attempt: randomUUID(),
      digest,
      recordIds,
      packages,
      excluded,
      packageCount: packages.length,
      totalCents,
      currency: "USD",
      byService: [...services.values()],
      funding: { kind: "test" },
      canBuy: packages.length > 0,
      combinedPackageCount: combined.length,
      combinedOrderCount: combined.reduce((sum, p) => sum + p.orders.length, 0),
      separate: recordIds.filter((recordId) => apart.has(recordId)),
    };
  }
  // The batches whose bought label holds only this order, oldest first.
  const labelsOf = (recordId: string) =>
    [...batches.values()]
      .filter((batch) =>
        batch.packages.some(
          (p) => p.recordId === recordId && p.orders.length === 1 && batch.states.get(p.recordId) === "bought",
        ),
      )
      .map((batch) => batch.attempt);
  function reviewAnother(recordId: string, reason: string) {
    const order = byId.get(recordId)!;
    const reference = order.externalOrderReference;
    const labels = labelsOf(recordId);
    const digest = createHash("sha256")
      .update(JSON.stringify([recordId, reason, labels]))
      .digest("hex");
    const none = { ...review([], []), digest, recordIds: [recordId] };
    const blocked = (why: string, nextAction: string) => ({
      ...none,
      blocker: { code: "another-unavailable", reason: why, nextAction },
      another: { reason, labelCount: labels.length, notes: [] },
    });
    if (stateOf(recordId) === "checking")
      return blocked(
        "A label for order " + reference + " was started and isn't finished.",
        "Open that purchase and finish it, or try again in a few minutes.",
      );
    if (!labels.length)
      return blocked(
        "Order " + reference + " has no label yet.",
        "Buy its first label from your orders ready to ship.",
      );
    if (reason === "replacement" && labels.length > 1)
      return blocked(
        "Order " + reference + " has more than one label, so a new one can't replace just one of them.",
        "Void the label you don't need, or buy this one as a label for another box.",
      );
    const label = { ...pkg([order]), notes: [] };
    const replaces = reason === "replacement";
    return {
      ...none,
      packages: [label],
      packageCount: 1,
      totalCents: label.amountCents,
      byService: [{ service: label.service, count: 1, totalCents: label.amountCents }],
      canBuy: true,
      another: {
        reason,
        labelCount: labels.length,
        notes: [
          "This is a new purchase. The label order " +
            reference +
            (replaces ? " already has stays bought until you void it." : " already has stays bought."),
          "It goes to the order's address. To change that address, void the order's label first, then buy a new one.",
          ...(replaces
            ? []
            : [
                "We don't know which cards go in this box, so its label has no insurance and its packing slip lists no cards.",
                "The price is for the weight of the whole order. Enter this box's weight to see its own price.",
              ]),
          replaces
            ? "TCGplayer gets only the new label's tracking number, when you mark it shipped."
            : "We add each box's tracking number to the order on TCGplayer when you mark that box shipped. If TCGplayer doesn't show a number, that box says so.",
          replaces
            ? "The buyer gets at most one shipping message."
            : "The buyer gets at most one shipping message, for the first box you mark shipped.",
        ],
      },
    };
  }
  function progress(batch: Confirmed) {
    const states = batch.packages.map((p) => batch.states.get(p.recordId)!);
    const bought = batch.packages.filter((p) => batch.states.get(p.recordId) === "bought");
    return {
      batch: "cpb_" + batch.attempt,
      attempt: batch.attempt,
      digest: batch.digest,
      recordIds: batch.recordIds,
      separate: batch.separate,
      packageCount: batch.packages.length,
      boughtCount: bought.length,
      paidCents: bought.reduce((sum, p) => sum + p.amountCents, 0),
      done: !states.includes("waiting"),
      notices: [],
      ...(batch.another
        ? {
            another: {
              reason: batch.another,
              ...(states.includes("waiting") ? { unstarted: batch.expired ? "expired" : "current" } : {}),
            },
          }
        : {}),
      packages: batch.packages.map((p) => {
        const state = batch.states.get(p.recordId)!;
        return {
          ...p,
          state,
          ...(state === "checking"
            ? {
                message: "We couldn't confirm this label yet. You will not be charged twice.",
                nextAction: "Check it again in a moment.",
              }
            : {}),
          ...(state === "not-bought"
            ? {
                reason: "dropped",
                message:
                  "This purchase was dropped, so order " +
                  p.externalOrderReference +
                  "'s label was not bought. You were not charged.",
                nextAction: "Review it again if you still need another label.",
              }
            : {}),
          ...(state === "bought" ? { labelUrl: "https://sandbox.test/" + p.externalOrderReference + ".pdf" } : {}),
        };
      }),
    };
  }
  function ready() {
    // An order whose label is bought or being bought is held back; one still waiting in an
    // unfinished batch can be chosen again, and that batch never buys it twice.
    const items = orders
      .filter((order) => !stateOf(order.recordId))
      .map(({ recordId, externalOrderReference }) => ({ recordId, externalOrderReference, quantity: 1 }));
    return {
      orderCount: items.length,
      quantity: items.length,
      readyCount: items.length,
      readyQuantity: items.length,
      blockedCount: 0,
      blocked: [],
      items,
      nextCursor: null,
      unfinished: [...batches.values()].filter(unfinished).map((batch) => ({
        attempt: batch.attempt,
        packageCount: batch.packages.length,
        boughtCount: batch.packages.filter((p) => batch.states.get(p.recordId) === "bought").length,
        checkingCount: batch.packages.filter((p) => batch.states.get(p.recordId) === "checking").length,
        orders: batch.packages.flatMap((p) => p.orders.map((order) => order.externalOrderReference)),
      })),
    };
  }
  function unfinished(batch: Confirmed) {
    return batch.packages.some((p) => ["waiting", "checking"].includes(batch.states.get(p.recordId)!));
  }
  function documents(batch: Confirmed) {
    const tests = batch.packages.filter((p) => batch.states.get(p.recordId) === "bought").length;
    // A label that a bought replacement stands for is not one to ship, and names that purchase. So
    // is one whose replacement was confirmed, until that is bought or dropped.
    const replacing = (recordId: string, state: State) =>
      [...batches.values()].find((other) => other.replaces === batch.attempt && other.states.get(recordId) === state)
        ?.attempt;
    // Nobody said which cards are in a second box, so its slip lists none.
    const unlisted = batch.another === "second-box";
    return {
      attempt: batch.attempt,
      packageCount: batch.packages.length,
      labelCount: 0,
      testLabelCount: tests,
      labelsReady: false,
      omittedCount: 0,
      packages: batch.packages.map((p, index) => {
        const bought = batch.states.get(p.recordId) === "bought";
        const replacement = bought ? replacing(p.recordId, "bought") : undefined;
        const confirmed = bought ? replacing(p.recordId, "waiting") : undefined;
        return {
          number: index + 1,
          recordId: p.recordId,
          ...(batch.another ? { another: batch.another } : {}),
          ...(replacement ? { replaced: true, replacedBy: replacement } : {}),
          ...(confirmed ? { replacing: true, replacementUnstarted: true, replacedBy: confirmed } : {}),
          ...(bought && !replacement && !confirmed && p.orders.length === 1
            ? { canBuyAnother: true, anotherReasons: ["replacement", "second-box"] }
            : {}),
          ...(unlisted ? { contentsNotListed: true } : {}),
          state: batch.states.get(p.recordId),
          shipTo: byId.get(p.recordId)!.shipTo,
          shipFrom,
          orders: p.orders.map((order) => ({
            externalOrderReference: order.externalOrderReference,
            ...(bought ? { returnRecordId: order.recordId } : {}),
            lines: unlisted ? [] : byId.get(order.recordId)!.lines,
          })),
          ...(bought ? { labelUrl: "https://sandbox.test/" + p.externalOrderReference + ".pdf", testLabel: true } : {}),
        };
      }),
    };
  }
  // One order has at most one return label. It is found by its confirmation, so the same one sent
  // again is the same purchase; the first answer is lost after the label was bought.
  const returned = new Map<string, { id: string; attempt: string }>();
  let loseReturn = true;
  function returnLabels(recordId: string) {
    const bought = returned.get(recordId);
    return {
      recordId,
      externalOrderReference: byId.get(recordId)!.externalOrderReference,
      providerKey: "tcgplayer",
      labels: bought
        ? [
            {
              id: bought.id,
              state: "bought",
              amountCents: 512,
              trackingNumber: "9400100000000000000333",
              labelUrl: "https://sandbox.test/return.pdf",
              testLabel: true,
              canVoid: true,
            },
          ]
        : [],
      to: shipFrom,
      canReview: !bought,
      ...(bought
        ? {
            blocked: {
              code: "exists",
              reason: "Order " + byId.get(recordId)!.externalOrderReference + " already has a return label.",
              nextAction: "Use that label. To buy another, void it first.",
            },
          }
        : {}),
    };
  }
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/auth/session") return json(syntheticSeller);
    if (!req.url?.startsWith(root) || req.method !== "POST") return json({}, 404);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}") as {
      recordIds?: string[];
      separate?: string[];
      attempt?: string;
      digest?: string;
      recordId?: string;
      another?: { reason: string };
    };
    const action = req.url.slice(root.length);
    if (action === "ready") return json(ready());
    if (action === "return-label") return json(returnLabels(body.recordId!));
    if (action === "return-label/review")
      return json({
        ...returnLabels(body.recordId!),
        digest: "5".repeat(64),
        from: { ...(body as { from: object }).from, country: "US" },
        amountCents: 512,
        currency: "USD",
        funding: { kind: "test" },
        canBuy: true,
        notes: [
          "Its tracking number is shown here and is not sent to TCGplayer.",
          "Send the label to the buyer yourself. We don't send it to them.",
        ],
      });
    if (action === "return-label/buy") {
      if (!returned.has(body.recordId!)) {
        charges.push("return " + body.recordId!);
        returned.set(body.recordId!, { id: "pop_" + randomUUID(), attempt: body.attempt! });
      }
      if (loseReturn) {
        loseReturn = false;
        return void res.destroy();
      }
      return json(returnLabels(body.recordId!));
    }
    const [only = ""] = body.recordIds ?? [];
    if (action === "preview")
      return json(
        body.another ? reviewAnother(only, body.another.reason) : review(body.recordIds ?? [], body.separate ?? []),
      );
    const known = body.attempt ? batches.get(body.attempt) : undefined;
    if (action === "buy") {
      let batch = known;
      if (!batch) {
        const fresh = body.another
          ? reviewAnother(only, body.another.reason)
          : review(body.recordIds ?? [], body.separate ?? []);
        if (fresh.digest !== body.digest || !fresh.canBuy)
          return json(
            {
              error: {
                code: "rates_changed",
                message: "Postage changed since you reviewed it.",
                nextAction: "Review the new total.",
              },
              preview: fresh,
            },
            409,
          );
        batch = {
          attempt: body.attempt!,
          digest: fresh.digest,
          recordIds: fresh.recordIds,
          separate: fresh.separate,
          packages: fresh.packages,
          states: new Map(fresh.packages.map((p) => [p.recordId, "waiting" as State])),
          ...(body.another ? { another: body.another.reason } : {}),
          ...(body.another?.reason === "replacement" ? { replaces: labelsOf(only)[0] } : {}),
        };
        batches.set(batch.attempt, batch);
        if (batch.another && stop) {
          stop = false;
          return json(progress(batch));
        }
      }
      // One package per request: a confirmation sent again continues the batch, never rebuys.
      const next = batch.packages.find((p) => batch.states.get(p.recordId) === "waiting");
      if (next) {
        charges.push(next.recordId);
        if (lose) {
          // The provider bought it, but the answer never reached the page.
          lose = false;
          batch.states.set(next.recordId, "checking");
          return void res.destroy();
        }
        batch.states.set(next.recordId, "bought");
      }
      return json(progress(batch));
    }
    if (!known) return json({ error: { code: "not_found" } }, 404);
    if (action === "batch") return json(progress(known));
    if (action === "check") {
      // The label the provider already bought is recorded; nothing is bought again.
      if (known.states.get(body.recordId!) === "checking") known.states.set(body.recordId!, "bought");
      return json(progress(known));
    }
    if (action === "drop") {
      for (const [recordId, state] of known.states) if (state === "waiting") known.states.set(recordId, "not-bought");
      return json(progress(known));
    }
    if (action === "documents") return json(documents(known));
    return json({}, 404);
  }
  const server = createServer((req, res) => {
    void respond(req, res).catch(() => res.destroy());
  });
  // Fifteen minutes pass for every purchase that has not started.
  const expire = () => {
    for (const batch of batches.values()) if (batch.another) batch.expired = true;
  };
  return { server, charges, expire };
}

async function withPostage(
  page: Page,
  run: (origin: string, charges: string[], expire: () => void) => Promise<void>,
  options?: Parameters<typeof postageApi>[0],
) {
  const { server, charges, expire } = postageApi(options);
  await withLocalMarketplace(page, server, (origin) => run(origin, charges, expire));
}

// Presses a control once its page has come to rest: loaded, with its fonts, and the control twice in the same place
// with nothing over it. Without a script Playwright can't try a click again on a control it found moving or covered:
// it pauses with a timer in the page, which never ends there, so the click would wait until the test's time is up.
// The waiting is done from here instead, and the control is still clicked once.
async function press(target: Locator) {
  await target.waitFor();
  await target.page().waitForLoadState("load");
  let before = "";
  await expect
    .poll(
      async () => {
        const now = await target.evaluate((el) => {
          const place = () => {
            const { x, y, width, height } = el.getClientRects()[0] ?? el.getBoundingClientRect();
            const top = document.elementFromPoint(x + width / 2, y + height / 2);
            return top !== null && el.contains(top) ? [x, y, width, height].join(" ") : "";
          };
          if (!place()) el.scrollIntoView({ block: "center", behavior: "instant" });
          return document.fonts.status === "loaded" ? place() : "";
        });
        const still = now !== "" && now === before;
        before = now;
        return still;
      },
      { message: "the control is moving or under another element", intervals: [50] },
    )
    .toBe(true);
  await target.click();
}

// The page's own status line; the layout's live region for announcements stays empty here.
const status = (page: Page) => page.getByRole("status").filter({ hasText: /\S/ });

const [a, , c] = orders.map((order) => order.recordId) as [string, string, string];

// Choose, review with the combined package and its split, buy in one confirm, watch the batch finish
// by itself, then print its labels and slips in package order; nothing is charged twice.
async function exerciseBatchPostage(page: Page) {
  await withPostage(page, async (origin, charges) => {
    await page.goto(origin + "/account/sales/shipments/postage");
    await expect(page.getByRole("heading", { name: "Buy labels", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ready orders: 3" })).toBeVisible();
    for (const reference of ["1234", "1240", "1251"])
      await expect(page.getByRole("checkbox", { name: "Order " + reference })).toBeChecked();
    await page.getByRole("button", { name: "Review labels" }).click();
    // The total and what it buys come first; each package folds below.
    await expect(status(page)).toHaveText("2 packages. $5.72 total.");
    await expect(page.getByText("Test labels. No money is charged.")).toBeVisible();
    await expect(page.getByText("1 package holds 2 orders going to the same address.")).toBeVisible();
    await expect(page.getByText("Order 1251 is worth too much for a letter, so it ships tracked.")).toBeVisible();
    await page.getByText("Show which orders ship together").click();
    await expect(page.getByText("Orders 1234, 1240 ship together.")).toBeVisible();
    await page.getByRole("button", { name: "Ship separately" }).click();
    await expect(status(page)).toHaveText("3 packages. $6.45 total.");
    await expect(page.getByRole("button", { name: "Buy 3 labels for $6.45" })).toBeVisible();
    // Back to the orders as chosen: they share a package again.
    await page.getByRole("link", { name: "Choose different orders" }).click();
    await page.getByRole("button", { name: "Review labels" }).click();
    await page.getByRole("button", { name: "Buy 2 labels for $5.72" }).click();
    // The batch continues by itself while the page stays open.
    await expect(status(page)).toHaveText("All 2 labels are bought.", { timeout: 15000 });
    expect(charges).toEqual([a, c]);
    await expect(page.getByText("Bought labels (2)")).toBeVisible();
    await expect(page.getByText("Order 1234 (with 1240): First-Class letter, $0.73")).toBeVisible();
    await page.getByRole("link", { name: "Print labels and packing slips" }).click();

    await expect(page.getByRole("heading", { name: "Labels and packing slips", level: 1 })).toBeVisible();
    await expect(page.getByText("2 labels are test labels, not valid for shipping.")).toBeVisible();
    await expect(status(page)).toHaveText("0 of 2 labels are ready. Packages without a label say so below.");
    const labels = page.getByRole("list").filter({ hasText: "Package 1 of 2" });
    await expect(labels.getByRole("listitem")).toHaveText([
      /Package 1 of 2: Orders 1234, 1240.*Test label, not valid for shipping.*Open label/,
      /Package 2 of 2: Order 1251.*Test label, not valid for shipping.*Open label/,
    ]);
    // Each package opens its own label, not another's.
    const open = labels.getByRole("link", { name: "Open label" });
    await expect(open).toHaveCount(2);
    for (const [index, reference] of ["1234", "1251"].entries())
      await expect(labels.getByRole("listitem").nth(index).getByRole("link", { name: "Open label" })).toHaveAttribute(
        "href",
        `https://sandbox.test/${reference}.pdf`,
      );
    const slips = page.getByRole("article");
    await expect(slips).toHaveCount(2);
    await expect(slips.first().getByRole("columnheader", { name: "Order 1234" })).toBeVisible();
    await expect(slips.first().getByRole("columnheader", { name: "Order 1240" })).toBeVisible();
    await expect(slips.first().getByText("Test label, not valid for shipping")).toBeVisible();
    await expect(slips.nth(1).getByText("77 N Wacker Dr")).toBeVisible();
    await expect(slips.filter({ hasText: /\$/ })).toHaveCount(0);
    // Print opens the browser's print dialog, and printed, only the slips are left.
    await page.evaluate(() => {
      const printed = { count: 0 };
      Object.assign(window, { printed });
      window.print = () => {
        printed.count += 1;
      };
    });
    await page.getByRole("button", { name: "Print packing slips" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { printed: { count: number } }).printed.count))
      .toBe(1);
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("heading", { name: "Labels and packing slips", level: 1 })).toBeHidden();
    await expect(slips).toHaveCount(2);
    await expect(slips.first()).toBeVisible();
    await page.emulateMedia({ media: "screen" });
    await page.getByRole("combobox", { name: "Slip size" }).selectOption({ label: "4x6 label" });
    await page.getByRole("button", { name: "Use this size" }).click();
    await expect(page).toHaveURL(/format=thermal-4x6/);
    await expect(page.locator("[data-format]")).toHaveAttribute("data-format", "thermal-4x6");
    await expect(slips).toHaveCount(2);
    // Printing never buys, and the orders no longer wait for labels.
    expect(charges).toEqual([a, c]);
    await page.getByRole("link", { name: "Back to this batch" }).click();
    await page.getByRole("link", { name: "Buy more labels" }).click();
    await expect(page.getByText("No orders are ready for labels.")).toBeVisible();
  });
}

// The answer to a confirmation is lost after the provider bought its first label. The page says so
// without guessing; the batch is found again from Buy labels, the rest is bought, and Check label
// records the label already bought instead of buying another.
async function exerciseLostAnswer(page: Page) {
  await withPostage(
    page,
    async (origin, charges) => {
      await page.goto(origin + "/account/sales/shipments/postage");
      await page.getByRole("button", { name: "Review labels" }).click();
      await page.getByRole("button", { name: "Buy 2 labels for $5.72" }).click();
      await expect(page.getByRole("alert")).toHaveText(
        "We couldn’t confirm what was bought. Continue to see each label. You will not be charged twice.",
      );
      expect(charges).toEqual([a]);
      await page.goto(origin + "/account/sales/shipments/postage");
      await expect(page.getByRole("heading", { name: "1 unfinished batch" })).toBeVisible();
      await expect(page.getByText("Orders 1234, 1240, 1251")).toBeVisible();
      await expect(page.getByText("1 label being checked")).toBeVisible();
      // The orders whose label is being checked are held back; the one still waiting is not.
      await expect(page.getByRole("heading", { name: "Ready orders: 1" })).toBeVisible();
      await expect(page.getByRole("checkbox", { name: "Order 1251" })).toBeChecked();
      await page.getByRole("link", { name: "Open batch" }).click();
      await expect(status(page)).toHaveText("1 of 2 bought", { timeout: 15000 });
      expect(charges).toEqual([a, c]);
      await expect(page.getByText("We couldn't confirm this label yet. You will not be charged twice.")).toBeVisible();
      await page.getByRole("button", { name: "Check label" }).click();
      await expect(status(page)).toHaveText("All 2 labels are bought.");
      expect(charges).toEqual([a, c]);
      await page.goto(origin + "/account/sales/shipments/postage");
      await expect(page.getByRole("heading", { name: "1 unfinished batch" })).toBeHidden();
    },
    { loseFirstAnswer: true },
  );
}

// Without a script every step is a plain form: review, buy and Continue by hand. On a phone the
// review's buy button stays in reach and nothing scrolls sideways.
async function exerciseWithoutScript(page: Page) {
  await withPostage(page, async (origin, charges) => {
    await page.goto(origin + "/account/sales/shipments/postage");
    await press(page.getByRole("button", { name: "Review labels" }));
    const buy = page.getByRole("button", { name: "Buy 2 labels for $5.72" });
    await expect(buy).toBeInViewport();
    // In reach means on top: the phone's bottom bar does not cover it.
    const onTop = await buy.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    expect(onTop, "the buy button is under another element").toBe(true);
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await press(buy);
    await expect(status(page)).toHaveText("1 of 2 bought");
    await press(page.getByRole("button", { name: "Continue" }));
    await expect(status(page)).toHaveText("All 2 labels are bought.");
    await page.getByRole("button", { name: "Continue" }).waitFor({ state: "detached" });
    expect(charges).toEqual([a, c]);
  });
}

const anotherRow = (page: Page) => page.getByRole("listitem").filter({ hasText: "Package 2 of 2: Order 1251" });

async function buyFirstLabels(page: Page, origin: string, script: boolean) {
  await page.goto(origin + "/account/sales/shipments/postage");
  await press(page.getByRole("button", { name: "Review labels" }));
  await press(page.getByRole("button", { name: "Buy 2 labels for $5.72" }));
  if (!script) await press(page.getByRole("button", { name: "Continue" }));
  await expect(status(page)).toHaveText("All 2 labels are bought.", { timeout: 15000 });
  await press(page.getByRole("link", { name: "Print labels and packing slips" }));
  await expect(page.getByRole("heading", { name: "Labels and packing slips", level: 1 })).toBeVisible();
}

// From a bought label, ask for one more for its order. It is folded, buys nothing, sends nothing
// without a reason, and leads to a review of its own with the price.
async function askForAnotherLabel(page: Page, why: string) {
  const row = anotherRow(page);
  await press(row.getByText("Buy another label"));
  await expect(row.getByText("This is a new purchase, not a retry.")).toBeVisible();
  // It goes where this label goes, and says what to do about a wrong address.
  await expect(
    row.getByText(
      "The new label goes to the order's address. To change that address, void this label first, then buy a new one.",
    ),
  ).toBeVisible();
  const see = row.getByRole("button", { name: "See the price" });
  await press(see);
  await expect(page.getByRole("heading", { name: "Labels and packing slips", level: 1 })).toBeVisible();
  await row.getByRole("radio", { name: why }).check();
  await press(see);
  await expect(page.getByText("Another label for order 1251: $4.99")).toBeVisible();
  await expect(page.getByRole("link", { name: "Choose different orders" })).toHaveCount(0);
}

// A replacement on a phone without a script: its review says it is a new purchase and what the
// channel is told, the button is in reach, and it is charged once. A second tab that reviewed the
// same label before it was bought buys nothing, and the confirmation sent again reads its label.
// The label it replaced then says so where it is listed, and leads to the replacement.
async function exerciseAnotherLabelWithoutScript(page: Page) {
  await withPostage(page, async (origin, charges) => {
    await buyFirstLabels(page, origin, false);
    expect(charges).toEqual([a, c]);
    const firstLabels = page.url();
    const second = await page.context().newPage();
    await second.goto(firstLabels);
    const replace = "To replace this label. It was lost or damaged.";
    await askForAnotherLabel(second, replace);
    await askForAnotherLabel(page, replace);
    await expect(page.getByText("It replaces a label that was lost or damaged.")).toBeVisible();
    await expect(
      page.getByText("This is a new purchase. The label order 1251 already has stays bought until you void it."),
    ).toBeVisible();
    await expect(
      page.getByText("TCGplayer gets only the new label's tracking number, when you mark it shipped."),
    ).toBeVisible();
    await expect(
      page.getByText(
        "It goes to the order's address. To change that address, void the order's label first, then buy a new one.",
      ),
    ).toBeVisible();
    await expect(page.getByText("The buyer gets at most one shipping message.")).toBeVisible();
    const buy = page.getByRole("button", { name: "Buy another label for $4.99" });
    await expect(buy).toBeInViewport();
    const onTop = await buy.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    expect(onTop, "the buy button is under another element").toBe(true);
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // Reviewing bought nothing.
    expect(charges).toEqual([a, c]);
    await press(buy);
    await expect(status(page)).toHaveText("Your 1 label is bought.");
    await expect(page.getByText("This is a replacement label for an order that already had one.")).toBeVisible();
    await expect(page.getByText("The label it replaces is still bought.")).toBeVisible();
    expect(charges).toEqual([a, c, c]);
    // The other tab's review was made before that label was bought.
    await press(second.getByRole("button", { name: "Buy another label for $4.99" }));
    await expect(
      second.getByText("Order 1251 has more than one label, so a new one can't replace just one of them."),
    ).toBeVisible();
    await expect(second.getByRole("button", { name: /^Buy another label for/ })).toHaveCount(0);
    await second.close();
    // The same confirmation sent again is the same label.
    await page.reload();
    await expect(status(page)).toHaveText("Your 1 label is bought.");
    expect(charges).toEqual([a, c, c]);
    // The label it replaced says so in its own batch, offers nothing more to buy, and leads here.
    const replacement = page.url();
    await page.goto(firstLabels);
    const replaced = anotherRow(page);
    await expect(replaced).toContainText("A newer label replaced this one, so it can’t be marked shipped.");
    await expect(replaced.getByText("Buy another label")).toHaveCount(0);
    await press(replaced.getByRole("link", { name: "Open the replacement" }));
    await expect(page).toHaveURL(replacement);
    await expect(status(page)).toHaveText("Your 1 label is bought.");
    expect(charges).toEqual([a, c, c]);
  });
}

// A label for a second box, with the page's script: a double click confirms once, a reload reads
// the same label, and the label's own batch says what it is and lists no cards on its slip.
async function exerciseAnotherLabel(page: Page) {
  await withPostage(page, async (origin, charges) => {
    await buyFirstLabels(page, origin, true);
    await askForAnotherLabel(page, "To send a second box.");
    await expect(page.getByText("It is for a second box of this order.")).toBeVisible();
    await expect(
      page.getByText(
        "We don't know which cards go in this box, so its label has no insurance and its packing slip lists no cards.",
      ),
    ).toBeVisible();
    await expect(
      page.getByText("The price is for the weight of the whole order. Enter this box's weight to see its own price."),
    ).toBeVisible();
    await expect(
      page.getByText(
        "We add each box's tracking number to the order on TCGplayer when you mark that box shipped. If TCGplayer doesn't show a number, that box says so.",
      ),
    ).toBeVisible();
    await expect(
      page.getByText("The buyer gets at most one shipping message, for the first box you mark shipped."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Buy another label for $4.99" }).dblclick();
    await expect(status(page)).toHaveText("Your 1 label is bought.", { timeout: 15000 });
    await expect(page.getByText("This is a label for a second box of an order that already had one.")).toBeVisible();
    expect(charges).toEqual([a, c, c]);
    await page.reload();
    await expect(status(page)).toHaveText("Your 1 label is bought.");
    expect(charges).toEqual([a, c, c]);
    await page.getByRole("link", { name: "Print labels and packing slips" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Package 1 of 1: Order 1251" })).toContainText(
      "Label for a second box",
    );
    await expect(
      page.getByText(
        "We don’t know which cards are in this box, so none are listed here. The order’s first packing slip lists them all.",
      ),
    ).toBeVisible();
    await expect(page.getByText("Umbreon VMAX - Evolving Skies")).toHaveCount(0);
    expect(charges).toEqual([a, c, c]);
  });
}

const confirmAnother = async (page: Page) => {
  await askForAnotherLabel(page, "To replace this label. It was lost or damaged.");
  await press(page.getByRole("button", { name: "Buy another label for $4.99" }));
  await expect(status(page)).toHaveText("Nothing was bought");
};

// A replacement confirmed on a phone without a script, whose purchase never started. The label it
// was for says so and leads to it, and dropping it buys nothing and gives that label back.
async function exerciseDroppedAnotherLabel(page: Page) {
  await withPostage(
    page,
    async (origin, charges) => {
      await buyFirstLabels(page, origin, false);
      const firstLabels = page.url();
      await confirmAnother(page);
      await expect(page.getByText("Buy it now at the same price, or drop it.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Buy another label for $4.99" })).toBeInViewport();
      expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const confirmed = page.url();
      await page.goto(firstLabels);
      const label = anotherRow(page);
      await expect(label).toContainText("You confirmed a replacement for this label, but it wasn’t bought.");
      await expect(label.getByText("Buy another label")).toHaveCount(0);
      await press(label.getByRole("link", { name: "Open the replacement" }));
      await expect(page).toHaveURL(confirmed);
      await press(page.getByRole("button", { name: "Don’t buy it" }));
      await expect(page).toHaveURL(confirmed);
      await expect(page.getByText("This purchase was dropped, so order 1251's label was not bought.")).toBeVisible();
      await expect(page.getByRole("button", { name: /^Buy another label for/ })).toHaveCount(0);
      await page.goto(firstLabels);
      await expect(anotherRow(page).getByText("Buy another label")).toBeVisible();
      expect(charges).toEqual([a, c]);
    },
    { stopFirstAnother: true },
  );
}

// The same with the page's script: the page left open buys nothing by itself, and once the price is
// old the seller sees it again before anything is bought.
async function exerciseExpiredAnotherLabel(page: Page) {
  await withPostage(
    page,
    async (origin, charges, expire) => {
      await buyFirstLabels(page, origin, true);
      await confirmAnother(page);
      // Longer than the pause after which an ordinary batch continues by itself.
      await page.waitForTimeout(2500);
      await expect(status(page)).toHaveText("Nothing was bought");
      expect(charges).toEqual([a, c]);
      expire();
      await page.reload();
      await expect(page.getByText("its price is more than 15 minutes old.")).toBeVisible();
      await expect(page.getByRole("button", { name: /^Buy another label for/ })).toHaveCount(0);
      await page.getByRole("button", { name: "See the price again" }).click();
      await expect(page.getByText("Another label for order 1251: $4.99")).toBeVisible();
      expect(charges).toEqual([a, c]);
      await page.getByRole("button", { name: "Buy another label for $4.99" }).click();
      await expect(status(page)).toHaveText("Your 1 label is bought.");
      expect(charges).toEqual([a, c, c]);
    },
    { stopFirstAnother: true },
  );
}

// A return label from a bought label, on a phone without a script: the buyer's address is typed, the
// price is shown before anything is bought, and a purchase whose answer was lost is not made twice.
async function exerciseReturnLabel(page: Page) {
  await withPostage(page, async (origin, charges) => {
    await buyFirstLabels(page, origin, false);
    await press(page.getByRole("link", { name: "Return label for order 1251" }));
    await expect(page.getByRole("heading", { name: "Return label", level: 1 })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill("Sam Ortiz");
    await page.getByLabel("Street address", { exact: true }).fill("77 N Wacker Dr");
    await page.getByLabel("City").fill("Chicago");
    await page.getByLabel("State").fill("IL");
    await page.getByLabel("ZIP code").fill("60601");
    await expect(page.getByText("2 Shop St")).toBeVisible();
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await press(page.getByRole("button", { name: "See the price" }));
    await expect(page.getByRole("heading", { name: "Return label for $5.12" })).toBeVisible();
    await expect(page.getByText("77 N Wacker Dr")).toBeVisible();
    await expect(page.getByText("is not sent to TCGplayer")).toBeVisible();
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(charges).toEqual([a, c]);
    await press(page.getByRole("button", { name: "Buy return label for $5.12" }));
    // The answer was lost, but the order already shows its label: there is nothing to buy again.
    await expect(page.getByText("Tracking 9400100000000000000333")).toBeVisible();
    await expect(page.getByText("This tracking number isn’t sent to TCGplayer.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Buy return label/ })).toHaveCount(0);
    await expect(page.getByText("Order 1251 already has a return label.")).toBeVisible();
    expect(charges).toEqual([a, c, "return " + c]);
    await page.getByRole("link", { name: "Open label" }).waitFor();
    // It is no package of the order: the order's own labels are as they were.
    await page.goto(origin + "/account/sales/shipments/postage");
    await expect(page.getByText("No orders are ready for labels.")).toBeVisible();
    expect(charges).toEqual([a, c, "return " + c]);
  });
}

export function registerSellerPostageTests() {
  test("seller buys one return label for a channel order on a phone without a script @marketplace-seller @browser-e2e-seed @mobile", async ({
    browser,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      await exerciseReturnLabel(await context.newPage());
    } finally {
      await context.close();
    }
  });
  test("seller reviews a batch's labels, buys them in one confirm and prints labels and slips @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await exerciseBatchPostage(page);
  });
  test("seller's lost label purchase is found again and checked without a second charge @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await exerciseLostAnswer(page);
  });
  test("seller buys labels on a phone without a script @marketplace-seller @browser-e2e-seed @mobile", async ({
    browser,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      await exerciseWithoutScript(await context.newPage());
    } finally {
      await context.close();
    }
  });
  test("seller buys a label for a second box of an order once, however often it is confirmed @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await exerciseAnotherLabel(page);
    await exerciseExpiredAnotherLabel(page);
  });
  test("seller replaces a bought label on a phone without a script and is charged once @marketplace-seller @browser-e2e-seed @mobile", async ({
    browser,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      await exerciseAnotherLabelWithoutScript(await context.newPage());
      await exerciseDroppedAnotherLabel(await context.newPage());
    } finally {
      await context.close();
    }
  });
}
