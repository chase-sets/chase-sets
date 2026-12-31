import type { Bench } from "./bench";
import { accounts } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { expected, unread as unreadable } from "./payments-reads";
import { alikeCases, caseId, drawn, drawnId, flows, held, placed } from "./platform-operations-case-fixtures";
import { counted, operator, paths, type Told } from "./platform-operations-reads";

const ids = (answer: Answer) => answer.json<Told>().items.map((item) => item.support_request_id);
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "platform-operations").query(sql, [...values]);
};

/** The requests an operator works through, by each filter alone and by some together. */
export async function queue(bench: Bench) {
  const { compare, at } = bench;
  const { queue: path } = paths;
  const ask = async (query: string) => {
    const { native } = await compare.same(`the queue by ${query}`, 200, at(`${path}?${query}`, operator));
    return native;
  };
  const statuses = ["open", "waiting-on-buyer", "waiting-on-seller", "ready-for-support", "resolved", "closed"];
  const whole = ["unresolved", ...statuses, "cancelled"].map((one) => `status=${one}`);
  for (const query of [
    "",
    ...whole,
    ...flows.map((flow) => `flowType=${flow}`),
    ...["priority=urgent", "priority=normal", "contested=true", "overdue=true"],
    "contested=true&overdue=true&priority=urgent",
    "contested=true&status=resolved",
    "overdue=true&status=unresolved&flowType=return-request",
    // What a return waits for, the longest wait first, whatever else is asked.
    ...["delivery", "check", "decision"].flatMap((step) => [
      `returnStep=${step}`,
      `returnStep=${step}&status=closed`,
      `returnStep=${step}&contested=true&search=sup`,
    ]),
    // What nobody knows is no filter.
    ...["status=all", "status=Open", "priority=high", "flowType=nothing", "contested=1", "overdue=TRUE", "search=%20"],
    ...["returnStep=constructor", "returnStep=Check", "returnStep="],
    ...[`search=${accounts.stranger}`, "search=sup-0000100", "search=%20SUP-0000100%20", "search=ALIKE&contested=true"],
    ...["search=_%25", "search=%5C", "search=%25", "search=SUP_", "search='%20OR%20TRUE--", "search=nobody"],
    `search=${caseId(1)}&status=closed`,
  ])
    await ask(`${query}&limit=250`);
  for (const query of ["", "status=closed", "search=sup", "returnStep=delivery"]) {
    const total = (await ask(`${query}&limit=1`)).json<Told>().total;
    await counted(bench, path, [
      [`${query}`, Math.min(total, 50), total],
      [`${query}&limit=1e9`, Math.min(total, 250), total],
      [`${query}&limit=0`, 1, total],
      [`${query}&limit=3&offset=${total - 2}`, 2, total],
      [`${query}&offset=${total}`, 0, total],
      [`${query}&limit=250&offset=200`, Math.min(Math.max(total - 200, 0), 250), total],
    ]);
  }

  /** Which of those placed are told, over all pages. */
  const shown = async (query: string, those: readonly unknown[]) => {
    const known = new Set<unknown>(Object.values(placed));
    const pages = [await ask(`${query}&limit=250`), await ask(`${query}&limit=250&offset=250`)] as const;
    const told = () => pages.flatMap(ids).filter((one) => known.has(one));
    expected(bench, `which are told by ${query}`, pages[0], told, those);
  };
  const { quiet, late, ready, urgent, disputed, repair, escalated, bySupport, challenged, declined, both } = placed;
  // First those contested, then the first due, then the urgent, then those that wait longest.
  await shown("", [declined, challenged, escalated, late, both, urgent, bySupport, repair, disputed, ready]);
  await shown("search=sup-0000000", [challenged, escalated, late, urgent, bySupport, repair, quiet, disputed]);
  await shown("search=_%25%5C", [ready]);
  await shown("contested=true", [declined, challenged, escalated]);
  await shown("overdue=true", [declined, late]);
  await shown("returnStep=decision", [disputed]);
  const alike = await ask("search=ALIKE");
  // The first and the last of them are due first.
  const [b, B, a, umlaut] = alikeCases;
  expected(bench, "those due at one time", alike, () => ids(alike), [umlaut, b, a, B]);
}

type Row = Readonly<Record<string, unknown>>;
type Case = Row &
  Readonly<{
    returnEnding: Readonly<{ reason: string; nextStep: Readonly<{ kind: string }> | null }> | null;
    customerRemedyStatus: Readonly<{ state: string; role: string }> | null;
    participantPolicy: Readonly<{ nextActor: string | null; actions: readonly Readonly<{ kind: string }>[] }>;
  }>;

/** What the buyer and the seller of a request read, each from their own side. */
export async function parties(bench: Bench) {
  const { compare, at } = bench;
  const seen = new Map<string, Set<unknown>>();
  const see = (what: string, one: unknown) => seen.set(what, (seen.get(what) ?? new Set()).add(one));
  const look = (name: string, one: Case) => {
    const { returnEnding, customerRemedyStatus } = one;
    const names = one.opened_by_role !== "support" && JSON.stringify(one).includes(accounts.platform);
    compare.note(name, names ? "names who answers for support" : null);
    see("endings", returnEnding?.reason);
    see("steps", returnEnding?.nextStep?.kind);
    if (customerRemedyStatus) see(`states of a ${customerRemedyStatus.role}`, customerRemedyStatus.state);
  };
  const kinds = await compare.same("the kinds of case", 200, at(`${paths.flows}?limit=ten`, "owner"));
  expected(bench, "the kinds of case", kinds.native, () => kinds.native.json<Told>().items.map((one) => one.flowType), [
    ...flows,
  ]);

  for (const caller of ["owner", "stranger"] as const)
    for (const side of ["purchases", "sales"] as const) {
      const [path, total] = [paths[side], held[caller][side]];
      const queries = [
        ["", 50],
        ["limit=250", Math.min(total, 250)],
        ["limit=1e9&offset=-1", Math.min(total, 250)],
        ["limit=0", 1],
        ["limit=&offset=", 1],
        [`limit=9&offset=${total - 4}`, 4],
        [`offset=${total}`, 0],
        ["limit=3&status=closed", 3],
      ] as const;
      await counted(
        bench,
        path,
        queries.map(([query, count]) => [query, count, total] as const),
        caller,
      );
      for (const offset of [0, 250]) {
        const page = at(`${path}?limit=250&offset=${offset}`, caller);
        const { native } = await compare.same(`${side} of ${caller} from ${offset}`, 200, page);
        for (const one of native.json<Told>().items) look(`${side} of ${caller}`, one as Case);
      }
    }
  for (const path of [paths.purchases, paths.sales]) await counted(bench, path, [["", 0, 0]], "recovery");

  const drawnOnes = Array.from({ length: drawn }, (_, n) => drawnId(n));
  for (const [caller, those] of [
    ["owner", [...Object.values(placed), ...alikeCases, ...drawnOnes]],
    ["stranger", [placed.quiet, ...drawnOnes]],
  ] as const)
    for (const one of those) {
      const name = `the request ${one} for ${caller}`;
      const { native } = await compare.same(name, 200, at(`${paths.cases}/${encodeURIComponent(one)}`, caller));
      if (native.status !== 200) continue;
      const told = native.json<Case>();
      look(name, told);
      see("who acts next", told.participantPolicy.nextActor);
      for (const { kind } of told.participantPolicy.actions) see("what one may do", kind);
    }
  for (const [what, right] of [
    ["endings", ["cancelled", "label-failed", "no-label", "not-shipped", undefined]],
    ["steps", ["ask-support", "newer-request", "report-again", "wait-for-support", undefined]],
    ["who acts next", ["buyer", "seller", "support", null]],
    ["what one may do", ["accept-offer", "cancel", "decline-offer", "escalate", "record-response", "submit-evidence"]],
    ["states of a buyer", [...states, "refund-confirmed"]],
    ["states of a seller", [...states, "settlement-reconciliation-pending"]],
  ] as const) {
    const missing = right.filter((one) => !seen.get(what)?.has(one));
    compare.note(what, missing.length === 0 ? null : `are without ${missing.join(", ")}`);
  }

  for (const [one, caller] of [
    [placed.quiet, "recovery"],
    [placed.quiet, operator],
    [placed.both, "stranger"],
    [caseId(999), "owner"],
    [`%20${placed.quiet}`, "owner"],
    [placed.quiet.toLowerCase(), "owner"],
    ["orders", "owner"],
    ["participant-attempts", "owner"],
    ["Flows", "owner"],
  ] as const)
    await compare.same(`no request ${one} for ${caller}`, 404, at(`${paths.cases}/${one}`, caller));
}
/** How far a remedy can be for either party. */
const states = [
  "awaiting-coverage-approval",
  "awaiting-intake",
  "carrier-exception",
  "completed",
  "expired-deadline",
  "in-transit",
  "manual-review",
  "proposed-under-review",
  "refund-failure",
  "refund-submitted",
  "resolution-in-progress",
  "return-ended",
  "return-label-ready",
] as const;

/** Rows nobody writes. */
export async function unreadCases(bench: Bench) {
  const { at, compare } = bench;
  const { queue: path } = paths;
  const ask = at(`${path}?search=${placed.quiet}`, operator);
  const change = (set: string, ...values: readonly unknown[]) =>
    everywhere(bench, `UPDATE support_request_pages SET ${set} WHERE support_request_id = $1`, [
      placed.quiet,
      ...values,
    ]);
  const basis = { type: "operator-finding", reference: "parity" };
  for (const [name, finding] of [
    ["nobody", { responsibility: "nobody", evidenceBasis: basis, responsibilityReasonCode: "a" }],
    [
      "another",
      { responsibility: "buyer", evidenceBasis: basis, responsibilityReasonCode: "product-damaged.carrier-damage" },
    ],
  ] as const) {
    await change("resolution = $2", JSON.stringify({ resolutionType: "no-action", ...finding }));
    await unreadable(bench, `a decision that finds ${name} responsible`, ask, 400);
  }
  await change("resolution = NULL, seller_response_due_at = 'infinity', support_review_due_at = NULL");
  await bench.compare.same("a deadline that waits", 200, ask);
  await change("seller_response_due_at = $2, support_review_due_at = 'infinity'", "2099-01-01T00:00:00Z");
  await unreadable(bench, "a deadline that never comes", ask, 200);
  await change("support_review_due_at = NULL");
  await bench.compare.same("the same case again", 200, ask);
  await unreadable(bench, "a search nobody can store", at(`${path}?search=%00`, operator), 500);

  const mine = at(`${paths.cases}/${placed.quiet}`, "owner");
  await unreadable(bench, "a request nobody can name", at(`${paths.cases}/sup%00`, "owner"), 500);
  for (const [name, set, value, typescript] of [
    ["a kind of case nobody knows", "flow_type", "nothing", 400],
    ["evidence that is no list", "evidence", "{}", 500],
    ["an offer that is no offer", "offers", "[null]", 500],
  ] as const) {
    const [table, key] = ["support_request_pages", "support_request_id"];
    const usual = await bench.databases
      .on("native", "platform-operations")
      .query<{ value: string }>(`SELECT ${set}::text AS value FROM ${table} WHERE ${key} = $1`, [placed.quiet]);
    await change(`${set} = $2`, value);
    await unreadable(bench, name, mine, typescript);
    await change(`${set} = $2`, usual.rows[0]!.value);
  }
  // The first of the returns that ended, whose label was given back before it was used.
  const returned = caseId(500 + 48);
  const back = async (set: string, value: string) =>
    everywhere(bench, `UPDATE support_return_label_sources SET ${set} = $2 WHERE support_request_id = $1`, [
      returned,
      value,
    ]);
  const its = at(`${paths.cases}/${returned}`, "owner");
  await compare.same("a return that ended", 200, its);
  await back("ship_by_deadline_at", "infinity");
  await unreadable(bench, "a return without an end", its, 200);
  await back("ship_by_deadline_at", "2026-12-01T00:00:00Z");
  await compare.same("a return that ended earlier", 200, its);
}
