import type { JsonObject as Json } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { id } from "./callers";
import { callersTrace } from "./collections-additions";
import { strike, type Caught } from "./collections-failures";
import { sides, type Side } from "./databases";
import { unread } from "./payments-reads";
import { dryRuns } from "./pricing-dry-runs";
import { health } from "./pricing-health";
import { body, everyRule, policies, policy } from "./pricing-policies";
import { words } from "./pricing-words";
import { count, post } from "./pricing-writes";
import type { Woken } from "./woken";

const computeOf = (n: number) => `${health}/${id("rpp", n)}/compute`;
const compareOf = (n: number) => `${health}/${id("rpp", n)}/compare`;
const tables = ["runs", "run_jobs", "run_job_events"].map((name) => `pricing_repricing_dry_${name}`);
/** How many runs there are, how many jobs, and how many events of those. */
const counts = (bench: Bench) => Promise.all(tables.map((table) => count(bench, table)));

const rule = body.rules[0]!;
const directive = rule.directive as Json;
/** A body whose last rule says something else. */
export const saying = (change: Json): Json => ({
  ...body,
  rules: [{ ...rule, directive: { ...directive, ...change } }],
});
export const goal = (goalId: string, parameters: Json = {}, goalVersion: unknown = 1) => ({
  goalId,
  goalVersion,
  parameters,
});
export const aimed = (own: Json) => saying({ anchorChain: [{ source: "curve-objective", ...own }] });

/** What a body says, as the editor signs it. */
function signed(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(signed).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1));
  return `{${members.map(([name, own]) => `${JSON.stringify(name)}:${signed(own)}`).join(",")}}`;
}
/** The body with how it was made. */
export const made = (own: Json, source: Json, change: Json = {}): Json => {
  const { scope, excludedListingIds = [], rules, maxChangesPerDay } = own;
  const semanticBody = signed({ scope, excludedListingIds, rules, maxChangesPerDay });
  return { ...own, authoringIntent: { version: 1, compilerVersion: 1, source, semanticBody, ...change } };
};

export const listingIds = (...of: readonly unknown[]): Json => ({ kind: "listing-set", listingIds: of as never });

export const refusedBodies: readonly (readonly [name: string, body: unknown])[] = [
  ["nothing", {}],
  ["no body", ""],
  ["no JSON", "{"],
  ["null", "null"],
  ["a list", []],
  ["a text", '"x"'],
  ["a number", "5"],
  ["no word of the policy it replaces", { ...body, replacingPolicyId: null }],
  ["a policy it replaces that is a number", { ...body, replacingPolicyId: 20 }],
  // Which policy it is for is looked at before what it says.
  ["neither a policy nor a rule", { replacingPolicyId: [], rules: [] }],
  ["no scope", { ...body, scope: null }],
  ["a scope nobody knows", { ...body, scope: { kind: "everything" } }],
  ["no listings", { ...body, scope: listingIds() }],
  ["a listing without a name", { ...body, scope: listingIds("\u00a0\ufeff") }],
  ["a listing that is a number", { ...body, scope: listingIds(1) }],
  ["no categories", { ...body, scope: { kind: "catalog-filter", categoryIds: [] } }],
  ["exclusions that are blank", { ...body, excludedListingIds: ["lst_1", " "] }],
  ["exclusions that are a text", { ...body, excludedListingIds: "lst_1" }],
  ["no changes a day", { ...body, maxChangesPerDay: 0 }],
  ["too many changes a day", { ...body, maxChangesPerDay: 501 }],
  ["half a change a day", { ...body, maxChangesPerDay: 1.5 }],
  ["changes a day as text", { ...body, maxChangesPerDay: "5" }],
  ["no rules", { ...body, rules: [] }],
  ["rules that are an object", { ...body, rules: {} }],
  ["rules that say how many they are", { ...body, rules: { length: 1 } }],
  ["rules that are a text", { ...body, rules: "x" }],
  ["too many rules", { ...body, rules: Array.from({ length: 21 }, () => rule) }],
  ["two rules for all", { ...body, rules: [rule, rule] }],
  ["no rule for the rest", { ...body, rules: everyRule.slice(0, 2) }],
  ["a rule without conditions", { ...body, rules: [{ directive }] }],
  ["a rule without a directive", { ...body, rules: [{ conditions: [] }] }],
  ...(
    [
      ["nobody knows", { type: "weather" }],
      ["is nothing", null],
      ["names no category", { type: "category", categoryId: " " }],
      ["has no category", { type: "category" }],
      ["is of no quantity", { type: "quantity-at-least", quantity: 0 }],
      ["is of a quantity as text", { type: "quantity-at-least", quantity: "4" }],
      ["is of half a day", { type: "listing-age-at-least", days: 0.5 }],
      ["is of no others", { type: "competing-listing-count-at-least", count: -1 }],
      ["is of no day", { type: "schedule-window", daysOfWeek: [], startTime: "09:00", endTime: "10:00" }],
      ["is of an eighth day", { type: "schedule-window", daysOfWeek: [7], startTime: "09:00", endTime: "10:00" }],
      ["starts too late", { type: "schedule-window", daysOfWeek: [1], startTime: "24:00", endTime: "10:00" }],
      ["ends at no time", { type: "schedule-window", daysOfWeek: [1], startTime: "09:00", endTime: "10:00\n" }],
      ["starts at nothing", { type: "schedule-window", daysOfWeek: [1], endTime: "10:00" }],
    ] as const
  ).map(
    ([name, condition]) =>
      [`a condition that ${name}`, { ...body, rules: [{ conditions: [condition], directive }, rule] }] as const,
  ),
  ...(
    [
      ["no currency", { currencyCode: null }],
      ["a currency of four letters", { currencyCode: "EURO" }],
      ["a currency that is a number", { currencyCode: 840 }],
      ["no floor", { floor: null }],
      ["a floor of nothing", { floor: { mode: "absolute", amount: "0.00" } }],
      ["a floor that is no amount", { floor: { mode: "absolute", amount: "1.001" } }],
      ["a floor that is a number", { floor: { mode: "absolute", amount: 1 } }],
      ["a floor without a margin", { floor: { mode: "cost-basis-plus-margin", absoluteFallbackAmount: "1" } }],
      [
        "a floor with too much margin",
        { floor: { mode: "cost-basis-plus-margin", marginPercent: 1_000.5, absoluteFallbackAmount: "1" } },
      ],
      [
        "a floor above its ceiling",
        {
          floor: { mode: "cost-basis-plus-margin", marginPercent: 5, absoluteFallbackAmount: "2.00" },
          ceiling: { mode: "absolute", amount: "2" },
        },
      ],
      ["a ceiling at its floor", { ceiling: { mode: "absolute", amount: "1.00" } }],
      ["a ceiling of nothing", { ceiling: { mode: "percent", percent: 0 } }],
      ["a ceiling too high", { ceiling: { mode: "percent", percent: 1_001 } }],
      ["an offset too far", { offset: { mode: "percent", percent: -1_000.5 } }],
      ["an offset as text", { offset: { mode: "percent", percent: "1" } }],
      ["an offset that is no amount", { offset: { mode: "absolute", amount: "+1.00" } }],
      ["a tolerance below nothing", { tolerance: { mode: "percent", percent: -0.5 } }],
      ["a tolerance as text", { tolerance: { mode: "percent", percent: "2" } }],
      ["a tolerance that is no number", { tolerance: { mode: "percent", percent: "x" } }],
      ["a tolerance of nothing at all", { tolerance: { mode: "percent", percent: null } }],
      ["a tolerance with a minus", { tolerance: { mode: "absolute", amount: "-0.01" } }],
      ["an increment of nothing", { rounding: { mode: "increment", incrementAmount: "0" } }],
      ["no rounding", { rounding: null }],
      ["a move of nothing", { maxMovePercent: 0 }],
      ["a move too far", { maxMovePercent: 100.5 }],
      ["an end nobody knows", { terminal: { kind: "burn" } }],
      ["a pause without a reason", { terminal: { kind: "pause", reason: " " } }],
      ["a last price below its floor", { terminal: { kind: "fallback-price", amount: "0.99" } }],
      ["no anchor", { anchorChain: [] }],
      ["an anchor that is nothing", { anchorChain: [null] }],
      ["six anchors", { anchorChain: Array.from({ length: 6 }, () => ({ source: "last-sold" })) }],
      ["strata of another anchor", { anchorChain: [{ source: "last-sold", strata: "hard" }] }],
      ["strata nobody knows", { anchorChain: [{ source: "lowest-competing-ask", strata: "soft" }] }],
      ["any ask without a band", { anchorChain: [{ source: "lowest-competing-ask", strata: "any" }] }],
      [
        "any ask with a band too wide",
        {
          anchorChain: [
            {
              source: "lowest-competing-ask",
              strata: "any",
              band: { ground: "market-estimate", minPercentOfGround: 49 },
            },
          ],
        },
      ],
      ["a band of another anchor", { anchorChain: [{ source: "market-estimate", band: null }] }],
      ["a percentile too high", { anchorChain: [{ source: "comp-percentile", percentile: 100 }] }],
      ["guardrails that are nothing", { guardrails: null }],
      ["a guardrail that is nothing", { guardrails: [null] }],
      ["a guardrail nobody knows", { guardrails: [{ kind: words }] }],
      ["a guardrail without a name", { guardrails: [{}] }],
      ["a guardrail with an odd name", { guardrails: [{ kind: ["a", null, 1] }] }],
      [
        "a guardrail twice",
        {
          guardrails: [
            { kind: "market-evidence-floor", percentOfEstimate: 60 },
            { kind: "market-evidence-floor", percentOfEstimate: 60 },
          ],
        },
      ],
      ["a guardrail with more", { guardrails: [{ kind: "market-evidence-floor", percentOfEstimate: 60, more: 1 }] }],
      ["a guardrail too low", { guardrails: [{ kind: "market-evidence-floor", percentOfEstimate: 49.5 }] }],
      ["a guardrail for goals", { guardrails: [{ kind: "hopeless-forecast-hold" }] }],
      ["a guardrail of dollars in euros", { ...(everyRule[6]!.directive as Json), currencyCode: "EUR" }],
    ] as const satisfies readonly (readonly [string, Json])[]
  ).map(([name, change]) => [name, saying(change)] as const),
  ...(
    [
      ["no goal that is known", goal("nothing")],
      ["a goal of a later version", goal("cash-target", {}, 2)],
      ["a goal by a version as text", goal("cash-target", {}, "1")],
      ["a goal without parameters", { goalId: "cash-target", goalVersion: 1 }],
      ["a goal with odd parameters", goal("fixed-percentile", { percentile: -1, zeta: 1, alpha: 2 })],
      ["a goal with a list of parameters", goal("cash-target", [1, 2] as never)],
      ["a goal with a text of parameters", goal("cash-target", "ab" as never)],
    ] as const
  ).map(([name, own]) => [name, aimed(own as Json)] as const),
];

/** Dry runs a seller asks for. */
export const requested = (woken: Woken) => async (bench: Bench) => {
  const { compare, at } = bench;
  const before = await counts(bench);
  for (const [name, own] of refusedBodies) await compare.same(`a run of ${name}`, 400, post(bench, dryRuns, own));
  for (const [name, replacingPolicyId] of [
    ["another's policy", id("rpp", 24)],
    ["no such policy", id("rpp", 999)],
    ["a policy without a name", ""],
  ] as const)
    await compare.same(`a run for ${name}`, 404, post(bench, dryRuns, { ...body, replacingPolicyId }));
  for (const [name, own] of [
    ["a policy no column can name", { ...body, replacingPolicyId: "a\u0000b" }],
    ["a listing no column can name", { ...body, scope: listingIds("a\u0000b") }],
  ] as const)
    await compare.same(`a run of ${name}`, 400, post(bench, dryRuns, own));
  const after = await counts(bench);
  compare.note("runs that are refused", after.join() === before.join() ? null : `are ${before} and then ${after}`);

  /** What each preset comes to, as the editor asks for it. */
  const preset = async (name: string, knob: number, change: Json = {}) => {
    const input = {
      ...{ preset: name, name: words, currencyCode: "USD", floor: { mode: "absolute", amount: "1.00" }, knob },
      ...{ ...(name === "slow-stock" ? { ageDays: 60 } : {}), scope: { kind: "all-listings" }, ...change },
    };
    const ask = post(bench, `${policies}/presets/compile`, input);
    return (await compare.alone(`the preset ${name}`, "typescript", ask, "front", 200)).json<Json>();
  };
  const premium = await preset("premium", 5);
  const own = premium.authoringIntent as Json;
  const horizon = goal("target-horizon", { horizonDays: 30 }) as Json;
  const byGoal = { kind: "goal", ...horizon };
  const taken: readonly (readonly [name: string, body: unknown, isMade?: boolean])[] = [
    ["a policy", body],
    ["every rule", { ...body, rules: everyRule, more: words }],
    ["a policy it replaces", { ...body, replacingPolicyId: id("rpp", 20) }],
    ["a policy it replaces that is gone", { ...body, replacingPolicyId: id("rpp", 23) }],
    [
      "a body with spaces and more",
      {
        ...saying({
          currencyCode: " eur ",
          floor: { mode: "absolute", amount: " 01.50 ", more: 1 },
          offset: { mode: "nothing", amount: "\ufeff-0" },
          tolerance: { amount: " 0.0 " },
          rounding: { mode: "up", more: { b: 1, a: 2 } },
          terminal: { kind: "pause", reason: ` ${words} `, more: 1 },
          ceiling: { mode: "percent", percent: 1e3, more: 1 },
          maxMovePercent: 1.5e1,
          more: 1,
        }),
        scope: { ...listingIds("lst_b ", "lst_\u{1F409}", "lst_\uff5e", "lst_a", "lst_b"), more: 1 },
        excludedListingIds: [`${words}`, " lst_9", "lst_10", "lst_9"],
        maxChangesPerDay: 5e2,
      },
    ],
    ["exclusions that are nothing", { ...body, excludedListingIds: 0 }],
    ["a scope with more", { ...body, scope: { kind: "all-listings", more: [words] } }],
    ["numbers with a part", JSON.stringify(body).replace('"maxChangesPerDay":5', '"maxChangesPerDay":5.0')],
    ["less than nothing by nothing", JSON.stringify(body).replace("-1.5", "-0.0")],
    ["a goal without its parameters", aimed(goal("target-horizon") as Json)],
    ["a goal with its maker", made(aimed(horizon), byGoal), true],
    [
      "a goal with all it can have",
      made(aimed(goal("cash-target", { amount: 100, days: 30 }) as Json), {
        ...{ kind: "goal", ...goal("cash-target", { days: 30, amount: 100 }) },
      } as Json),
      true,
    ],
    ["a preset", premium, true],
    ["a preset with more", { ...premium, authoringIntent: { ...own, more: 1 } }, true],
    ["a preset by its source with more", made(premium, { ...(own.source as Json), more: words }), true],
    ["another preset", await preset("beat-lowest", 0), true],
    ["a preset of old stock", await preset("slow-stock", 12.5), true],
    ["a preset of the market", await preset("track-market", -3, { currencyCode: "EUR" }), true],
    ["a preset of listings in no order", await preset("premium", 5, { scope: listingIds("lst_2", "lst_1") }), true],
    // What no longer is what its maker made it to be.
    ["a preset that was changed", { ...premium, maxChangesPerDay: 249 }],
    ["a preset of a later editor", { ...premium, authoringIntent: { ...own, compilerVersion: 2 } }],
    ["a preset signed by something else", { ...premium, authoringIntent: { ...own, semanticBody: "{}" } }],
    ["a preset nobody knows", made(premium, { ...(own.source as Json), preset: "toString" })],
    ["a preset too far", made(premium, { ...(own.source as Json), knob: 31 })],
    ["a preset by a knob as text", made(premium, { ...(own.source as Json), knob: "5" })],
    ["a preset of half a day", made(premium, { ...(own.source as Json), ageDays: 45.5 })],
    ["a preset of no age", made(premium, { kind: "preset", preset: "premium", knob: 5 })],
    ["a preset of other rules", made(body, own.source as Json)],
    ["a maker of another kind", made(premium, { kind: "hand" })],
    ["no maker", made(premium, null as never)],
    ["a goal of other parameters", made(aimed(horizon), { ...byGoal, parameters: { horizonDays: 31 } })],
    ["a goal of not all parameters", made(aimed(goal("target-horizon") as Json), { ...byGoal, parameters: {} })],
    ["a goal without rules of its own", made(body, byGoal)],
    ["a goal without parameters of its maker", made(aimed(horizon), { ...byGoal, parameters: null })],
  ];
  const ids = new Set<string>();
  const heard = await woken(bench, async () => {
    for (const [n, [name, asked, isMade = false]] of taken.entries()) {
      const door = n % 2 ? "back" : "front";
      const answers = await compare.same(`a run of ${name}`, 202, post(bench, dryRuns, asked), { door });
      const { dryRunId, body: kept } = answers.native.json<Readonly<{ dryRunId: string; body: Json }>>();
      compare.note(`a run of ${name}`, "authoringIntent" in kept === isMade ? null : "says otherwise how it was made");
      ids.add(dryRunId);
      const run = (side: Side) => at(`${dryRuns}/${answers[side].json<{ dryRunId: string }>().dryRunId}`, "owner");
      for (const door of ["front", "back"] as const)
        await compare.same(`what becomes of a run of ${name}`, 200, run, { door });
    }
  });
  compare.note("the runs", ids.size === taken.length ? null : `have ${ids.size} names`);
  compare.note("the workers", heard.native.length === taken.length ? null : `are woken ${heard.native.length} times`);
  for (const [n, told] of heard.typescript.entries())
    compare.note(`the workers, ${n}`, compare.twins.difference(told, heard.native[n] ?? ""));
  const traceparent = `00-${callersTrace}-00f067aa0ba902b7-01`;
  const traced = at(dryRuns, "owner", { method: "POST", body, headers: { traceparent } });
  await compare.same("a run of a caller with a trace", 202, traced);
  await compare.same("a stranger's run", 202, post(bench, dryRuns, body, "stranger"));
};

/** Runs of a policy as it is in force, and with goals. */
export async function computed(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, status, n, caller = "owner"] of [
    ["in force", 202, 20],
    ["with every rule", 202, 21],
    ["that was changed since", 202, 27],
    ["with a stored unknown grading", 202, 28],
    ["that is paused", 404, 22],
    ["that is deleted", 404, 23],
    ["of a stranger", 404, 24],
    ["of a stranger by its owner", 202, 24, "stranger"],
    ["that nobody has", 404, 999],
    // Its stream is of the one, and the list has it for the other.
    ["listed for another", 404, 25, "stranger"],
    ["listed for another, by that one", 404, 25],
  ] as const satisfies readonly (readonly [string, number, number, ("owner" | "stranger")?])[]) {
    // Whatever a body says, nobody reads it.
    for (const [door, own] of [
      ["front", undefined],
      ["back", "{"],
    ] as const)
      await compare.same(`a policy ${name}`, status, post(bench, computeOf(n), own, caller), { door });
  }

  const wrong = "compared";
  // A run for each goal there is, whichever of them are named.
  const every = 5;
  for (const [name, status, n, own, caller = "owner"] of [
    ["what is no JSON", 400, 20, "{"],
    ["null", 400, 20, "null"],
    ["a list", 400, 20, []],
    ["nothing", 400, 20, {}],
    ["no list of goals", 400, 20, { goals: {} }],
    ["goals and more", 400, 20, { goals: [], more: 1 }],
    ["more alone", 400, 20, { more: [] }],
    // What is no request is said first, then whether there is a policy, then what is wrong with the goals.
    ["what is no JSON for no policy", 400, 999, "{"],
    ["goals nobody knows for no policy", 404, 999, { goals: [goal("nothing")] }],
    ["goals nobody knows for many rules", 404, 21, { goals: [goal("nothing")] }],
    ["goals of a policy that is paused", 404, 22, undefined],
    ["goals nobody knows", 400, 20, { goals: [goal("nothing"), null, goal("cash-target", {}, 2), goal(words)] }],
    [
      "goals with odd parameters",
      400,
      20,
      { goals: [goal("fixed-percentile", { percentile: -1, b: 1, a: 2 }), goal("cash-target", { days: 0 })] },
    ],
    ["a goal twice", 400, 20, { goals: [goal("hold-value"), goal("hold-value")] }],
    ["the policy of another by its stream", 409, 25, undefined, "stranger"],
    ["no goal in particular", 202, 20, undefined],
    ["spaces", 202, 20, " \n\u00a0\ufeff"],
    ["no goals", 202, 20, { goals: [] }],
    ["one goal", 202, 20, { goals: [goal("hold-value")] }],
    [
      "goals as they are asked for",
      202,
      27,
      { goals: [goal("target-horizon", { horizonDays: 60 }), goal("cash-target")] },
    ],
  ] as const satisfies readonly (readonly [string, number, number, unknown, ("owner" | "stranger")?])[]) {
    const before = await counts(bench);
    const ask = post(bench, compareOf(n), own, caller);
    const { native } = await compare.same(`${wrong} by ${name}`, status, ask);
    const runs = status === 202 ? native.json<Readonly<{ runs: readonly unknown[] }>>().runs.length : 0;
    compare.note(`${wrong} by ${name}`, status !== 202 || runs === every ? null : `asks for ${runs} runs`);
    const after = await counts(bench);
    const isWhole = after.every((count, n) => count - before[n]! === runs);
    compare.note(`${wrong} by ${name}`, isWhole ? null : `stored ${before} and then ${after} for ${runs}`);
  }

  // A policy in force that nobody could save today.
  const stream = `stream_id = 'pricing.repricing-policy-${id("rpp", 27)}' AND event_type LIKE '%.revised'`;
  const allow = async (changes: number) => {
    for (const side of sides)
      await databases
        .on(side, "pricing")
        .query(
          `UPDATE event_store_events SET payload = jsonb_set(payload, '{maxChangesPerDay}', '${changes}') WHERE ${stream}`,
        );
  };
  await allow(0);
  await unread(bench, "a run of what cannot be saved", post(bench, computeOf(27)), 500);
  await unread(bench, "goals for what cannot be saved", post(bench, compareOf(27)), 500);
  await allow(5);
  await compare.same("a run of what can be saved again", 202, post(bench, computeOf(27)));
  await compare.same("the policy it is of", 200, bench.at(policy("of before requests"), "owner"));
}

const crowded = 12;

/** Many runs at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const before = await counts(bench);
  const all = { goals: [goal("hold-value"), goal("cash-target"), goal("profit-per-day")] };
  const asks = Array.from(
    { length: crowded },
    (_, n) =>
      [
        post(bench, dryRuns, { ...body, replacingPolicyId: id("rpp", 20) }),
        post(bench, computeOf(20)),
        post(bench, compareOf(20), all),
      ][n % 3]!,
  );
  const answers = await atOnce(bench, "runs at once", [202], asks);
  type Told = Readonly<{ dryRunId?: string; runs?: readonly Readonly<{ dryRunId: string }>[] }>;
  const ids = answers.flatMap((answer) => {
    const { dryRunId, runs } = answer.json<Told>();
    return runs ? runs.map((run) => run.dryRunId) : [dryRunId!];
  });
  // One run each, and one for each of five goals.
  const expected = (crowded / 3) * (1 + 1 + 5);
  compare.note("runs at once", new Set(ids).size === expected ? null : `are ${new Set(ids).size}`);
  const after = await counts(bench);
  const isWhole = after.every((count, n) => count - before[n]! === expected);
  compare.note("runs at once", isWhole ? null : `stored ${before} and then ${after}`);
}

const event: Caught = {
  table: "pricing_repricing_dry_run_job_events",
  on: "BEFORE INSERT ON pricing_repricing_dry_run_job_events",
  when: "true",
};
/** The commit itself, once a run is written. */
const added = (when = "true"): Caught => ({
  table: "pricing_repricing_dry_runs",
  on: "AFTER INSERT ON pricing_repricing_dry_runs DEFERRABLE INITIALLY DEFERRED",
  when,
  kind: "CONSTRAINT",
});

/** The host dies before a run is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const goals = [goal("hold-value"), goal("cash-target"), goal("profit-per-day")];
  const ofThird = added("NEW.body::text LIKE '%hold-value%'");
  for (const [name, ask, write, isStored, stored, whole] of [
    ["before the job of a run", post(bench, dryRuns, body), event, false, 0, 1],
    ["as a run is committed", post(bench, dryRuns, body), added(), true, 1, 1],
    ["as a policy's run is committed", post(bench, computeOf(20)), added(), true, 1, 1],
    // The run of each goal is stored for itself, so those before it stay.
    ["before the third of five goals", post(bench, compareOf(20), { goals }), ofThird, false, 2, 5],
    ["as the third of five goals is committed", post(bench, compareOf(20), { goals }), ofThird, true, 3, 5],
  ] as const) {
    const before = await counts(bench);
    await strike(bench, "pricing", name, ask, write, isStored);
    const after = await counts(bench);
    // All of a run is there, or nothing.
    const isWhole = after.every((count, n) => count - before[n]! === stored);
    compare.note(name, isWhole ? null : `stored ${before} and then ${after}, not ${stored}`);
    await compare.alone(`${name}, again`, "native", ask, "front", 202);
    const again = await counts(bench);
    const isAgain = again.every((count, n) => count - after[n]! === whole);
    compare.note(`${name}, again`, isAgain ? null : `stored ${after} and then ${again}, not ${whole}`);
  }
}
