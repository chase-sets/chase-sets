import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  decodeCommitReceipt,
  encodeFreshWriteReceipt,
  type FreshWriteReceipt,
} from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { addition, newList } from "./collections-additions";
import { captures, configured, guests, items, lists, options, plain } from "./collections-fixtures";
import type { Answers, Ask, Door } from "./compare";
import type { Side } from "./databases";

export const guestHeader = "x-collections-anonymous-saved-list-id";
const keepPath = "/guest/saved-list-intents";

/** What a guest keeps until they have signed in. */
export const kept = (change: Readonly<Record<string, unknown>> = {}) => ({
  sourcePath: "/search?q=card",
  sourceSurface: "search",
  product: plain(20),
  productSummary: "Card 20",
  ...change,
});
const network = "2001:db8:c011::";
let addresses = 0;
/** An address of its own, of which only so many requests are answered. */
const elsewhere = () => ({ "x-forwarded-for": `${network}${(addresses += 1).toString(16)}` });
export const keep = (
  { at }: Bench,
  guest: string,
  change: Readonly<Record<string, unknown>> = {},
  from: Readonly<Record<string, string>> = elsewhere(),
): Ask => at(keepPath, "nobody", { method: "POST", headers: { ...from, [guestHeader]: guest }, body: kept(change) });
/** The id each side gave what a guest kept. */
export const intentOf = (answers: Answers) => (side: Side) =>
  answers[side].json<Readonly<{ intent: Readonly<{ intentId: string }> }>>().intent.intentId;

const claimBody = (change: Readonly<Record<string, unknown>> = {}) => ({
  destination: { kind: "existing", listId: lists.empty },
  trackedQuantity: 2,
  sourceSurface: "search",
  ...change,
});

/** A guest keeps Products, signs in and puts them on a list. */
export async function guestLists(bench: Bench) {
  await keeping(bench);
  await limits(bench);
  await claiming(bench);
  await older(bench);
}

async function keeping(bench: Bench) {
  const { compare, at } = bench;
  const guest = "anon_keeps_and_repeats";
  for (const [name, headers] of [
    ["no guest", {}],
    ["an empty guest", { [guestHeader]: "" }],
    ["a guest of another kind", { [guestHeader]: "guest_1" }],
    ["a guest in capitals", { [guestHeader]: "ANON_1" }],
    ["a guest without a name", { [guestHeader]: "anon_" }],
  ] as const)
    await compare.same(name, 400, at(keepPath, "nobody", { method: "POST", headers, body: kept() }));

  const same = async (
    name: string,
    status: number,
    change: Readonly<Record<string, unknown>> = {},
    door: Door = "front",
  ) => compare.same(name, status, keep(bench, guest, change), { door });
  const first = await same("kept", 201);
  const again = await same("kept again", 201, {
    sourcePath: "/items/card-20",
    sourceSurface: "item-detail",
    productSummary: null,
  });
  for (const side of ["typescript", "native"] as const)
    compare.note(`kept again on ${side}`, intentOf(first)(side) === intentOf(again)(side) ? null : "is another intent");
  await same("kept again at the other host", 201, {}, "back");
  const card = configured({ condition: options.nearMint, finish: options.foil, edition: options.first });
  await same("kept with options", 201, { product: card });
  await same("kept with options in another order", 201, {
    product: { ...card, selectedOptions: [...card.selectedOptions].reverse() },
  });
  for (const [name, status, change] of [
    [
      "an archived item",
      409,
      { product: { ...plain(1), catalogItemId: items.archived, productId: `${items.archived}::` } },
    ],
    ["no such item", 404, { product: { ...plain(1), catalogItemId: items.missing, productId: `${items.missing}::` } }],
    ["options that do not fit", 400, { product: configured({ condition: options.nearMint }) }],
    ["no Product", 400, { product: undefined }],
    ["no path", 400, { sourcePath: undefined }],
    ["a path that is no path", 400, { sourcePath: "search" }],
    ["a path to another site", 400, { sourcePath: "//elsewhere.example" }],
    ["another surface", 400, { sourceSurface: "home" }],
  ] as const)
    await same(`kept: ${name}`, status, change);
  // Only so many of a guest's additions may wait at once, so the rest is another's.
  const other = "anon_writes_strange_texts";
  for (const [name, status, change] of [
    ["the longest path", 201, { sourcePath: `/${"\u00e9".repeat(1_999)}` }],
    ["a path too long", 400, { sourcePath: `/${"x".repeat(2_000)}` }],
    ["a path with spaces around it", 201, { sourcePath: "  /search " }],
    ["a path that is a number", 400, { sourcePath: 5 }],
    ["a path with NUL", 400, { sourcePath: "/search\u0000" }],
    ["a summary with NUL", 400, { productSummary: "Card\u0000" }],
    ["a blank summary", 201, { productSummary: " \n" }],
    ["a long summary", 201, { productSummary: ` ${"y".repeat(600)}` }],
    ["a summary cut inside a character", 201, { productSummary: `x${"\u{1f0a1}".repeat(300)}` }],
    ["a summary that is a number", 201, { productSummary: 12 }],
    ["a summary that is an object", 201, { productSummary: { a: 1 } }],
    ["another key", 201, { status: "claimed", expiresAt: "2099-01-01" }],
  ] as const)
    await compare.same(`kept: ${name}`, status, keep(bench, other, change));
  for (const [name, body] of [
    ["no body", ""],
    ["half a body", "{"],
    ["a list", "[]"],
    ["null", "null"],
  ] as const)
    await compare.same(`kept: ${name}`, 400, { ...keep(bench, other), body });
  await compare.same("a guest name with odd letters", 201, keep(bench, "anon_\u00e9 \u00ff!"));
  await compare.same("a member's Product kept", 201, {
    ...keep(bench, "anon_is_a_member"),
    headers: { ...at("", "owner").headers, ...elsewhere(), [guestHeader]: "anon_is_a_member" },
  });
}

/** Twenty may wait at once. The policy lets one address ask `captures` times in ten minutes. */
async function limits(bench: Bench) {
  const { compare, at } = bench;
  const guest = "anon_keeps_too_many";
  const named = `${network}eeee`;
  const here = { "x-forwarded-for": named };
  for (let n = 1; n <= captures; n += 1)
    await compare.same(
      `request ${n} of a busy guest`,
      n === 21 ? 409 : 201,
      keep(bench, guest, { product: plain(n > 21 ? n - 21 : n) }, here),
    );
  await compare.same("one request too many", 429, keep(bench, guest, {}, here));
  await compare.same("one more", 429, { ...keep(bench, guest, {}, here), body: "{" });
  await compare.same("too many for another guest", 429, keep(bench, "anon_shares_an_address", {}, here));
  await compare.same(
    "too many, and no guest",
    400,
    at(keepPath, "nobody", { method: "POST", headers: here, body: kept() }),
  );
  await compare.same("a busy guest elsewhere", 201, keep(bench, guest, { product: plain(1) }));

  // An address is the first one named, whichever header names it.
  const another = `${network}ffff`;
  const ways: readonly Readonly<Record<string, string>>[] = [
    { "x-forwarded-for": another },
    { "x-forwarded-for": ` ${another} , ${named}`, "x-real-ip": named },
    { "x-forwarded-for": ` , ${named}`, "x-real-ip": another },
    { "cf-connecting-ip": another, "x-real-ip": named },
  ];
  for (let n = 0; n < captures; n += 1)
    await compare.same(
      `guest ${n + 1} of one address`,
      201,
      keep(bench, `anon_is_one_of_many_${n}`, {}, ways[n % ways.length]),
    );
  for (const [n, way] of ways.entries())
    await compare.same(`a guest too many for one address, ${n + 1}`, 429, keep(bench, "anon_is_one_too_many", {}, way));
  await compare.same("a guest of another address", 201, keep(bench, "anon_is_one_too_many"));
}

async function claiming(bench: Bench) {
  const { compare, at } = bench;
  const guest = "anon_claims";
  const by = (caller: CallerName, name = guest) => ({ caller, headers: { [guestHeader]: name } });
  const prepare =
    (intent: (side: Side) => string, { caller, headers } = by("owner")) =>
    (side: Side) =>
      at(`/account/saved-list-intents/${intent(side)}`, caller, { headers });
  const claim =
    (intent: (side: Side) => string, body: unknown = claimBody(), { caller, headers } = by("owner")) =>
    (side: Side) =>
      at(`/account/saved-list-intents/${intent(side)}/claim`, caller, { method: "POST", headers, body });
  const keepOne = async (n: number) =>
    intentOf(await compare.same(`kept ${n} to claim`, 201, keep(bench, guest, { product: plain(n) })));

  const first = await keepOne(21);
  await compare.same("prepared", 200, prepare(first));
  await compare.same("prepared at the other host", 200, prepare(first), { door: "back" });
  await compare.same("prepared by a stranger", 200, prepare(first, by("stranger")));
  await compare.same("prepared for another guest", 404, prepare(first, by("owner", "anon_somebody")));
  await compare.same("prepared for no guest", 400, prepare(first, { caller: "owner", headers: {} as never }));
  await compare.same("prepared for a guest of another kind", 400, prepare(first, by("owner", "guest")));
  for (const [name, status, body] of [
    ["no destination", 400, claimBody({ destination: undefined })],
    ["a list id with spaces", 400, claimBody({ destination: { kind: "existing", listId: `${lists.empty} ` } })],
    ["an id of another kind", 400, claimBody({ destination: { kind: "existing", listId: id("sll", 1) } })],
    ["no quantity", 400, claimBody({ trackedQuantity: undefined })],
    ["no surface", 400, claimBody({ sourceSurface: undefined })],
    ["a quantity too large", 400, claimBody({ trackedQuantity: 1_000_001 })],
    ["no such list", 404, claimBody({ destination: { kind: "existing", listId: id("svl", 901) } })],
    ["an archived list", 404, claimBody({ destination: { kind: "existing", listId: lists.archived } })],
    ["another account's list", 400, claimBody({ destination: { kind: "existing", listId: lists.stranger } })],
    ["a new list without a title", 400, claimBody({ destination: newList(20, " ") })],
    ["half a body", 400, "{"],
  ] as const)
    await compare.same(`claimed with ${name}`, status, claim(first, body));
  await compare.same("claimed for another guest", 404, claim(first, claimBody(), by("owner", "anon_somebody")));

  await compare.same("claimed", 200, claim(first));
  await compare.same("claimed again", 200, claim(first));
  await compare.same("claimed again at the other host", 200, claim(first), { door: "back" });
  await compare.same("claimed again for another quantity", 409, claim(first, claimBody({ trackedQuantity: 3 })));
  await compare.same("claimed again with no surface", 400, claim(first, claimBody({ sourceSurface: undefined })));
  await compare.same(
    "claimed again for another list",
    409,
    claim(first, claimBody({ destination: { kind: "existing", listId: lists.binder } })),
  );
  await compare.same("claimed again by a stranger", 409, claim(first, claimBody(), by("stranger")));
  await compare.same("prepared after the claim", 200, prepare(first));
  await compare.same("prepared after the claim by a stranger", 409, prepare(first, by("stranger")));

  const second = await keepOne(22);
  const made = claimBody({ destination: newList(21, " From a guest "), trackedQuantity: "4" });
  await compare.same("claimed for a new list at the other host", 200, claim(second, made), { door: "back" });
  await compare.same("claimed for a new list again", 200, claim(second, made));
  await compare.same(
    "claimed for a new list under another title",
    409,
    claim(second, claimBody({ destination: newList(21, "Other"), trackedQuantity: 4 })),
  );
  await compare.same("prepared after a new list", 200, prepare(second));

  const third = await keepOne(21);
  await compare.same("claimed onto the line that is there", 200, claim(third, claimBody({ trackedQuantity: 1 })));
  const fourth = await keepOne(23);
  await compare.same("claimed by a viewer", 200, claim(fourth, claimBody(), by("viewer")));
  await compare.same(
    "claimed with an id nobody has",
    404,
    claim(() => id("sli", 901)),
  );
  await compare.same(
    "prepared with an id nobody has",
    404,
    prepare(() => "nonsense"),
  );
}

/** What was kept before owners were fingerprinted, and what waited too long. */
async function older({ compare, at }: Bench) {
  const headers = { [guestHeader]: guests.legacy };
  const prepare = (intentId: string, caller: CallerName = "owner") =>
    at(`/account/saved-list-intents/${intentId}`, caller, { headers });
  const claim = (intentId: string, body: unknown) =>
    at(`/account/saved-list-intents/${intentId}/claim`, "owner", { method: "POST", headers, body });
  await compare.same("prepared: expired", 410, prepare(guests.legacyExpired));
  await compare.same("claimed: expired", 410, claim(guests.legacyExpired, claimBody()));
  await compare.same("prepared: due", 410, prepare(guests.legacyDue));
  await compare.same("prepared: kept by an older release", 200, prepare(guests.legacyActive));
  await compare.same("prepared: claimed by an older release", 200, prepare(guests.legacyClaimed));
  await compare.same("prepared: claimed by another", 409, prepare(guests.legacyClaimed, "stranger"));
  await compare.same(
    "claimed: without a receipt",
    409,
    claim(
      guests.legacyClaimed,
      claimBody({ destination: { kind: "existing", listId: lists.binder }, trackedQuantity: 1 }),
    ),
  );
  await compare.same("claimed: kept by an older release", 200, claim(guests.legacyActive, claimBody()));
}

/** A read that names what was just written waits for the projections. */
export async function readAfterWrite(bench: Bench) {
  const { compare, at, sync } = bench;
  await sync();
  const written = await compare.same(
    "a write to be read",
    200,
    at("/account/list-additions", "owner", { method: "POST", body: addition({ product: plain(24) }) }),
  );
  const receipt = (side: Side, change: Partial<FreshWriteReceipt> = {}): FreshWriteReceipt => ({
    observedAtMs: Date.now(),
    sources: decodeCommitReceipt(written[side].headers[CHASE_SETS_COMMIT_RECEIPT_HEADER.toLowerCase()]),
    ...change,
  });
  for (const side of ["typescript", "native"] as const)
    compare.note(`receipt of ${side}`, receipt(side).sources.length === 1 ? null : JSON.stringify(receipt(side)));
  const paths = [
    "/saved-lists",
    `/saved-lists/${lists.binder}`,
    `/saved-lists/${lists.binder}/valuation`,
    "/account/lists/recent",
  ];
  const after = (path: string, value: (side: Side) => string) => (side: Side) =>
    at(path, "owner", { headers: { [CHASE_SETS_READ_AFTER_WRITE_HEADER]: value(side) } });
  const named =
    (change: Partial<FreshWriteReceipt> = {}) =>
    (side: Side) =>
      encodeFreshWriteReceipt(receipt(side, change));

  for (const path of paths) {
    await compare.same(`${path} before the projections`, 503, after(path, named()));
    await compare.same(
      `${path} by position alone`,
      503,
      after(path, (side) =>
        encodeFreshWriteReceipt(
          receipt(side, { sources: receipt(side).sources.map((source) => ({ ...source, eventIds: [] })) }),
        ),
      ),
    );
  }
  for (const [name, value] of [
    ["nonsense", () => "nonsense"],
    ["an escape cut short", () => "%7"],
    ["no sources", named({ sources: [] })],
    ["too old", named({ observedAtMs: Date.now() - 60_000 })],
    ["from the future", named({ observedAtMs: Date.now() + 60_000 })],
    [
      "of another context",
      named({ sources: [{ sourceContextName: "elsewhere", maxGlobalPosition: "9", eventIds: [] }] }),
    ],
    [
      "of a position long ago",
      named({ sources: [{ sourceContextName: "collections", maxGlobalPosition: "1", eventIds: [] }] }),
    ],
  ] as const)
    await compare.same(`a receipt: ${name}`, 200, after(paths[1]!, value));
  await sync();
  for (const path of paths) await compare.same(`${path} after the projections`, 200, after(path, named()));
}
