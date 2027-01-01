import { accounts } from "./callers";
import { atOnce, type Bench } from "./bench";
import { trap } from "./collections-failures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { brokenPlace, eligibility, listingOf, scan, shownByCheck } from "./ebay-new-listings-seed";
import { connectionNames, connectionOf, type ConnectionName } from "./ebay-sellers-subject";

export const newListingsOf = (name: ConnectionName) => `/ebay/connections/${connectionOf(name)}/new-listings`;
/** What a seller wants at eBay. */
export const wants = (listings: unknown, more: object = {}): Omit<Ask, "path"> => ({
  method: "POST",
  body: { listings, ...more },
  headers: { "content-type": "application/json" },
});
const some = (...names: readonly string[]) => wants(names.map(listingOf));

const shop = () => ({ connectionId: connectionOf("shop"), accountId: accounts.owner });
type Told = Readonly<{
  needs: string | null;
  ready: { count: number; items: readonly { listingId: string; priceMinor: number | null }[] };
  waiting: { count: number };
  refused: { count: number };
  problems: readonly { problem: string; count: number }[];
  withoutPhoto: number;
}>;

export async function newListings(bench: Bench) {
  const { compare, at, databases } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}, name: ConnectionName = "shop") => at(newListingsOf(name), "owner", ask);
  /** What both say, in so many words that an empty answer is no agreement. */
  const shows = async (name: string, expected: string, ask = asks()) => {
    const { native } = await compare.same(name, 200, ask);
    const told = JSON.parse(native.text) as Told;
    const problems = told.problems.map(({ problem, count }) => `${problem} ${count}`).join(", ");
    const said = `${told.needs}: ${told.ready.count} ready, ${told.waiting.count} waiting, ${told.refused.count} refused, ${told.withoutPhoto} without a photo; ${problems}`;
    compare.note(name, said === expected ? null : `says "${said}"`);
  };
  const good: readonly ConnectionName[] = ["open", "busy", "read-only", "stopped", "shop", "slabs", "pictured"];
  for (const name of connectionNames) {
    await compare.same(`new listings of ${name}`, good.includes(name) ? 200 : 409, asks({}, name));
    if (name !== "shop") await compare.same(`a wish for ${name}`, 409, asks(wants("ready"), name));
  }
  await compare.same("those of somebody else's", 409, at(newListingsOf("shop"), "stranger"));
  await compare.same("those of nobody's", 409, at("/ebay/connections/nobody-knows/new-listings", "owner"));

  const problems = "matches 4, location 2, setup 2, price 2, condition 1, sealed 2, game 3, settings 1";
  await shows("what there is", `null: 6 ready, 3 waiting, 2 refused, 6 without a photo; ${problems}`);
  await compare.same("the same at the other host", 200, asks(), { door: "back" });
  for (const [name, ask] of [
    ["nothing", wants([])],
    ["a word", wants("waiting")],
    ["a number", wants([1])],
    ["no name", wants([""])],
    ["too many", wants(Array.from({ length: 101 }, (_, n) => `lst_${n}`))],
    ["a name that is too long", wants(["a".repeat(129)])],
    ["a name of too many halves", wants(["\ud83d\ude00".repeat(65)])],
    ["null", wants(null)],
    ["an object", wants({ 0: "a" })],
    ["more", wants("ready", { more: 1 })],
    ["one that has a problem", some("sealed")],
    ["one that is sold", some("sold")],
    ["one without a photo", some("unseen")],
    ["one nobody has", some("nobody")],
    ["one of somebody else's", some("many1")],
    ["the longest name", wants(["\u00e9".repeat(128)])],
  ] as const)
    await compare.same(`a wish for ${name}`, 409, asks(ask));
  for (const body of ["null", "[]", '"ready"', "{}"])
    await compare.same(`a wish that is ${body}`, 409, asks({ ...wants(""), body }));
  await compare.same("a wish that is no JSON", 409, asks({ ...wants(""), body: "{" }), { relayed: true });

  await shows(
    "one, beside some that cannot be",
    `null: 5 ready, 4 waiting, 2 refused, 6 without a photo; ${problems}`,
    asks(some("raw", "sealed", "nobody", "raw")),
  );
  await compare.same("the same again", 200, asks(some("raw")));
  await compare.same("one that was refused", 200, asks(some("refusedlisted")));
  await compare.same("one at the other host", 200, asks(some("slab")), { door: "back" });
  await compare.same("all that were refused", 200, asks(wants("refused")));
  await compare.same("all that were refused, again", 409, asks(wants("refused")));
  const raced = asks(some("reserved"));
  await atOnce(bench, "one wish at once", [200], [raced, raced, raced, raced]);
  await compare.alone("the same for the TypeScript API", "typescript", raced, "front", 200);

  const change = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "channels").query(sql, values);
  };
  const found = async (more: Readonly<Record<string, unknown>> = {}) => {
    for (const side of sides) await scan(databases.on(side, "channels"), shop(), more);
  };
  const check = (set: string, values: readonly unknown[] = []) =>
    change(`UPDATE channels_ebay_listing_checks SET ${set} WHERE connection_id = $1`, [shop().connectionId, ...values]);
  const setup = (stored: unknown) =>
    change("UPDATE channels_ebay_setup_cycles SET eligibility = $2 WHERE connection_id = $1", [
      shop().connectionId,
      JSON.stringify(stored),
    ]);
  const needs = async (name: string, need: string) => {
    await shows(`${name}, shown`, `${need}: 0 ready, 9 waiting, 0 refused, 0 without a photo; `);
    await compare.same(`${name}, wished for`, 409, asks(some("game")));
  };
  const policy = { item: "payment", key: "payment-1", reason: "missing" };
  // Each comes before the ones above it here.
  await setup(eligibility(shop(), [policy, brokenPlace]));
  await needs("a policy that is gone", "setup");
  const table = "channels_connection_publication_settings";
  await change(`CREATE TABLE parity_settings AS SELECT * FROM ${table}`);
  await change(`DELETE FROM ${table} WHERE connection_id = $1`, [shop().connectionId]);
  await needs("without settings", "settings");
  await found({ legacy: "partial" });
  await needs("a check that did not see all", "matches");
  await found({ legacy: undefined });
  await needs("a check from before", "matches");
  await found({ legacy: "partial", unidentified: true });
  await needs("a check that saw strange ones", "review");
  await found({ setupGeneration: 2 });
  await needs("a check of another setup", "matches");
  await found({ connectionId: connectionOf("open") });
  await needs("a check of another connection", "matches");
  await found();
  await check("state = 'failed'");
  await needs("a check that failed", "matches");
  await check("state = 'complete', result = $2", [JSON.stringify({ state: "failed", reason: "incomplete" })]);
  await needs("a list that failed", "matches");
  await check("result = NULL");
  await needs("no list", "matches");
  await check("state = 'checking', due_at = '2199-01-01Z'");
  await needs("a check that runs", "checking");
  await check("state = 'complete', result = $2", [JSON.stringify(shownByCheck)]);
  await change(`INSERT INTO ${table} SELECT * FROM parity_settings WHERE connection_id = $1`, [shop().connectionId]);
  await change("DROP TABLE parity_settings");
  await setup({ ...eligibility(shop(), []), schemaVersion: "another" });
  await compare.same("a check of the setup that nobody wrote", 409, asks());
  await setup(eligibility(shop(), []));
  await compare.same("a setup that is fine", 200, asks());
  await setup(eligibility(shop(), [brokenPlace]));
  await compare.same("as it was", 200, asks());
  await compare.same("all that are ready", 200, asks(wants("ready")));
  await compare.same("all that are ready, again", 409, asks(wants("ready")));
}

export async function manyNewListings({ compare, at }: Bench) {
  const asks = (ask: Omit<Ask, "path"> = {}) => at(newListingsOf("foreign"), "stranger", ask);
  const count = async (name: string, ready: number, waiting: number, ask = asks()) => {
    const { native } = await compare.same(name, 200, ask);
    const told = JSON.parse(native.text) as Told;
    const isRight = told.ready.count === ready && told.waiting.count === waiting;
    compare.note(name, isRight ? null : `has ${told.ready.count} ready and ${told.waiting.count} waiting`);
  };
  await count("more than are told at once", 130, 0);
  await count("as many as can be named", 30, 100, asks(some(...Array.from({ length: 100 }, (_, n) => `many${n + 1}`))));
  await count("the rest", 0, 130, asks(wants("ready")));
}

/** Nothing is asked for where something cannot be read or kept. */
export async function failingNewListings(bench: Bench) {
  const { compare, at, databases, restart } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}) => at(newListingsOf("shop"), "owner", ask);
  const free = async () => {
    for (const side of sides)
      await databases
        .on(side, "channels")
        .query("DELETE FROM channels_ebay_new_listings WHERE listing_id = ANY($1)", [
          [listingOf("lost"), listingOf("kept")],
        ]);
  };
  await free();
  const on = "BEFORE INSERT OR UPDATE ON channels_ebay_new_listings";
  const write = { table: "channels_ebay_new_listings", on, when: "true" };
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, write)));
  try {
    await compare.same("a wish that cannot be kept", 409, asks(some("lost")));
  } finally {
    for (const one of undo) await one();
  }
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await move("marketplace_listing_pages", "parity_away");
  await compare.same("photos that cannot be read", 409, asks());
  await compare.same("a wish without them", 409, asks(some("lost")));
  await compare.same("a wish that says nothing, without them", 409, asks(wants([])));
  await move("parity_away", "marketplace_listing_pages");

  // Where photos have no public address, nothing can be sent. Only this host is told so here.
  await restart({ MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "" });
  const told = await compare.alone("without an address for photos", "native", asks(), "front", 200);
  const { ready, problems } = JSON.parse(told.text) as Told;
  compare.note("without an address for photos", ready.count + problems.length === 0 ? null : "something is ready");
  await compare.alone("a wish without an address for photos", "native", asks(some("lost")), "front", 409);
  await restart();
}

/** What the worker is to send, and for whom. */
export async function storedNewListings({ compare, databases }: Bench) {
  const times = ["requested_at", "due_at", "publishing_at", "lease_id"];
  const rows = await compare.rows(
    "channels_ebay_new_listings",
    (side) => databases.on(side, "channels"),
    `SELECT (to_jsonb(told) - ARRAY['${times.join("', '")}']
        || jsonb_build_object(${times.map((time) => `'${time}', ${time} IS NOT NULL`).join(", ")}))::text AS row
      FROM channels_ebay_new_listings AS told ORDER BY connection_id, listing_id`,
  );
  compare.note("channels_ebay_new_listings", rows >= 140 ? null : `has only ${rows} rows`);
  const { rows: kept } = await databases.on("native", "channels").query<{
    photos: readonly string[];
  }>("SELECT photos FROM channels_ebay_new_listings WHERE listing_id = $1", [listingOf("raw")]);
  const key = (n: number, width: number) =>
    `https://photos.example.test/marketplace/listings/lst_raw/pho_${n}/catalog-detail-${width}.webp`;
  const right = JSON.stringify([key(1, 1_200), key(2, 900)]);
  const found = JSON.stringify(kept[0]?.photos);
  compare.note("the photos eBay is sent", found === right ? null : `are ${found}`);
}
