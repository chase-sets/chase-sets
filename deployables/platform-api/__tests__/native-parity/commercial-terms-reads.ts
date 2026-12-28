import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { agreements, large, policies, schedules } from "./commercial-terms-fixtures";
import type { Answer, Ask } from "./compare";
import { expected } from "./payments-reads";

type Line = Readonly<Record<string, unknown>>;
type Items = Readonly<{ items: readonly Line[]; total: number; count: number }>;

export const operator: CallerName = "platform admin";
export const main = "/home";
export const allSchedules = "/schedules";
export const schedule = (one: string) => `${allSchedules}/${encodeURIComponent(one)}`;
export const allAgreements = "/agreements";
export const agreement = (n: number) => `${allAgreements}/${id("cag", n)}`;
export const options = `${allAgreements}/account-options`;
export const checkout = "/checkout-processing-fee";
export const authenticity = "/authenticity-fee";
export const policy = (under: string, name: keyof typeof policies) => `${under}/${policies[name]}`;
/** What anyone may read, which is under a path of its own. */
export const published = (bench: Bench, caller: CallerName, more?: Omit<Ask, "path">): Ask => ({
  ...bench.at("", caller, more),
  path: "/api/public/commercial-terms/marketplace-sales-fee-schedule",
});

const shown = (answer: Answer) => {
  const { items, total, count } = answer.json<Items>();
  return [items.length, total, count];
};
const pages = [
  ["limit=0", 1, 0],
  ["limit=-3&offset=-3", 1, 0],
  ["limit=&offset=", 1, 0],
  ["limit=2", 2, 0],
  ["limit=0x2&offset=1e0", 2, 1],
  ["limit=2&offset=2", 2, 2],
  ["limit=251", 250, 0],
  ["limit=Infinity", 250, 0],
  ["limit=2&limit=1", 2, 0],
  ["offset=1000", 50, 1_000],
] as const;

export async function terms(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, total] of [
    [allSchedules, 13],
    // Those of the operator's own account.
    [allAgreements, 3],
  ] as const) {
    const { native } = await compare.same(path, 200, at(path, operator));
    expected(bench, path, native, () => shown(native), [total, total, total]);
    for (const [query, limit, offset] of pages) {
      const { native } = await compare.same(`${path} by ${query}`, 200, at(`${path}?${query}`, operator));
      const count = Math.max(0, Math.min(limit, total - offset));
      expected(bench, `${path} by ${query}`, native, () => shown(native), [count, total, count]);
    }
  }
  // Of one type and one time, so that their ids alone put them in order, on one page and over several.
  const alike = (page: Answer) =>
    page
      .json<Items>()
      .items.map((one) => String(one.schedule_id))
      .filter((one) => (schedules.alike as readonly string[]).includes(one));
  const { native: whole } = await compare.same("every schedule", 200, at(allSchedules, operator));
  expected(bench, "schedules alike", whole, () => alike(whole), ["cts_B", "cts_b", "cts_ä", "cts_a"]);
  const paged: string[] = [];
  for (let offset = 0; offset < 14; offset += 3) {
    const page = at(`${allSchedules}?limit=3&offset=${offset}`, operator);
    paged.push(...alike((await compare.same(`three schedules from ${offset}`, 200, page)).native));
  }
  compare.note("schedules alike over pages", paged.join() === alike(whole).join() ? null : `are ${paged.join()}`);
  const { native } = await compare.same("one's own agreements", 200, at(allAgreements, operator));
  const ids = () => native.json<Items>().items.map((one) => one.agreement_id);
  const mine = [agreements.next, agreements.ending, agreements.running].map((n) => id("cag", n));
  expected(bench, "one's own agreements", native, ids, mine);

  type Told = Line & Readonly<{ history: readonly Line[] }>;
  for (const [name, one, right] of [
    ["held", schedules.held, ["100", "90", "81"]],
    ["next", schedules.next, []],
    ["odd", schedules.odd, []],
    ["untyped", schedules.untyped, []],
    ["bare", schedules.bare, []],
    ["alike", schedules.alike[3], []],
  ] as const) {
    const { native } = await compare.same(`a schedule: ${name}`, 200, at(schedule(one), operator));
    const told = () => native.json<Told>();
    expected(bench, `a schedule: ${name}`, native, () => told().history.map((row) => row.history_id), right);
    if (name === "odd") expected(bench, name, native, () => told().marketplace_sales_fee_percentage_bps, large);
  }
  for (const [name, type, right] of [
    ["running", "enterprise", []],
    ["ending", "enterprise", ["112", "111"]],
    ["next", "enterprise", []],
    ["ofOwner", "personal", []],
    ["ofUnknown", null, []],
    ["ofNobody", null, []],
    ["stopped", "personal", []],
    ["ofFollower", "business", []],
  ] as const) {
    const { native } = await compare.same(`an agreement: ${name}`, 200, at(agreement(agreements[name]), operator));
    const facts = () => {
      const { account_id, account_type, history } = native.json<Told>();
      return [account_id === null, account_type, history.map((row) => row.history_id)];
    };
    expected(bench, `an agreement: ${name}`, native, facts, [name === "ofNobody", type, right]);
  }
  const { native: active } = await compare.same("accounts to agree with", 200, at(options, operator));
  expected(bench, "accounts to agree with", active, () => active.json<Items>().items.length, 5);

  // A document is found only where its kind is read, and only by its id as it is written.
  for (const path of [
    schedule(id("cag", agreements.running)),
    schedule(policies.checkout),
    schedule(schedules.held.toLowerCase()),
    schedule("🐉"),
    schedule("%"),
    schedule(` ${schedules.held}`),
    `${allAgreements}/${schedules.held}`,
    `${allAgreements}/account-option`,
    agreement(999),
    policy(authenticity, "checkout"),
    policy(checkout, "authenticity"),
    `${checkout}/${schedules.held}`,
    `${checkout}/none`,
  ])
    await compare.same(`nothing at ${path}`, 404, at(path, operator));
}

type Home = Readonly<{
  schedulesInEffect: Readonly<Record<string, Line | null>>;
  activeTerms: readonly Line[];
  scheduleComparison: Line | null;
}>;
export async function home(bench: Bench) {
  const { compare, at } = bench;
  const { native } = await compare.same("the home", 200, at(main, operator));
  const told = () => {
    const { schedulesInEffect: held, activeTerms, scheduleComparison } = native.json<Home>();
    const ids = ["personal", "business", "enterprise"].map((type) => held[type]?.schedule_id ?? null);
    const terms = activeTerms.map((term) => `${String(term.id).slice(-3)} ${String(term.phase)}`);
    return [ids, terms, scheduleComparison];
  };
  expected(bench, "the home", native, told, [
    ["cts_B", schedules.held, null],
    [
      // An agreement, and two schedules.
      ...["003 scheduled", "002 scheduled", "009 scheduled"],
      ...["001 in_effect", "002 expiring", "004 in_effect", "005 in_effect", "006 in_effect", "008 in_effect"],
      ...["001 in_effect", "005 in_effect", "006 in_effect", "007 in_effect", "008 in_effect"],
      ...["s_a in_effect", "s_ä in_effect", "s_b in_effect", "s_B in_effect"],
    ],
    null,
  ]);
  for (const [name, query, right] of [
    ["the one that holds", schedules.held, schedules.earlier],
    ["one to come", schedules.next, schedules.held],
    ["one that has ended", schedules.ended, schedules.held],
    ["one that was stopped", schedules.stopped, schedules.held],
    ["one of several alike", "cts_B", "cts_b"],
    ["one alone", schedules.odd, null],
    ["one of no type", schedules.untyped, schedules.bare],
    ["one with nothing in it", schedules.bare, schedules.untyped],
    ["none", "", null],
    ["one nobody knows", "cts_none", null],
    ["an agreement", id("cag", agreements.running), null],
  ] as const) {
    const ask = at(`${main}?schedule=${encodeURIComponent(query)}`, operator);
    const { native } = await compare.same(`the home beside ${name}`, 200, ask);
    const other = () => native.json<Home>().scheduleComparison?.schedule_id ?? null;
    expected(bench, `the home beside ${name}`, native, other, right);
  }
  await compare.same("the home beside two", 200, at(`${main}?schedule=${schedules.held}&schedule=cts_B`, operator));
}

type Policy = Readonly<{ source: string; document_id: string | null; history: readonly Line[] }>;
export async function fees(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, right] of [
    [checkout, ["policy", policies.checkout, ["9007199254740993", "113"]]],
    [authenticity, ["policy", policies.authenticity, ["114"]]],
  ] as const) {
    const { native } = await compare.same(path, 200, at(path, operator));
    const told = () => {
      const { source, document_id, history } = native.json<Policy>();
      return [source, document_id, history.map((row) => row.history_id)];
    };
    expected(bench, path, native, told, right);
  }
  // A document is told as it is stored, whether or not it can be used.
  for (const name of ["checkout", "checkoutBefore", "checkoutNext", "checkoutStopped"] as const)
    await compare.same(`a checkout fee: ${name}`, 200, at(policy(checkout, name), operator));
  await compare.same("an authenticity fee", 200, at(policy(authenticity, "authenticity"), operator));
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "commercial-terms.view", [
    ["GET", main, 200],
    ["GET", allSchedules, 200],
    ["GET", schedule(schedules.held), 200],
    ["GET", allAgreements, 200],
    ["GET", options, 200],
    ["GET", agreement(agreements.ofOwner), 200],
    ["GET", checkout, 200],
    ["GET", policy(checkout, "checkout"), 200],
    ["GET", authenticity, 200],
    ["GET", policy(authenticity, "authenticity"), 200],
    // Who may not read is not told that there is nothing.
    ["GET", schedule("none"), 404],
  ]);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[])
    for (const method of ["GET", "HEAD"])
      await bench.compare.same(`${method} the published fees by ${name}`, 200, published(bench, name, { method }));
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [
  accounts.platform,
  accounts.owner,
  schedules.held,
  id("cag", agreements.running),
  policies.checkout,
  "Zoe's Cards",
];
