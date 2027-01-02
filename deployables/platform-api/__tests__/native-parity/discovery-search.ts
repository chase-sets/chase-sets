import type { Bench } from "./bench";
import { id, insert } from "./callers";
import type { Answers } from "./compare";
import { sides } from "./databases";
import { items as known } from "./discovery-fixtures";
import { editionItems, editionSections, editionSet, many, searched } from "./discovery-search-fixtures";

type Lines = readonly Readonly<Record<string, unknown>>[];

const item = (n: number) => id("cit", n);
export const suggest = (query: string) => `/items/suggest?${query}`;
export const preview = (query = "") => `/items/bulk-cart-preview?${query}`;
export const printings = (...ids: readonly string[]) => `/items/card-variants?catalogItemIds=${ids.join(",")}`;
export const alike = (reference: string, query = "") => `/items/${reference}/similar?${query}`;
export const pikachu = item(searched.pikachu);

/** What was expected of an answer that is the same on both sides. */
function expected(
  { compare }: Bench,
  name: string,
  { native }: Answers,
  wanted: string,
  tell: (body: never) => string,
) {
  if (native.status !== 200) return;
  const told = tell(native.json());
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
}

export async function suggestions(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, count] of [
    ["q=pika", 2],
    ["q=+PIKA++", 2],
    ["q=pikachu%20mouse", 0],
    ["q=scarlet+tr", 1],
    // What stands for another word, and a set's code beside a number.
    ["q=zard", 1],
    ["q=etb", 1],
    ["q=cel+020/189", 1],
    ["q=cel+02", 1],
    ["q=nothing+020", 0],
    ["q=020/189", 1],
    ["q=%E3%82%B6%E3%83%BC%E3%83%89", 1],
    ["q=%C3%A9cl", 1],
    ["q=wartortle", 1],
    ["q=pikachu+of+old", 0],
    ["q=m", 8],
    ["q=many&limit=3", 3],
    ["q=many&limit=0", 1],
    ["q=many&limit=-2", 1],
    ["q=many&limit=99", 8],
    ["q=many&limit=ten", 8],
    ["q=many&limit=", 8],
    ["q=many&limit=2junk", 2],
    [`q=many&limit=${"9".repeat(400)}`, 8],
    ["q=many&limit=1&limit=3", 1],
    ["q=many&l%69mit=1&limit=3", 3],
    ["q=pika&q=many", 2],
    ["%71=many&q=pika", 2],
    ["%71=pika&%71=many", 2],
    ["q&%71=pika", 0],
    ["q=", 0],
    ["q=+%09", 0],
    ["q=%21%3F", 0],
    ["", 0],
    ["query=pika", 0],
    ["q=pi%00ka", 0],
    ["q=pika%ZZ", 0],
    ["q=many+%FF", 0],
    ["q='many'+%GZ", 0],
    ["q='); DROP".replaceAll(" ", "+"), 0],
    ["q=many:*%7Cpika", 0],
    [`q=${"many+".repeat(40)}`, 8],
    [`q=${encodeURIComponent("\u{1f409}".repeat(79) + "many")}`, 8],
  ] as const) {
    const name = `suggestions for ${query.slice(0, 60)}`;
    const answers = await compare.same(name, 200, at(suggest(query), "nobody"));
    expected(bench, name, answers, `${count},${count}`, (told: Readonly<{ items: Lines; count: number }>) =>
      [told.items.length, told.count].join(),
    );
  }
}

const form = (option: string) => `dimension.dim_form=${option}`;
const [raw, slab] = [form("opt_raw"), form("opt_slab")];
const ten = "dimension.dim_grade=opt_ten";
const gold = "dimension.dim_label=opt_gold";

const all = many + 10;
/** Searches, with how many of what they find would go in a cart, how many would not, and how many there are. */
export const carts = [
  ["", 198, 2, all],
  ["search=pikachu", 0, 2, 2],
  [`search=pikachu&${raw}`, 2, 0, 2],
  [`search=pikachu&${form("+opt_raw+")}&${raw}`, 2, 0, 2],
  [`search=pikachu&${slab}`, 0, 1, 1],
  [`${slab}&${ten}`, 1, 0, 1],
  [`${ten}&${slab}&${gold}`, 1, 0, 1],
  [`${slab}&dimension.dim_grade=opt_nine&${gold}`, 0, 1, 1],
  [`${raw}&${ten}`, 1, 0, 1],
  [`${raw}&${gold}`, 0, 1, 1],
  [`${raw}&${slab}`, 0, 2, 2],
  [ten, 0, 1, 1],
  [`${raw}&dimension.dim_finish=opt_blank`, 0, 1, 1],
  ["search=blastoise", 0, 1, 1],
  ["dimension.dim_odd=opt_odd", 1, 0, 1],
  ["dimension.=opt_raw&dimension.dim_form=", 198, 2, all],
  ["category=pokemon", 3, 2, 5],
  ["category=Pok%C3%A9mon&category=cards", 0, 3, 3],
  ["c%61tegory=sealed", 1, 0, 1],
  [`category=${encodeURIComponent('"],["')}`, 0, 0, 0],
  ["tag=fire", 1, 1, 2],
  ["tag=many", 200, 0, many],
  ["blueprintId=blu_nobody_knows", 1, 0, 1],
  ["language=ja", 1, 0, 1],
  ["field.fld_rarity=+RARE+", 0, 1, 1],
  ["field.fld_rarity=rare&field.fld_rarity=common", 0, 2, 2],
  ["field.fld_rarity=rare&field.fld_other=rare", 0, 0, 0],
  [`field.fld_rarity=rare&field.fld_rarity=${"x".repeat(600)}`, 0, 1, 1],
  ["reference.set=ref-sv1", 0, 3, 3],
  ["reference.set=ref-sv1&reference.set=ref-other&field.fld_rarity=common", 0, 1, 1],
  ["marketActivity=listings", 0, 2, 2],
  ["marketActivity=offers", 0, 0, 0],
  ["marketActivity=any", 0, 2, 2],
  [`marketActivity=listings&${slab}`, 0, 1, 1],
  ["marketActivity=sold&search=pikachu", 0, 2, 2],
  ["priceMin=1&priceMax=10", 0, 1, 1],
  ["priceMin=+0.50+&priceMax=0.5", 0, 1, 1],
  ["priceMin=01&search=pikachu", 0, 2, 2],
  [`priceMin=10&${raw}`, 1, 0, 1],
  [`priceMax=10&${slab}`, 0, 1, 1],
  [`priceMax=10&${slab}&${ten}`, 0, 0, 0],
  ["inStock=true", 0, 1, 1],
  [`inStock=true&${raw}`, 2, 0, 2],
  ["inStock=1&search=pikachu", 0, 2, 2],
  ["tag=fire&sort=title_asc", 1, 1, 2],
  ["category=pokemon&sort=title_desc", 3, 2, 5],
  ["category=pokemon&sort=newest", 3, 2, 5],
  ["category=pokemon&sort=price_asc", 3, 2, 5],
  ["category=pokemon&sort=price_desc", 3, 2, 5],
  [`${raw}&sort=price_asc`, 2, 0, 2],
  [`${raw}&sort=price_desc&marketActivity=listings`, 2, 0, 2],
  ["search=pikachu&sort=newest", 0, 2, 2],
  ["search=pikachu&sort=relevance&cursor=x&offset=1&limit=1&includeTotal=false&status=draft&interpreted", 0, 2, 2],
  ["search=many+3", 37, 0, 37],
  ["search=zard", 0, 1, 1],
  ["search=etb", 1, 0, 1],
  ["search=cel+020/189", 0, 1, 1],
  ["search=020/189", 0, 1, 1],
  ["search=cel+20/189", 0, 0, 0],
  ["search=the+of", 0, 0, 0],
  ["search=%E3%82%B6%E3%83%BC%E3%83%89", 1, 0, 1],
  ["search=%22pikachu%22+-mouse", 0, 0, 0],
  ["search=se%61rch&search=pikachu", 0, 0, 0],
  ["se%61rch=pikachu&search=many", 0, 2, 2],
  [`search=${"pikachu+".repeat(40)}`, 0, 2, 2],
] as const;

export async function previews(bench: Bench) {
  const { compare, at } = bench;
  type Preview = Readonly<{ totalMatches: number; eligibleCount: number; skippedCount: number }>;
  for (const [query, lines, skipped, total] of carts) {
    const name = `a cart of ${query.slice(0, 70)}`;
    const answers = await compare.same(name, 200, at(preview(query), "nobody"));
    expected(bench, name, answers, [lines, skipped, total].join(), (told: Preview) =>
      [told.eligibleCount, told.skippedCount, told.totalMatches].join(),
    );
  }
  for (const query of ["search=a%00b", "tag=a%00b", "language=a%00b"])
    await compare.same(`a cart of ${query}`, 500, at(preview(query), "nobody"));
}

export async function variants(bench: Bench) {
  const { compare, at } = bench;
  const { reversed, box, charizard, odd, hidden } = searched;
  const asked = [odd, pikachu, reversed, box, charizard, hidden].map((n) => (typeof n === "string" ? n : item(n)));
  const ids = (count: number) => Array.from({ length: count }, (_, n) => `cit_${n}`);
  for (const [name, path, count] of [
    ["the printings of a page's items", printings(...asked), 4],
    ["the printings of the same items", printings(`%20${pikachu}`, "", pikachu, "%EF%BB%BF"), 1],
    ["the printings of an item without one", printings(item(searched.native)), 0],
    ["the printings of nobody's items", printings("nothing", "%27"), 0],
    ["the printings of the first ones named", `${printings(pikachu)}&catalogItemIds=${item(reversed)}`, 1],
    [
      "the printings by a name nobody writes",
      printings(pikachu).replace("Items", "%49tems").replace("Ids", "%49ds"),
      1,
    ],
    ["the printings of as many as may be", printings(...ids(249), pikachu, "cit_1"), 1],
  ] as const) {
    const answers = await compare.same(name, 200, at(path, "nobody"));
    expected(bench, name, answers, String(count), (told: Readonly<{ items: Lines }>) => String(told.items.length));
  }
  for (const path of ["/items/card-variants", printings(), printings("", "%20"), printings(...ids(251))])
    await compare.same(`no printings for ${path.slice(0, 60)}`, 400, at(path, "nobody"));
  await compare.same("the printings of no text", 500, at(printings("a%00b"), "nobody"));
}

type Alike = Readonly<{ items: Lines; mode: string }>;
const modeAndCount = ({ mode, items }: Alike) => `${mode},${items.length}`;

export async function similar(bench: Bench) {
  const { compare, at } = bench;
  for (const [reference, query, wanted] of [
    [pikachu, "", "semantic,6"],
    ["searched-401", "limit=2junk", "semantic,2"],
    [pikachu, "limit=0", "semantic,1"],
    [pikachu, "limit=-4", "semantic,1"],
    [pikachu, "limit=99", "semantic,6"],
    [pikachu, "limit=ten", "semantic,6"],
    [pikachu, "limit=", "semantic,6"],
    [pikachu, "limit=%EF%BB%BF%0A3", "semantic,3"],
    [pikachu, "limit=1&limit=3", "semantic,1"],
    [pikachu, "l%69mit=2&limit=3", "semantic,2"],
    [pikachu, `limit=${"9".repeat(400)}`, "semantic,6"],
    [item(searched.odd), "", "semantic,6"],
    [item(searched.tied), "", "semantic,6"],
    ["searched-403", "", "category,4"],
    ["searched-403", "limit=3", "category,3"],
    [item(searched.alone), "", "none,0"],
    ["many-1", "", "none,0"],
  ] as const) {
    const name = `items like ${reference} with ${query.slice(0, 40)}`;
    const answers = await compare.same(name, 200, at(alike(reference, query), "nobody"));
    expected(bench, name, answers, wanted, modeAndCount);
  }
  for (const reference of ["nothing", "searched-408", item(searched.hidden), item(known.rich), "Searched-401", "'--"])
    await compare.same(`items like ${reference}`, 404, at(alike(reference), "nobody"));
  for (const caller of ["owner", "agent", "unknown session"] as const)
    await compare.same(`items like one for ${caller}`, 200, at(alike(pikachu), caller));

  for (const setting of [" Off ", ""]) {
    await bench.restart({ DISCOVERY_SEARCH_EMBEDDINGS: setting });
    for (const [reference, wanted] of [
      [pikachu, "category,5"],
      [item(searched.odd), "none,0"],
    ] as const) {
      const name = `items like ${reference} by category alone with "${setting}"`;
      const native = await compare.alone(name, "native", at(alike(reference), "nobody"), "front", 200);
      const told = modeAndCount(native.json<Alike>());
      compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
    }
  }
  await bench.restart();
}

export async function sets(bench: Bench) {
  const { compare, at } = bench;
  type Page = Readonly<{ reference_record_id: string; game: string | null; item_count: number; items: Lines }>;
  const game = "Pok\u00e9mon TCG";
  type Pictured = Readonly<{ url: string }> | null;
  type Summary = Readonly<{
    slug: string;
    game: Readonly<{ name: string; logo: Pictured }> | null;
    item_count: number;
    logo: Pictured;
    symbol: Pictured;
  }>;
  const file = (picture?: Pictured) => picture?.url.split("/").at(-1);
  const every = await compare.same("every set", 200, at("/sets", "nobody"));
  expected(
    bench,
    "every set",
    every,
    `scarlet-violet,${game},3,sv1-logo.webp,sv1-symbol.webp,game-logo.webp;many-set,,${many},,,`,
    (told: { sets: readonly Summary[] }) =>
      ["scarlet-violet", "many-set"]
        .map((slug) => told.sets.find((set) => set.slug === slug))
        .map((set) =>
          [
            set?.slug,
            set?.game?.name,
            set?.item_count,
            file(set?.logo),
            file(set?.symbol),
            file(set?.game?.logo),
          ].join(),
        )
        .join(";"),
  );
  for (const [slug, found, named, count] of [
    ["scarlet-violet", "ref-sv1", game, 3],
    ["ref-sv1", "ref-sv1", game, 3],
    ["old-scarlet", "ref-sv1", game, 3],
    ["older-scarlet", "ref-sv1", game, 3],
    ["other-set", "ref-other", null, 0],
    ["empty-set", "ref-empty", null, 0],
    ["counted-set", "ref-counted", null, 0],
    ["many-set", "ref-many", null, many],
    ["step-0", "ref-step-0", null, 0],
    ["step-1", "ref-step-1", game, 0],
    ["base-set", "ref-0", null, 0],
    ["%C3%9Cnown", "ref-1", null, 0],
  ] as const) {
    const name = `the set ${slug}`;
    const answers = await compare.same(name, 200, at(`/sets/${slug}`, "nobody"));
    expected(bench, name, answers, [found, named, count, Math.min(count, 60)].join(), (told: Page) =>
      [told.reference_record_id, told.game, told.item_count, told.items.length].join(),
    );
  }
  for (const slug of [
    "a-series",
    "ref-series",
    "ref-retired",
    "retired-set",
    "draft-set",
    "lost-scarlet",
    "Scarlet-Violet",
    "'--",
    "nothing",
  ])
    await compare.same(`the set ${slug}`, 404, at(`/sets/${slug}`, "nobody"));
  await compare.same("a set that is part of null", 500, at("/sets/broken-set", "nobody"));
  await compare.same("an edition of a set with one alone", 404, at("/sets/scarlet-violet?edition=unlimited", "nobody"));
  await editions(bench);
}

/** A release printed in several editions, which both sides have for these questions only. */
async function editions(bench: Bench) {
  const { databases } = bench;
  const records = "discovery_search_catalog_reference_records";
  try {
    for (const side of sides) {
      const db = databases.on(side, "discovery");
      for (const row of [editionSet, ...editionSections]) await insert(db, records, row);
      for (const row of editionItems) await insert(db, "discovery_search_items", row);
    }
    await askedEditions(bench);
    await askedSections(bench);
  } finally {
    const ids = editionItems.map((row) => row.catalog_item_id);
    const sets = [editionSet, ...editionSections].map((row) => row.reference_record_id);
    for (const side of sides) {
      const db = databases.on(side, "discovery");
      await db.query("DELETE FROM discovery_search_items WHERE catalog_item_id = ANY($1::text[])", [ids]);
      await db.query(`DELETE FROM ${records} WHERE reference_record_id = ANY($1::text[])`, [sets]);
    }
  }
}

async function askedEditions(bench: Bench) {
  const { compare, at } = bench;
  type Edition = Readonly<{ key: string; item_count: number }>;
  type Page = Readonly<{ item_count: number; items: Lines; editions: readonly Edition[]; edition: Edition | null }>;
  const all = "1st-edition=2,shadowless=1,unlimited=3,1999-2000=1,error-cards=1,special-prints=1";
  for (const [query, edition, count] of [
    ["", undefined, 11],
    ["?edition=", undefined, 11],
    ["?edition&edition=unlimited", undefined, 11],
    ["?%65dition=shadowless", "shadowless", 1],
    ["?edition=1st-edition", "1st-edition", 2],
    ["?edition=1st%2Dedition&edition=unlimited", "1st-edition", 2],
    ["?edition=shadowless", "shadowless", 1],
    ["?other=1&edition=unlimited", "unlimited", 3],
    ["?edition=1999-2000", "1999-2000", 1],
    ["?edition=special-prints", "special-prints", 1],
    ["?edition=error-cards", "error-cards", 1],
  ] as const) {
    const name = `the editions of a set with "${query}"`;
    const answers = await compare.same(name, 200, at(`/sets/edition-set${query}`, "nobody"));
    expected(bench, name, answers, [all, edition, count, count].join(), (told: Page) =>
      [
        told.editions.map(({ key, item_count }) => `${key}=${item_count}`).join(),
        told.edition?.key,
        told.item_count,
        told.items.length,
      ].join(),
    );
  }
  for (const edition of ["fourth", "Unlimited", "1st%20Edition", "%27--"])
    await compare.same(`the edition ${edition}`, 404, at(`/sets/edition-set?edition=${edition}`, "nobody"));
}

/** The sections are named on the pages of their release and of each of them. */
async function askedSections(bench: Bench) {
  const { compare, at } = bench;
  type Part = Readonly<{ slug: string; name: string; item_count: number }>;
  type Page = Readonly<{ item_count: number; release: Readonly<{ slug: string }> | null; sections: readonly Part[] }>;
  const parts = "edition-gallery:Gallery=1,edition-vault:The vault=0";
  for (const [slug, count, release, sections] of [
    ["edition-set", 11, undefined, parts],
    ["edition-gallery", 1, "edition-set", parts],
    ["edition-vault", 0, "edition-set", parts],
    ["edition-beside", 0, undefined, ""],
    ["edition-lost", 0, undefined, ""],
  ] as const) {
    const name = `the sections on ${slug}`;
    const answers = await compare.same(name, 200, at(`/sets/${slug}`, "nobody"));
    expected(bench, name, answers, [count, release, sections].join(), (told: Page) =>
      [
        told.item_count,
        told.release?.slug,
        told.sections.map((part) => `${part.slug}:${part.name}=${part.item_count}`).join(),
      ].join(),
    );
  }
}
