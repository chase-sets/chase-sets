import { createHash } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Answer, AskOf, Commits, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as identity from "./identity-attempts";
import { policyKey } from "./marketplace-fixtures";
import { appendListing, contextOf, created, type Told } from "./marketplace-histories";
import { inForce } from "./marketplace-offer-changes";
import { held, schedule } from "./marketplace-previews";
import { address, listing, locks, ownWords, photo, photoId, type Row } from "./marketplace-words";
import { day } from "./times";

/** Who has the cards. Nobody else's stock is changed here. */
export const seller = "stranger";
export const account = accounts[seller];
export const shop = id("loc", 901);
/** The card, and one whose schema nobody knows. */
export const card = id("cat", 901);
export const unknownCard = id("cat", 902);
export const connection = "chn_parity_shop";
export const binding = "ebs_parity_shop";
export const doors = [
  ["front", "back"],
  ["back", "front"],
] as const satisfies readonly (readonly [Door, Door])[];

const companies = { psa: "PSA", cgc: "CGC", bgs: "BGS" } as const;
const grades = { ten: "10", half: "9.5", nine: "9", eight: "8" } as const;
export type Company = keyof typeof companies;
export type Grade = keyof typeof grades;
/** All a card can be. One company gives no halves. */
export const choices = (Object.keys(companies) as Company[]).flatMap((company) =>
  (Object.keys(grades) as Grade[])
    .filter((grade) => company !== "psa" || grade !== "half")
    .map((grade) => [company, grade] as const),
);
/** One nobody measured, so that no draft can be made of it. */
export const unmeasured = ["cgc", "eight"] as const;

const ofSlab = [{ dimensionId: "form", optionIds: ["slab"] }];
const schema = {
  canonicalDimensionOrder: ["form", "company", "grade"].map((dimensionId) => ({ dimensionId })),
  dimensions: [
    {
      dimensionId: "form",
      dimensionName: "Form",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "raw", label: "Raw" },
        { optionId: "slab", label: "Graded" },
      ],
    },
    {
      dimensionId: "company",
      dimensionName: "Grading Company",
      required: true,
      appliesWhen: ofSlab,
      allowedOptions: Object.entries(companies).map(([optionId, label]) => ({ optionId, label })),
    },
    {
      dimensionId: "grade",
      dimensionName: "Grade",
      required: true,
      appliesWhen: ofSlab,
      allowedOptions: Object.entries(grades).map(([optionId, label]) => ({
        optionId,
        label,
        ...(optionId === "half" ? { appliesWhen: [{ dimensionId: "company", optionIds: ["cgc", "bgs"] }] } : {}),
      })),
    },
  ],
} as const;
export const product = (company: Company, grade: Grade, of: string = card) =>
  `${of}::form:slab|company:${company}|grade:${grade}`;
const selected = (company: Company, grade: Grade) => [
  { dimensionId: "form", optionId: "slab" },
  { dimensionId: "company", optionId: company },
  { dimensionId: "grade", optionId: grade },
];
const measure = (company: Company, grade: Grade): Row => ({
  catalogItemId: card,
  productId: product(company, grade),
  selectedOptions: selected(company, grade),
  measureVersion: "1",
  ...{ unitLengthInches: 5.4, unitWidthInches: 3.2, unitHeightInches: 0.3, unitWeightOunces: 2.1 },
  physicalFlags: [],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
});

export type Ids = Readonly<Record<Side, string>>;
export const both = (one: string): Ids => ({ typescript: one, native: one });
const idsOf = (of: string | Ids) => (typeof of === "string" ? both(of) : of);

const known = new WeakSet<Bench>();
/** What a seller is charged is in force, and there are two cards, a place and an eBay account. */
export async function begin(bench: Bench) {
  if (known.has(bench)) return;
  known.add(bench);
  await held(bench, [schedule(1)]);
  await inForce(bench, policyKey, null);
  for (const side of sides) {
    const on = (context: "inventory" | "marketplace" | "channels") => bench.databases.on(side, context);
    for (const [of, title, product_schema] of [
      [card, "Dragonite", schema],
      [unknownCard, "Nobody knows", null],
    ] as const)
      await insert(on("inventory"), "inventory_catalog_items", {
        catalog_item_id: of,
        title,
        subtitle: product_schema && "Fossil",
        status: "active",
        product_schema,
        updated_at: "2026-11-01T00:00:00.000Z",
      });
    const measured = choices.filter((one) => one.join() !== unmeasured.join());
    await insert(on("marketplace"), "marketplace_catalog_items", {
      catalog_item_id: card,
      title: "Dragonite",
      language_code: "en",
      status: "active",
      product_measure_snapshots: JSON.stringify(measured.map(([company, grade]) => measure(company, grade))),
    });
    await createPostgresEventStore({ pool: on("inventory") }).appendToStream({
      streamId: `inventory.storage-location-${shop}`,
      expectedVersion: "no_stream",
      context: contextOf(account),
      events: [
        {
          eventType: "inventory.storage-location.created",
          payload: {
            storageLocationId: shop,
            accountId: account,
            name: "Shelf",
            description: null,
            shipFromCode: "SF-9",
            shipFromAddress: address,
          } as never,
        },
      ],
    });
    await insert(on("channels"), "channel_connections", connected(connection, "ebay"));
    await insert(on("channels"), "channels_ebay_seller_bindings", {
      binding_id: binding,
      account_id: account,
      environment: "sandbox",
      subject_fingerprint: `v1:ebay-subject-root-v1:${"a".repeat(64)}`,
      subject_key_id: "key",
      iv: "\\x000000000000000000000000",
      ciphertext: "\\x00",
      tag: `\\x${"00".repeat(16)}`,
      current_connection_id: connection,
      credential_reference: "ref_parity",
      capabilities: "[]",
    });
  }
  await bench.sync();
}
/** A connection of the seller's. */
export const connected = (connection_id: string, provider_key: string): Row => ({
  connection_id,
  account_id: account,
  provider_key,
  environment: "sandbox",
  status: "active",
  created_at: "2026-12-01T00:00:00Z",
  created_at_instant: "2026-12-01T00:00:00Z",
  projection_updated_at: "2026-12-01T00:00:00Z",
  last_stream_version: 1,
});

/** What was paid for so many. */
export const receipt = (change: Row = {}, quantity = 1): Row => ({
  quantity,
  status: "actual",
  currencyCode: "USD",
  totalCents: String(1_234 * quantity),
  allocation: [{ unitCents: "1234", quantity }],
  ...change,
});
export const unpaid = (quantity = 1) =>
  receipt({ status: "unknown", currencyCode: null, totalCents: null, allocation: [] }, quantity);
export const bought = (source = "seller-supplied", occurredAt = "2026-03-01T00:00:00.000Z"): Row => ({
  kind: "occurred",
  occurredAt,
  source,
});

/** How many items and listings were made here. Each has a number of its own. */
let made = 20_000;
let numbered = 40_000_000;
/** A certification number no other card has. */
export const fresh = () => String((numbered += 1));

type Stock = Readonly<{
  company?: Company;
  grade?: Grade;
  number?: string | null;
  /** What its first event says besides. */
  more?: Row;
  /** What became of it. */
  changes?: readonly Row[];
  /** What was paid after all: of which of its events with a receipt, and what. */
  costs?: readonly (readonly [entry: number, receipt: Row])[];
}>;
/** A graded card in stock, as both sides' events tell it. */
export async function slabbed({ databases }: Bench, one: Stock = {}): Promise<string> {
  const { company = "psa", grade = "nine", number = fresh(), more = {}, changes = [], costs = [] } = one;
  const item = id("inv", (made += 1));
  const context = contextOf((more.accountId as string | undefined) ?? account);
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
    const stored = await store.appendToStream({
      streamId: `inventory.item-${item}`,
      expectedVersion: "no_stream",
      context,
      events: [
        [
          "created",
          {
            itemId: item,
            accountId: account,
            catalogItemId: card,
            productId: product(company, grade),
            selectedOptions: selected(company, grade),
            gradedCard: {
              gradingCompany: companies[company],
              grade: grades[grade],
              certificationNumber: number,
              population: null,
              conditionDescriptors: [],
            },
            storageLocationId: shop,
            totalQuantity: 1,
            acquisitionCostAmount: null,
            acquisitionCostCurrencyCode: null,
            acquisitionOccurrence: { kind: "unknown" },
            ...more,
          },
        ] as const,
        ...changes.map((change) => ["adjusted", { itemId: item, reason: "Counted", ...change }] as const),
      ].map(([kind, payload]) => ({ eventType: `inventory.item.${kind}`, payload: payload as never })),
    });
    const entries = stored.filter(({ payload }) => "receipt" in payload).map(({ eventId }) => eventId as string);
    // The one that was corrected last is what the next one corrects.
    const latest = [...entries];
    for (const [version, [entry, paid]] of costs.entries()) {
      const [made] = await store.appendToStream({
        streamId: `inventory.receipt-cost-${item}`,
        expectedVersion: version || "no_stream",
        context,
        events: [
          {
            eventType: "inventory.receipt.cost-corrected",
            payload: {
              itemId: item,
              receiptId: entries[entry],
              correctsEntryId: latest[entry],
              reason: "Counted again",
              receipt: paid,
            } as never,
          },
        ],
      });
      latest[entry] = made!.eventId;
    }
  }
  return item;
}
/** Keeps some of an item for the seller. */
export async function kept({ databases }: Bench, item: string, more: Row = {}) {
  const hold = id("hld", (made += 1));
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStream({
      streamId: `inventory.hold-${hold}`,
      expectedVersion: "no_stream",
      context: contextOf(account),
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: hold,
            accountId: account,
            itemId: item,
            quantity: 1,
            reason: "Kept",
            notes: null,
            purpose: "manual",
            sourceRef: null,
            expiresAt: null,
            ...more,
          } as never,
        },
      ],
    });
}

/** Photos are numbered through all listings, so that each has a name of its own. */
let shown = 7_000;
export const photos = (count: number) => Array.from({ length: count }, () => (shown += 1));
/** A photo of a listing with its files, of which only those that a listing has today. */
function pictured(of: number, n: number, change: Row): Row {
  const old = photo(of, n, { altText: "The front", capturedAt: "2026-10-31T00:00:00.000Z", ...change });
  const set = old.assetSet as Row;
  const variants = (set.variants as readonly Row[]).slice(0, 3);
  return { ...old, assetSet: { ...set, sourceHash: "ab".repeat(32), variants } };
}
const filesOf = (one: Row) => {
  const { source, variants } = one.assetSet as Readonly<{ source: Row; variants: readonly Row[] }>;
  return [source, ...variants].map(({ storageKey }) => String(storageKey));
};
type Listing = Readonly<{
  /** What became of it, by the number it has. */
  told?: (n: number) => readonly Told[];
  more?: Row;
  /** Its photos, and what is special about some. */
  photos?: readonly number[];
  change?: Readonly<Record<number, Row>>;
  /** Of which photos the bucket has lost a file. */
  lost?: readonly number[];
  /** Whether Channels has heard of its end. */
  isHeard?: boolean;
}>;
/** A listing of a card, and its end as Channels knows it already unless it is not to. */
export async function offered({ databases, pictures }: Bench, item: string, one: Listing = {}): Promise<string> {
  const n = (made += 1);
  const { told = () => [], more = {}, photos: numbers = [], change = {}, lost = [], isHeard = true } = one;
  const evidence = numbers.map((at) => pictured(n, at, change[at] ?? {}));
  for (const [at, of] of evidence.entries())
    for (const [which, key] of filesOf(of).entries())
      if (which > 0 || !lost.includes(numbers[at]!))
        pictures.keep(key, { body: Buffer.alloc(1_000, `${numbers[at]} ${which} `), type: "image/webp" });
  const first = created(n, {
    accountId: account,
    inventoryItemId: item,
    catalogItemId: card,
    productId: product("psa", "nine"),
    selectedOptions: selected("psa", "nine"),
    gradedCard: { gradingCompany: "PSA", grade: "9", certificationNumber: null },
    quantityCap: 1,
    feeLocks: [{ ...locks[0], unitCount: 1 }],
    evidence,
    ...more,
  });
  for (const side of sides)
    await appendListing(
      databases.on(side, "marketplace"),
      n,
      [first, ...told(n)],
      (more.accountId as string) ?? account,
    );
  if (isHeard) await heard({ databases }, listing(n), item);
  return listing(n);
}
/** Channels knows that a listing ended. */
export async function heard({ databases }: Pick<Bench, "databases">, one: string | Ids, item: string | Ids) {
  for (const side of sides)
    await insert(databases.on(side, "channels"), "channels_listing_publication_facts", {
      listing_id: idsOf(one)[side],
      account_id: account,
      inventory_item_id: idsOf(item)[side],
      catalog_item_id: card,
      quantity_cap: 1,
      selected_options: "[]",
      selected_option_key: "",
      listing_status: "withdrawn",
      updated_at: "2026-12-01T00:00:00Z",
      listing_stream_version: 9,
    });
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The id of what is made of other things, the same each time. */
function derived(prefix: string, ...parts: readonly string[]) {
  const named = JSON.stringify(["slab-correction", prefix, ...parts]);
  const digest = createHash("sha256").update(named).digest().subarray(0, 26);
  return `${prefix}_${[...digest].map((byte, n) => alphabet[byte & (n === 0 ? 7 : 31)]).join("")}`;
}
/** The draft that is made of a listing for an item, and the photos it gets. */
export const draftOf = (item: string, source: string) => derived("lst", item, source);
const copiesOf = (draft: string, numbers: readonly number[]) => numbers.map((n) => derived("lpho", draft, photoId(n)));

export const view = (bench: Bench, of: string | Ids, name: "" | "/draft" = "") => {
  const ids = idsOf(of);
  return (side: Side) => bench.at(`/items/${ids[side]}/slab-correction${name}`, seller);
};
export const remake = (bench: Bench, of: string | Ids) => (side: Side) => ({
  ...view(bench, of, "/draft")(side),
  method: "POST",
});
export const details = (company: string, grade: string, number: string | null = null): Row => ({
  companyOptionId: company,
  gradeOptionId: grade,
  certificationNumber: number,
});
export const correct = (bench: Bench, of: string | Ids, body: unknown) => (side: Side) => ({
  ...view(bench, of)(side),
  method: "POST",
  ...(body === undefined ? {} : { body }),
});

type Listed = Readonly<{ listingId: string | null; unfinished: boolean }>;
type Result = Readonly<{ outcome: string; reason?: string; itemId?: string; listing?: Listed }>;
const read = <Body>(answer: Answer): Partial<Body> => {
  try {
    return answer.json<Body>();
  } catch {
    return {};
  }
};
const counted = (bench: Bench) =>
  Promise.all(
    sides.flatMap((side) => [identity.events(bench, side, "inventory"), identity.events(bench, side, "marketplace")]),
  );
/** Runs what stores so many events on each side: of stock, and of listings. */
export async function storing<Value>(
  bench: Bench,
  name: string,
  [stock, listings]: readonly [stock: number, listings: number],
  run: () => Promise<Value>,
): Promise<Value> {
  const before = await counted(bench);
  const result = await run();
  const more = (await counted(bench)).map((count, n) => count - before[n]!);
  const right = [stock, listings, stock, listings];
  bench.compare.note(name, more.join() === right.join() ? null : `stored ${more.join()}, not ${right.join()}`);
  return result;
}
const is = ({ compare }: Bench, name: string, told: unknown, right: unknown) =>
  compare.note(name, JSON.stringify(told) === JSON.stringify(right) ? null : `is ${JSON.stringify(told)}`);

type Brings = Readonly<{
  /** The listing a draft is made of, or was. */
  source?: string | Ids;
  /** The photos it gets. */
  photos?: readonly number[];
  /** The listing that is told where no draft is made. */
  open?: string;
  isUnfinished?: boolean;
  /** How many events there are of stock and of listings. */
  stored?: readonly [stock: number, listings: number];
  door?: Door;
  commits?: Commits;
  /** Whether the same request is told the same once more. */
  isRepeated?: boolean;
}>;

/** What each side's draft has in the bucket, by the name of the file. */
function bucketOf({ pictures }: Bench, draft: string, numbers: readonly number[]) {
  const begins = copiesOf(draft, numbers).map((of) => `marketplace/listings/${draft}/${of}/`);
  const found = pictures.made().filter(({ key }) => key.startsWith(`marketplace/listings/${draft}/`));
  const told = found.map(({ key, about }) => {
    const of = begins.findIndex((begin) => key.startsWith(begin));
    return `${of} ${key.split("/").at(-1)} ${about}`;
  });
  return told.sort();
}

/** One answer with the draft of each side, and the same request again at either host. */
async function brought(
  bench: Bench,
  name: string,
  ask: AskOf,
  brings: Brings,
  itemOf: (answer: Answer, side: Side) => string | undefined,
  listedOf: (answer: Answer) => unknown,
) {
  const { photos: numbers = [], open = null, isUnfinished = false, stored = [0, 0] } = brings;
  const { door = "front", commits, isRepeated = true } = brings;
  const source = brings.source === undefined ? undefined : idsOf(brings.source);
  const hashOf = (answer: Answer, side: Side) => {
    const item = itemOf(answer, side);
    if (!source || !item) return [];
    const draft = draftOf(item, source[side]);
    return [draft, ...copiesOf(draft, numbers)];
  };
  // What each event of a draft is called is made of its id, so the events themselves are compared after it.
  const how = { hashOf, commits, counts: source !== undefined };
  const check = (title: string, answers: Readonly<Record<Side, Answer>>) => {
    for (const side of sides) {
      const item = itemOf(answers[side], side);
      const listingId = source && item && !isUnfinished ? draftOf(item, source[side]) : open;
      is(bench, `${title}, ${side}`, listedOf(answers[side]), { listingId, unfinished: isUnfinished });
    }
  };
  const answers = await storing(bench, name, stored, () => bench.compare.same(name, 200, ask, { ...how, door }));
  check(name, answers);
  if (source && !isUnfinished && numbers.length > 0) {
    const [typescript, native] = sides.map((side) =>
      bucketOf(bench, draftOf(itemOf(answers[side], side) ?? "", source[side]), numbers),
    );
    is(bench, `the files of ${name}`, native, typescript);
    // A photo that lost a file leaves the others behind, which nothing names.
    const named = native!.filter((file) => !file.startsWith("-1 ")).length;
    bench.compare.note(`the files of ${name}`, named === 4 * numbers.length ? null : `are ${named}`);
  }
  if (isRepeated)
    for (const again of ["back", "front"] as const) {
      const title = `${name}, again at the ${again}`;
      const more = await storing(bench, title, [0, 0], () =>
        bench.compare.same(title, 200, ask, { ...how, door: again }),
      );
      for (const side of sides)
        bench.compare.note(title, more[side].text === answers[side].text ? null : `is told ${more[side].text}`);
    }
  return answers;
}

/** A card that is corrected, and the item it is then on each side. */
export async function corrected(bench: Bench, name: string, ask: AskOf, brings: Brings = {}): Promise<Ids> {
  const itemOf = (answer: Answer) => read<Result>(answer).itemId;
  const right = { stored: [2, 0] as const, ...brings };
  const answers = await brought(bench, name, ask, right, itemOf, (answer) => read<Result>(answer).listing);
  for (const side of sides) is(bench, `${name}, ${side}`, read<Result>(answers[side]).outcome, "corrected");
  return { typescript: itemOf(answers.typescript) ?? "none", native: itemOf(answers.native) ?? "none" };
}
/** A draft that is made, or found, of a card that is corrected. */
export async function drafted(bench: Bench, name: string, of: string | Ids, brings: Brings = {}) {
  const ids = idsOf(of);
  return brought(bench, name, remake(bench, of), brings, (_, side) => ids[side], read<Listed>);
}

/**
 * Refused by both for the same reason. Nothing is stored but the end of so many listings, and what others store of the
 * stock meanwhile.
 */
export async function refusedFor(
  bench: Bench,
  name: string,
  ask: AskOf,
  reason: string,
  {
    door = "front",
    ended = 0,
    others = 0,
    itemId,
  }: Readonly<{ door?: Door; ended?: number; others?: number; itemId?: Ids }> = {},
) {
  const answers = await storing(bench, name, [others, ended], () => bench.compare.same(name, 200, ask, { door }));
  for (const side of sides)
    is(bench, `${name}, ${side}`, read<Result>(answers[side]), {
      outcome: "refused",
      reason,
      ...(itemId ? { itemId: itemId[side] } : {}),
    });
}

/** What a seller sees of a card, with this in it on each side. */
export async function seen(
  bench: Bench,
  name: string,
  of: string | Ids,
  right: Row | ((side: Side) => Row) = {},
  door: Door = "front",
) {
  const answers = await bench.compare.same(name, 200, view(bench, of), { door });
  for (const side of sides) {
    const told = read<Row>(answers[side]);
    for (const [part, value] of Object.entries(typeof right === "function" ? right(side) : right))
      is(bench, `${part} of ${name}, ${side}`, told[part], value);
  }
  return answers;
}

/** How long ago something was, the same on both sides. */
export const before = (milliseconds: number) => new Date(Date.now() - milliseconds).toISOString();
/** What no log may hold of a card. */
export const unlogged = [ownWords, "Counted again", "Dragonite"] as const;
export const longAgo = () => before(2 * day);
