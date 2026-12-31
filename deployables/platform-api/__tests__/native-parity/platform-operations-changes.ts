import type { Bench } from "./bench";
import { id } from "./callers";
import { readable, type Answer, type Ask } from "./compare";
import { parityConfig } from "./config";
import { sides, type Side } from "./databases";
import { after, applied, type Subscribed } from "./freshness";
import { expected, unread as unreadable } from "./payments-reads";
import { placed } from "./platform-operations-case-fixtures";
import { documents, many, noted, runs, said, theirWords } from "./platform-operations-fixtures";
import { forgotten } from "./platform-operations-policies";
import { operator, paths, unspoken } from "./platform-operations-reads";

type Line = Readonly<Record<string, unknown>>;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "platform-operations").query(sql, [...values]);
};

/** What a file holds at most, as the TypeScript has it. */
const most = 50_000;

/** The file has all that the filters let through, whatever page is asked for, or the newest of them. */
export async function exported(bench: Bench) {
  const { compare, at } = bench;
  const told = async (query: string, count: number, there = count) => {
    const name = `the file of ${there} feedback${query}`;
    const { native } = await compare.same(name, 200, at(`${paths.file}${query}`, operator));
    const isCut = count < there;
    expected(bench, name, native, () => native.text.split("\n").length, count + (isCut ? 2 : 1));
    expected(
      bench,
      `the name of ${name}`,
      native,
      () => native.headers["content-disposition"]!.includes("newest"),
      isCut,
    );
  };
  await told("", many + 10);
  await told("?limit=1&offset=ten", many + 10);
  await told("?status=all&topic=&workflow=nobody", 0);
  await told("?status=reviewed", Math.floor(many / 7) + 1);
  await compare.same("the head of the file", 200, at(paths.file, operator, { method: "HEAD" }));
  const pages = "experience_platform_feedback_pages";
  // Three at a time are said at once, and the next ones less than a second later.
  const more = `INSERT INTO ${pages} SELECT (jsonb_populate_record(page, jsonb_build_object(
      'feedback_id', CASE WHEN n % 50 = 0 THEN '=1+"' || n ELSE 'pfb_file_' || n END, 'follow_up_consent', n % 2 = 0,
      'status', 'new', 'submitted_at', timestamptz '2026-12-01T10:00:00Z' + n / 3 * interval '0.7 seconds'))).*
    FROM ${pages} AS page, generate_series($2::integer, $3::integer) AS n WHERE page.feedback_id = $1`;
  const others = many + 10;
  // One page of the native host, one more, and the most a file holds with one that it has no place for.
  await everywhere(bench, more, [said(1), 1, 500 - others]);
  await told("", 500);
  await everywhere(bench, more, [said(1), 501 - others, 501 - others]);
  await told("", 501);
  await everywhere(bench, more, [said(1), 502 - others, most - others]);
  await told("", most);
  await everywhere(bench, more, [said(1), most - others + 1, most - others + 1]);
  await told("", most, most + 1);
  await told("?status=reviewed", Math.floor(many / 7) + 1);
  await everywhere(bench, `DELETE FROM ${pages} WHERE feedback_id LIKE 'pfb_file_%' OR feedback_id LIKE '=%'`);
}

/** Rows nobody writes, and a character no text of the database holds. */
export async function unread(bench: Bench) {
  const { at } = bench;
  const queue = "platform_operations_reported_content_queue_pages";
  const one = `${queue} SET reports = $1 WHERE target_type = 'review' AND target_id = 'lst_a'`;
  const before = await bench.databases
    .on("native", "platform-operations")
    .query<{ reports: unknown }>(`SELECT reports FROM ${queue} WHERE target_type = 'review' AND target_id = 'lst_a'`);
  await everywhere(bench, `UPDATE ${one}`, ["[null]"]);
  await unreadable(bench, "a report that is none", at(`${paths.reported}/review/lst_a`, operator), 500);
  await everywhere(bench, `UPDATE ${one}`, [JSON.stringify(before.rows[0]!.reports)]);

  const run =
    "platform_operations_gmv_reconciliation_runs SET started_at = $1 WHERE reconciliation_run_id = 'gmvrec_99'";
  for (const [time, typescript] of [
    ["infinity", 500],
    ["0099-06-01T00:00:00Z", 200],
  ] as const) {
    await everywhere(bench, `UPDATE ${run}`, [time]);
    await unreadable(bench, `a run that began at ${time}`, at(`${paths.runs}?limit=1`, operator), typescript);
  }
  await everywhere(bench, `UPDATE ${run}`, ["0100-06-01T00:00:00Z"]);
  await bench.compare.same("a run that began long ago", 200, at(`${paths.runs}?limit=${runs}`, operator));

  for (const path of [
    `${paths.reported}?status=%00`,
    `${paths.reported}/listing/lst%00`,
    `${paths.alerts}?alertKind=a%00`,
    `${paths.alerts}/%00`,
    `${paths.feedback}?topic=%00`,
    `${paths.file}?topic=%00`,
    `${paths.feedback}/pfb%00`,
  ])
    await unreadable(bench, path, at(path, operator), 500);
}

const feedback = "experience-platform-feedback-projection";
/** What follows each source. */
const follows: Readonly<Record<string, readonly Subscribed[]>> = {
  "platform-operations": [
    ["support-request-projection", 1],
    ["support-evidence-cleanup-locator-projection", 1],
    ["support-request-transactional-email-projection", 1],
    ["platform-policy-document-projection", 1],
    ["public-doc-review-queue-projection", 1],
    ["reported-content-queue-projection", 1],
    ["risk-alert-queue-projection", 1],
    ["account-appeal-projection", 1],
    [feedback, 1],
  ],
  "commercial-terms": [
    ["commercial-terms-effective-date-attention-projection", 1],
    ["public-doc-review-queue-projection", 1],
  ],
  identity: [
    ["reported-content-queue-projection", 1],
    ["risk-alert-queue-projection", 1],
    ["account-appeal-interest-projection", 1],
  ],
  marketplace: [
    ["reported-content-queue-projection", 1],
    ["risk-alert-queue-projection", 2],
    ["account-appeal-interest-projection", 1],
  ],
  payments: [
    ["risk-alert-queue-projection", 1],
    ["support-affected-line-amount-projection", 1],
    ["support-order-refund-source-projection", 1],
    ["support-payment-dispute-source-projection", 1],
    ["seller-compliance-sales-projection", 1],
  ],
  ordering: [
    ["support-order-source-projection", 1],
    ["support-affected-line-amount-projection", 1],
    ["support-order-refund-source-projection", 1],
    ["seller-compliance-sales-projection", 1],
  ],
  inventory: [["support-inventory-hold-collision", 1]],
  fulfillment: [
    ["support-shipment-source-projection", 2],
    ["support-return-label-source-projection", 1],
  ],
};

/** Where the context names what a read waits for, that alone holds it, and every other waits for all of it. */
export async function readAfterWrite(bench: Bench) {
  const { databases, compare } = bench;
  const own = "platform-operations";
  const { rows } = await databases
    .on("native", own)
    .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events");
  // The last of its own events is the one nothing has applied at the end.
  const last = Number(rows[0]!.last);
  const all: Readonly<Record<string, number>> = { ...noted, [own]: last - 1 };
  const broad = [
    paths.reported,
    `${paths.reported}/metrics`,
    paths.alerts,
    paths.terms,
    paths.docs,
    paths.runs,
    paths.limits,
    `${paths.limits}/${documents.limits}`,
    paths.deadlines,
    `${paths.deadlines}/${documents.deadlines}`,
  ];
  const cases = [paths.queue, paths.flows, paths.purchases, paths.sales, `${paths.cases}/${placed.quiet}`];
  const callerOf = (path: string) => (cases.indexOf(path) > 0 ? "owner" : operator);
  const reported = "reported-content-queue-projection";
  const alerts = "risk-alert-queue-projection";
  const on: Readonly<Record<string, string>> = {
    [paths.feedback]: feedback,
    [paths.file]: feedback,
    [`${paths.feedback}/metrics`]: feedback,
    [`${paths.feedback}/${said(1)}`]: feedback,
    [`${paths.prompt}?workflow=offer-submit`]: feedback,
    [`${paths.reported}/listing/lst_late`]: reported,
    [`${paths.alerts}/metrics`]: alerts,
    [`${paths.alerts}/rsk_done`]: alerts,
    ...Object.fromEntries(cases.map((path) => [path, "support-request-projection"])),
  };
  const narrow = Object.keys(on);
  type Sources = Readonly<Record<string, number>>;
  const step = async (when: string, sources: Sources, status: 200 | 503, those: readonly string[]) => {
    const asks = those.map((path) =>
      compare.same(`${path} ${when}`, status, after(bench, path, sources, callerOf(path))),
    );
    await Promise.all(asks);
  };
  // The answer names every projection that is behind, in one order.
  await step("before anything was applied", all, 503, [...broad, ...narrow]);
  for (const [source, projections] of Object.entries(follows)) {
    const named = { [source]: all[source]! };
    const behind = async (when: string, left: readonly Subscribed[]) => {
      const isHeld = (path: string) => left.some(([name]) => name === on[path]);
      await step(when, named, 503, narrow.filter(isHeld));
      await step(
        when,
        named,
        200,
        narrow.filter((path) => !isHeld(path)),
      );
    };
    await step(`before ${source}`, named, 503, broad);
    await behind(`before ${source}`, projections);
    for (const [index, one] of projections.entries()) {
      await applied(bench, own, source, all[source]!, [one]);
      const done = index === projections.length - 1;
      await step(`with ${one[0]} of ${source}`, named, done ? 200 : 503, done ? broad : broad.slice(0, 1));
      await behind(`with ${one[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  await step("when all is there", all, 200, [...broad, ...narrow]);
  const newer = { [own]: last };
  await step("behind something newer", newer, 503, [...broad, ...narrow]);
  // It follows none of these.
  await step("beside others", { catalog: 99, settlement: 99, auth: 99_999 }, 200, [...broad, ...narrow]);
  // Who may not read is told so without waiting. The TypeScript API waits first.
  for (const [path, caller, status] of [
    [paths.reported, "owner", 403],
    [paths.feedback, "owner", 403],
    [paths.terms, "nobody", 401],
  ] as const) {
    const [name, ask] = [`${path} by ${caller}, behind something newer`, after(bench, path, newer, caller)];
    const { status: first } = await compare.alone(name, "typescript", ask);
    // Where only handled events are waited for, the newest is one the feedback does not handle.
    const waits = !parityConfig()!.handledEvents || path !== paths.feedback;
    compare.note(name, first === (waits ? 503 : status) ? null : `typescript answered ${first}`);
    await compare.alone(name, "native", ask, "front", status);
  }
}

/** What people and operators write, which the TypeScript API does, is read at either one. */
export async function written(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = (path: string, caller: "owner" | typeof operator, body: unknown) =>
    at(path, caller, { method: "POST", body });
  const about = (workflow: string) => ({ workflow, sourceRoutePath: "/", relatedEntities: [] });
  const more = { rating: 4, topic: "other", comment: theirWords, followUpConsent: true };
  const said = await compare.same(
    "feedback",
    201,
    post(paths.feedback, "owner", { ...about("inventory-adjust"), ...more }),
  );
  // Until when nobody is asked is a week from now, on each side.
  const later = ({ text }: Answer) => readable(text.replace(/(?<="snoozedUntil":")[^"]+/u, "next week"));
  const never = post(`${paths.feedback}/dismiss`, "owner", about("listing-update"));
  await compare.same("not now", 200, never, { told: later });
  const dismissal = { action: "dismiss", note: theirWords };
  await compare.same("an action", 200, post(`${paths.reported}/listing/lst_undisposed/actions`, operator, dismissal));
  const taken = { action: "acknowledge", note: theirWords };
  await compare.same("another action", 200, post(`${paths.alerts}/rsk_none/actions`, operator, taken), relay);
  await bench.sync();
  for (const [query, reason] of [
    ["workflow=inventory-adjust", "recent-submission"],
    ["workflow=listing-update", "snoozed"],
  ] as const) {
    const name = `whether to ask by ${query}, after it was said`;
    const { native } = await compare.same(name, 200, at(`${paths.prompt}?${query}`, "owner"));
    expected(bench, name, native, () => native.json<Line>().reason, reason);
  }
  const mine = (side: Side) => at(`${paths.feedback}/${said[side].json<{ id: string }>().id}`, operator);
  if (said.native.status === 201) {
    const { native } = await compare.same("the feedback that was sent", 200, mine);
    expected(bench, "the feedback that was sent", native, () => native.json<Line>().comment, theirWords);
    const reviewed = (side: Side) => {
      const { path } = mine(side);
      return { ...post(paths.feedback, operator, {}), path: `${path}/review` };
    };
    await compare.same("a look at it", 200, reviewed);
    await bench.sync();
    const { native: seen } = await compare.same("the feedback that was looked at", 200, mine);
    expected(bench, "the feedback that was looked at", seen, () => seen.json<Line>().status, "reviewed");
  }
  for (const [name, path, status] of [
    ["what was acted on", `${paths.reported}/listing/lst_undisposed`, "dismissed"],
    ["the alert that was acted on", `${paths.alerts}/rsk_none`, "acknowledged"],
  ] as const) {
    const { native } = await compare.same(name, 200, at(path, operator));
    expected(bench, name, native, () => native.json<Line>().status, status);
  }
  for (const path of [
    `${paths.reported}?attentionOnly=true`,
    paths.alerts,
    paths.feedback,
    `${paths.feedback}/metrics`,
  ])
    await compare.same(`${path} afterwards`, 200, at(path, operator));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  for (const [name, status, ask] of [
    ["a path below the feedback", 404, at(`${paths.feedback}/${said(1)}/redact`, operator)],
    ["a path below the feedback, by a seller", 403, at(`${paths.feedback}/${said(1)}/redact`, "owner")],
    ["the feedback with a slash at its end", 404, at(`${paths.feedback}/`, operator)],
    ["a method the feedback does not have", 404, at(`${paths.feedback}/${said(1)}`, operator, { method: "DELETE" })],
    ["reports of a kind", 404, at(`${paths.reported}/listing`, operator)],
    ["a path nobody knows", 404, at("experience/nothing", operator)],
    ["a support request, as an operator reads it", 200, at(`${paths.queue}/${placed.quiet}`, operator)],
    ["a support request, as an operator reads it, by its buyer", 403, at(`${paths.queue}/${placed.quiet}`, "owner")],
    ["the order of a support request", 404, at(`${paths.cases}/orders/${id("ord", 999)}`, "owner")],
    ["support requests without a side", 404, at(paths.cases, "owner")],
    ["a support request with a slash at its end", 404, at(`${paths.cases}/${placed.quiet}/`, "owner")],
    ["a support request that is taken away", 404, at(`${paths.cases}/${placed.quiet}`, "owner", { method: "DELETE" })],
    ["a rate limit that is taken away", 404, at(`${paths.limits}/pol_nobody`, operator, { method: "DELETE" })],
    ["the policies, by a seller", 403, at("platform/policy-console", "owner")],
    ["the help pages with a slash at their end", 404, at(`${paths.docs}/`, operator)],
    ["one help page", 404, at(`${paths.docs}/en/page/policy`, operator)],
    ["the connections of a provider, by a seller", 403, at("platform/provider-connections", "owner")],
    ["an action nobody knows", 400, at(`${paths.alerts}/rsk_b/actions`, operator, { method: "POST", body: {} })],
    ["an action, by a seller", 403, at(`${paths.alerts}/rsk_b/actions`, "owner", { method: "POST", body: {} })],
    [
      "a report that is taken back",
      404,
      at(`${paths.reported}/listing/lst_b/acknowledge`, operator, { method: "DELETE" }),
    ],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: `GET /api/${paths.alerts}` });
  await compare.same("handed back", 200, at(paths.alerts, operator), relay);
  await compare.same("not handed back", 200, at(`${paths.alerts}/metrics`, operator));
  await bench.restart();
}

const tables = [
  ["platform_operations_reported_content_queue_pages", "target_type, target_id"],
  ["platform_operations_risk_alert_queue_pages", "alert_id"],
  ["experience_platform_feedback_pages", "submitted_at, feedback_id"],
  ["experience_platform_feedback_prompt_pages", "updated_at, prompt_id"],
  ["platform_operations_commercial_terms_attention_pages", "document_kind, document_id"],
  ["platform_operations_gmv_reconciliation_runs", "reconciliation_run_id"],
  ["platform_operations_public_doc_review_queue_pages", "locale, article_slug, policy_key"],
  ["platform_policy_documents", "policy_key, effective_from, updated_at, value::text, document_id"],
  ["platform_policy_document_history", "history_id"],
  ["support_request_pages", "support_request_id"],
  ["support_shipment_sources", "shipment_id"],
  ["support_order_sources", "order_id"],
  ["support_payment_dispute_sources", "order_id, provider_dispute_id"],
  ["support_return_label_sources", "support_request_id"],
  ["event_store_events", "global_position"],
] as const;

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  const on = (side: Side) => databases.on(side, "platform-operations");
  for (const [table, key] of tables) {
    const rows = await compare.rows(
      table,
      on,
      `SELECT (to_jsonb(row) - 'snoozed_until' #- '{payload,snoozedUntil}')::text AS row FROM ${table} row ORDER BY ${key}`,
    );
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/${paths.alerts}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, theirWords, ...unspoken])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Before anyone reported, said or changed anything. */
export async function empty(bench: Bench) {
  const { compare, at } = bench;
  const own = tables.map(([table]) => table).filter((table) => table !== "event_store_events");
  await everywhere(bench, `TRUNCATE ${own.join(", ")}`);
  await forgotten();
  for (const path of [
    paths.reported,
    `${paths.reported}?attentionOnly=true`,
    `${paths.reported}/metrics`,
    paths.alerts,
    `${paths.alerts}/metrics`,
    paths.feedback,
    paths.file,
    `${paths.feedback}/metrics`,
    paths.terms,
    paths.docs,
    paths.runs,
    paths.limits,
    paths.deadlines,
    paths.queue,
  ])
    await compare.same(`${path} of nothing`, 200, at(path, operator));
  for (const path of [paths.flows, paths.purchases, paths.sales])
    await compare.same(`${path} of nothing`, 200, at(path, "owner"));
  const { native } = await compare.same("nobody was asked", 200, at(`${paths.prompt}?workflow=offer-submit`, "owner"));
  expected(bench, "nobody was asked", native, () => native.json<Line>().reason, "eligible");
}
