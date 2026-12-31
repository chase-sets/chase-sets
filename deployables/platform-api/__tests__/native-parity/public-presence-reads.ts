import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import type { Answer, Ask } from "./compare";
import { expected } from "./payments-reads";
import {
  all,
  checks,
  crowd,
  everyone,
  host,
  odd,
  people,
  person,
  shown,
  together,
  type Row,
} from "./public-presence-fixtures";

type Told = Readonly<{ items: readonly Row[]; total: number; count: number }>;

export const operator: CallerName = "platform admin";
export const paths = {
  count: "/waitlist/count",
  bar: "/promo-bar-messages",
  policies: "/policy-values",
  list: "/admin/waitlist",
  file: "/admin/waitlist/export",
  metrics: "/admin/waitlist/metrics",
  campaign: "/admin/waitlist/campaign-analytics",
  messages: "/admin/promo-bar-messages",
} as const;
export const standing = (signupId: string) => `/waitlist/${signupId}/referral-summary`;

let addresses = 0;
/** Every address begins with this, and none may be in a log. */
export const network = "2001:db8:7a11::";
/** The same request from an address of its own, of which only so many are answered. */
export const elsewhere = (ask: Ask): Ask => ({
  ...ask,
  headers: { ...ask.headers, "x-forwarded-for": `${network}${(addresses += 1).toString(16)}` },
});

const ids = (answer: Answer) => answer.json<Told>().items.map((item) => item.signup_id ?? item.id);

/** Asks for the list by each query, and says how many it holds of how many. */
async function listed(
  { compare, at }: Bench,
  queries: readonly (readonly [query: string, count: number, total: number])[],
) {
  for (const [query, count, total] of queries) {
    const name = `signups by ${query}`;
    const { native } = await compare.same(name, 200, at(`${paths.list}${query && `?${query}`}`, operator));
    if (native.status !== 200) continue;
    const told = native.json<Told>();
    const right = told.items.length === count && told.count === count && told.total === total;
    compare.note(name, right ? null : `has ${told.items.length}, ${told.count} and ${told.total}`);
  }
}

const those = (holds: (one: Row) => boolean) => people.filter(holds).length;
const wants = (interest: string) =>
  those(({ interests }) => Array.isArray(interests) && (interests as readonly unknown[]).includes(interest));

export async function signups(bench: Bench) {
  const { compare, at } = bench;
  const total = people.length;
  const buyers = those(({ role }) => role === "buy");
  const sellers = those(({ role }) => role === "sell");
  const tens = Array.from({ length: everyone }, (_, n) => n + 1).filter((n) => `${n}`.startsWith("10")).length;
  await listed(bench, [
    ["", 100, total],
    ["limit=500", total, total],
    ["limit=1e9", total, total],
    ["limit=Infinity", total, total],
    ["limit=0", 1, total],
    ["limit=-4", 1, total],
    ["limit=", 1, total],
    ["limit=0x3&offset=%202%20", 3, total],
    ["limit=2&limit=9", 2, total],
    ["limit=500&offset=-1", total, total],
    ["limit=500&offset=", total, total],
    [`limit=500&offset=${total - 1}`, 1, total],
    [`offset=${total}`, 0, total],
    ["offset=9007199254740991", 0, total],
    ["role=buy", buyers, buyers],
    ["role=sell&limit=500", sellers, sellers],
    ["role=collector", 1, 1],
    ["role=Buy", 0, 0],
    ["role=all&interest=all&search=&limit=500", total, total],
    ["role=&interest=&limit=500", total, total],
    ["role=ALL", 0, 0],
    ["role=buy&role=sell", buyers, buyers],
    ["%72ole=buy&role=sell", buyers, buyers],
    ["role='%20OR%20TRUE--", 0, 0],
    ["interest=singles&limit=500", wants("singles"), wants("singles")],
    ["interest=sealed&limit=500", wants("sealed"), wants("sealed")],
    ["interest=a%22b", 1, 1],
    ["interest=%C3%A9", 1, 1],
    ["interest=odd", 0, 0],
    ["interest=%5B%5D", 0, 0],
    ["search=person-10", tens, tens],
    ["search=%20PERSON-10%09", tens, tens],
    ["search=shouting%40example", 1, 1],
    ["search=o_dd%25%5C", 1, 1],
    ["search=o_dd%25&role=collector&interest=a%22b", 1, 1],
    ["search=person_1", 0, 0],
    ["search=%25", 1, 1],
    ["search=%5C", 1, 1],
    ["search=%20&limit=500", total, total],
    ["search=ops", 4, 4],
    ["search=ops%2B", 3, 3],
    ["search=ops%2Brelease-1%40chasesets.co", 0, 0],
    [`search=${encodeURIComponent(checks[0])}`, 1, 1],
    [`search=%20${encodeURIComponent(checks[0].toUpperCase())}%20`, 1, 1],
    [`search=${encodeURIComponent(checks[1])}`, 1, 1],
    [`search=${encodeURIComponent(checks[0])}&role=buy`, 0, 0],
    ["search=ops%2Bnobody%40chasesets.com", 0, 0],
    ["sort=referrals&limit=500", total, total],
    ["sort=Referrals&limit=500", total, total],
    ["sort=referrals&role=buy&limit=3&offset=1", 3, buyers],
  ]);
  const { native: whole } = await compare.same("everyone", 200, at(`${paths.list}?limit=500`, operator));
  const same = () => ids(whole).filter((one) => String(one).startsWith("wls_same"));
  expected(bench, "those of one time", whole, same, ["wls_same2", "wls_same1"]);
  const most = at(`${paths.list}?sort=referrals&limit=3`, operator);
  const { native: first } = await compare.same("who brings most", 200, most);
  const brought = () => first.json<Told>().items.map((item) => item.referral_count);
  expected(bench, "who brings most", first, () => ids(first).slice(0, 2), [crowd, host]);
  expected(bench, "how many they bring", first, brought, [12, together.length, 0]);
  const named = at(`${paths.list}?search=${encodeURIComponent(checks[0])}`, operator);
  const { native: check } = await compare.same("a release check", 200, named);
  expected(bench, "a release check", check, () => check.json<Told>().items[0]!.referral_count, 4);
}

/** The file has what the list would show, but for its pages. */
export async function exported(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, count] of [
    ["", people.length],
    ["?limit=1&offset=ten", people.length],
    ["?role=buy&sort=referrals", those(({ role }) => role === "buy")],
    ["?interest=a%22b", 1],
    ["?search=o_dd%25%5C", 1],
    ["?role=nobody", 0],
    [`?search=${encodeURIComponent(checks[0])}`, 1],
    ["?search=%20OPS", 4],
  ] as const) {
    const name = `the file of signups${query}`;
    const { native } = await compare.same(name, 200, at(`${paths.file}${query}`, operator));
    expected(bench, name, native, () => native.text.split("\n").length, count + 1);
  }
}

/** A visitor is told of whole buckets, for a minute. */
export async function counted(bench: Bench) {
  const { compare, at } = bench;
  const right = people.length - (people.length % 25);
  for (const caller of ["nobody", operator] as const) {
    const { native } = await compare.same(`how many, for ${caller}`, 200, at(`${paths.count}?role=buy`, caller));
    expected(bench, "how many", native, () => native.json<Row>().displayCount, right);
  }
  const { native } = await compare.same("how many of each", 200, at(`${paths.metrics}?role=buy`, operator));
  expected(bench, "how many of each", native, () => native.json(), {
    total_count: people.length,
    buy_count: those(({ role }) => role === "buy"),
    sell_count: those(({ role }) => role === "sell"),
    both_count: those(({ role }) => role === "both"),
    wave_fill: [16, 7, 100_000].map((capacity, n) => ({
      waveNumber: n + 1,
      admittedCount: those((one) => one.admitted_wave === n + 1),
      capacity,
    })),
  });
}

export async function standings(bench: Bench) {
  const { compare, at } = bench;
  const places = new Map<string, Row>();
  const some = Array.from({ length: everyone / 4 }, (_, n) => person(4 * n + 1));
  for (const one of [...some, person(everyone), host, crowd, ...together, "wls_crowd0", "wls_crowd11", "wls_like0"]) {
    const { native } = await compare.same(`the place of ${one}`, 200, elsewhere(at(standing(one), "nobody")));
    if (native.status === 200) places.set(one, native.json<Row>());
  }
  const of = (one: string, name: string) => places.get(one)?.[name];
  const told = {
    referrals: [of(host, "referralCount"), of(crowd, "referralCount"), of("wls_like0", "referralCount")],
    goals: [...new Set([...places.values()].map((one) => one.referralGoal))],
    totals: [...new Set([...places.values()].map((one) => one.totalSignups))],
    advanced: [of(host, "positionsAdvanced"), of(person(1), "positionsAdvanced")],
    together: together.map((one) => Number(of(one, "queuePosition")) - Number(of(together[0], "queuePosition"))),
  };
  const right = {
    referrals: [together.length, 12, 0],
    goals: [3],
    totals: [people.length],
    advanced: [39, 0],
    together: [0, 1, 2, 3],
  };
  compare.note("places", JSON.stringify(told) === JSON.stringify(right) ? null : `are ${JSON.stringify(told)}`);
  // Whoever is not in the line, and a release check, which is not either.
  for (const one of ["wls_nobody", "wls_check1", "wls_0"])
    await compare.same(`no place for ${one}`, 404, elsewhere(at(standing(one), "nobody")));
  for (const one of ["1", "wls_", `${person(1)}%20`, person(12).toUpperCase(), "wls_%C3%A9"])
    await compare.same(`no signup ${one}`, 400, elsewhere(at(standing(one), "nobody")));
  // The host relays a path with a control character in it.
  for (const one of ["wls_1%00", "wls_1%0A"])
    await compare.same(`no signup ${one}`, 400, elsewhere(at(standing(one), "nobody")), { relayed: true });
}

export async function campaign(bench: Bench) {
  const { compare, at } = bench;
  const { native } = await compare.same("what the campaign brings", 200, at(`${paths.campaign}?limit=1`, operator));
  type Campaign = Readonly<{ quality: Row; channelAttribution: readonly Row[]; admissionBar: Row }>;
  const told = () => {
    const { quality, channelAttribution, admissionBar } = native.json<Campaign>();
    return [quality.totalSignups, quality.sellerSignupCount, channelAttribution.length, admissionBar.admitted];
  };
  const sellers = those(({ role }) => role === "sell" || role === "both");
  expected(bench, "what the campaign brings", native, told, [people.length, sellers, 25, false]);
}

export async function messages(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, path, caller, count] of [
    ["the messages to show", paths.bar, "nobody", shown],
    ["the messages to show an operator", `${paths.bar}?limit=1`, operator, shown],
    ["all messages", paths.messages, operator, all],
  ] as const) {
    const { native } = await compare.same(name, 200, at(path, caller));
    expected(bench, name, native, () => ids(native).length, count);
    expected(bench, `${name}, in order`, native, () => ids(native).slice(0, 2), ["pbm_newer", "pbm_first"]);
    const last = () => native.json<Told>().items.find((item) => item.id === "pbm_ends")!.ends_at;
    expected(bench, `${name}, and when one ends`, native, last, "2099-01-01T00:00:00.999Z");
    expected(bench, `${name}, and the odd one`, native, () => ids(native).includes(odd), true);
  }
}

/** A limit or an offset that is no whole number is refused, where the TypeScript API fails. */
export async function refused({ compare, at }: Bench) {
  for (const query of ["limit=ten", "limit=1.5", "offset=ten", "offset=0.5", "offset=Infinity", "limit=NaN&offset=1"]) {
    const [name, ask] = [`signups by ${query}`, at(`${paths.list}?${query}`, operator)];
    await compare.alone(name, "typescript", ask, "front", 500);
    const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: Row }>();
    compare.note(name, error.code === "invalid_query" ? null : `is refused as ${String(error.code)}`);
  }
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "nothing", [
    ["GET", paths.count, 200],
    ["GET", paths.bar, 200],
    ["GET", paths.policies, 200],
    ["GET", standing("wls_nobody"), 404],
  ]);
  await everyCaller(bench, "public-presence.view", [
    ["GET", `${paths.list}?limit=1`, 200],
    ["GET", paths.file, 200],
    ["GET", paths.metrics, 200],
    ["GET", paths.campaign, 200],
    ["GET", paths.messages, 200],
  ]);
}

/** Each address may ask 60 times, whoever asks and whatever for. */
export async function limited(bench: Bench) {
  const { compare, at } = bench;
  const from = (headers: Readonly<Record<string, string>>, one = person(1), caller: CallerName = "nobody") =>
    at(standing(one), caller, { headers });
  const named = `${network}ffff`;
  const asks = [
    [200, from({ "x-forwarded-for": named })],
    [400, from({ "x-forwarded-for": `${named}, ${network}1`, "x-real-ip": `${network}2` }, "none")],
    [404, from({ "x-forwarded-for": ` ${named} ` }, "wls_nobody", operator)],
    [200, from({ "cf-connecting-ip": named })],
    [200, from({ "x-forwarded-for": " , a", "x-real-ip": named })],
  ] as const;
  for (let n = 0; n < 60; n += 1) {
    const [status, ask] = asks[n % asks.length]!;
    await compare.same(`request ${n + 1} of an address`, status, ask);
  }
  for (const [, ask] of asks) await compare.same("one request too many", 429, ask);
  await compare.same("another address", 200, from({ "x-forwarded-for": `${named}f` }));
  await compare.same("another route", 200, at(paths.count, "nobody", { headers: { "x-forwarded-for": named } }));
}
