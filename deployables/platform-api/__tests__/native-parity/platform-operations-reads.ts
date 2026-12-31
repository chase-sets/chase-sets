import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName, type Needs } from "./callers";
import type { Answer } from "./compare";
import { expected } from "./payments-reads";
import {
  about,
  acted,
  alertId,
  alike,
  documents,
  many,
  odd,
  reporter,
  runs,
  said,
} from "./platform-operations-fixtures";

export type Line = Readonly<Record<string, unknown>>;
export type Told = Readonly<{ items: readonly Line[]; total: number; count: number }>;

export const operator: CallerName = "platform admin";
export const paths = {
  reported: "experience/reported-content",
  alerts: "experience/risk-alerts",
  feedback: "experience/platform-feedback",
  file: "experience/platform-feedback/export",
  prompt: "experience/platform-feedback/prompt",
  terms: "platform/commercial-terms-attention",
  docs: "platform/public-doc-reviews",
  runs: "platform/insights/ops/reconciliation-runs",
  limits: "platform/rate-limit-policy",
  deadlines: "platform/support-deadline-policy",
  queue: "marketplace/support-requests/ops",
  cases: "marketplace/support-requests",
  flows: "marketplace/support-requests/flows",
  purchases: "marketplace/support-requests/purchases",
  sales: "marketplace/support-requests/sales",
} as const;

const list = (answer: Answer) => answer.json<Told>();
const ids = (answer: Answer, key: string) => list(answer).items.map((item) => item[key]);

/** Asks for a list by each query, and says how many it holds of how many. */
export async function counted(
  { compare, at }: Bench,
  path: string,
  queries: readonly (readonly [query: string, count: number, total: number])[],
  caller: CallerName = operator,
) {
  for (const [query, count, total] of queries) {
    const name = `${path} by ${query}, for ${caller}`;
    const { native } = await compare.same(name, 200, at(`${path}${query && `?${query}`}`, caller));
    if (native.status !== 200) continue;
    const told = list(native);
    const right = told.items.length === count && told.count === count && told.total === total;
    compare.note(name, right ? null : `has ${told.items.length}, ${told.count} and ${told.total}`);
  }
}

/** Pages of any size, for a list of this many. */
const pages = (total: number, more = "") =>
  [
    [`${more}`, Math.min(total, 50), total],
    [`${more}&limit=250`, total, total],
    [`${more}&limit=1e9`, total, total],
    [`${more}&limit=Infinity`, total, total],
    [`${more}&limit=0`, 1, total],
    [`${more}&limit=-4`, 1, total],
    [`${more}&limit=`, 1, total],
    [`${more}&limit=0x3&offset=%202%20`, 3, total],
    [`${more}&limit=2&limit=9`, 2, total],
    [`${more}&limit=250&offset=-1`, total, total],
    [`${more}&limit=250&offset=`, total, total],
    [`${more}&limit=250&offset=${total - 1}`, 1, total],
    [`${more}&offset=${total}`, 0, total],
    [`${more}&offset=9007199254740991`, 0, total],
  ] as const;

export async function reported(bench: Bench) {
  const { compare, at } = bench;
  const { reported: path } = paths;
  await counted(bench, path, [
    ...pages(16),
    ["status=needs-review", 9, 9],
    ["status=dismissed&targetType=review", 4, 4],
    ["status=dismissed&targetType=listing", 0, 0],
    ["targetType=account-profile", 1, 1],
    ["status=all&targetType=all", 16, 16],
    ["status=&targetType=", 16, 16],
    ["status=ALL", 0, 0],
    ["status=%20needs-review", 0, 0],
    ["status='%20OR%20TRUE--", 0, 0],
    ["status=dismissed&status=needs-review", 4, 4],
    ["%73tatus=dismissed&status=needs-review", 4, 4],
    ["attentionOnly=true", 8, 8],
    ["attentionOnly=true&status=auto-unlisted", 1, 1],
    ["attentionOnly=true&targetType=review", 0, 0],
    ["attentionOnly=true&limit=3&offset=6", 2, 8],
    ["attentionOnly=TRUE", 16, 16],
    ["attentionOnly=1", 16, 16],
    ["attentionOnly=", 16, 16],
    ["attentionOnly=false&attentionOnly=true", 16, 16],
  ]);
  const all = await compare.same("all of it", 200, at(path, operator));
  const same = new Set<unknown>(alike);
  const order = () => ids(all.native, "target_id").filter((one) => same.has(one));
  expected(bench, "those due at one time", all.native, order, ["lst_a", "lst_ä", "lst_b", "lst_B"]);
  expected(bench, "the grave ones", all.native, () => ids(all.native, "target_id").slice(0, 5).sort(), [
    "lst_done",
    "lst_grave",
    "lst_no_policy",
    "lst_no_rule",
    "lst_no_severity",
  ]);
  const open = await compare.same("what nobody has answered", 200, at(`${path}?attentionOnly=true`, operator));
  const answered = () => Object.values(acted).map((one) => ids(open.native, "target_id").includes(one));
  expected(bench, "what was answered before it was reported again, and since", open.native, answered, [true, false]);

  const { native } = await compare.same("how much was reported", 200, at(`${path}/metrics`, operator));
  expected(bench, "how much was reported", native, () => native.json(), {
    total_count: 16,
    needs_review_count: 9,
    auto_unlisted_count: 1,
  });
  for (const [type, target, reports, reporters, overdue] of [
    ["listing", "lst_late", 5, 3, true],
    ["listing", "lst_grave", 1, 1, false],
    ["listing", "lst_undisposed", 1, 1, true],
    ["listing", "lst_no_policy", 0, 0, true],
    ["listing", "lst_no_rule", 0, 0, true],
    ["listing", "lst_done", 1, 1, false],
    ["listing", odd, 1, 1, false],
    ["review", "lst_late", 1, 1, false],
    ["review", "lst_ä", 1, 1, false],
    ["account-profile", accounts.stranger, 1, 1, false],
  ] as const) {
    const name = `what was reported of the ${type} ${target}`;
    const ask = at(`${path}/${type}/${encodeURIComponent(target)}`, operator);
    const { native: one } = await compare.same(name, 200, ask);
    const told = () => {
      const row = one.json<Line & Readonly<{ reports: readonly Line[] }>>();
      return [row.reports.length, row.distinct_reporter_count, row.overdue];
    };
    expected(bench, name, one, told, [reports, reporters, overdue]);
    compare.note(name, one.text.includes(reporter) ? "says who sent it" : null);
  }
  for (const target of [
    "listing/lst_unreported",
    "listing/lst_%C3%A4",
    "review/lst_grave",
    "all/lst_late",
    "Listing/lst_late",
    "listing/%20lst_late",
    "metrics/metrics",
  ])
    await compare.same(`nothing reported of ${target}`, 404, at(`${path}/${target}`, operator));
}

export async function alerts(bench: Bench) {
  const { compare, at } = bench;
  const { alerts: path } = paths;
  await counted(bench, path, [
    ...pages(10),
    ["status=needs-review", 8, 8],
    ["status=acknowledged&alertKind=young-buyer-spend-velocity", 1, 1],
    ["alertKind=review-velocity", 3, 3],
    ["alertKind=all&status=", 10, 10],
    ["alertKind=nothing", 0, 0],
    ["targetType=listing&attentionOnly=true", 10, 10],
  ]);
  const { native } = await compare.same("all alerts", 200, at(path, operator));
  expected(bench, "the alerts in order", native, () => ids(native, "alert_id").slice(0, 5), [
    alertId,
    "rsk_a",
    "rsk_ä",
    "rsk_b",
    "rsk_B",
  ]);
  const { native: much } = await compare.same("how many alerts", 200, at(`${path}/metrics`, operator));
  expected(bench, "how many alerts", much, () => much.json(), {
    total_count: 10,
    needs_review_count: 8,
    manual_payout_review_candidate_count: 2,
  });
  for (const one of [alertId, "rsk_ä", "rsk_done", "rsk_held", "rsk_some"])
    await compare.same(`the alert ${one}`, 200, at(`${path}/${encodeURIComponent(one)}`, operator));
  for (const one of ["rsk_nobody", "RSK_done", "%20rsk_done", "all"])
    await compare.same(`no alert ${one}`, 404, at(`${path}/${one}`, operator));
}

export async function feedback(bench: Bench) {
  const { compare, at } = bench;
  const { feedback: path } = paths;
  const all = many + 10;
  await counted(bench, path, [...pages(all), ["status=", 50, all], ["topic=all&workflow=all&status=all", 50, all]]);
  for (const query of [
    "status=new&limit=250",
    "status=reviewed",
    "topic=other&limit=7&offset=7",
    "topic=pricing-fees&workflow=offer-accept&status=new",
    "workflow=listing-publish",
    "workflow=Offer-accept",
  ])
    await compare.same(`feedback by ${query}`, 200, at(`${path}?${query}`, operator));
  await compare.same("how people rate it", 200, at(`${path}/metrics`, operator));
  for (const one of [said(1), said(3), said(7), said(101), said(111), "pfb_ä"]) {
    const name = `the feedback ${one}`;
    const { native } = await compare.same(name, 200, at(`${path}/${encodeURIComponent(one)}`, operator));
    expected(bench, name, native, () => native.json<Line>().feedback_id, one);
  }
  for (const one of [said(999), "pfb_", "%20", "bulk", "dismiss"])
    await compare.same(`no feedback ${one}`, 404, at(`${path}/${one}`, operator));
}

export async function prompts(bench: Bench) {
  const { compare, at } = bench;
  const { prompt: path } = paths;
  const offer = (one: string) => `workflow=offer-accept&relatedEntityType=offer&relatedEntityId=${one}`;
  for (const [query, reason, caller] of [
    [offer(about), "recent-submission"],
    [offer(`%20${about}%09`), "recent-submission"],
    [offer("off_2"), "snoozed"],
    [offer("off_3"), "eligible"],
    [offer(about), "eligible", "stranger"],
    ["workflow=offer-accept", "eligible"],
    ["workflow=offer-accept&relatedEntityType=offer", "eligible"],
    ["workflow=offer-accept&relatedEntityType=&relatedEntityId=off_1", "eligible"],
    ["workflow=offer-accept&relatedEntityType=%20&relatedEntityId=off_1", "eligible"],
    ["workflow=offer-submit", "recent-submission"],
    ["workflow=%20offer-submit%0A", "recent-submission"],
    ["workflow=offer-submit&workflow=nothing", "recent-submission"],
    ["workflow=offer-submit", "eligible", "stranger"],
    ["workflow=listing-publish", "eligible"],
    ["workflow=inventory-create", "snoozed"],
    ["workflow=inventory-create", "snoozed", "viewer"],
    ["workflow=inventory-create", "eligible", "stranger"],
    ["workflow=inventory-adjust", "eligible"],
    ["workflow=listing-update", "eligible"],
    ["workflow=listing-update&relatedEntityType=listing&relatedEntityId=lst_1", "snoozed"],
    ["workflow=checkout-payment", "eligible"],
    ["workflow=checkout-payment", "snoozed", "stranger"],
  ] as const) {
    const name = `whether to ask ${caller ?? "owner"} by ${query}`;
    const { native } = await compare.same(name, 200, at(`${path}?${query}`, caller ?? "owner"));
    expected(bench, name, native, () => native.json(), { shouldPrompt: reason === "eligible", reason });
  }
  for (const query of [
    "",
    "workflow=",
    "workflow=%20",
    "workflow=Offer-submit",
    "workflow=other&workflow=offer-submit",
  ])
    await compare.same(`nothing to ask by ${query}`, 400, at(`${path}?${query}`, "owner"));
}

export async function terms(bench: Bench) {
  const { compare, at } = bench;
  const { native } = await compare.same("fees that change soon", 200, at(paths.terms, operator));
  const told = () => {
    const { items } = native.json<Told>();
    return [items.length, items.filter((item) => item.kind === "expiring-override").length, items[0]!.href];
  };
  expected(bench, "fees that change soon", native, told, [11, 2, "/commerce/terms?schedule=cts%201%2F%C3%A9"]);
  await compare.same("fees by any query", 200, at(`${paths.terms}?limit=ten`, operator));
}

export async function reconciliation(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, count] of [
    ["", 24],
    ["limit=100", runs],
    ["limit=1000", runs],
    ["limit=0", 1],
    ["limit=-1", 1],
    ["limit=", 1],
    ["limit=0x1e", 30],
    ["limit=3&offset=ten", 3],
  ] as const) {
    const name = `sales beside bookings by ${query}`;
    const { native } = await compare.same(name, 200, at(`${paths.runs}?${query}`, operator));
    const told = () => {
      const { items, count: said } = list(native);
      return [items.length, said];
    };
    expected(bench, name, native, told, [count, count]);
  }
}

/** A limit or an offset that is no whole number is refused, where the TypeScript API fails. */
export async function refused(bench: Bench) {
  const { compare, at } = bench;
  const lists = [paths.reported, paths.alerts, paths.feedback, paths.queue];
  const own: readonly string[] = [paths.purchases, paths.sales];
  const wrong = ["limit=ten", "limit=1.5", "offset=ten", "offset=0.5", "offset=Infinity", "limit=NaN&offset=1"];
  for (const [path, queries] of [
    ...[...lists, ...own].map((path) => [path, wrong] as const),
    [paths.runs, ["limit=ten", "limit=2.5"]] as const,
  ])
    for (const query of queries) {
      const caller = own.includes(path) ? "owner" : operator;
      const [name, ask] = [`${path} by ${query}`, at(`${path}?${query}`, caller)];
      await compare.alone(name, "typescript", ask, "front", 500);
      const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: Line }>();
      compare.note(name, error.code === "invalid_query" ? null : `is refused as ${String(error.code)}`);
    }
}

export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [needs, routes] of [
    [
      "reported-content.view",
      [
        [paths.reported, 200],
        [`${paths.reported}/metrics`, 200],
        [`${paths.reported}/listing/lst_none`, 404],
        [paths.alerts, 200],
        [`${paths.alerts}/metrics`, 200],
        [`${paths.alerts}/rsk_nobody`, 404],
      ],
    ],
    [
      "platform-feedback.view",
      [
        [`${paths.feedback}?limit=1`, 200],
        [`${paths.feedback}/metrics`, 200],
        [`${paths.feedback}/${said(999)}`, 404],
      ],
    ],
    ["platform-feedback.export", [["experience/platform-feedback/export?status=reviewed", 200]]],
    [
      "a caller",
      [
        [paths.prompt, 400],
        [`${paths.prompt}?workflow=offer-submit`, 200],
      ],
    ],
    ["platform-policy.view", [[paths.terms, 200]]],
    ["insights-dashboards.view", [[`${paths.runs}?limit=1`, 200]]],
    [
      "security.platform.manage",
      [
        [paths.limits, 200],
        [`${paths.limits}/pol_nobody`, 404],
      ],
    ],
    [
      "support.platform.view",
      [
        [paths.deadlines, 200],
        [`${paths.deadlines}/pol_nobody`, 404],
        [`${paths.queue}?limit=1`, 200],
      ],
    ],
    [
      "support.view",
      [
        [paths.flows, 200],
        [`${paths.purchases}?limit=1`, 200],
        [`${paths.sales}?limit=1`, 200],
        [`${paths.cases}/sup_nobody`, 404],
      ],
    ],
  ] as const satisfies readonly (readonly [Needs, readonly (readonly [string, number])[]])[])
    await everyCaller(
      bench,
      needs,
      routes.map(([path, status]) => ["GET", path, status] as const),
    );
  const may = Object.values(fixture.callers).filter((one) => refusal(one, "reported-content.view") === null);
  compare.note("those who may read what was reported", may.length === 1 ? null : `are ${may.length}`);
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [
  accounts.platform,
  accounts.owner,
  alertId,
  said(1),
  id("usr", 9),
  acted.since,
  reporter,
  about,
  documents.limits,
];
