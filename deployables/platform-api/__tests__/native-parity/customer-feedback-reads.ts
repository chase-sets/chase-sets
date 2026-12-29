import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import { readable, type Answer, type Ask } from "./compare";
import { alike, asOf, caseId, cases, invitation, many, owners } from "./customer-feedback-fixtures";
import { expected } from "./payments-reads";

type Line = Readonly<Record<string, unknown>>;
type Slice = Line & Readonly<{ csat: number | null; volume: Readonly<Record<string, number>> }>;
export type Dashboard = Readonly<{
  analytics: Readonly<{
    windows: Readonly<Record<string, Slice>>;
    trend: Line & Readonly<{ items: readonly Slice[]; nextCursor: string | null }>;
    health: Line;
  }>;
  queue: Readonly<{ items: readonly Line[]; nextCursor: string | null; previousCursor: string | null; limit: number }>;
  filters: Line;
}>;

export const operator: CallerName = "platform admin";
/** The dashboard at the moment of the fixtures. */
export const board = ({ at }: Bench, query = "", caller: CallerName = operator): Ask =>
  at(`?asOf=${asOf}${query && `&${query}`}`, caller);
export const toWatch = "/attention";

const dash = (answer: Answer) => answer.json<Dashboard>();

export async function figures(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, buckets] of [
    ["", 31],
    ["from=2026-12-01", 20],
    ["from=2026-12-01&to=2026-12-03", 2],
    ["from=2026-12-01T06:30Z&to=2026-12-03T01:00:00.5Z", 3],
    ["from=2026-12-01T06:30:00%2B05:30&to=2026-12-01T06:30:00.250%2B05:30", 1],
    ["from=2026-12-01+10:00:00.123456%2B00", 20],
    ["to=2026-11-30T23:59:59.999Z", 31],
    ["from=2025-12-20", 31],
    ["from=2025-12-20&to=2026-01-20&granularity=day", 31],
    ["from=2025-12-20&to=2026-01-21&granularity=day", 31],
    ["granularity=week", 5],
    ["granularity=week&from=2025-12-20", 31],
    ["granularity=week&from=2026-12-07&to=2026-12-14", 1],
    ["granularity=week&from=2026-12-06T23:59:59.999Z&to=2026-12-14T00:00:00.001Z", 3],
    ["granularity=month", 31],
    ["outcomeCodes=order.delivered", 31],
    ["outcomeCodes=offer.accepted,%20order.delivered%20,,offer.accepted&customerRoles=seller,buyer", 31],
    ["customerRoles=nobody", 31],
    ["surveyVersion=csat.v1", 31],
    // Of these only the invitations know.
    ["states=submitted&ratings=5&followUpConsent=granted", 31],
  ] as const) {
    const name = `figures by ${query}`;
    const { native } = await compare.same(name, 200, board(bench, query));
    expected(bench, name, native, () => dash(native).analytics.trend.items.length, buckets);
  }
  const { native } = await compare.same("figures of the week", 200, board(bench));
  const told = () => {
    const { windows, health } = dash(native).analytics;
    const { submittedCount, csatAvailability, volume } = windows["trailing-30d"]!;
    return [Number(submittedCount) > 20, csatAvailability, volume.expired! > 0, health.denominatorAnomalyCount];
  };
  expected(bench, "figures of the week", native, told, [true, "available", true, 2]);

  // Without a moment it is that of the request, and so are those that are counted from it.
  const name = "figures of now";
  const { typescript, native: now } = await compare.same(name, 200, at("", operator), { told: withoutNow });
  const lag = (answer: Answer) => Number(dash(answer).analytics.health.projectionLagMs);
  compare.note(name, Math.abs(lag(typescript) - lag(now)) < 20_000 ? null : `${lag(typescript)} is ${lag(now)}`);
  const since = (answer: Answer) => {
    const {
      asOf: end,
      windows,
      trend,
    } = answer.json<{
      analytics: { asOf: string; windows: Record<string, { from: string }>; trend: { from: string } };
    }>().analytics;
    const days = (from: string) => (Date.parse(end) - Date.parse(from)) / 86_400_000;
    return [windows["trailing-7d"]!.from, windows["trailing-30d"]!.from, trend.from].map(days);
  };
  for (const answer of [typescript, now]) expected(bench, name, answer, () => since(answer), [7, 30, 30]);
}

/** A dashboard of now, without what is counted from the moment of the request. */
export function withoutNow({ text }: Answer) {
  return readable(
    text.replace(/"projectionLagMs":\d+/u, '"projectionLagMs":0').replace(/"from":"[^"]+"/gu, '"from":"then"'),
  );
}

const cursor = (value: unknown) => encodeURIComponent(Buffer.from(JSON.stringify(value)).toString("base64url"));
const beside = (eligibleAt: string, invitationId: string) => cursor({ version: 1, eligibleAt, invitationId });
/** The four of one time, one whose time has no end, and one from before the year 1. */
const all = many + alike.length + 2;

export async function invitations(bench: Bench) {
  const { compare } = bench;
  for (const [query, count, limit] of [
    ["", 50, 50],
    ["limit=100", all, 100],
    ["limit=1000", all, 100],
    ["limit=0", 1, 1],
    ["limit=-3", 1, 1],
    ["limit=", 1, 1],
    ["limit=0x5", 5, 5],
    ["limit=2&limit=9", 2, 2],
    ["%6cimit=2&limit=9", 2, 2],
    ["limit=2&%6cimit=9", 2, 2],
    ["limit=100&surveyVersion=csat.v1", many + 2, 100],
    ["limit=100&followUpConsent=granted", 20, 100],
    ["limit=100&followUpConsent=not-granted", all - 20, 100],
    ["limit=100&followUpConsent=", all, 100],
    ["limit=100&followUpConsent=maybe", all, 100],
    ["limit=100&states=submitted,expired", 17, 100],
    ["limit=100&states=none", 0, 100],
    ["limit=100&outcomeCodes=offer.accepted&customerRoles=account,seller,visitor", 15, 100],
    ["limit=100&ratings=9", all, 100],
    ["limit=100&ratings=,", all, 100],
    ["limit=100&direction=previous", all, 100],
    ["limit=3&direction=previous", 3, 3],
    ["limit=3&direction=back", 3, 3],
    [`limit=100&cursor=${beside("infinity", "csi_last")}`, all - 1, 100],
    [`limit=100&cursor=${beside("infinity", "csi_lasu")}`, all, 100],
    [`limit=100&cursor=${beside("2020-01-01 00:00:00+00", "")}`, 1, 100],
    [`limit=100&direction=previous&cursor=${beside("-infinity", "")}`, all, 100],
    [`limit=100&direction=previous&cursor=${beside("epoch", "")}`, all - 1, 100],
  ] as const) {
    const name = `invitations by ${query}`;
    const { native } = await compare.same(name, 200, board(bench, query));
    const told = () => {
      const { items, limit: told } = dash(native).queue;
      return [items.length, told];
    };
    expected(bench, name, native, told, [count, limit]);
  }
  for (const query of [
    "limit=100&ratings=5",
    "limit=100&ratings=1,%202,0x3,2,9,x",
    "limit=100&from=2026-12-01",
    "limit=100&from=2026-12-01&to=2026-12-10",
    "limit=100&from=2026-12-17T12:00:00.000Z&to=2026-12-17T12:00:00.001Z",
    "limit=4&from=2026-12-01&states=presented,issued&ratings=1,2,3,4,5&outcomeCodes=order.delivered,payout.completed",
  ])
    await compare.same(`invitations by ${query}`, 200, board(bench, query));

  // Through all of them by sevens, and back again.
  const seen: string[] = [];
  const page = async (title: string, more: string) => {
    const { native } = await compare.same(title, 200, board(bench, `limit=7${more}`));
    return native.status === 200 ? dash(native).queue : null;
  };
  let here = await page("the first page", "");
  for (let n = 2; here && n < 20; n += 1) {
    seen.push(...here.items.map((item) => String(item.invitationId)));
    if (here.nextCursor === null) break;
    here = await page(`page ${n}`, `&cursor=${here.nextCursor}`);
  }
  compare.note("every page", new Set(seen).size === all && seen.length === all ? null : `has ${seen.length}`);
  let back = 0;
  while (here?.previousCursor && back < 20) {
    back += 1;
    here = await page(`${back} back`, `&direction=previous&cursor=${here.previousCursor}`);
  }
  compare.note("back", back > 8 ? null : `took ${back}`);
  const same = seen.filter((one) => (alike as readonly string[]).includes(one));
  compare.note("those of one time", same.length === alike.length ? null : same.join());
}

export async function refused(bench: Bench) {
  const { compare, at } = bench;
  const wrong = [{}, null, [1], { version: 2, eligibleAt: "a", invitationId: "b" }, { version: 1, eligibleAt: "a" }];
  for (const [query, reason] of [
    ["from=x", "timestamp-invalid"],
    ["to=x", "timestamp-invalid"],
    ["from=2026-12-02&to=2026-12-02", "range-order"],
    ["to=2026-12-20T12:00:00.001Z", "range-after-as-of"],
    ["from=2025-12-19T11:59:59.999Z", "range-too-long"],
    ["from=2025-12-19T11:59:59.999Z&to=2026-01-01", "history-too-long"],
    ["surveyVersion=csat.v2", "survey-version-unregistered"],
    ["from=x&cursor=x", "cursor-invalid"],
    ...["x", "e30%3D", "%F0%9F%90%89", ...wrong.map(cursor)].map((one) => [`cursor=${one}`, "cursor-invalid"] as const),
  ] as const) {
    const name = `a dashboard by ${query}`;
    const { native } = await compare.same(name, 400, board(bench, query));
    const { error } = native.json<{ error: Line }>();
    compare.note(name, error.reason === reason ? null : `is refused for ${String(error.reason)}`);
  }
  for (const query of ["asOf=", "asOf=x", "asOf=2026-12-32", `%61sOf=bad&asOf=${asOf}`])
    await compare.same(`a dashboard by ${query}`, 400, at(`?${query}`, operator));
  // A cursor whose time is none is only found out by the database.
  await compare.same("a cursor of no time", 500, board(bench, `cursor=${beside("then", "csi_1")}`));
  // Node reads a cursor in either alphabet, and passes over what is in none.
  const some = Buffer.from(
    JSON.stringify({ version: 1, eligibleAt: "2026-12-17 12:00:00+00", invitationId: "~~~???" }),
  );
  for (const [name, text] of [
    ["the usual alphabet", some.toString("base64")],
    ["something after its end", `${some.toString("base64url")}==x`],
    ["spaces in it", some.toString("base64url").replaceAll("a", " a.")],
  ] as const)
    await compare.same(`a cursor with ${name}`, 200, board(bench, `cursor=${encodeURIComponent(text)}`));

  // What the TypeScript API fails at is refused, and so are times only JavaScript reads.
  for (const [query, status, code] of [
    ["limit=ten", 500, "invalid_query"],
    ["limit=1.5", 500, "invalid_query"],
    ["ratings=4.5", 500, "invalid_query"],
    ["from=2026", 200, "validation_failed"],
    ["from=2026-12", 200, "validation_failed"],
    ["from=2026-11-31", 200, "validation_failed"],
    ["to=12/1/2026", 200, "validation_failed"],
    ["from=2026-12-01T24:00:00Z", 200, "validation_failed"],
  ] as const) {
    const [name, ask] = [`a dashboard by ${query}`, board(bench, query)];
    await compare.alone(name, "typescript", ask, "front", status);
    const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: Line }>();
    compare.note(name, error.code === code ? null : `is refused as ${String(error.code)}`);
  }
}

type Watched = Readonly<{ items: readonly (Line & Readonly<{ sla: Line }>)[]; metrics: Line }>;

/** Asks for the cases to look at. How long the oldest is late is counted from the moment of the request. */
export async function watched(
  { compare, at }: Bench,
  name: string,
  query = "",
  ask = at(`${toWatch}${query}`, operator),
) {
  const late = ({ text }: Answer) => /"oldestOverdueMs":"(\d+\.\d+)"/u.exec(text)?.[1] ?? null;
  const answers = await compare.same(name, 200, ask, {
    told: ({ text }) => readable(text.replace(/(?<="oldestOverdueMs":")\d+\.\d+/u, "then")),
  });
  const [one, other] = sides.map((side: Side) => late(answers[side]));
  const near = one === other || Math.abs(Number(one) - Number(other)) < 20_000;
  compare.note(name, near ? null : `the oldest is late for ${one} and ${other}`);
  return answers;
}

const names = (answer: Answer) => answer.json<Watched>().items.map((item) => String(item.attentionId).slice(-6));
const sla = (n: number) => `sla:${caseId(n)}`.slice(-6);

export async function attention(bench: Bench) {
  const { compare, at } = bench;
  const urgent = ["att_a", "att_ä", "att_b", "att_B"];
  const { native } = await watched(bench, "the cases to look at");
  const told = () => {
    const { items, metrics } = native.json<Watched>();
    const { sla: due, ...found } = items.find((item) => item.caseId === caseId(cases.due)) ?? { sla: {} };
    const { breach, timeToTriageMs } = due as Line;
    return [
      items.length,
      metrics.activeCount,
      metrics.digestFailures,
      breach,
      timeToTriageMs,
      Object.keys(found).length,
    ];
  };
  expected(bench, "the cases to look at", native, told, [12, 9, 2, "due", 5_400_000, 18]);
  const order = () => names(native).filter((one) => !urgent.includes(one));
  expected(bench, "their order", native, order, [
    // Urgent, high, normal and low, and of each the one that was due first.
    sla(cases.untaken),
    sla(cases.ofNobody),
    sla(cases.due),
    sla(cases.raisedBefore),
    "_early",
    "closed",
    "_later",
    "tt_low",
  ]);

  for (const [query, count] of [
    ["?limit=2", 2],
    ["?limit=0", 1],
    ["?limit=-1", 1],
    ["?limit=", 1],
    ["?limit=0x3", 3],
    ["?limit=1e9", 12],
    ["?limit=Infinity", 12],
    [`?ownerId=${owners.one}`, 1],
    [`?ownerId=${owners.other}`, 4],
    ["?ownerId=", 1],
    ["?ownerId=nobody", 0],
    [`?caseId=${caseId(cases.raisedTwice)}`, 4],
    [`?caseId=%20${caseId(cases.raised)}%09`, 1],
    ["?caseId=", 12],
    ["?caseId=fbcase_", 0],
    [`?caseId=${caseId(cases.fresh)}`, 0],
    ["?overdueOnly=true", 10],
    ["?overdueOnly=TRUE", 12],
    ["?overdueOnly", 12],
    [`?overdueOnly=true&ownerId=${owners.other}&caseId=${caseId(cases.raisedTwice)}&limit=3`, 3],
  ] as const) {
    const name = `the cases by ${query}`;
    const { native } = await watched(bench, name, query);
    expected(bench, name, native, () => names(native).length, count);
  }
  for (const query of [
    "?caseId=%20",
    `?caseId=${invitation(1)}`,
    "?caseId=FBCASE_1&limit=ten",
    "?caseId=x&caseId=fbcase_1",
  ])
    await compare.same(`no case by ${query}`, 400, at(`${toWatch}${query}`, operator));
  for (const query of ["?limit=ten", "?limit=1.5"]) {
    const [name, ask] = [`the cases by ${query}`, at(`${toWatch}${query}`, operator)];
    await compare.alone(name, "typescript", ask, "front", 500);
    const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: Line }>();
    compare.note(name, error.code === "invalid_query" ? null : `is refused as ${String(error.code)}`);
  }
}

export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"]) {
      const [title, status] = [`${method} the dashboard by ${name}`, refusal(caller, "platform-feedback.view") ?? 200];
      const ask = { ...board(bench, "", name as CallerName), method };
      if (status !== 401) {
        await compare.same(title, status, ask);
        continue;
      }
      // The TypeScript route does not say of what kind this one answer is.
      const [typescript, native] = await Promise.all(
        sides.map((side) => compare.alone(title, side, ask, "front", status)),
      );
      compare.note(title, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
      const kinds = [typescript!, native!].map(({ headers }) => headers["content-type"]).join(" and ");
      compare.note(title, kinds === "text/plain; charset=UTF-8 and application/json" ? null : `is ${kinds}`);
    }
  const permissions = [
    "support.platform.view",
    "support.platform.manage",
    "support.notify",
    "customer-feedback.privacy.export-sensitive-feedback",
  ] as const;
  // With no case found, nothing in the answer is counted from the moment of the request but one.
  for (const [name, caller] of Object.entries(fixture.callers))
    if (refusal(caller, permissions) !== null)
      for (const method of ["GET", "HEAD"])
        await compare.same(
          `${method} the cases by ${name}`,
          refusal(caller, permissions)!,
          bench.at(toWatch, name as CallerName, { method }),
        );
  await everyCaller(bench, permissions, [["GET", `${toWatch}?caseId=x`, 400]]);
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [
  accounts.platform,
  accounts.owner,
  invitation(1),
  caseId(cases.due),
  id("usr", 9),
  owners.other,
];
