import type { Bench } from "./bench";
import { bank, refusal } from "./settlement-preview";
import { before, does, has, is, on, post, refresh, stream } from "./settlement-setup";
import { stripeOf } from "./settlement-stripe";
import type { Row } from "./settlement-webhook";
import { page, type Reply } from "./stripe";

const known = String(before.payout_destination_fingerprint);

/** What an account of the second interface can be paid out to is told apart from it, page by page. */
export async function destinations(bench: Bench) {
  const { compare } = bench;
  await bench.keepAccountsWith("v2");
  const looks = async (name: string, status: number, banks: readonly Reply[], then = known, letters = 0) => {
    await has(bench, {}, before);
    const reply = { ...is("v2"), banks };
    await does(bench, name, status, post(bench, refresh), [reply], status === 200 ? 2 : 1, letters);
    const asked = stripeOf(bench).askedOfBanks().native.length;
    compare.note(name, asked === banks.length ? null : `asked for ${asked} pages, not ${banks.length}`);
    const { rows } = await on(bench, "native").query<{ is: string }>(
      `SELECT payload->>'payoutDestinationFingerprint' AS is FROM event_store_events
        WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1`,
      [stream],
    );
    compare.note(name, rows[0]!.is === then ? null : `goes to ${rows[0]!.is}`);
  };
  /** A bank account that is no default, with some of it changed. */
  const other = (id: string, change: Row = {}): Row => ({ ...bank, id, default_for_currency: false, ...change });
  const dollars = { ...bank, default_for_currency: true };
  const card = { object: "card", id: "card_1", country: null, currency: "usd", last4: "4242", status: null };

  await looks("the only one", 200, [page([bank])]);
  await looks("it is verified", 200, [page([{ ...bank, status: "verified" }])], known.replace(":new", ":verified"));
  await looks(
    "no word of its status",
    200,
    [page([{ ...bank, status: undefined }])],
    known.replace(":new", ":unknown"),
  );
  await looks("the default is last", 200, [page([other("ba_0"), other("ba_2"), dollars])]);
  await looks("the default is on another page", 200, [
    page([other("ba_0")], true),
    page([other("ba_2"), dollars], true),
  ]);
  await looks("more after the default", 200, [page([dollars, other("ba_0")], true)]);
  const euros = other("ba_0", { currency: "eur", default_for_currency: true });
  await looks("the default for another currency beside it", 200, [page([euros, { ...dollars, currency: "usd" }])]);
  const inEuros = "ba_0:bank_account:US:eur:6789:new";
  await looks("only a default for another currency", 200, [page([other("ba_1"), euros])], inEuros, 2);
  const inCapitals = page([other("ba_0"), { ...dollars, currency: "USD" }], true);
  await looks("dollars in capitals", 200, [inCapitals], known.replace("usd", "USD"), 2);
  const unsaid = { default_for_currency: null };
  await looks("no default", 200, [page([other("ba_2", unsaid), other("ba_1", unsaid)])]);
  await looks("no default on two pages", 200, [page([other("ba_2")], true), page([other("ba_1")])]);
  await looks("a card of no country", 200, [page([card])], "card_1:card:unknown:usd:4242:unknown", 2);
  await looks("something else beside it", 200, [page([{ id: "x_1", object: "x", ...unsaid }, other("ba_1")])]);
  await looks("none", 200, [page([])]);
  await looks("none after the last page", 200, [page([other("ba_1")], true), page([])]);

  const no = (name: string, ...banks: readonly Reply[]) => looks(name, 400, banks);
  await no("the list is refused", refusal(500));
  await no("another page is refused", page([other("ba_0")], true), refusal(500));
  await no("no answer", { ends: "unsaid" });
  await no("half a list", { ...page([dollars]), ends: "early" });
  for (const [name, body] of [
    ["null", null],
    ["nothing", {}],
    ["a word", '"list"'],
    ["no accounts", { has_more: false }],
    ["accounts that are none", { data: {}, has_more: false }],
    ["no word of more", { data: [dollars] }],
    ["more as a text", { data: [dollars], has_more: "false" }],
    ["more after nothing", { data: [], has_more: true }],
  ] as const)
    await no(`the list is ${name}`, { body });
  for (const [name, one] of [
    ["null", null],
    ["a word", "ba_1"],
    ["one without an id", { ...bank, id: undefined }],
    ["one with an empty id", { ...bank, id: " " }],
    ["one of no kind", { ...bank, object: null }],
    ["a bank account of no country", { ...bank, country: null }],
    ["one of no currency", { ...bank, currency: "" }],
    ["one without a number", { ...bank, last4: undefined }],
    ["a card that says nothing of a country", { ...card, country: undefined }],
    ["a card of no currency", { ...card, currency: null }],
  ] as const)
    await no(`it holds ${name}`, page([dollars, one]));
  await no("no word of a default", page([bank, other("ba_2")]));
  await no("no end", ...Array.from({ length: 5 }, (_, n) => page([other(`ba_${n}`)], true)));
}
