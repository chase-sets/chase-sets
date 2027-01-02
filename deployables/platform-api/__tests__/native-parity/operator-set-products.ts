import { createHash, randomBytes } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id } from "./callers";
import { told } from "./catalog-decisions";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import {
  add,
  attemptOver,
  behind,
  believe,
  both,
  current,
  enqueue,
  expired,
  kept,
  mappings,
  observed,
  paired,
  record,
  records,
  requests,
  review,
  scopeOf,
  set,
  staging,
  trusting,
  unit,
  type Grants,
  type Request,
} from "./operator-requests";
import { align } from "./identity-attempts";
import { make, own } from "./operator-session";

type Row = Readonly<Record<string, unknown>>;
const path = `${own}/catalog-observations/tcgplayer-sealed-products`;
const named = "x-catalog-observation-request-v2";
const numbered = "x-catalog-sealed-part-index";
const nobodys = "00000000-0000-4000-8000-000000000001";
const observedAt = "2026-12-31T23:59:59.000Z";
const held = "catalog_sealed_request_parts";
const linkedEvent = "catalog.catalog-item.external-catalog-item-reference-linked";
const unlinkedEvent = "catalog.catalog-item.external-catalog-item-reference-unlinked";

/** A part of an answer has its place, and the end of one has none. */
const sending =
  (
    grants: Grants,
    body: unknown,
    requestOf?: (side: Side) => string,
    place?: number | string,
    headers: Readonly<Record<string, string>> = staging,
  ) =>
  (side: Side): Ask => ({
    method: "POST",
    path,
    headers: {
      ...headers,
      authorization: `Bearer ${grants[side]}`,
      ...(requestOf ? { [named]: requestOf(side) } : {}),
      ...(place === undefined ? {} : { [numbered]: String(place) }),
    },
    body,
  });

type Asked = Readonly<{ of: (side: Side) => string; setId: number; setName: string }>;
/** What the extension is asked for next, by the id that each side has for it. */
async function given(bench: Bench, name: string, grants: Grants): Promise<Asked> {
  const answers = await bench.compare.same(`${name} is asked for`, 200, (side) => current(grants[side]));
  const asked = (side: Side) =>
    answers[side].json<{ request: (Request & { setNameId?: number; searchName?: string }) | null }>().request ??
    undefined;
  bench.compare.note(`${name} is asked for`, asked("native") ? null : "nothing is");
  const ids = Object.fromEntries(sides.map((side) => [side, asked(side)?.requestId ?? nobodys]));
  const { setNameId = 1, searchName = "" } = asked("native") ?? {};
  return { of: (side) => ids[side]!, setId: setNameId, setName: searchName };
}
async function asking(bench: Bench, name: string, grants: Grants, scope: Row) {
  await enqueue(bench, name, scope);
  return given(bench, name, grants);
}

/** A sealed product as TCGplayer shows it. */
const sealed = (setId: number, productId: number, more: Row = {}): Row => ({
  productTypeName: "Sealed Products",
  rarityName: "Common",
  sealed: true,
  productName: `Box ${productId}`,
  setId,
  setCode: "OPS",
  productId,
  setName: "Operator Set",
  productLineId: 1,
  productStatusId: 1,
  productLineName: "Magic: The Gathering",
  customAttributes: {},
  skus: [{ sku: productId * 10, condition: "Unopened", variant: "Normal", language: "English" }],
  ...more,
});
const boxes = (products: readonly unknown[], more: Row = {}) =>
  JSON.stringify({ contractVersion: 1, observedAt, products, ...more });

/** A set whose cards the extension is asked for, by the name of its scope, its game and what it is at TCGplayer. */
type CardSet = Readonly<{
  scope: string;
  game: string;
  is: Readonly<{ productLineId: number; setId: number; setName: string }>;
}>;
const dawn = { productLineId: 68, setId: 3188, setName: "Parity Dawn" };
const pirates: CardSet = { scope: "dawn", game: "one-piece", is: dawn };
const duels: CardSet = {
  scope: "duel",
  game: "yugioh",
  is: { productLineId: 2, setId: 4_100, setName: "Parity Duel" },
};
const finishes: CardSet = {
  scope: "finish",
  game: "pokemon",
  is: { productLineId: 3, setId: 5_100, setName: "Parity Finish" },
};
const ofSet = ({ scope, game }: CardSet) => ({
  productDomain: game,
  reference: { kind: "set", scopeRecordId: scopeOf(scope) },
  providerParticipation: { requiredUnitKeys: [unit("single-card", game)] },
});
const dawns = ofSet(pirates);
const one = (productId: number, more: Row = {}): Row => ({ productId, productName: `Card ${productId}`, ...more });
const cards = (products: readonly unknown[], more: Row = {}) =>
  JSON.stringify({ contractVersion: 1, kind: "card-products", observedAt, ...dawn, products, ...more });

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const end = (parts: readonly string[], productCount: number, more: Row = {}) => ({
  kind: "complete",
  partDigests: parts.map(digest),
  productCount,
  verifiedEmpty: parts.length === 0,
  ...more,
});
const failure = (code: string, more: Row = {}) => ({ kind: "failure", code, endpointCode: null, ...more });

const ready = new Set<string>();
/** What the Catalog has of such a set, before the extension is asked for it. */
async function prepare(bench: Bench, { scope, game, is }: CardSet = pirates) {
  if (ready.has(scope)) return;
  ready.add(scope);
  const unitKey = unit("single-card", game);
  const mapping = `psm_operator_${scope}`;
  await add(bench, records, [record(scope, game, "set")]);
  await add(bench, mappings, [
    {
      mapping_id: mapping,
      scope_record_id: scopeOf(scope),
      provider_key: "tcgplayer",
      unit_key: unitKey,
      product_line_id: String(is.productLineId),
      set_name: is.setName,
      language_coordinates: { languageCode: "en" },
      confidence: "exact",
      review_status: "accepted",
      policy_version: "provider-scope-mapping-v1",
      proposed_at: "2026-03-02T03:04:05.678901Z",
      updated_at: "2026-03-02T03:04:05.678901Z",
    },
  ]);
  await add(bench, observed, [
    {
      provider_key: "tcgplayer",
      unit_key: unitKey,
      scope_kind: "set",
      source_query_kind: "set-names",
      language_code: "en",
      external_id: is.setName,
      label: is.setName,
      parents: [String(is.productLineId)],
      metadata: {
        productLineId: String(is.productLineId),
        setNameId: String(is.setId),
        active: true,
        grantId: "g",
        cleanSetName: is.setName,
      },
      observation_hash: "h",
      scan_id: "s",
      scanned_at: "2026-03-02T03:04:05.678Z",
    },
  ]);
  await review(bench, true, mapping);
}

/** A grant, and both hosts behind the proxy of the operators' pages. */
async function beginning(bench: Bench, name: string, during: (grants: Grants) => Promise<void>) {
  const grants = await paired(bench, name);
  await prepare(bench);
  await trusting(bench, () => during(grants));
}
/** Who may send products, and what is a part of a set's. */
export async function parts(bench: Bench) {
  const { compare } = bench;
  await beginning(bench, "the grant of an extension that sends products", async (grants) => {
    const nobody = Object.fromEntries(
      sides.map((side) => [side, randomBytes(32).toString("base64url")]),
    ) as unknown as Grants;
    const first = boxes([sealed(1, 1)]);
    await compare.same("products without a grant", 401, { method: "POST", path, body: first });
    await compare.same(
      "products with a grant nobody made",
      401,
      sending(nobody, first, () => nobodys, 0),
    );
    await compare.same("products nobody asked for", 400, sending(grants, first, undefined, 0));
    for (const [name, requestId] of [
      ["in capitals", nobodys.replace("4", "A").toUpperCase()],
      ["that is none", "1"],
      ["that is empty", ""],
    ] as const)
      await compare.same(
        `products for a request ${name}`,
        400,
        sending(grants, first, () => requestId, 0),
      );
    await compare.same(
      "products at no known address",
      403,
      sending(grants, first, () => nobodys, 0, behind("a.test")),
    );
    await compare.same(
      "products for no request",
      409,
      sending(grants, first, () => nobodys, 0),
    );
    await compare.same(
      "the end of no request",
      409,
      sending(grants, end([first], 1), () => nobodys),
    );

    const request = await asking(bench, "a set that is sent in parts", grants, set);
    const sends = (name: string, status: number, body: unknown, place: number | string = 0, headers = staging) =>
      compare.same(name, status, sending(grants, body, request.of, place, headers));
    const { setId, setName } = request;
    const box = (productId: number, more: Row = {}) => sealed(setId, productId, { setName, ...more });
    const fits = boxes([box(1)]);
    for (const place of ["00", "-1", "500", "1.0", "", "1e0", "0x1"])
      await sends(`a part at "${place}"`, 400, fits, place);
    for (const [name, body] of [
      ["nothing", ""],
      ["half a body", fits.slice(0, -1)],
      ["null", "null"],
      ["a list", "[]"],
      ["a byte order mark", `\uFEFF${fits}`],
      ["half a surrogate pair", fits.replace("Box 1", "\\ud800")],
      ["a number no double holds", fits.replace(`"productId":1,`, `"productId":1e999,`)],
      ["an end", end([fits], 1)],
      ["a failure", failure("extension-unavailable")],
      ["another version", boxes([box(1)], { contractVersion: 2 })],
      ["one member more", boxes([box(1)], { more: 1 })],
      ["a time without its milliseconds", boxes([box(1)], { observedAt: "2026-12-31T23:59:59Z" })],
      ["a day no month has", boxes([box(1)], { observedAt: "2026-02-29T23:59:59.000Z" })],
      ["a day of the first year that no month has", boxes([box(1)], { observedAt: "0000-02-30T23:59:59.000Z" })],
      ["no product", boxes([])],
      ["too many products", boxes(Array.from({ length: 25 }, (_, at) => box(at + 1)))],
      ["a product twice", boxes([box(1), box(1, { productName: "Other" })])],
      ["products of two sets", boxes([box(1), box(2, { setId: setId + 1 })])],
      ["a product that is not sealed", boxes([box(1, { sealed: false })])],
      ["a product with more", boxes([box(1, { price: 1 })])],
      ["a product that is half a number", boxes([box(1.5)])],
      ["a product beyond what is counted", boxes([box(2_147_483_648)])],
      ["a product without a name", boxes([box(1, { productName: "" })])],
      ["a name that is too long", boxes([box(1, { productName: "n".repeat(257) })])],
      ["a name with a control character", boxes([box(1, { productName: "a\u0001" })])],
      ["a name with a line in it", boxes([box(1, { productName: "a\u2028b" })])],
      ["a name with a letter of nobody", boxes([box(1, { productName: "a\u{E0FFF}" })])],
      ["a name with a mark that is not shown", boxes([box(1, { productName: "a\u200b" })])],
      ["a name that is a key", boxes([box(1, { productName: "a BEARER x" })])],
      ["a name that is a cookie", boxes([box(1, { productName: "Cookie : x" })])],
      ["a name that is a ticket", boxes([box(1, { productName: "tcgauthticket =x" })])],
      ["a code with letters", boxes([box(1, { upc: "12a" })])],
      ["no form of it", boxes([box(1, { skus: [] })])],
      ["a form twice", boxes([box(1, { skus: [...(box(1)["skus"] as Row[]), ...(box(1)["skus"] as Row[])] })])],
      ["a count of none", boxes([box(1, { customAttributes: { packCount: "0" } })])],
      ["a count that is too long", boxes([box(1, { customAttributes: { packCount: "00000000001" } })])],
      ["an attribute more", boxes([box(1, { customAttributes: { price: "1" } })])],
      ["a card with more", cards([one(1, { price: 1 })])],
      ["too many cards", cards(Array.from({ length: 501 }, (_, at) => one(at + 1)))],
    ] as const)
      await sends(`a part: ${name}`, 400, body);
    for (const [name, body] of [
      ["another set", boxes([box(1, { setId: setId + 1 })])],
      ["a set of another name", boxes([box(1, { setName: "Other" })])],
      ["another game", boxes([box(1, { productLineId: 3, productLineName: "Pokemon" })])],
      ["a game of another name", boxes([box(1, { productLineName: "Pokemon" })])],
      ["cards", cards([one(1)], { productLineId: 1, setId, setName })],
    ] as const)
      await sends(`a part of ${name}`, 409, body);
    const most = 2 * 1024 * 1024;
    await sends("a part as large as may be that is none", 400, "[".padEnd(most, " "));
    await sends("a part that is too large", 413, fits.padEnd(most + 1, " "));
    await sends("a part from elsewhere", 409, fits, 0, behind("admin.chasesets.com"));
    await kept(bench, "before any part was kept");

    const parts = [
      boxes([
        box(1, { upc: "012345", customAttributes: { packCount: 36, releaseDate: "2026-01-01", cardType: ["Box"] } }),
        box(2, { formattedAttributes: { Artist: "\u{1F0A1} \u00c9" }, rarityName: undefined }),
      ]),
      boxes([box(3, { customAttributes: { packCount: "036" } })]).replace(`"productId":3,`, `"productId":3.0,`),
    ];
    await sends("the second part", 200, parts[1], 1);
    await sends("the first part", 200, parts[0], 0);
    await sends("the second part again", 200, parts[1], 1);
    await sends("another part in its place", 409, boxes([box(4)]), 1);
    await sends("the same part in the next place", 409, parts[1], 2);
    await sends("a part with one of the products", 409, boxes([box(9), box(1)]), 2);
    await kept(bench, "once two parts were kept");

    const stored = (what: string) => both(bench, `UPDATE ${held} SET ${what} WHERE part_index = 1`);
    await stored(`byte_count = ${16 * 1024 * 1024 - 1_000}`);
    await sends("a part too large beside the others", 413, boxes([10, 11, 12, 13, 14, 15].map((n) => box(n))), 2);
    await stored("byte_count = 400, product_ids = ARRAY(SELECT generate_series(1000001, 1011997))");
    await sends("as many products as may be", 200, boxes([box(20)]), 499);
    await sends("one more", 413, boxes([box(21)]), 3);
    await stored("product_ids = ARRAY[3]");
    await both(bench, `DELETE FROM ${held} WHERE part_index = 499`);

    // What becomes of sealed products only the other API knows, wherever their parts were kept.
    const ends = (name: string, status: number, body: unknown) =>
      compare.same(name, status, sending(grants, body, request.of), { relayed: true });
    await ends("an end without one of the parts", 409, end(parts.slice(0, 1), 2));
    await ends("an end that is none", 400, {});
    await ends("the end of sealed products", 200, end(parts, 3));
    await sends("a part after the end", 200, parts[0], 0);
    await sends("another part after the end", 409, boxes([box(5)]), 0);
    await sends("one more part after the end", 409, boxes([box(5)]), 7);
    await kept(bench, "once all was sent");
  });
}

/** Why there is nothing, and a set that is empty. */
export async function nothing(bench: Bench) {
  const { compare } = bench;
  await beginning(bench, "the grant of an extension that finds nothing", async (grants) => {
    let request = await asking(bench, "cards that are not found", grants, dawns);
    const ends = (name: string, status: number, body: unknown) =>
      compare.same(name, status, sending(grants, body, request.of));
    const place = (stage: string, path: string, more: Row = {}) => ({
      stage,
      path,
      issue: "invalid_type",
      received: "missing",
      ...more,
    });
    const unqualified = "provider-response-unqualified";
    const shaped = (...responseShape: readonly unknown[]) => failure(unqualified, { responseShape });
    for (const [name, body] of [
      ["an unknown reason", failure("other")],
      ["no page", { kind: "failure", code: unqualified }],
      ["an unknown page", failure(unqualified, { endpointCode: "other" })],
      ["a place of another reason", { ...shaped(place("post", "$")), code: "extension-unavailable" }],
      ["no place", shaped()],
      ["too many places", shaped(...Array.from({ length: 9 }, () => place("post", "$")))],
      ["a place of no stage", shaped(place("other", "$"))],
      ["a place nobody lists", shaped(place("detail", "price"))],
      ["a place of another stage", shaped(place("detail", "results"))],
      ["a place with more", shaped(place("post", "$", { value: 1 }))],
      ["an unknown kind", shaped(place("post", "$", { received: "text" }))],
      ["an empty set that is not", end([], 0, { verifiedEmpty: false })],
      ["an empty set with a product", end([], 1)],
      ["a part without a product", end(["a"], 0)],
      ["a part that is empty", end(["a"], 1, { verifiedEmpty: true })],
      ["a part without its digest", { ...end([], 1), partDigests: ["A".repeat(64)], verifiedEmpty: false }],
      ["too many parts", { ...end([], 501), partDigests: Array(501).fill("a".repeat(64)), verifiedEmpty: false }],
      ["too many products", end(["a"], 12_001)],
      ["a byte order mark", `\uFEFF${JSON.stringify(end([], 0))}`],
    ] as const)
      await ends(`an end with ${name}`, 400, body);
    await ends("an end as large as may be that is none", 400, "[".padEnd(36_000, " "));
    await ends("an end that is too large", 413, JSON.stringify(end([], 0)).padEnd(36_001, " "));
    await ends("an end of parts nobody sent", 409, end(["a"], 1));
    await kept(bench, "before anything was said");

    for (const [name, body] of [
      ["a failure", failure("provider-request-failed", { endpointCode: "http-not-success" })],
      ["a failure of no page", failure("extension-unavailable")],
      ["a set that is not complete", failure("provider-collection-incomplete", { endpointCode: "timeout" })],
      [
        "a page that is another",
        shaped(
          place("search", "results[].results[].customAttributes.cardType[]"),
          place("detail", "skus[].sku", { issue: "too_big", received: "number" }),
          place("search-match", "results[].results[].setName"),
          place("detail-identity", "productId", { received: "null" }),
          place("post", "products[].formattedAttributes.Artist"),
          place("post", "unlisted", { issue: "custom", received: "object" }),
        ),
      ],
      ["an empty set", end([], 0)],
    ] as const) {
      await ends(name, 200, body);
      await ends(`${name}, again`, 200, body);
      await ends(`another end after ${name}`, 409, failure("extension-unavailable", { endpointCode: "refused" }));
      await compare.same(`a part after ${name}`, 409, sending(grants, cards([one(1)]), request.of, 0));
      await kept(bench, name);
      request = await asking(bench, `cards after ${name}`, grants, dawns);
    }

    await compare.same("a part before nothing", 200, sending(grants, cards([one(1)]), request.of, 0));
    await ends("nothing after a part", 409, failure("extension-unavailable"));
    await ends("an empty set after a part", 409, end([], 0));
    await both(bench, attemptOver);
    await ends("an end that took too long", 409, end([cards([one(1)])], 1));
    await compare.same("nothing is asked for", 200, (side) => current(grants[side]));
    await kept(bench, "once an answer took too long");

    request = await asking(bench, "a set that is retired", grants, dawns);
    const lifecycle = (status: string) =>
      both(bench, `UPDATE ${records} SET lifecycle_status = '${status}' WHERE scope_record_id = '${scopeOf("dawn")}'`);
    await lifecycle("retired");
    await compare.same("a part nobody wants any more", 409, sending(grants, cards([one(1)]), request.of, 0));
    await lifecycle("active");
    await ends("an end nobody wants any more", 409, end([], 0));
    await kept(bench, "once nobody wanted it");

    // What was brought once is not asked for again before its mapping has another review.
    await review(bench);
    request = await asking(bench, "a set without sealed products", grants, set);
    const none = sending(grants, failure("extension-unavailable"), request.of);
    await compare.same("a failure of sealed products", 200, none, { relayed: true });
    await kept(bench, "a failure of sealed products");
  });
  const log = bench.hosts.logs();
  for (const word of ["responseShape", "http-not-success"])
    compare.note("the log of answers without products", log.includes(word) ? null : `does not hold ${word}`);
}
const made = (n: number) => id("cat", 7_000 + n);
type Print = Readonly<{
  name: string;
  number: string;
  variant?: string;
  status?: string;
  /** The products its events and the read model have for it, by their id or their whole key. */
  has?: readonly (number | string)[];
  since?: readonly (readonly [string, JsonObject])[];
}>;
const keyOf = (product: number | string) => (typeof product === "number" ? `product:${product}` : product);
const reference = (product: number | string) => ({ providerKey: "tcgplayer", externalKey: keyOf(product) });

/** What a card's own source says of it, with the Item that was made of it or none yet. */
const candidate = (
  key: string,
  { name, number, variant }: Print,
  { scope, game }: CardSet,
  itemId: string | null,
): Row => ({
  candidate_id: `cand_${key}`,
  scope_record_id: scopeOf(scope),
  identity_fingerprint: `f_${key}`,
  status: itemId ? "promoted" : "ready",
  identity_json: {
    productForm: game === "pokemon" ? "single" : `${game}-card-print`,
    languageCode: "en",
    collectorNumber: number,
    variantKey: variant ?? null,
  },
  proposed_catalog_item_facts_json: { name },
  promotion_intent: "create-catalog-item",
  applied_catalog_item_id: itemId,
});

/** An Item that was made of a card's own source. */
async function printed(bench: Bench, n: number, print: Print, set: CardSet = pirates) {
  const { name, status, has = [], since = [] } = print;
  const itemId = made(n);
  const words = (text: string) => ({ defaultLocale: "en", values: { en: text } });
  await told(bench, `catalog.item-${itemId}`, [
    [
      "catalog.catalog-item.created",
      { itemId, languageCode: "en", title: words(name), subtitle: null, description: words("") },
    ],
    ...has.map((product): readonly [string, JsonObject] => [linkedEvent, reference(product)]),
    ...since,
  ]);
  await add(bench, "catalog_items", [{ catalog_item_id: itemId, title: name, status: status ?? "active" }]);
  await add(bench, "catalog_merge_candidates", [candidate(itemId, print, set, itemId)]);
  await add(
    bench,
    "catalog_external_catalog_item_references",
    has.map((product) => ({
      provider_key: "tcgplayer",
      external_key: keyOf(product),
      catalog_item_id: itemId,
    })),
  );
}

/** The Items' events, in which an Item has its product. */
const items = ({ compare, databases }: Bench, name: string) =>
  compare.rows(
    `${name}, Items`,
    (side) => databases.on(side, "catalog"),
    `SELECT to_jsonb(e)::text AS row FROM event_store_events e
      WHERE stream_id LIKE 'catalog.item-%' ORDER BY stream_id, stream_version`,
  );

/** The read model has every product that an Item was given. */
const caughtUp = (bench: Bench) =>
  both(
    bench,
    `INSERT INTO catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
      SELECT payload->>'providerKey', payload->>'externalKey', substr(stream_id, 14) FROM event_store_events
      WHERE event_type = '${linkedEvent}' AND stream_id LIKE 'catalog.item-%' ON CONFLICT DO NOTHING`,
  );

/** Cards, each of which an Item takes or not. */
export async function links(bench: Bench) {
  const { compare } = bench;
  await beginning(bench, "the grant of an extension that sends cards", async (grants) => {
    const many = Array.from({ length: 120 }, (_, at) => at + 1);
    const prints: readonly Print[] = [
      { name: "Zoro", number: "OP01-025" },
      { name: "Zoro", number: "OP01-025", variant: "altArt", status: "draft" },
      { name: "Yamato", number: "OP01-121", status: "archived" },
      // Its events say so, and the read model does not yet.
      { name: "Nami", number: "OP01-016", since: [["catalog.catalog-item.archived", {}]] },
      { name: "Robin", number: "OP01-017", has: [900] },
      { name: "Chopper", number: "OP01-018", has: [618] },
      { name: "Brook", number: "OP01-019" },
      { name: "Franky", number: "OP01-020", has: [719] },
      { name: "Jinbe", number: "OP01-021" },
      { name: "Jinbe", number: "OP01-021" },
      { name: "Usopp", number: "OP01-022" },
      // A stream can have a product that the read model does not show, its own or one of this set.
      { name: "Vivi", number: "OP01-023", since: [[linkedEvent, reference(537)]] },
      { name: "Kaya", number: "OP01-024" },
      { name: "Kaya", number: "P-024", since: [[linkedEvent, reference(538)]] },
      { name: "Koby", number: "OP01-026", since: [[linkedEvent, reference(990)]] },
      {
        name: "Helmeppo",
        number: "OP01-027",
        since: [
          [linkedEvent, reference(540)],
          [unlinkedEvent, reference(540)],
        ],
      },
    ];
    for (const [n, print] of prints.entries()) await printed(bench, n, print);
    for (const n of many) await printed(bench, 100 + n, { name: `Extra ${n}`, number: `OP02-${n}` });

    const some = cards([
      one(525, { productName: "Zoro (025)", number: "OP01-025", rarityName: "Super Rare" }),
      one(526, { productName: "Zoro (025) (Parallel)", number: "op01-025" }),
      one(521, { productName: "Yamato (121)", number: "OP01-121" }),
      one(516, { productName: "Nami (016)", number: "OP01-016" }),
      one(517, { productName: "Robin", number: "OP01-017" }),
      one(618, { productName: "Chopper", number: "OP01-018" }),
      one(719, { productName: "Brook", number: "OP01-019" }),
      one(531, { productName: "Jinbe", number: "OP01-021" }),
      one(532, { productName: "Usopp", number: "OP01-022" }),
      one(533, { productName: "Usopp", number: "OP01-022", rarityName: "Rare" }),
      one(534, { productName: "Usopp (Unheard Of)", number: "OP01-022" }),
      one(535, { productName: "No Number" }),
      one(536, { productName: "Nobody's", number: "OP01-099", rarityName: "Rare" }),
      one(537, { productName: "Vivi", number: "OP01-023" }),
      one(538, { productName: "Kaya", number: "OP01-024" }),
      one(539, { productName: "Koby", number: "OP01-026" }),
      one(540, { productName: "Helmeppo", number: "OP01-027" }),
    ]);
    const others = cards(many.map((n) => one(1_000 + n, { productName: `Extra ${n}`, number: `OP02-${n}` })));
    const all = end([some, others], 137);

    let request = await asking(bench, "the cards of a set", grants, dawns);
    const sends = (name: string, status: number, body: unknown, place?: number) =>
      compare.same(name, status, sending(grants, body, request.of, place));
    await sends("cards of another set", 409, cards([one(1)], { setId: 3189 }), 0);
    await sends("cards of a set of another name", 409, cards([one(1)], { setName: "Dawn" }), 0);
    await sends("cards of another game", 409, cards([one(1)], { productLineId: 2 }), 0);
    await sends("sealed products for cards", 409, boxes([sealed(3188, 1)]), 0);
    await sends("the other cards", 200, others, 1);
    await sends("an end before the first", 409, all);
    await sends("some cards", 200, some, 0);
    await sends("an end with one of two", 409, end([some], 17));
    await sends("an end in another order", 409, end([others, some], 137));
    await sends("an end that counts otherwise", 409, end([some, others], 136));
    await sends("an end with another part", 409, end([some, `${others} `], 137));
    await sends("the end of the cards", 200, all);
    await items(bench, "once the cards were sent");
    await kept(bench, "once the cards were sent");
    await sends("the same end again", 200, all);
    await sends("the same end with other spaces", 409, JSON.stringify(all, null, 1));
    await sends("another end of the cards", 409, end([], 0));
    await items(bench, "once they were sent again");

    await caughtUp(bench);
    request = await asking(bench, "the same cards", grants, dawns);
    await sends("some cards, later", 200, some, 0);
    await sends("the other cards, later", 200, others, 1);
    await sends("the end, later", 200, all);
    await items(bench, "once the same cards were sent");
    await kept(bench, "once the same cards were sent");

    request = await asking(bench, "cards seen at two times", grants, dawns);
    const early = cards([one(1)]);
    const late = cards([one(2)], { observedAt: "2026-12-31T23:59:58.000Z" });
    await sends("a card", 200, early, 0);
    await sends("a card seen at another time", 200, late, 1);
    await sends("an end of two times", 409, end([early, late], 2));
    await both(bench, expired);
    await compare.same("nothing is asked for", 200, (side) => current(grants[side]));
    await kept(bench, "once cards were seen at two times");
  });
}

/** Where one number has several rarities, the rarity says which Item it is. */
export async function rarities(bench: Bench) {
  const { compare } = bench;
  await beginning(bench, "the grant of an extension that sends rarities", async (grants) => {
    await prepare(bench, duels);
    const prints: readonly Print[] = [
      { name: "Dark Magician", number: "PDU-EN001", variant: "common" },
      { name: "Dark Magician", number: "PDU-EN001", variant: "ultra-rare" },
      { name: "Kuriboh", number: "PDU-EN002", variant: "quarter-century-secret-rare" },
      { name: "Blue-Eyes (Alternate)", number: "PDU-EN003", variant: "rare" },
    ];
    for (const [n, print] of prints.entries()) await printed(bench, 400 + n, print, duels);
    const body = cards(
      [
        one(4_001, { productName: "Dark Magician", number: "PDU-EN001", rarityName: "Common / Short Print" }),
        one(4_002, { productName: "Dark Magician (Ultra Rare)", number: "pdu-en001", rarityName: "Ultra Rare" }),
        one(4_003, { productName: "Kuriboh", number: "PDU-EN002", rarityName: "Quarter Century  Secret-Rare" }),
        one(4_004, { productName: "Blue Eyes (Alternate) (rare)", number: "PDU-EN003", rarityName: "Rare" }),
        one(4_005, { productName: "Dark Magician", number: "PDU-EN001", rarityName: "Secret Rare" }),
        one(4_006, { productName: "Dark Magician", number: "PDU-EN001" }),
      ],
      duels.is,
    );
    const request = await asking(bench, "cards with rarities", grants, ofSet(duels));
    await compare.same("cards with rarities", 200, sending(grants, body, request.of, 0));
    await compare.same("the end of cards with rarities", 200, sending(grants, end([body], 6), request.of));
    await items(bench, "cards with rarities");
    await kept(bench, "cards with rarities");
  });
}

/** Each finish of a Pokemon card is an Item of its own, and several can be one product. */
export async function shared(bench: Bench) {
  const { compare } = bench;
  await beginning(bench, "the grant of an extension that sends finishes", async (grants) => {
    await prepare(bench, finishes);
    const prints: readonly Print[] = [
      { name: "Mew", number: "7", variant: "reverse-holo" },
      { name: "Mew", number: "7", variant: "standard" },
      { name: "Fearow \u03b4", number: "18", variant: "standard", has: [5_002] },
      { name: "Fearow \u03b4", number: "18", variant: "holofoil" },
      { name: "Ralts", number: "60", variant: "standard", since: [[linkedEvent, reference(5_003)]] },
      { name: "Ralts", number: "60", variant: "1st-edition" },
      { name: "Abra", number: "43", variant: "standard" },
      { name: "Abra", number: "43", variant: "shadowless" },
      { name: "Abra", number: "43", variant: "1st-edition" },
      { name: "Amoonguss", number: "11", variant: "standard" },
      { name: "Amoonguss", number: "11", variant: "poke-ball" },
      { name: "Hoppip", number: "12", variant: "reverse-holo" },
      { name: "Bidoof", number: "13", variant: "standard" },
      { name: "Bidoof", number: "13", variant: "reverse-holo" },
      { name: "Eevee", number: "14", variant: "standard", has: [5_010] },
      { name: "Eevee", number: "14", variant: "reverse-holo" },
      { name: "Eevee", number: "PR14", variant: "standard", since: [[linkedEvent, reference("product:5010:foil")]] },
      { name: "Zubat", number: "15", variant: "standard", since: [[linkedEvent, reference(5_999)]] },
      { name: "Paras", number: "16", variant: "standard", has: [5_998] },
      { name: "Snom", number: "17", variant: "reverse-holo", has: [5_013] },
      { name: "Snom", number: "17", variant: "standard" },
      { name: "Flab\u00e9b\u00e9", number: "SV1", variant: "holofoil", has: [5_014, "product:5014:foil"] },
      { name: "Onix", number: "19", variant: "standard", has: [5_015] },
      { name: "Onix", number: "GYM19", variant: "standard", since: [[linkedEvent, reference(5_015)]] },
      { name: "Gloom", number: "20", variant: "standard" },
      { name: "Gloom", number: "20", variant: "standard" },
      { name: "Tepig", number: "21", variant: "standard" },
    ];
    for (const [n, print] of prints.entries()) await printed(bench, 500 + n, print, finishes);
    // One that waits for its Item, one that was refused, and a second finish of one Item.
    const hoppip = { name: "Hoppip", number: "012", variant: "standard" };
    const tepig = { name: "Tepig", number: "21", variant: "reverse-holo" };
    await add(bench, "catalog_merge_candidates", [
      candidate("hoppip", hoppip, finishes, null),
      { ...candidate("mew", { name: "Mew", number: "7", variant: "shadowless" }, finishes, null), status: "rejected" },
      candidate("tepig", tepig, finishes, made(526)),
    ]);

    const body = cards(
      [
        one(5_001, { productName: "Mew - 007/101", number: "007/101" }),
        one(5_002, { productName: "Fearow (Delta Species)", number: "018/101" }),
        one(5_003, { productName: "Ralts (060)", number: "060/101" }),
        one(5_004, { productName: "Abra", number: "043/101", rarityName: "Common" }),
        one(5_005, { productName: "Amoonguss", number: "011/101" }),
        one(5_006, { productName: "Amoonguss (Poke Ball Pattern)", number: "011/101" }),
        one(5_007, { productName: "Hoppip", number: "012/101" }),
        one(5_008, { productName: "Bidoof", number: "013/101" }),
        one(5_009, { productName: "Bidoof (Reverse Holofoil)", number: "013/101" }),
        one(5_010, { productName: "Eevee", number: "014/101" }),
        one(5_011, { productName: "Zubat", number: "015/101" }),
        one(5_012, { productName: "Paras", number: "016/101" }),
        one(5_013, { productName: "Snom", number: "017/101" }),
        one(5_014, { productName: "Flabebe (Full Art)", number: "SV01/SV94" }),
        one(5_015, { productName: "Onix", number: "019/101" }),
        one(5_016, { productName: "Gloom", number: "020/101" }),
        one(5_017, { productName: "Tepig", number: "021/101" }),
        one(5_018, { productName: "Mew (Prerelease) [Staff]", number: "007/101" }),
        one(5_019, { productName: "Mewtwo", number: "007/101" }),
        one(5_020, { productName: "Pidgey", number: "099/101" }),
        one(5_021, { productName: "Pidgey" }),
      ],
      finishes.is,
    );
    const all = end([body], 21);
    const round = async (name: string) => {
      const request = await asking(bench, name, grants, ofSet(finishes));
      await compare.same(`${name}, their part`, 200, sending(grants, body, request.of, 0));
      await compare.same(`${name}, their end`, 200, sending(grants, all, request.of));
      await items(bench, name);
      await kept(bench, name);
    };
    await round("cards with finishes");
    await round("the same finishes before the read model has them");
    await caughtUp(bench);
    // The one that waited has its Item now.
    await printed(bench, 540, hoppip, finishes);
    await round("the same finishes once one more has its Item");
  });
}

/** What is told from storage may have its members in another order. */
const sorted = (text: string) =>
  JSON.stringify(Object.entries(JSON.parse(text) as Row).sort(([a], [b]) => (a < b ? -1 : 1)));

/** What fails leaves nothing of it, and of many equal answers one is kept. */
export async function unlinked(bench: Bench) {
  const { compare, databases } = bench;
  await beginning(bench, "the grant of an extension whose cards cannot be kept", async (first) => {
    let grants = first;
    await printed(bench, 300, { name: "Sanji", number: "OP03-001" });
    await printed(bench, 301, { name: "Ace", number: "OP03-002" });
    const body = cards([
      one(3_001, { productName: "Sanji", number: "OP03-001" }),
      one(3_002, { productName: "Ace", number: "OP03-002" }),
    ]);
    const all = end([body], 2);
    const request = await asking(bench, "cards that cannot be kept", grants, dawns);
    const sends = (name: string, status: number, sent: unknown, place?: number) =>
      compare.same(name, status, sending(grants, sent, request.of, place));
    const caught = (table: string, when: string, isLate: boolean, change = "INSERT"): Caught =>
      isLate
        ? { table, kind: "CONSTRAINT", on: `AFTER ${change} ON ${table} DEFERRABLE INITIALLY DEFERRED`, when }
        : { table, on: `BEFORE ${change} ON ${table}`, when };
    const broken = async (name: string, write: Caught, sent: unknown, place?: number) => {
      const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "catalog"), true, write)));
      await sends(name, 503, sent, place);
      for (const drop of undo) await drop();
      await items(bench, name);
      await kept(bench, name);
    };
    const lost = async (name: string, write: Caught, sent: unknown, place?: number) => {
      await strike(bench, "catalog", name, sending(grants, sent, request.of, place)("native"), write, false);
      await believe(bench);
      await align(bench, "catalog");
    };
    const crowd = async (name: string, sent: unknown, place?: number) => {
      const many = await Promise.all(
        [0, 1, 2, 3, 4, 5].map(() => compare.ask(sending(grants, sent, request.of, place))),
      );
      for (const side of sides) {
        const told = new Set(many.map((answers) => `${answers[side].status} ${sorted(answers[side].text)}`));
        compare.note(
          `${name}, ${side}`,
          told.size === 1 && many[0]![side].status === 200 ? null : [...told].join(", "),
        );
      }
      await items(bench, name);
      await kept(bench, name);
    };

    await broken("a part that cannot be written", caught(held, "true", false), body, 0);
    await broken("a part whose commit fails", caught(held, "true", true), body, 0);
    await lost("a part that is lost", caught(held, "true", false), body, 0);
    await crowd("many equal parts", body, 0);

    const links = `NEW.event_type = '${linkedEvent}'`;
    await broken("links that cannot be written", caught("event_store_events", links, false), all);
    await broken("links whose commit fails", caught("event_store_events", links, true), all);
    await broken("an end that cannot be written", caught(requests, "NEW.closed_at IS NOT NULL", false, "UPDATE"), all);
    await lost("an end that is lost", caught("event_store_events", links, false), all);
    await crowd("many equal ends", all);

    grants = await make(bench, "the grant of another extension");
    await sends("the same end with another grant", 409, all);
  });
}
