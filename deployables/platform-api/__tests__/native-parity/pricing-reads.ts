import { everyCaller, type Bench } from "./bench";
import { id } from "./callers";
import { categories, prerequisites } from "./pricing-authoring";
import { dryRuns } from "./pricing-dry-runs";
import { health } from "./pricing-health";
import { page, pages, rollups, series } from "./pricing-markets";
import { halt, policies, requests } from "./pricing-policies";
import { jobPath, recommendation, recommendations } from "./pricing-recommendations";
import { busy, listings, policyOf, upload, uploads as kept } from "./pricing-fixtures";

export const bulk = "/account/bulk-reprice";
export const job = (name: string) => `${bulk}/jobs/${upload(name)}`;
export const summary = "/account/repricing-policies/attention-summary";
export const budget = "/account/repricing-policies/budget";
export const activityOf = (n: number) => `/account/repricing-policies/${policyOf(n)}/activity`;

export async function uploads({ compare, at }: Bench) {
  await compare.same("bulk prices", 200, at(bulk, "owner"));
  await compare.same("bulk prices with a query", 200, at(`${bulk}?a=1`, "owner"));
  for (const [name, { of }] of Object.entries(kept))
    await compare.same(`the upload ${name}`, of === undefined ? 200 : 404, at(job(name), "owner"));
  await compare.same("a stranger's own upload", 200, at(job("of a stranger"), "stranger"));
  await compare.same("another's upload", 404, at(job("done"), "stranger"));
  await compare.same("no such upload", 404, at(`${bulk}/jobs/${id("job", 999)}`, "owner"));
  await compare.same("an upload in capitals", 404, at(job("done").replace("job_", "JOB_"), "owner"));
}

type Told = Readonly<{
  floorBinding: number;
  budgetExhaustedToday: readonly unknown[];
  frozenProducts: readonly unknown[];
}>;

export async function attention({ compare, at }: Bench) {
  const { native } = await compare.same("what an owner is told", 200, at(summary, "owner"));
  const { floorBinding, budgetExhaustedToday, frozenProducts } = native.json<Told>();
  const told = [floorBinding, budgetExhaustedToday.length, frozenProducts.length].join();
  compare.note("what an owner is told", told === "2,2,3" ? null : `is ${told}`);
  for (const caller of ["viewer", "stranger", "recovery"] as const)
    await compare.same(`what a ${caller} is told`, 200, at(summary, caller));
  for (const query of ["policyId=x", "a", "a=", "a=1&a=2", "=1&b=2"])
    await compare.same(`a part of it by ${query}`, 400, at(`${summary}?${query}`, "owner"));
  for (const query of ["", "&", "=1"])
    await compare.same(`all of it by ?${query}`, 200, at(`${summary}?${query}`, "owner"));
}

export async function budgets({ compare, at }: Bench) {
  for (const caller of ["owner", "viewer", "stranger", "recovery"] as const)
    for (const query of ["", "?day=2026-02-28", "?day=2024-02-29", "?day=1999-01-01"])
      await compare.same(`the budget${query} of the ${caller}`, 200, at(`${budget}${query}`, caller));
  for (const [day, status] of [
    ["2026-02-28&day=x", 200],
    ["2026-02-28&another=1", 200],
    ["2026%2D02%2D28", 200],
    ["0001-01-01", 200],
    ["9999-12-31", 200],
    ["", 400],
    ["today", 400],
    ["2026-02-29", 400],
    ["2026-02-30", 400],
    ["2026-2-28", 400],
    ["2026-13-01", 400],
    ["2026-00-01", 400],
    ["2026-01-00", 400],
    ["+2026-02-28", 400],
    ["2026-02-28T00:00:00Z", 400],
    ["2026-02-28%20", 400],
    ["2026-02-28%0A", 400],
    ["%D9%A2026-02-28", 400],
  ] as const)
    await compare.same(`the budget of ${day}`, status, at(`${budget}?day=${day}`, "owner"));
}

type Page = Readonly<{
  rows: readonly Readonly<Record<string, unknown> & { listingId: string }>[];
  next: string | null;
  filterCounts: Readonly<Record<string, number>>;
}>;

export async function activity({ compare, at }: Bench) {
  const all = activityOf(busy);
  // Every page, one after another.
  const seen = new Set<string>();
  let after: string | null = "";
  let pages = 0;
  let counts: Page["filterCounts"] = {};
  while (after !== null) {
    pages += 1;
    const { native } = await compare.same(`page ${pages}`, 200, at(`${all}${after ? `?after=${after}` : ""}`, "owner"));
    const page: Page = native.json<Page>();
    for (const { listingId } of page.rows) seen.add(listingId);
    [after, counts] = [page.next, page.filterCounts];
  }
  compare.note("the pages", [pages, seen.size].join() === [3, listings].join() ? null : `are ${pages} of ${seen.size}`);

  const { native } = await compare.same("the largest page", 200, at(`${all}?limit=50`, "owner"));
  const text = native.text;
  for (const word of [
    '"shippingBenefit":',
    '"reason":"both"',
    '"reason":"shipping"',
    '"reason":"faster-sale"',
    '"estimatedGain":null',
    '"thresholdAmount":"5.00"',
    '"thresholdAmount":"7.51"',
    '"units":5',
    '"units":0',
    '"units":null',
    '"status":"found"',
    '"status":"missing"',
  ])
    compare.note("the largest page", text.includes(word) ? null : `has no ${word}`);

  for (const filter of Object.keys(counts))
    for (const n of [busy, 1]) {
      const name = `${filter} of policy ${n}`;
      const told = (
        await compare.same(name, 200, at(`${activityOf(n)}?filter=${filter}&limit=50`, "owner"))
      ).native.json<Page>();
      compare.note(name, told.rows.length === told.filterCounts[filter] ? null : `has ${told.rows.length} rows`);
      compare.note(name, n === busy || told.rows.length > 0 || counts[filter]! > 0 ? null : "is of no listing at all");
    }
  for (const query of [
    "limit=1",
    "limit=60&limit=1",
    "filter=changed&limit=2",
    "filter=changed&limit=2&after=" + id("lst", 1_002),
    "after=" + id("lst", 1_059),
    "after=zzz",
    "after=%20",
    "after=" + "x".repeat(256),
    "after=" + encodeURIComponent("🐉".repeat(128)),
    "filter=changed&filter=nothing",
    "=x",
  ])
    await compare.same(
      `the activity by ${query}`,
      query.startsWith("limit=60") ? 400 : 200,
      at(`${all}?${query}`, "owner"),
    );
  for (const query of [
    "limit=0",
    "limit=51",
    "limit=-1",
    "limit=007",
    "limit=1.0",
    "limit=1e1",
    "limit=%201",
    "limit=1%0A",
    "limit=",
    "limit=99999999999999999999999",
    "filter=",
    "filter=Changed",
    "filter=changed%20",
    "filter=toString",
    "after=",
    "after",
    "after=" + "x".repeat(257),
    "after=" + encodeURIComponent("🐉".repeat(128) + "x"),
    "page=2",
    "limit=5&policyId=x",
  ])
    await compare.same(`the activity by ${query}`, 400, at(`${all}?${query}`, "owner"));
  await compare.same("a policy without a listing", 200, at(activityOf(2) + "?filter=changed", "owner"));
  await compare.same("a viewer's activity", 200, at(all, "viewer"));
  await compare.same("a stranger's own activity", 200, at(activityOf(3), "stranger"));
  for (const [name, path, caller] of [
    ["another's policy", activityOf(3), "owner"],
    ["another's policy by a query that is refused", activityOf(3) + "?limit=0", "owner"],
    ["no such policy", activityOf(999), "owner"],
    ["what is no policy", "/account/repricing-policies/halt/activity", "owner"],
    ["a dry run by that name", "/account/repricing-policies/dry-runs/activity", "owner"],
  ] as const)
    await compare.same(`the activity of ${name}`, 404, at(path, caller));
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "pricing.view", [
    ["GET", bulk, 200, { needs: "a caller" }],
    ["GET", `${bulk}/jobs/${id("job", 999)}`, 404, { needs: "listings.manage" }],
    ["GET", summary, 200],
    ["GET", budget, 200],
    ["GET", activityOf(999), 404],
    ["GET", policies, 200],
    ["GET", `${policies}/${id("rpp", 999)}`, 404],
    ["GET", halt, 200],
    ["GET", requests, 200],
    ["GET", categories, 200],
    ["GET", prerequisites, 200],
    ["GET", dryRuns, 200],
    ["GET", `${dryRuns}/${id("rdr", 999)}`, 404],
    ["GET", `${dryRuns}/${id("rdr", 999)}/traces`, 404],
    ["GET", recommendations, 200],
    ["GET", recommendation(999), 404],
    ["GET", `${jobPath}/${id("job", 999)}`, 404],
    ["GET", series, 200, { needs: "nothing" }],
    ["GET", rollups("quiet", "near-mint", "stats"), 200, { needs: "nothing" }],
    ["GET", pages, 200, { needs: "nothing" }],
    ["GET", page("nothing"), 404, { needs: "nothing" }],
    ["GET", `${health}?policyId=${id("rpp", 999)}`, 404],
  ]);
}
