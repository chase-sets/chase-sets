import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { readable, type Answer } from "./compare";
import { sides } from "./databases";
import { unread } from "./payments-reads";
import { addPolicy } from "./pricing-fixtures";
import { cases, halted, idOf, listMore, listNoMore, names, type Name } from "./pricing-health-fixtures";
import { ago, hour, minute } from "./times";

export const health = "/account/pricing-health";
const asked = (goals: unknown) => encodeURIComponent(typeof goals === "string" ? goals : JSON.stringify(goals));
const of = (name: Name, goals?: unknown) =>
  `${health}?policyId=${idOf(name)}${goals === undefined ? "" : `&goals=${asked(goals)}`}`;

type Economics = Readonly<{ availability: string; reason: string | null; currency: string }>;
type Portfolio = Readonly<{ key: string; listingCount: number; currencyCode: string }>;
type Health = Readonly<{
  policies: readonly unknown[];
  target: Readonly<{ policyId: string }> | null;
  branch: string;
  recommendation?: Readonly<Record<string, unknown>> & Readonly<{ kind: string }>;
  computing: boolean;
  canCompute: boolean;
  goals: readonly Readonly<{ goalId: string; requiresEconomics: boolean; economics: Economics | null }>[];
  comparison: readonly Readonly<{ goalId: string }>[];
  grades: readonly Readonly<{ status: string }>[];
  whatIf: Readonly<{ status?: string; portfolios?: readonly Portfolio[] }> | null;
}>;

/** What a stock would list for is hashed with the time it was asked for, which each side has of its own. */
export const told = ({ text }: Answer) =>
  readable(text.replace(/"snapshotHash":"[0-9a-f]{64}"/gu, '"snapshotHash":"of its own time"'));
const same = async ({ compare, at }: Bench, name: string, path: string, caller: CallerName = "recovery") => {
  const { native } = await compare.same(name, 200, at(path, caller), { told });
  return native.status === 200 ? native.json<Health>() : null;
};
/** What is said of the Economics of the goals that need them. */
const economics = ({ goals }: Health) => {
  const all = goals.filter((goal) => goal.requiresEconomics).map((goal) => goal.economics);
  return [...new Set(all.map((own) => (own ? `${own.availability} ${own.reason ?? own.currency}` : "none")))].join();
};
const disclosed = ({ grades }: Health) =>
  `${grades.length}/${grades.filter(({ status }) => status === "disclosed").length}`;

/** Every policy of a seller, and what each is told. */
export async function verdicts(bench: Bench) {
  const { compare, at } = bench;
  const answers = new Map<Name, Health>();
  for (const name of names) {
    const expected = cases[name].told;
    if (expected === "nothing") {
      await compare.same(name, 404, at(of(name), "recovery"));
      continue;
    }
    const own = await same(bench, name, of(name));
    if (!own) continue;
    answers.set(name, own);
    const verdict = own.branch === "comparison" ? own.recommendation?.kind : own.branch;
    compare.note(name, verdict === expected ? null : `is told ${verdict}`);
  }
  const check = (name: Name, what: string, tell: (own: Health) => unknown, expected: unknown) => {
    const own = answers.get(name);
    const [is, was] = [JSON.stringify(own && tell(own)), JSON.stringify(expected)];
    compare.note(`${what} ${name}`, is === was ? null : `is ${is}, not ${was}`);
  };
  const advice = (name: string) => (own: Health) => own.recommendation?.[name];
  check("with a goal that earns more", "the best goal", advice("goalId"), "target-horizon");
  check("with a goal that earns more", "what is compared", (own) => own.comparison.length, 5);
  check("in yen", "the best goal", advice("goalId"), "hold-value");
  check("with value at risk", "the reason", advice("reason"), "economics");
  check("that waits for goals", "what is computed", (own) => own.computing, true);
  check("that waits for goals", "what is compared", (own) => own.comparison.length, 3);
  check("that has a goal", "the grades", disclosed, "6/4");
  check("of many rules", "the grades", (own) => own.grades.length, 5);
  for (const [name, expected] of [
    ["untouched", "resolved usd"],
    ["of some listings", "resolved usd"],
    ["of some cards", "none"],
    ["of stock nobody counts", "none"],
    ["of a listing without a currency", "none"],
    ["of nothing", "none"],
  ] as const)
    check(name, "the Economics", economics, expected);
  const lines = (own: Health) => own.whatIf?.portfolios?.map(({ key, listingCount }) => `${key} ${listingCount}`);
  // Every active listing but the paused one, by product line.
  check("untouched", "the stock", lines, ["overall 11", "ref_a 4", "Ref_a 1", "ref_b 3", "__none__ 3"]);

  // Of a seller's only policy when none is named, and otherwise of none.
  for (const [caller, may] of [
    ["recovery", false],
    ["stranger", true],
    ["owner", true],
    ["viewer", false],
  ] as const) {
    const name = `the health of a ${caller}`;
    const own = await same(bench, name, health, caller);
    if (!own) continue;
    const [count, isOfOne] = [own.policies.length, own.target !== null];
    compare.note(name, isOfOne === (count === 1) ? null : `is of ${own.target?.policyId} of ${count}`);
    compare.note(name, caller !== "recovery" || count === names.length ? null : `is of ${count} policies`);
    compare.note(name, own.canCompute === may ? null : "has another say");
  }
  const owners = await same(bench, "a policy of a seller who has halted", `${health}?policyId=${halted}`, "owner");
  const advised = owners?.recommendation?.kind;
  compare.note("a policy of a seller who has halted", advised === "halted" ? null : `is told ${advised}`);
  await same(bench, "a stranger's policy", `${health}?policyId=${id("rpp", 24)}`, "stranger");

  for (const [name, path, caller] of [
    ["another's policy", of("untouched"), "owner"],
    ["no such policy", `${health}?policyId=${id("rpp", 999)}`, "recovery"],
    ["what is no policy", `${health}?policyId=%20`, "recovery"],
    ["the longest name", `${health}?policyId=${"x".repeat(256)}`, "recovery"],
    ["the first of two", `${health}?policyId=zzz&policyId=${idOf("untouched")}`, "recovery"],
  ] as const)
    await compare.same(name, 404, at(path, caller));
  for (const query of ["policyId=", "policyId", `policyId=${"x".repeat(257)}`, "policy=1", "goals=", "goals"])
    await compare.same(`the health by ${query.slice(0, 40)}`, 400, at(`${health}?${query}`, "recovery"));
  // A value without a name is nothing that is asked for.
  await same(bench, "the health by a value without a name", `${health}?=x&policyId=${idOf("untouched")}`);
}

/** Goals with parameters a seller asks for. */
export async function goals(bench: Bench) {
  const { compare, at } = bench;
  const goal = (goalId: unknown, parameters: unknown = {}, goalVersion: unknown = 1) => ({
    goalId,
    goalVersion,
    parameters,
  });
  const few = "with a few goals";
  const compared = async (name: string, requests: unknown, count: number) => {
    const own = await same(bench, name, of(few, requests));
    compare.note(name, !own || own.comparison.length === count ? null : `has ${own.comparison.length} goals`);
  };
  await compared("no goal in particular", [], 1);
  await compared("a goal as it is", [goal("target-horizon", { horizonDays: 30 })], 1);
  await compared("a goal with a longer horizon", [goal("target-horizon", { horizonDays: 60 })], 2);
  await compared("a goal by a version with a point", '[{"goalId":"hold-value","goalVersion":1.0,"parameters":{}}]', 1);
  await compared("a goal at its bounds", [goal("cash-target", { days: 365 }), goal("fixed-percentile")], 1);

  const wrong = [
    null,
    "cash-target",
    [],
    goal(1),
    goal("cash-target", {}, "1"),
    goal("cash-target", {}, 1.5),
    goal("cash-target", {}, 2),
    goal("cash-target", {}, -0),
    goal("nothing"),
    goal("cash-target", null),
    goal("cash-target", []),
    { ...goal("cash-target"), more: 1 },
    goal("fixed-percentile", { percentile: "65" }),
    goal("fixed-percentile", { percentile: -1, "\u{1F409}": 1, "\uFF5E": 2, b: 3 }),
    goal("target-horizon", { horizonDays: 1e9 }),
    goal("hold-value"),
    goal("hold-value"),
  ];
  for (const [n, request] of wrong.slice(0, -2).entries())
    await compare.same(`goal ${n} that cannot be followed`, 400, at(of(few, [request]), "recovery"));
  const all = await compare.same("goals that cannot be followed", 400, at(of(few, wrong), "recovery"));
  const { error } = all.native.json<Readonly<{ error: Readonly<{ details: readonly unknown[] }> }>>();
  compare.note("goals that cannot be followed", error.details.length === 16 ? null : `are ${error.details.length}`);
  for (const text of ["{}", "null", "1", "[", "[1,]", '"x"', "[01]", "[NaN]"])
    await compare.same(`goals that are ${text}`, 400, at(of(few, text), "recovery"));
  // A policy that is no single rule has no goals to compare, so nobody looks at them.
  await same(bench, "goals of a policy of many rules", of("of many rules", [null]));
}

/** A stock is read by 500 listings at once, and told as one. */
export async function pages(bench: Bench) {
  const { compare, databases } = bench;
  let listed = 0;
  // The first page that has 500 listings of its own says nothing of a currency.
  for (const [count, currency] of [
    [500, "USD"],
    [501, "USD"],
    [1_000, "EUR"],
    [1_007, "EUR"],
  ] as const) {
    const more = count - 11;
    for (const side of sides) await listMore(databases.on(side, "pricing"), listed + 1, more);
    listed = more;
    const name = `a stock of ${count} listings`;
    const own = await same(bench, name, of("untouched"));
    if (!own) continue;
    const [overall, ...lines] = own.whatIf?.portfolios ?? [];
    const is = [overall?.listingCount, overall?.currencyCode, lines.reduce((sum, line) => sum + line.listingCount, 0)];
    compare.note(name, is.join() === [count, currency, count].join() ? null : `is ${is}`);
  }
  for (const side of sides) await listNoMore(databases.on(side, "pricing"));
  const own = await same(bench, "the stock without all of these", of("untouched"));
  const left = own?.whatIf?.portfolios?.[0]?.listingCount;
  compare.note("the stock without all of these", left === 11 ? null : `has ${left} listings`);
}

/** Policies of the platform, and terms, that say otherwise or cannot be read. */
export async function otherwise(bench: Bench, forgotten: () => Promise<unknown>) {
  const { compare, at, databases } = bench;
  const everywhere = async (context: "pricing" | "commercial-terms", sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };
  const graded = async (when: string, expected: string) => {
    await forgotten();
    const own = await same(bench, `grades ${when}`, of("that has a goal"));
    compare.note(`grades ${when}`, own && disclosed(own) !== expected ? `are ${disclosed(own)}` : null);
  };
  const ledger = "pricing.forecast-ledger";
  const add = async (name: string, value: unknown, from: string) => {
    for (const side of sides)
      await addPolicy(databases.on(side, "pricing"), name, ledger, value, { effective_from: from });
  };
  await graded("by no policy", "6/4");
  await add(
    "other horizons",
    { horizonsDays: [7, 21], graceDays: 0, adoptionHorizonDays: 21, gradeDisclosureMinimumCount: 10 },
    ago(2 * hour),
  );
  await graded("by other horizons", "2/1");
  await add("of many", { gradeDisclosureMinimumCount: 31 }, ago(hour));
  await graded("of many listings", "6/1");
  await add("unreadable", { graceDays: "2" }, ago(minute));
  await forgotten();
  await unread(bench, "grades nobody can read", at(of("that has a goal"), "recovery"), 500);
  await same(bench, "a choice of policies all the same", health);
  await everywhere("pricing", "DELETE FROM platform_policy_documents WHERE policy_key = $1", [ledger]);
  await graded("by no policy again", "6/4");

  const known = async (when: string, stock: "told" | "nothing" | "unavailable", terms: string) => {
    await forgotten();
    const own = await same(bench, when, of("untouched"));
    if (!own) return "";
    const portfolios = own.whatIf?.portfolios?.length;
    const is = portfolios === undefined ? "unavailable" : portfolios > 0 ? "told" : "nothing";
    compare.note(when, is === stock ? null : `has a stock that is ${is}`);
    compare.note(when, economics(own) === terms ? null : `has Economics that are ${economics(own)}`);
    return JSON.stringify(own.goals);
  };
  // What one part of an answer needs does not hold up the rest.
  const [points, pages] = ["pricing_demand_curve_points", "commercial_terms_account_pages"];
  await everywhere("pricing", `ALTER TABLE ${points} RENAME TO ${points}_away`);
  await known("a health without curves", "unavailable", "resolved usd");
  await everywhere("pricing", `ALTER TABLE ${points}_away RENAME TO ${points}`);
  await everywhere("commercial-terms", `ALTER TABLE ${pages} RENAME TO ${pages}_away`);
  await known("a health without terms", "told", "unavailable terms-unavailable");
  await everywhere("commercial-terms", `ALTER TABLE ${pages}_away RENAME TO ${pages}`);
  await known("a health with all of it again", "told", "resolved usd");
  for (const type of ["pricing.pricing-health.what-if-failed", "pricing.economics.terms-read-failed"])
    compare.note("the log", bench.hosts.logs().includes(type) ? null : `says nothing of ${type}`);

  const moved = "UPDATE pricing_market_listing_inputs SET seller_account_id = $2 WHERE seller_account_id = $1";
  const nobody = id("acc", 999);
  await everywhere("pricing", moved, [accounts.recovery, nobody]);
  await known("a health of a seller who lists nothing", "nothing", "none");
  await everywhere("pricing", moved, [nobody, accounts.recovery]);

  // An agreement of the seller's own, by the name Commercial Terms has for it.
  const agreement = `commercial-terms.agreement.${accounts.recovery.toLowerCase().replaceAll("_", "-")}`;
  for (const side of sides)
    await addPolicy(
      databases.on(side, "commercial-terms"),
      "agreement",
      agreement,
      {
        marketplaceSalesFeePercentageBps: "x",
        marketplaceSalesFeeFixedAmount: "0.00",
        shippingAllowancePercentageBps: 0,
      },
      { context_name: "commercial-terms" },
    );
  await known("a health by a fee that is no number", "told", "unavailable terms-unavailable");
  await everywhere(
    "commercial-terms",
    `UPDATE platform_policy_documents SET value = value || '{ "marketplaceSalesFeePercentageBps": 125 }' WHERE policy_key = $1`,
    [agreement],
  );
  const agreed = await known("a health by an agreement", "told", "resolved usd");
  compare.note("a health by an agreement", agreed.includes('"effectiveValue":125,') ? null : "has another fee");
  await everywhere("commercial-terms", "DELETE FROM platform_policy_documents WHERE policy_key = $1", [agreement]);
  await known("a health without the agreement", "told", "resolved usd");
}
