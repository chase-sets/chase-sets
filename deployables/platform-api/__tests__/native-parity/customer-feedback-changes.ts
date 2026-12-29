import type { Bench } from "./bench";
import { caseId, cases, invitation, noted, opened, projected, theirWords } from "./customer-feedback-fixtures";
import { board, operator, toWatch, unspoken, watched, withoutNow, type Dashboard } from "./customer-feedback-reads";
import { readable, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { applied, after, type Subscribed } from "./freshness";
import { expected, unread as unreadable } from "./payments-reads";
import { hour, minute } from "./times";

type Line = Readonly<Record<string, unknown>>;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "customer-feedback").query(sql, [...values]);
};

/** The figures say how far they have come, and nothing is made of those that are behind. */
export async function readiness(bench: Bench) {
  const { compare } = bench;
  const since = Date.parse(projected.updated_at);
  const at = (later: number) => new Date(since + later).toISOString();
  const usual = 10 * minute;
  const told = (answer: Answer) => {
    const { windows, health } = answer.json<Dashboard>().analytics;
    const { complete, stale, projectionLagMs } = health;
    return [complete, stale, projectionLagMs, windows["trailing-30d"]!.csatAvailability];
  };
  await everywhere(bench, "DELETE FROM event_projection_checkpoints");
  for (const [title, time, right] of [
    ["were never made", null, [false, false, null, "incomplete"]],
    ["were just made", projected.updated_at, [true, false, usual, "available"]],
    ["are as old as they may be", at(-5 * minute), [true, false, usual + 5 * minute, "available"]],
    ["are too old by a moment", at(-5 * minute - 1), [true, true, usual + 5 * minute + 1, "stale"]],
    ["are of later than was asked for", at(hour), [true, false, 0, "available"]],
  ] as const) {
    if (time !== null)
      await everywhere(
        bench,
        `INSERT INTO event_projection_checkpoints (projector_name, last_global_position, updated_at) VALUES ($1, $2, $3)
          ON CONFLICT (projector_name) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
        [projected.projector_name, projected.last_global_position, time],
      );
    const name = `figures that ${title}`;
    const { native } = await compare.same(name, 200, board(bench));
    expected(bench, name, native, () => told(native), right);
    // Of so few there is nothing to say, unless they are behind.
    await compare.same(`${name}, of nobody`, 200, board(bench, "customerRoles=nobody"));
    await compare.same(`${name}, of a few`, 200, board(bench, "outcomeCodes=payout.completed&customerRoles=seller"));
  }
  await everywhere(bench, "UPDATE event_projection_checkpoints SET updated_at = 'infinity'");
  await unreadable(bench, "figures of no time", board(bench), 200);
  await everywhere(bench, "UPDATE event_projection_checkpoints SET updated_at = $1", [projected.updated_at]);
}

/** Times nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const raised = "customer_feedback_case_attention WHERE attention_id = 'att_low'";
  const late = `customer_feedback_feedback_cases WHERE case_id = '${caseId(cases.due)}'`;
  for (const [row, one, columns] of [
    [raised, cases.raised, ["opened_at", "triaged_at", "due_at", "triage_due_at", "closed_at", "delivery_reported_at"]],
    [late, cases.due, ["opened_at", "triaged_at"]],
  ] as const) {
    const [table, where] = row.split(" WHERE ") as [string, string];
    for (const column of columns) {
      // What a deadline is counted from is read again, by what knows the years from 1000 on.
      const [lost, first] =
        column === "triage_due_at" || column === "delivery_reported_at" ? ["0099", "0100"] : ["0999", "1000"];
      const before = await bench.databases
        .on("native", "customer-feedback")
        .query<{ at: string | null }>(`SELECT ${column}::text AS at FROM ${row}`);
      for (const [time, typescript] of [
        ["infinity", 500],
        ["-infinity", 500],
        [`${lost}-06-01T00:00:00Z`, 200],
      ] as const) {
        await everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${where}`, [time]);
        const name = `a case whose ${column} is ${time}`;
        await unreadable(bench, name, at(`${toWatch}?caseId=${caseId(one)}`, operator), typescript);
      }
      await everywhere(bench, `UPDATE ${table} SET ${column} = '${first}-06-01T00:00:00Z' WHERE ${where}`);
      await watched(bench, `a case whose ${column} is long ago`, `?caseId=${caseId(one)}`);
      await everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${where}`, [before.rows[0]!.at]);
    }
  }
  await watched(bench, "the cases as they were");

  // An invitation that was sent back, and never presented as far as anyone can tell.
  const facts = "customer_feedback_csat_analytics_facts";
  const [shown] = (
    await bench.databases
      .on("native", "customer-feedback")
      .query<{ at: string }>(`SELECT presented_at::text AS at FROM ${facts} WHERE invitation_id = $1`, [invitation(1)])
  ).rows;
  const presented = (time: string) =>
    everywhere(bench, `UPDATE ${facts} SET presented_at = $2 WHERE invitation_id = $1`, [invitation(1), time]);
  await presented("infinity");
  for (const [side, right] of [
    ["typescript", 2],
    ["native", 3],
  ] as const) {
    const name = `an answer to what was never presented: ${side}`;
    const answer = await compare.alone(name, side, board(bench), "front", 200);
    const told = () => answer.json<Dashboard>().analytics.health.denominatorAnomalyCount;
    expected(bench, name, answer, told, right);
  }
  await presented(shown!.at);
  await compare.same("the dashboard as it was", 200, board(bench));
}

const outcome = [["customer-feedback-csat-outcome-fact-projection", 1]] as const;
/** What follows each source. */
const follows: Readonly<Record<string, readonly Subscribed[]>> = {
  "customer-feedback": [
    ["customer-feedback-csat-invitation-projection", 1],
    ["customer-feedback-csat-analytics-projection", 1],
    ["customer-feedback-feedback-case-projection", 1],
    ["customer-feedback-case-attention-projection", 1],
    ["platform-policy-document-projection", 1],
    ["customer-feedback-feedback-case-opening", 1],
  ],
  notifications: [["customer-feedback-notification-delivery-recording", 1]],
  ...Object.fromEntries(
    [
      "auth",
      "identity",
      "discovery",
      "fulfillment",
      "payments",
      "settlement",
      "platform-operations",
      "marketplace",
      "inventory",
    ].map((source) => [source, outcome]),
  ),
};

/** A read that names what was just stored waits for everything Customer Feedback projects. */
export async function readAfterWrite(bench: Bench) {
  const { databases, compare } = bench;
  const { rows } = await databases
    .on("native", "auth")
    .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events");
  const all: Readonly<Record<string, number>> = { ...noted, auth: Number(rows[0]!.last) };
  const step = async (when: string, sources: Readonly<Record<string, number>>, status: 200 | 503) => {
    const { path } = board(bench);
    const [dashboard, items] = [
      after(bench, path.slice(path.indexOf("?")), sources, operator),
      after(bench, `${toWatch}?caseId=${caseId(cases.closed)}`, sources, operator),
    ];
    await compare.same(`the dashboard ${when}`, status, dashboard);
    if (status === 200) await watched(bench, `the cases ${when}`, `?caseId=${caseId(cases.closed)}`, items);
    else await compare.same(`the cases ${when}`, status, items);
  };
  // The answer names every projection that is behind, in one order.
  await step("before anything was applied", all, 503);
  for (const [source, projections] of Object.entries(follows)) {
    const named = { [source]: all[source]! };
    await step(`before ${source}`, named, 503);
    for (const [index, one] of projections.entries()) {
      await applied(bench, "customer-feedback", source, all[source]!, [one]);
      await step(`with ${one[0]} of ${source}`, named, index === projections.length - 1 ? 200 : 503);
    }
  }
  await step("when all is there", all, 200);
  const newer = { "customer-feedback": all["customer-feedback"]! + 1 };
  await step("behind something newer", newer, 503);
  // It follows none of these.
  await step("beside others", { catalog: 99, ordering: 99 }, 200);
  // Who may not read is told so without waiting. The TypeScript API waits first.
  for (const [path, caller, status] of [
    ["", "owner", 403],
    [toWatch, "owner", 403],
    [toWatch, "nobody", 401],
  ] as const) {
    const [name, ask] = [`${path} by ${caller}, behind something newer`, after(bench, path, newer, caller)];
    await compare.alone(name, "typescript", ask, "front", 503);
    await compare.alone(name, "native", ask, "front", status);
  }
}
/** What an operator changes is read at either one. */
export async function written(bench: Bench) {
  const { compare, at } = bench;
  const [name, one] = ["the case that was opened", `?caseId=${opened.caseId}`];
  const read = async (when: string, delivery: string, channel: string | null) => {
    await bench.sync();
    const { native } = await watched(bench, `${name} ${when}`, one);
    const told = () =>
      native
        .json<Readonly<{ items: readonly Line[] }>>()
        .items.map((item) => [item.caseId, item.followUpDeliveryStatus, item.followUpChannel]);
    expected(bench, `${name} ${when}`, native, told, [[opened.caseId, delivery, channel]]);
    await watched(bench, `all cases ${when}`);
  };
  await read("and taken up", "not-requested", null);
  const body = { consentVersion: "feedback-follow-up-v1", channel: "email" };
  const ask = at(`/cases/${opened.caseId}/follow-up`, operator, { method: "POST", body });
  await compare.same(`${name}: a follow-up`, 200, ask);
  await read("and followed up", "pending", "email");
  await compare.same(`${name}: a second follow-up`, 409, ask);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, path, rows] of [
    ["the invitations", "/export", 66],
    ["some invitations", "/export", 15],
    ["the cases", "/attention/export", null],
  ] as const) {
    const query = `?reason=parity-check${rows === 15 ? "&outcomeCodes=offer.accepted" : ""}`;
    // Until when it is kept is a day from now, on each side.
    const told = ({ text }: Answer) => readable(text.replace(/(?<="artifactExpiresAt":")[^"]+/u, "tomorrow"));
    const asked = at(`${path}${query}`, operator);
    const made = await compare.same(`relayed: a file of ${name}`, 201, asked, { ...relay, told });
    if (made.native.status !== 201) continue;
    const { rowCount } = made.native.json<Line>();
    if (rows !== null)
      compare.note(`relayed: a file of ${name}`, rowCount === rows ? null : `has ${String(rowCount)} rows`);
    const file = (side: Side) => at(`/export/${String(made[side].json<Line>().exportId)}`, operator);
    await compare.same(`relayed: the file of ${name}`, 200, file, relay);
    await compare.same(
      `relayed: the file of ${name} by a seller`,
      403,
      (side) => ({ ...file(side), headers: at("", "owner").headers! }),
      relay,
    );
  }
  for (const [name, status, ask] of [
    ["a file without a reason", 400, at("/export", operator)],
    ["a file of cases without a reason", 400, at("/attention/export", operator)],
    ["a file of cases without a caller", 401, at("/attention/export?reason=parity-check", "nobody")],
    ["a file nobody made", 404, at("/export/cse_1", operator)],
    ["what one customer answered", 403, at(`/privacy/responses/${invitation(1)}`, operator)],
    ["what was done to answers", 403, at("/privacy/audit?limit=ten", operator)],
    ["what was done to answers, without a caller", 401, at("/privacy/audit", "nobody")],
    ["a redaction", 403, at(`/privacy/responses/${invitation(1)}/redactions`, operator, post)],
    ["a hold", 403, at(`/privacy/responses/${invitation(1)}/holds`, operator, post)],
    ["the end of a hold", 403, at(`/privacy/responses/${invitation(1)}/holds/one/release`, operator, post)],
    ["a run of the retention", 403, at("/privacy/retention/runs", operator, post)],
    ["a change of a case that nobody knows", 404, at(`/cases/${caseId(999)}/close`, operator, post)],
    ["a path with a slash at its end", 404, at(`${toWatch}/`, operator)],
    ["the dashboard with a slash at its end", 404, at("/", operator)],
    ["a path nobody knows", 404, at("/nothing", operator)],
    ["a method the path does not have", 404, at(toWatch, operator, { method: "DELETE" })],
    ["a method the dashboard does not have", 404, at("", operator, post)],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);
  // A file has a refusal of its own, whichever runtime answers beside it.
  for (const [name, ask, message, how] of [
    ["the dashboard", board(bench, "", "owner"), "You don't have access to CSAT operations.", {}],
    ["a file", at("/export", "owner"), "You don't have permission to export customer feedback.", relay],
  ] as const) {
    const title = `refused to a seller: ${name}`;
    const { native } = await compare.same(title, 403, ask, how);
    expected(bench, title, native, () => native.json<{ error: Line }>().error.message, message);
  }

  const [read, change] = ["GET /api/customer-feedback/attention", "POST /api/customer-feedback/cases/{caseId}/reopen"];
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: `${read},${change}` });
  await compare.same("a change handed back", 409, at(`/cases/${opened.caseId}/reopen`, operator, post), relay);
  const followUp = at(`/cases/${opened.caseId}/follow-up`, operator, post);
  await compare.same("a change not handed back", 409, followUp);
  await compare.same("handed back", 200, at(`${toWatch}?caseId=${caseId(cases.fresh)}`, operator), {
    ...relay,
    told: withoutLate,
  });
  await compare.same("not handed back", 200, board(bench));
  await bench.restart();
}

const withoutLate = ({ text }: Answer) =>
  readable(text.replace(/"oldestOverdueMs":"\d+\.\d+"/u, '"oldestOverdueMs":"then"'));

const tables = [
  ["customer_feedback_csat_invitations", "invitation_id"],
  ["customer_feedback_csat_analytics_facts", "invitation_id"],
  ["customer_feedback_case_attention", "attention_id"],
  ["customer_feedback_feedback_cases", "case_id"],
  ["customer_feedback_attention_digest_runs", "digest_id"],
  ["customer_feedback_csat_export_artifacts", "created_at"],
  ["customer_feedback_csat_export_audits", "started_at"],
  ["event_store_events", "global_position"],
] as const;

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  const on = (side: Side) => databases.on(side, "customer-feedback");
  for (const [table, key] of tables) {
    const rows = await compare.rows(
      table,
      on,
      `SELECT (to_jsonb(row) - '{expires_at,artifact_expires_at}'::text[])::text AS row FROM ${table} row ORDER BY ${key}`,
    );
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/customer-feedback/attention"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, theirWords, ...unspoken])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Before the first customer was asked anything. */
export async function empty(bench: Bench) {
  const { compare, at } = bench;
  await everywhere(
    bench,
    `TRUNCATE ${tables
      .filter(([table]) => table.startsWith("customer"))
      .map(([table]) => table)
      .join(", ")}, event_projection_checkpoints`,
  );
  for (const query of ["", "granularity=week&direction=previous"]) {
    const { native } = await compare.same(`a dashboard of nothing by ${query}`, 200, board(bench, query));
    const told = () => {
      const { queue, analytics } = native.json<Dashboard>();
      return [queue.items.length, queue.nextCursor, queue.previousCursor, analytics.windows["trailing-7d"]!.csat];
    };
    expected(bench, "a dashboard of nothing", native, told, [0, null, null, null]);
  }
  await compare.same("a dashboard of nothing now", 200, at("", operator), { told: withoutNow });
  for (const query of ["", "?overdueOnly=true", `?caseId=${caseId(1)}`])
    await compare.same(`no case at all by ${query}`, 200, at(`${toWatch}${query}`, operator));
}
