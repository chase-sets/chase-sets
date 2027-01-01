import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { named, print, toMillisecond, type Row } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { Door } from "./compare";
import { rests } from "./connector-claims";
import { brings, says, takes } from "./connector-ingests";
import {
  address,
  alike,
  asked,
  asks,
  begun,
  detail,
  just,
  line,
  lists,
  member,
  members,
  number,
  observations,
  observed,
  packages,
  page,
  reader,
  reads,
  sales,
  scans,
  seller,
  sent,
  stands,
  type Reader,
} from "./connector-orders";
import * as held from "./connector-pairing";
import type { Both } from "./connector-pairing";
import { sides } from "./databases";
import { ago, day, hour } from "./times";

const absorption = "channel_order_absorption";
/** Orders are sales of a connection from then on, and may be for some days before. */
async function absorbs(bench: Bench, of: Reader) {
  for (const side of sides)
    await insert(bench.databases.on(side, context), absorption, {
      connection_id: named(of.connection),
      account_id: accounts.owner,
      absorb_from: ago(5 * day),
      interval_from: ago(10 * day),
      snapshot_id: "snapshot",
      snapshot_captured_at: ago(6 * day),
      updated_at: ago(5 * day),
    });
}
const since = (days: number) => toMillisecond(days * day);

/** An order that was read is a sale once the seller wants that, and told again once what it sold is another. */
export async function sold(bench: Bench) {
  const of = await reader(bench);
  const brought = async (name: string, order: string, right: number, more: Row = {}) => {
    await reads(bench, of, name, detail(of, order, more), asked(of, order, { total: 99 }));
    await sales(bench, name, of, order, right);
  };
  await brought("an order nobody wants as a sale", "S0", 0);
  await absorbs(bench, of);
  await brought("a sale", "S1", 1);
  await brought("the sale again", "S1", 1);
  await brought("the sale once it was sent", "S1", 1, { status: "shipped", fees: 40 });
  await brought("the sale in two lines", "S1", 1, { lines: [line({ quantity: 1 }), line({ quantity: 1 })] });
  await brought("the sale of more", "S1", 2, { lines: [line({ quantity: 3 })] });
  await brought("the sale that was called off", "S1", 3, { status: "cancelled", lines: [line({ quantity: 3 })] });
  await brought("the first sale after all", "S1", 4);
  await brought("an order of the days before", "S2", 1, { soldAt: since(7) });
  await brought("an order before them", "S3", 0, { soldAt: since(20) });
  await brought("an order of their first moment", "S4", 1, { soldAt: toMillisecond(10 * day) });
  await brought("an order that was called off", "S5", 0, { status: "cancelled" });
  await brought("an order of two things", "S6", 1, {
    lines: [line({ skuId: "71" }), line(), line({ unitPriceAmount: "2.00" }), line({ skuId: "71", quantity: 5 })],
  });
  await brought("an order of what nobody names", "S7", 1, { lines: [line({ productId: null, skuId: null })] });
  const before = detail(of, "S8").order;
  await observed(bench, of, "S8", {
    version: 1,
    kind: "order",
    pullId: "pull-1",
    orderNumber: before.orderNumber,
    soldAt: String(before.soldAt).replace("Z", "+00:00"),
    cancelled: false,
    lines: [line({ quantity: 1 }), line({ quantity: 1 })],
  });
  await brought("a sale that was brought before", "S8", 0);
  await brought("that sale of more", "S8", 1, { lines: [line({ quantity: 4 })] });
  await everywhere(
    bench,
    `UPDATE ${absorption} SET absorb_from = NULL, interval_from = NULL, snapshot_id = NULL, snapshot_captured_at = NULL
       WHERE connection_id = $1`,
    [named(of.connection)],
  );
  await brought("an order once no more are wanted", "S9", 0);
  await brought("a sale once no more are wanted", "S2", 2, { soldAt: since(7), lines: [line({ quantity: 9 })] });
  await alike(bench, "after every sale");
}

/** A sale that waits to ship is handed to packing whole, and how it stands after that. */
export async function packed(bench: Bench) {
  const of = await reader(bench);
  await absorbs(bench, of);
  const shipping = { type: "Standard (7-10 days)", shipTo: address };
  const brought = async (name: string, order: string, right: string, more: Row = {}, ships: Row = { shipping }) => {
    await reads(bench, of, name, detail(of, order, more, ships), asked(of, order, { total: 99, asks_shipping: true }));
    await packages(bench, name, of, order, right);
  };
  const orders = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"];
  for (const order of orders) await member(bench, of, order);
  // One more waits, so the pass does not end.
  await member(bench, of, "Z");
  const whole = "full Ready to Ship";
  await brought("an order", "P1", whole);
  await brought("the order again", "P1", `${whole}, status-only Ready to Ship`);
  const sentOff = `${whole}, status-only Ready to Ship, status-only Shipped - In Transit`;
  await brought("the order once it was sent", "P1", sentOff, { status: "shipped" }, {});
  await brought("an order that was sent before", "P2", "", { status: "shipped" }, {});
  await brought("that order once it is there", "P2", "status-only Shipped - Delivered", { status: "delivered" }, {});
  await brought("an order nobody says how it ships", "P3", "", {}, {});
  await brought("an order nobody can say how it ships", "P3", "status-only Ready to Ship", {}, { shipping: null });
  await brought("an order without an address", "P4", whole, {}, { shipping: { ...shipping, shipTo: null } });
  const abroad = { ...address, country: "CA", state: "ON", phone: "1" };
  await brought("an order abroad", "P5", whole, { shipping: null }, { shipping: { ...shipping, shipTo: abroad } });
  await brought("an order at two prices", "P6", "", { lines: [line(), line({ unitPriceAmount: "2.00" })] });
  await brought("an order of more than an amount holds", "P7", "", {
    lines: [line({ unitPriceAmount: "9999999999.99" })],
  });
  await brought("an order of what nobody names", "P8", "", { lines: [line(), line({ productId: null, skuId: null })] });
  await brought("an order that is no sale", "P9", "", { soldAt: since(20) });
  await lists(bench, "that were packed", of, [...orders.map((order) => `${order} read shipped`), "Z waits"].join(", "));
  await alike(bench, "after everything that is packed");
}

/** What is no read, which nobody asked for, and who may not bring one. */
export async function refusals(bench: Bench) {
  const of = await reader(bench);
  await absorbs(bench, of);
  const lease = await asks(bench, of, begun);
  const no = (name: string, body: unknown) =>
    says(bench, name, 400, "invalid-input", brings(of.access, of.connection, body), "front");
  const list = page(of, ["A", "B"]);
  const one = detail(of, "A");
  const order = (more: Row) => detail(of, "A", more);
  const ships = (more: Row, status = "ready") =>
    detail(of, "A", { status }, { shipping: { type: "Standard", shipTo: address, ...more } });
  const bodies: Readonly<Record<string, unknown>> = {
    "no lease": sent(undefined as never, list),
    "a lease in capitals": sent(lease.toUpperCase(), list),
    "a lease that is none": sent(`${lease.slice(0, 14)}5${lease.slice(15)}`, list),
    "no read": sent(lease, undefined),
    "a read in a list": sent(lease, [list]),
    "something else": sent(lease, list, { more: 1 }),
    "a read nobody knows": sent(lease, just("seen")),
    "a failure with something else": sent(lease, { kind: "missing", total: 1 }),
    "a page with something else": sent(lease, { ...list, more: 1 }),
    "a page of nobody": sent(lease, { ...list, seller: undefined }),
    "a page of somebody in capitals": sent(lease, { ...list, seller: seller.toUpperCase() }),
    "a page of more than there are": sent(lease, { ...list, total: 1 }),
    "a page of too many": sent(lease, { ...list, total: 1_000_001 }),
    "a page of half an order": sent(lease, { ...list, total: 2.5 }),
    "a page too long": sent(
      lease,
      page(
        of,
        Array.from({ length: 26 }, (_, n) => `${n}`),
      ),
    ),
    "a page with looks of another": sent(lease, { ...list, signatures: [print("a")] }),
    "a page with looks that are none": sent(lease, { ...list, signatures: [null, "a"] }),
    "a page with no looks": sent(lease, { ...list, signatures: null }),
    "a page of an order in two words": sent(lease, { ...list, references: ["A 1", "B"] }),
    "a page of an order without a number": sent(lease, { ...list, references: [1, "B"] }),
    "an order too long": sent(lease, order({ orderNumber: "A".repeat(129) })),
    "an order of no day": sent(lease, order({ soldAt: "2026-02-30T10:00:00Z" })),
    "an order of a day alone": sent(lease, order({ soldAt: "2026-02-20" })),
    "an order that stands otherwise": sent(lease, order({ status: "Ready to Ship" })),
    "an order of half a card": sent(lease, order({ lines: [line({ quantity: 0.5 })] })),
    "an order of no card": sent(lease, order({ lines: [line({ quantity: 0 })] })),
    "an order at a price in words": sent(lease, order({ lines: [line({ unitPriceAmount: "1.5" })] })),
    "an order of a line with more": sent(lease, order({ lines: [line({ more: 1 })] })),
    "an order that cost less than nothing": sent(lease, order({ gross: -1 })),
    "an order that cost half a cent": sent(lease, order({ fees: 0.5 })),
    "an order that cost too much": sent(lease, order({ refund: 1_000_000_000_000 })),
    "an order without what it cost": sent(lease, order({ shipping: undefined })),
    "an order with something else": sent(lease, order({ more: 1 })),
    "a read of an order with more": sent(lease, { ...one, more: 1 }),
    "how an order ships that was sent": sent(lease, ships({}, "shipped")),
    "how an order ships with more": sent(lease, ships({ more: 1 })),
    "how an order ships in no words": sent(lease, ships({ type: " " })),
    "how an order ships in words with room": sent(lease, ships({ type: "a  b" })),
    "an address that is none": sent(lease, ships({ shipTo: {} })),
    "an address in no country": sent(lease, ships({ shipTo: { ...address, country: "us" } })),
    "an address with more": sent(lease, ships({ shipTo: { ...address, more: "1" } })),
  };
  for (const [name, body] of Object.entries(bodies)) await no(name, body);
  await stands(bench, "after what was no read", of, "importing asked lists at 0 0 of none");

  const conflicts = async (name: string, result: unknown, more: Row, lost?: string, door: Door = "front") => {
    const asked_ = await asks(bench, of, more);
    if (lost) await everywhere(bench, lost, [named(of.connection)]);
    const ask = brings(of.access, of.connection, sent(asked_, result));
    await says(bench, name, 403, "authorization-refused", ask, door);
  };
  const scan = (set: string) => `UPDATE ${scans} SET ${set} WHERE connection_id = $1`;
  for (const door of doors) {
    await conflicts(`a read nobody asked for, ${door}`, list, begun, scan("lease = gen_random_uuid()"), door);
    await conflicts(`a read that comes too late, ${door}`, list, begun, scan(`due_at = ${held.past}`), door);
    await conflicts(`a read another was asked for, ${door}`, list, begun, scan("pairing_id = 'another'"), door);
  }
  const turn = "UPDATE channel_connector_dispatch_windows SET nonce = gen_random_uuid() WHERE connection_id = $1";
  await conflicts("a read in the turn of another", list, begun, turn);
  await conflicts("a page for an order", list, asked(of, "A"));
  await conflicts("a page once all are listed", list, { ...begun, listing: false });
  await conflicts("another order", detail(of, "B"), asked(of, "A"));
  await conflicts("an order for a page", one, begun);
  await conflicts("an order of nothing", order({ lines: [] }), begun);
  await conflicts("an order for new orders", one, { ...begun, new_orders_requested: true });
  await conflicts("an order that is gone for a page", just("missing"), begun);
  await lists(bench, "after what nobody asked for", of, "");

  const waits = await asks(bench, of, begun);
  const body = sent(waits, list);
  const not = (name: string, by: Both, door: Door = "front") =>
    says(bench, name, 403, "authorization-refused", brings(by, of.connection, body), door);
  for (const door of doors) {
    await not(`no access, ${door}`, { typescript: "cc_at_none", native: "cc_at_none" }, door);
    await held.belongs(bench, 1, "revoked");
    await not(`an extension of who left, ${door}`, of.access, door);
    await held.belongs(bench, 1, "active");
    await everywhere(
      bench,
      `INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id, closed_at) VALUES ($1, ${held.past})
         ON CONFLICT (account_id) DO UPDATE SET closed_at = EXCLUDED.closed_at`,
      [accounts.owner],
    );
    await not(`an account that closed, ${door}`, of.access, door);
    await everywhere(
      bench,
      "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at = NULL WHERE account_id = $1",
      [accounts.owner],
    );
  }
  await takes(bench, "the read after all", brings(of.access, of.connection, body), "front");
  await rests(bench, "after a read", of.connection, 0);
  for (const [name, rest] of [
    ["unavailable", 60_000],
    ["sign-in", 10_000],
  ] as const) {
    await reads(bench, of, name, just(name), begun);
    await rests(bench, name, of.connection, rest);
  }
  const over = await asks(bench, of, begun);
  await held.goesOn(bench, of.connection, "paused");
  const late = brings(of.access, of.connection, sent(over, list));
  for (const door of doors) await says(bench, `in a pause, ${door}`, 403, "authorization-refused", late, door);
  await alike(bench, "after everyone who was refused");
}

/** What is not kept whole is not kept at all, and may be brought again. */
export async function unanswered(bench: Bench) {
  for (const door of doors) {
    const of = await reader(bench, door);
    await absorbs(bench, of);
    await member(bench, of, "U");
    await member(bench, of, "V");
    const lease = await asks(bench, of, asked(of, "U", { total: 2, asks_shipping: true }));
    const shipping = { type: "Standard", shipTo: address };
    const ask = brings(of.access, of.connection, sent(lease, detail(of, "U", {}, { shipping })));
    const fails = (name: string) => says(bench, name, 503, "unavailable", ask, door);
    for (const table of [
      scans,
      members,
      observations,
      absorption,
      "channel_order_history",
      "channel_tcgplayer_seller_bindings",
      "channel_tcgplayer_seller_binding_accounts",
      "channel_connector_dispatch_windows",
      "channel_connector_inbound_events",
    ])
      await held.away(bench, context, table, () => fails(`without ${table}`));
    for (const [table, on] of [
      ["channel_order_history_revisions", "INSERT"],
      [observations, "INSERT"],
      ["channel_connector_inbound_payloads", "INSERT"],
      [members, "UPDATE"],
      [scans, "UPDATE"],
    ] as const) {
      const broken = { table, on: `BEFORE ${on} ON ${table}`, when: "true" };
      const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, broken)));
      await fails(`a read nobody can write to ${table}`);
      for (const drop of undo) await drop();
    }
    await stands(bench, `after no answer, ${door}`, of, "importing asked at 0 0 of 2");
    await sales(bench, `what had no answer, ${door}`, of, "U", 0);
    await packages(bench, `what had no answer, ${door}`, of, "U", "");
    await takes(bench, "the read after all", ask, door);
    await stands(bench, `after the answer, ${door}`, of, "importing at 0 1 of 2 due 0");
    await sales(bench, `what was brought, ${door}`, of, "U", 1);
    await packages(bench, `what was brought, ${door}`, of, "U", "full Ready to Ship");
  }
  await alike(bench, "after everything that had no answer");
}

/** The same read from several places at once is taken once. */
export async function races(bench: Bench) {
  const of = await reader(bench);
  await absorbs(bench, of);
  await member(bench, of, "R");
  const lease = await asks(bench, of, asked(of, "R", { total: 1 }));
  const ask = brings(of.access, of.connection, sent(lease, detail(of, "R")));
  const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
  for (const side of sides) {
    const said = all.map((answers) => answers[side].status).sort();
    bench.compare.note(`the same read at once, ${side}`, `${said}` === "202,403,403,403,403,403" ? null : `${said}`);
  }
  await held.ordered(bench, of.connection);
  await stands(bench, "the same read at once", of, "sampled at 0 1 of none due 60");
  await sales(bench, "the same read at once", of, "R", 1);
}
