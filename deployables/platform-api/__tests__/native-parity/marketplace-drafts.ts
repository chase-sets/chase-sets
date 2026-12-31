import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import type { Answers, Ask, Door } from "./compare";
import type { Side } from "./databases";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { both, context, doors, refused, says, storing, whyNot, type Ids } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const drafts = "/guest/listing-draft-intents";
const table = "marketplace_anonymous_listing_draft_intents";
const policyKey = "marketplace.listing-gate";
const rejected = "listing_command_rejected";

/** Each request comes from an address of its own, but for those that are counted. */
let asked = 0;
const elsewhere = () => `10.9.${Math.floor((asked += 1) / 250)}.${asked % 250}`;
const named = (guest: string | null, address = elsewhere()): Readonly<Record<string, string>> => ({
  "x-forwarded-for": address,
  ...(guest === null ? {} : { "x-marketplace-anonymous-listing-draft-id": guest }),
});
const keep = ({ at }: Bench, guest: string | null, body: unknown, address?: string): Ask => {
  const ask = at(drafts, "nobody", { method: "POST", ...(body === undefined ? {} : { body }) });
  return { ...ask, headers: { ...ask.headers, ...named(guest, address) } };
};
const claim =
  ({ at }: Bench, guest: string | null, ids: Ids, caller: CallerName = "stranger") =>
  (side: Side): Ask => {
    const ask = at(`/account/listing-draft-intents/${ids[side]}/claim`, caller, { method: "POST" });
    return { ...ask, headers: { ...ask.headers, ...named(guest) } };
  };

const good: Row = {
  sourcePath: "/items/one?view=all",
  catalogItemId: "cat_1",
  productId: "cat_1::raw",
  priceAmount: "4.99",
  priceCurrencyCode: "USD",
  quantityCap: 1,
};

/** Both sides keep the same drafts. */
const kept = ({ compare, databases }: Bench, name: string) =>
  compare.rows(
    `${name}, the drafts`,
    (side: Side) => databases.on(side, context),
    `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY anonymous_owner_id, created_at`,
  );

/** What the native host refuses, by the code its route has for it. */
async function rejects(bench: Bench, name: string, ask: Ask) {
  await bench.compare.alone(name, "typescript", ask, "front", 500);
  const { text, json } = await bench.compare.alone(name, "native", ask, "front", 400);
  const { code } = json<{ error: Readonly<{ code: string }> }>().error;
  bench.compare.note(name, code === rejected ? null : `is told ${text}`);
}

export async function draftCallers(bench: Bench) {
  await everyCaller(bench, "listings.manage", [
    ["POST", "/account/listing-draft-intents/ldi_1/claim", 400],
    ["POST", drafts, 400, { needs: "nothing" }],
  ]);
}

export async function draftRefusals(bench: Bench) {
  const { at, compare } = bench;
  const nameless = "anonymous_listing_draft_required";
  for (const guest of [null, "", " ", "guest_1", "Anon_1", "x anon_1", "anon_", "anon_ 1"]) {
    await refused(bench, `a draft of ${guest}`, nameless, keep(bench, guest, good));
    await refused(bench, `a claim of ${guest}`, nameless, claim(bench, guest, both("ldi_1")));
  }
  const guest = "anon_refused";
  const [field, currency] = ["listing_request_unknown_field", "listing_price_currency_invalid"];
  for (const [reason, bodies] of [
    [
      field,
      [
        { ...good, price: 1 },
        { ...good, priceCurrencyCode: 7, note: null },
        { ...good, purchaseLimits: { max_units_per_day: 1 } },
        { ...good, selectedOptions: [{ dimensionId: "d", optionId: "o", name: "x" }] },
      ],
    ],
    [
      currency,
      [
        undefined,
        "{",
        "null",
        "[]",
        "[1]",
        '"text"',
        "7",
        {},
        ...["US", "USDD", "U1D", "", 7, ["USD"], null].map((priceCurrencyCode) => ({ ...good, priceCurrencyCode })),
        { ...good, priceCurrencyCode: "", price_currency_code: "USD" },
      ],
    ],
  ] as const)
    for (const [n, body] of bodies.entries())
      await refused(bench, `${reason} ${n}`, whyNot(body, reason), keep(bench, guest, body));
  // It is more than its column holds.
  await rejects(bench, "a draft of too many", keep(bench, guest, { ...good, quantityCap: 2 ** 31 }));
  for (const [n, body] of [
    ...["items/one", "//elsewhere.example/one", "", null].map((sourcePath) => ({ ...good, sourcePath })),
    ...[" ", null].map((catalogItemId) => ({ ...good, catalogItemId })),
    { ...good, productId: "" },
    ...["0", "-1", "1.005", "ten", "", null, "10000000000"].map((priceAmount) => ({ ...good, priceAmount })),
    ...[0, -1, 1.5, "ten", null].map((quantityCap) => ({ ...good, quantityCap })),
    { ...good, maxUnitsPerOrder: 0 },
    { ...good, purchaseLimits: { maxUnitsPerDay: 1.5 } },
  ].entries())
    await refused(bench, `a draft of nothing ${n}`, rejected, keep(bench, guest, body));
  await refused(bench, "a claim of no draft", rejected, claim(bench, guest, both("ldi_1")));
  for (const id of ["ldi%201", "a%2Fb", "%C3%A9", "l".repeat(1_025)])
    await refused(bench, `a claim of ${id.slice(0, 9)}`, "listing_request_id_invalid", claim(bench, guest, both(id)));
  // The page asks for JSON, and a form is no draft either.
  const form = { ...keep(bench, guest, "priceCurrencyCode=USD") };
  await compare.same("a draft that is a form", 400, form);
  await compare.same("a draft nobody can read", 404, at(`${drafts}/ldi_1`, "nobody"), { relayed: true });
  compare.note("drafts that are none", (await kept(bench, "nothing")) === 0 ? null : "are kept");
}

/** Kept at one host and claimed at the other. Nothing is stored as an event. */
export async function draftsKept(bench: Bench) {
  const { compare, databases } = bench;
  await storing(bench, "drafts", 0, async () => {
    for (const [here, there] of doors) {
      const guest = `anon_${here}`;
      const of = (name: string) => `${name}, ${here}`;
      const make = async (name: string, more: Row, right: Row = {}, door: Door = here): Promise<Answers> => {
        const answers = await compare.same(of(name), 201, keep(bench, ` ${guest} `, { ...good, ...more }), { door });
        says(bench, of(name), answers, { anonymous_owner_id: guest, status: "active", ...right });
        await kept(bench, of(name));
        return answers;
      };
      const intent = ({ typescript, native }: Answers): Ids => ({
        typescript: String(typescript.json<Row>().intent_id),
        native: String(native.json<Row>().intent_id),
      });
      const first = await make("a draft", {}, { price_amount: "4.99", selected_options: [], product_summary: null });
      const again = await make("the draft again", { sourcePath: " /items/two ", productSummary: "" }, {}, there);
      for (const side of ["typescript", "native"] as const)
        compare.note(of("the draft again"), intent(first)[side] === intent(again)[side] ? null : "is another");
      const options = [
        { optionId: " raw ", dimensionId: "form" },
        { dimensionId: "form" },
        { dimensionId: " ", optionId: "raw" },
        ["form", "raw"],
        null,
        7,
      ];
      const right = { selected_options: [{ dimensionId: "form", optionId: "raw" }] };
      await make("a draft with options", { selectedOptions: options }, right);
      await make("options that are none", { selectedOptions: "raw", priceAmount: " 5 " }, { price_amount: "5.00" });
      const limits = { max_units_per_order: 2, max_units_per_day: null, max_units_per_customer_account: 9 };
      await make("limits of its own", { maxUnitsPerOrder: "2", max_units_per_customer_account: 9 }, limits);
      const own = { maxUnitsPerOrder: 2, maxUnitsPerDay: "ten", maxUnitsPerCustomerAccount: "0x9" };
      await make("the same limits in an object", { purchaseLimits: own, maxUnitsPerDay: 7 }, limits, there);
      await make("limits in a list", { purchaseLimits: [7], maxUnitsPerDay: 7 }, { max_units_per_day: null });
      const snake = {
        source_path: "/a",
        catalog_item_id: 7,
        product_id: [1, 2],
        product_summary: ["a", null],
        price_amount: 12.5,
        price_currency_code: " eur ",
        quantity_cap: "0x10",
      };
      const none = Object.fromEntries(Object.keys(good).map((name) => [name, null]));
      const told = { product_id: "1,2", product_summary: "a,", price_currency_code: "EUR", quantity_cap: 16 };
      await make("a draft in the other names", { ...none, ...snake }, told);
      await make("the largest draft", { priceAmount: "9999999999.99", quantityCap: 2 ** 31 - 1 });

      const ids = intent(first);
      const claimed = { status: "claimed", claimed_account_id: accounts.stranger };
      if (here === "front")
        for (const [name, ask] of [
          ["another guest's draft", claim(bench, "anon_other", ids)],
          ["a draft nobody kept", claim(bench, guest, both("ldi_1"))],
        ] as const)
          await refused(bench, of(name), rejected, ask);
      const taken = await compare.same(of("a claim"), 200, claim(bench, guest, ids), { door: there });
      says(bench, of("a claim"), taken, claimed);
      for (const door of [here, there]) {
        const name = of(`the claim again, ${door}`);
        says(bench, name, await compare.same(name, 200, claim(bench, guest, ids), { door }), claimed);
        const other = claim(bench, guest, ids, "owner");
        await refused(bench, of(`a claim of what is taken, ${door}`), rejected, other, { door });
      }
      await make("the draft after its claim", {}, { price_amount: "4.99" });

      const late = intent(await make("a draft that ends", { priceAmount: "1.00" }));
      await everywhere(
        bench,
        `UPDATE ${table} SET expires_at = '2026-12-01T00:00:00Z' WHERE anonymous_owner_id = $1 AND price_amount = 1`,
        [guest],
      );
      await refused(bench, of("a claim that comes too late"), rejected, claim(bench, guest, late), { door: here });
      await kept(bench, of("a draft that ended"));
      await make("a draft like one that ended", { priceAmount: "1.00" });
    }

    // How many there may be, and for how long.
    const days = 2;
    const value = { maxActiveAnonymousListingDrafts: 2, anonymousListingDraftTtlDays: days };
    await inForce(bench, policyKey, { ...value, maxListingEvidenceUploadBytes: 1_024 });
    const guest = "anon_many";
    const priced = (priceAmount: string) => keep(bench, guest, { ...good, priceAmount });
    await compare.same("the first of two drafts", 201, priced("1.00"));
    await compare.same("the second of two drafts", 201, priced("2.00"), { door: "back" });
    await refused(bench, "a third of two drafts", rejected, priced("3.00"));
    await compare.same("the second again", 201, priced("2"));
    await inForce(bench, policyKey, null);
    await compare.same("a third without a policy", 201, priced("3.00"));
    await inForce(bench, policyKey, { ...value, anonymousListingDraftTtlDays: 0 });
    await compare.same("a draft under a policy nobody can read", 500, priced("4.00"));
    await inForce(bench, policyKey, null);
    await kept(bench, "many drafts");
  });

  // Many claims at once, half of them at either host and of either account.
  for (let round = 0; round < 3; round += 1) {
    const guest = `anon_race_${round}`;
    const draft = await compare.same("a draft many claim", 201, keep(bench, guest, good));
    const { native } = draft;
    const ids = both(String(native.json<Row>().intent_id));
    const asks = strikes.times((n) => claim(bench, guest, ids, n % 4 < 2 ? "stranger" : "owner")("native"));
    const answers = await atOnce(bench, "many claims", [200, 400], asks);
    const by = answers.filter(({ status }) => status === 200).map(({ json }) => json<Row>().claimed_account_id);
    compare.note("many claims", new Set(by).size === 1 ? null : `are taken by ${new Set(by).size}`);
  }
  for (const side of ["typescript", "native"] as const)
    await databases.on(side, context).query(`DELETE FROM ${table} WHERE anonymous_owner_id LIKE 'anon_race_%'`);
}

/** Thirty from one address, whoever the guest is. Each host counts for itself, so only one is asked. */
export async function draftsLimited(bench: Bench) {
  const address = "192.0.2.77";
  const ask = (n: number) => keep(bench, `anon_limit_${n}`, {}, address);
  for (let n = 0; n < 30; n += 1)
    await refused(bench, `draft ${n} of an address`, "listing_price_currency_invalid", ask(n));
  await refused(bench, "a draft too many", "anonymous_request_rate_limited", ask(31), { status: 429 });
  await refused(bench, "one who is not named", "anonymous_listing_draft_required", keep(bench, null, {}, address));
  const other = keep(bench, "anon_limit_1", {}, "192.0.2.78");
  await refused(bench, "a draft from elsewhere", "listing_price_currency_invalid", other);
}
