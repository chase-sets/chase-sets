import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Answers } from "./compare";
import { agentToken, alike, bought, parcels, sellerWords, sold, states } from "./fulfillment-fixtures";
import { channelPreferences } from "./fulfillment-settings";

type Told = Readonly<Record<string, unknown>>;

export const bySide = { bought: "/account/shipments", sold: "/account/sales/shipments" } as const;
export const received = (n: number) => `${bySide.bought}/${id("shp", n)}`;
export const sent = (shipment: number | string) =>
  `${bySide.sold}/${typeof shipment === "number" ? id("shp", shipment) : encodeURIComponent(shipment)}`;
export const commandCenter = `${bySide.sold}/command-center`;
export const packingSlips = (...ids: readonly string[]) =>
  `${bySide.sold}/packing-slips?shipmentIds=${encodeURIComponent(ids.join(","))}`;
const numbered = (n: number) => id("shp", n);

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, told: () => unknown, right: unknown) {
  if (native.status !== 200) return;
  const [is, not] = [JSON.stringify(told()), JSON.stringify(right)];
  compare.note(name, is === not ? null : `has ${is}, not ${not}`);
}

type List = Readonly<{ items: readonly Told[]; total: number; count: number }>;

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  for (const [side, total] of [
    ["bought", bought],
    ["sold", sold],
  ] as const) {
    for (const [query, count] of [
      ["", 50],
      ["limit=7", 7],
      ["limit=250", total],
      ["limit=251", total],
      // The limit is held to 250 before anybody asks whether it is a whole number.
      ["limit=250.5", total],
      ["limit=Infinity", total],
      ["limit=0", 1],
      ["limit=-3", 1],
      ["limit=", 1],
      ["limit=0x10", 16],
      ["limit=1e1&limit=3", 10],
      // The first name that reads as the one looked for counts.
      ["%6Cimit=4&limit=3", 4],
      ["limit=%207", 7],
      ["offset=5", 50],
      ["offset=-5", 50],
      ["offset=", 50],
      [`offset=${total - 2}`, 2],
      [`offset=${total}`, 0],
      ["limit=20&offset=60&status=packing", Math.min(20, total - 60)],
    ] as const) {
      const name = `${side} with ${query}`;
      const answers = await compare.same(name, 200, at(`${bySide[side]}?${query}`, "owner"));
      const told = () => {
        const { items, count, total } = answers.native.json<List>();
        return [items.length, count, total];
      };
      expected(bench, name, answers, told, [count, count, total]);
    }
    // The stranger only sells, and the recovery account only buys.
    for (const caller of ["stranger", "recovery"] as const) {
      const name = `${side} by ${caller}`;
      const answers = await compare.same(name, 200, at(`${bySide[side]}?limit=250&offset=100`, caller));
      const hasNone = (side === "bought") === (caller === "stranger");
      expected(bench, name, answers, () => answers.native.json<List>().total === 0, hasNone);
    }
  }
}

/** Every shipment that has something special about it, by either side. */
export async function details(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, n] of Object.entries(parcels)) {
    await compare.same(`one bought: ${name}`, 200, at(received(n), "owner"));
    const seller = n === parcels.own ? "owner" : "stranger";
    await compare.same(`one sold: ${name}`, n === parcels.unknown ? 404 : 200, at(sent(n), seller));
  }
  for (const shipment of alike) await compare.same(`the sale ${shipment}`, 200, at(sent(shipment), "owner"));

  const full = await compare.same("all of a sale", 200, at(sent(parcels.full), "stranger"));
  const kept = await compare.same("all of what was bought", 200, at(received(parcels.full), "owner"));
  const lengths = ({ native }: Answers) =>
    ["lines", "exceptions", "address_override_audits", "postage_label_operations", "postage_provider_events"].map(
      (name) => native.json<Readonly<Record<string, readonly unknown[]>>>()[name]!.length,
    );
  expected(bench, "all of a sale", full, () => lengths(full), [3, 2, 2, 25, 25]);
  expected(bench, "all of what was bought", kept, () => lengths(kept), [3, 2, 0, 0, 25]);

  for (const [name, path] of [
    ["what another bought", received(101)],
    ["a sale as a purchase", received(102)],
    ["a purchase as a sale", sent(1)],
    ["no such purchase", received(9_999)],
    ["no such sale", sent(9_999)],
    ["a purchase by a name", `${bySide.bought}/nothing`],
    ["a sale by an odd name", sent("🐉")],
    ["a sale by its reference", sent("SHP-101'")],
  ] as const) {
    const { native } = await compare.same(name, 404, at(path, "owner"));
    compare.note(name, native.text.includes(accounts.stranger) ? "names an account" : null);
  }
}

/** Nothing of what is the seller's own reaches the buyer, whichever way the buyer asks. */
export async function buyers(bench: Bench) {
  const { compare, at } = bench;
  const asks = [
    `${bySide.bought}?limit=250`,
    ...Object.values(parcels).map(received),
    // No sale of the owner's has any of it, and no sale of another is told.
    commandCenter,
    packingSlips(...Object.values(parcels).map(numbered)),
  ];
  for (const path of asks) {
    const { native } = await compare.same(`${path} for a buyer`, 200, at(path, "owner"));
    // Of what one bought from oneself one is the seller too.
    const own = native.text.split(sellerWords).length - 1;
    const allowed = path.startsWith(`${bySide.sold}/packing-slips`) ? 1 : 0;
    compare.note(`${path} for a buyer`, own === allowed ? null : `has ${own} of the seller's words`);
  }
  const { native } = await compare.same("the seller's words", 200, at(sent(parcels.full), "stranger"));
  compare.note("the seller's words", native.text.includes(sellerWords) ? null : "are not there");
}

type Item = Readonly<{
  shipmentId: string;
  severity: string;
  bucket: string;
  firstItemTitle: string | null;
  firstItemCardVariant: string | null;
}>;
type Center = Readonly<{
  buckets: readonly Readonly<{ id: string; count: number }>[];
  queue: readonly Item[];
  totalNeedingAttention: number;
}>;

/** What needs the seller, in the order it does, and what may be done with a shipment in every state. */
export async function needingTheSeller(bench: Bench) {
  const { compare, at } = bench;
  for (const caller of ["owner", "stranger", "recovery"] as const) {
    const answers = await compare.same(`what needs ${caller}`, 200, at(commandCenter, caller));
    const { buckets, queue, totalNeedingAttention } = answers.native.json<Center>();
    const counted = buckets.reduce((sum, { count }) => sum + count, 0);
    if (caller === "recovery") compare.note("who sells nothing", queue.length === 0 ? null : "is told of something");
    const isWhole = counted === queue.length && counted === totalNeedingAttention;
    compare.note(`what needs ${caller}`, isWhole ? null : "does not add up");
    if (caller === "owner") {
      const order = queue.map(({ shipmentId }) => shipmentId).filter((shipment) => alike.includes(shipment));
      const right = [...alike].sort((left, right) => left.localeCompare(right, "en"));
      compare.note("those of one moment", order.join() === right.join() ? null : `are ${order.join()}`);
    }
    if (caller === "stranger") {
      compare.note("every state", queue.length > states.length / 2 ? null : `only ${queue.length}`);
      const first = (n: number) => queue.find(({ shipmentId }) => shipmentId === numbered(n));
      const printed = first(1)?.firstItemCardVariant;
      compare.note("the printing of a first line", printed === "Reverse Holofoil" ? null : `is ${printed}`);
      // A later line of it has one.
      const { firstItemTitle: title, firstItemCardVariant: none } = first(parcels.full) ?? {};
      compare.note("a first line without a printing", title && none === null ? null : `is ${title} of ${none}`);
    }
  }
  for (const { n, status, label, conflicts } of states)
    await compare.same(
      `a shipment that is ${status}, ${label} and has ${conflicts.length} conflicts`,
      200,
      at(sent(n), "stranger"),
    );
}

export async function slips(bench: Bench) {
  const { compare, at } = bench;
  const [one, other] = [numbered(101), numbered(102)];
  const many = Array.from({ length: 55 }, (_, n) => numbered(101 + n));
  const missing = (count: number) => Array.from({ length: count }, (_, n) => numbered(5_000 + n));
  for (const [name, path, found] of [
    ["one", packingSlips(one), [one]],
    ["in the order asked", packingSlips(other, one), [other, one]],
    ["twice", packingSlips(one, one, other, one), [one, other]],
    ["beside spaces", packingSlips(` ${one} `, "", " ", `\u00a0${other}\ufeff`), [one, other]],
    ["by odd names", packingSlips(alike[0]!, "'{}\\", alike[8]!), [alike[0]!, alike[8]!]],
    ["what is another's", packingSlips(numbered(1), one, numbered(1_001)), [one]],
    ["nobody's", packingSlips(...missing(3)), []],
    ["fifty-five", packingSlips(...many), many],
    ["a hundred", packingSlips(...many, ...missing(45)), many],
    ["a hundred and one of a hundred", packingSlips(...many, ...missing(45), one), many],
    ["the first list", `${packingSlips(one)}&shipmentIds=${other}`, [one]],
    ["the first name", `${bySide.sold}/packing-slips?shipment%49ds=${other}&shipmentIds=${one}`, [other]],
  ] as const) {
    const answers = await compare.same(`slips: ${name}`, 200, at(path, "owner"));
    const told = () => answers.native.json<List>().items.map(({ shipment_id }) => shipment_id);
    expected(bench, `slips: ${name}`, answers, told, found);
  }
  await compare.same("slips: all of one", 200, at(packingSlips(numbered(parcels.full)), "stranger"));
  for (const [name, path] of [
    ["nothing", `${bySide.sold}/packing-slips`],
    ["an empty list", packingSlips()],
    ["only commas", packingSlips("", " ", "")],
    ["a hundred and one", packingSlips(...missing(101))],
  ] as const)
    await compare.same(`slips: ${name}`, 400, at(path, "owner"));
}

/** Those who act for another account than the owner's. */
const others: ReadonlySet<string> = new Set<CallerName>([
  "stranger",
  "recovery",
  "platform admin",
  "platform admin's agent of the catalog only",
]);

export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  await everyCaller(bench, "fulfillment.view", [
    ["GET", `${bySide.bought}?limit=2`, 200],
    ["GET", `${bySide.sold}?limit=2`, 200],
    ["GET", `${bySide.bought}/nothing`, 404],
    ["GET", commandCenter, 200],
    ["GET", packingSlips(numbered(101)), 200],
    ["GET", channelPreferences, 200],
    // Who may not ask is told so before what is wrong with the question.
    ["GET", packingSlips(), 400],
  ]);
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"])
      for (const path of [received(parcels.full), sent(101)]) {
        const status = refusal(caller, "fulfillment.view") ?? (others.has(name) ? 404 : 200);
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
      }
  const headers = { authorization: `Bearer ${agentToken}` };
  for (const [path, status] of [
    [bySide.bought, 200],
    [bySide.sold, 200],
    [commandCenter, 200],
    [packingSlips(numbered(101)), 200],
    [received(parcels.full), 200],
    [sent(101), 200],
    [sent(parcels.full), 404],
  ] as const)
    await compare.same(`${path} by an agent that may`, status, at(path, "nobody", { headers }));
}

/** A page that is no whole number, or past every row there can be. */
export async function refused({ compare, at }: Bench) {
  for (const list of Object.values(bySide))
    for (const query of ["limit=ten", "limit=2.5", "offset=0.5", "offset=x", "offset=1e19", "offset=Infinity"]) {
      const path = `${list}?${query}`;
      const answer = await compare.alone(path, "native", at(path, "owner"), "front", 400);
      const { code } = answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error;
      compare.note(path, code === "invalid_query" ? null : `is ${code}`);
    }
}
