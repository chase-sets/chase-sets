import { accounts, id } from "./callers";
import { fact, link, operation } from "./channels-listings";
import { connections, listing, named, print, words, type Row } from "./channels-words";
import { ago, day, hour, minute } from "./times";

/** The eBay connection whose listings were looked at. The other one has none, which is told as well. */
const looked = connections.setup;

/** Listings somebody changed on eBay itself, by what is special about each. The plain ones are numbered from 1800. */
const changes = {
  fewer: 1860,
  unnamed: 1861,
  euros: 1862,
  // What asks for nobody: it was answered, seen once, changed here since, is being sent, or has no offer of its own.
  answered: 1870,
  once: 1871,
  later: 1872,
  sending: 1873,
  offerless: 1874,
} as const;
const plain = Array.from({ length: 50 }, (_, n) => 1800 + n);
/** What is open for the seller to answer. A page has fifty. */
export const changed = [changes.fewer, changes.unnamed, changes.euros, ...plain];

/** Listings that ended there, by what is told of them. */
const ends = {
  told: 1900,
  seenBefore: 1901,
  again: 1902,
  // Too long ago, seen by the seller, for sale nowhere, and listed on eBay again.
  old: 1910,
  seen: 1911,
  paused: 1912,
  relisted: 1913,
} as const;
/** One of them was never looked at. */
export const ended = [ends.told, ends.seenBefore, ends.again];

const onEbay = (n: number) => String(110_000_000_000 + n);
const wanted = (n: number) => print(`wanted ${n}`);
const side = (amountMinor: number, quantity: number, currency = "USD") => ({
  price: { amountMinor, currency },
  quantity,
});

const sale = (n: number, change: Row = {}) => ({
  connection_id: named(looked),
  external_listing_id: onEbay(n),
  variation: "",
  account_id: accounts.owner,
  listing_id: listing(n),
  inventory_item_id: id("inv", n),
  counted_from: ago(40 * day),
  sales_from: ago(40 * day),
  ...change,
});
const look = (n: number, change: Row = {}) => ({
  connection_id: named(looked),
  external_listing_id: onEbay(n),
  variation: "",
  compared_at: ago(hour),
  finding: print(`finding ${n}`),
  found_at: ago(n * minute),
  confirmed: true,
  wanted_hash: wanted(n),
  observed: side(1_205 + n, 3),
  wanted: side(1_000, 3),
  ...change,
});
const nothing = { finding: null, found_at: null, confirmed: false, wanted_hash: null, observed: null, wanted: null };
const linked = (n: number, change: Row = {}) =>
  link(n, {
    connection_id: named(looked),
    external_listing_id: onEbay(n),
    external_offer_id: `offer-${n}`,
    last_desired_state_hash: wanted(n),
    ...change,
  });

export const rows: Readonly<Record<string, readonly Row[]>> = {
  channels_ebay_sale_links: [
    ...[...plain, ...Object.values(changes)].map((n) => sale(n)),
    sale(ends.told, { variation: 'Größe: \\ "M"\t🐉', ended_at: ago(day) }),
    sale(ends.seenBefore, { ended_at: ago(day) }),
    // It ended twice, and only the last time counts.
    sale(ends.again, { external_listing_id: "120", ended_at: ago(9 * day) }),
    sale(ends.again, { ended_at: ago(2 * day) }),
    sale(ends.old, { ended_at: ago(31 * day) }),
    sale(ends.seen, { ended_at: ago(day) }),
    sale(ends.paused, { ended_at: ago(day) }),
    sale(ends.relisted, { external_listing_id: "130", ended_at: ago(day) }),
    sale(ends.relisted),
    // Of the other account, whose connection the owner cannot see.
    sale(1930, { connection_id: named(connections.ofStranger), account_id: accounts.stranger }),
  ],
  channels_ebay_listing_looks: [
    ...plain.map((n) => look(n)),
    look(changes.fewer, { observed: side(1_000, 1) }),
    look(changes.unnamed, { observed: side(0, 9_000), wanted: side(99_999_999_999, 0) }),
    look(changes.euros, { observed: side(5, 1, "EUR"), wanted: side(-5, 1) }),
    look(changes.answered, { answer: "keep" }),
    look(changes.once, { confirmed: false }),
    look(changes.later, { wanted_hash: print("before") }),
    look(changes.sending),
    look(changes.offerless),
    look(ends.seenBefore, { ...nothing, end_seen_at: ago(3 * day) }),
    look(ends.seen, { ...nothing, end_seen_at: ago(hour) }),
    // Listed again, and not looked at since.
    look(ends.relisted, { ...nothing, compared_at: null }),
  ],
  channels_channel_listing_links: [
    ...[...plain, ...Object.values(changes), ends.relisted].map((n) =>
      linked(n, n === changes.offerless ? { external_offer_id: null } : {}),
    ),
  ],
  channels_listing_publication_facts: [
    ...plain.map((n) => fact(n)),
    fact(changes.fewer, { item_title: words, item_subtitle: "" }),
    fact(changes.euros, { product_summary: null }),
    ...Object.values(ends).map((n) => fact(n, n === ends.paused ? { listing_status: "paused" } : {})),
  ],
  channel_outbound_operations: [operation(changes.sending, { connection_id: named(looked) })],
};
