import { keysOf } from "./agent-call-logs";
import { holder } from "./agent-calls";
import {
  asks as byRest,
  forget,
  fresh,
  keptKeys,
  level,
  line,
  lines,
  open,
  quoted,
  sameKeys,
  seller,
} from "./agent-checkout-changes";
import { profiles } from "./agent-commerce-subject";
import { call, expected, outcome } from "./agent-shop-tools";
import { signed, type Signing } from "./agent-signatures";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { ends, events, held, holdStream, over, released, stored, streamOf } from "./checkout-cancels";
import { times } from "./checkout-cart-changes";
import { listing, wares } from "./checkout-entry-fixtures";
import { sessionId } from "./checkout-fixtures";
import { strike } from "./collections-failures";
import { Comparison, type Answers, type Ask, type Door } from "./compare";
import { sides } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { committing } from "./identity-attempts";
import { until } from "./streams";
import { ago, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{ result?: Readonly<{ structuredContent?: Readonly<{ id?: string }> }> }>;

const acts = {
  begin: "create_checkout",
  read: "get_checkout",
  say: "update_checkout",
  complete: "complete_checkout",
  cancel: "cancel_checkout",
} as const;
type Act = keyof typeof acts;
const every = Object.keys(acts) as readonly Act[];
/** The two that have to be signed and have a key of their own. */
const ending = ["complete", "cancel"] as const;
const doors = ["front", "back"] as const satisfies readonly Door[];

const unpaid = "success,requires_escalation,payment_required";
const canceled = "success,canceled";
const missing = "error,not_found";
const expired = "error,checkout_expired";
const conflict = "error,idempotency_key_conflict";
const underWay = "error,idempotency_key_in_progress";
const unknown = "error,idempotency_outcome_unknown";
const wrong = "error,invalid_request";

type Asking = Readonly<{
  of?: number | string;
  checkout?: unknown;
  /** Beside what the tool is asked with. */
  more?: Row;
  /** The key among the arguments. */
  meta?: string;
  by?: CallerName;
  from?: string | null;
  headers?: Readonly<Record<string, string>>;
}>;
const bare = (
  bench: Bench,
  act: Act,
  { of, checkout, more, meta, by = seller, from = profiles.granted, headers }: Asking = {},
): Ask => {
  const said = checkout ?? (act === "begin" || act === "say" ? lines(line("plain")) : undefined);
  const given = {
    ...(of === undefined ? {} : { id: typeof of === "number" ? sessionId(of) : of }),
    ...(said === undefined ? {} : { checkout: said }),
    ...(meta === undefined ? {} : { meta: { "idempotency-key": meta } }),
    ...more,
  };
  const platform: Record<string, string> = from === null ? {} : { "ucp-agent": `profile="${from}"` };
  const ask = call(acts[act], given, { ...bench.fixture.callers[by].headers, ...platform, ...headers });
  // The TypeScript API asks itself what a checkout comes to, at the address it was asked at.
  const { "x-forwarded-host": _host, "x-forwarded-proto": _proto, ...reachable } = ask.headers ?? {};
  return { ...ask, headers: reachable };
};
/** As it should be asked: with a key, and signed where it has to be. */
const asks = (bench: Bench, act: Act, asking: Asking = {}, key: string | null = fresh(), how: Signing = {}): Ask => {
  const ask = bare(bench, act, asking);
  if (act === "complete" || act === "cancel") return signed(ask, key, how);
  return key === null ? ask : { ...ask, headers: { ...ask.headers, "idempotency-key": key } };
};
const idOf = (answers: Answers) => answers.native.json<Told>().result?.structuredContent?.id ?? "";

async function same(
  bench: Bench,
  name: string,
  ask: Ask,
  wanted: string | null,
  options: Readonly<{ door?: Door; relayed?: boolean; status?: number }> = {},
) {
  const { status = 200, ...more } = options;
  const answers = await bench.compare.same(name, status, ask, more);
  if (wanted !== null && answers.native.status === 200) expected(bench, name, answers.native, wanted);
  return answers;
}

/** Every kind of caller, with every tool. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  await level(bench);
  await forget(bench);
  const shared = await open(bench, 701);
  for (const [index, [name, { may }]] of Object.entries(fixture.callers).entries()) {
    const by = name as CallerName;
    const own = await stored(bench, 710 + index, { buyerAccountId: accounts.owner, ...quoted });
    for (const act of every) {
      const of = act === "begin" ? undefined : act === "cancel" ? own : shared;
      const title = `${act} by ${name}`;
      const { native } = await compare.same(title, 200, asks(bench, act, { of, by }));
      if (!may) expected(bench, title, native, "error,authentication_required");
      else {
        const told = outcome(native);
        const right = [unpaid, canceled, missing, "error,authorization_forbidden"].includes(told);
        compare.note(title, right ? null : `is ${told}`);
      }
      // Nobody has to name a platform, but to sign one has to.
      const alone = { of, by, from: null };
      await compare.same(`${title} without a platform`, 200, asks(bench, act, alone));
      const elsewhere = asks(bench, act, { of, by, from: profiles.other }, fresh(), { by: "ed25519" });
      const other = await compare.same(`${title} elsewhere`, 200, elsewhere);
      if (name.includes("agent")) expected(bench, `${title} elsewhere`, other.native, "-32000 profile_mismatch");
    }
    for (const given of [{}, { id: " " }, { id: id("ord", 9_999) }, { order_id: id("ord", 9_999) }, { id: 5 }])
      await compare.same(
        `an order of ${JSON.stringify(given)} for ${name}`,
        200,
        call("get_order", given, fixture.callers[by].headers),
      );
  }
  await same(bench, "a checkout of its buyer", asks(bench, "read", { of: shared }), unpaid);
  const searching = asks(bench, "read", { of: shared, by: "owner", from: profiles.searching });
  await same(bench, "a platform that only searches", searching, "error,capabilities_incompatible");
  await sameKeys(bench, "the keys of every caller", 10);
}

/** What a tool is asked with, and where its key is. */
export async function questions(bench: Bench) {
  await level(bench);
  const n = await open(bench, 751);
  const own = await stored(bench, 752, { buyerAccountId: accounts.owner, ...quoted });
  const plain = lines(line("plain"));
  for (const [name, asking, begun, said] of [
    ["a checkout", {}, unpaid, unpaid],
    ["an id in spaces", { of: ` ${sessionId(n)}\n` }, unpaid, unpaid],
    ["an id that is a number", { more: { id: 5 } }, unpaid, wrong],
    ["more beside it", { more: { more: 1 } }, wrong, wrong],
    ["a checkout that is null", { more: { checkout: null } }, wrong, wrong],
    ["a checkout that is a list", { checkout: [] }, wrong, wrong],
    ["a checkout with an id", { checkout: { ...plain, id: "a" } }, wrong, wrong],
    ["two of it", { checkout: lines(line("plain", 2)) }, unpaid, "error,line_items_update_unsupported"],
    ["no line", { checkout: lines() }, "error,multiple_line_items_unsupported", "error,line_items_update_unsupported"],
    ["half of it", { checkout: lines(line("plain", 0.5)) }, "error,invalid_quantity", "error,invalid_quantity"],
  ] as const) {
    await same(bench, `one begun with ${name}`, asks(bench, "begin", asking), begun);
    await same(bench, `one said again with ${name}`, asks(bench, "say", { of: n, ...asking }), said);
  }
  for (const act of ["read", ...ending] as const) {
    const [right, it] = act === "cancel" ? [canceled, own] : [unpaid, n];
    for (const [name, asking, wanted] of [
      ["nothing", {}, wrong],
      ["an id that is a number", { more: { id: 5 } }, wrong],
      ["a name too short", { of: "chk_1" }, wrong],
      ["one nobody began", { of: 799 }, missing],
      ["another name for it", { more: { checkout_id: sessionId(it) } }, wrong],
      ["more beside it", { of: it, more: { checkout: plain, more: [1] } }, right],
      ["an id in spaces", { of: `\t${sessionId(it)} ` }, right],
    ] as const)
      await same(bench, `${act} given ${name}`, asks(bench, act, asking), wanted);
  }
  const { params: _, ...none } = (bare(bench, "begin").body ?? {}) as Row;
  for (const given of [undefined, null, [], "a"]) {
    const ask = { ...bare(bench, "begin"), body: { ...none, params: { name: acts.begin, arguments: given } } };
    await same(bench, `one begun with ${JSON.stringify(given)}`, ask, wrong);
  }

  // The key is in a header, among the arguments, or the same in both.
  const key = fresh();
  const first = await same(bench, "one begun with a key", asks(bench, "begin", {}, key), unpaid);
  for (const [name, ask] of [
    ["among the arguments", asks(bench, "begin", { meta: key }, null)],
    ["in both", asks(bench, "begin", { meta: ` ${key} ` }, key)],
  ] as const) {
    const again = await same(bench, `it again with its key ${name}`, ask, unpaid);
    bench.compare.note(`it again with its key ${name}`, idOf(again) === idOf(first) ? null : "is another");
  }
  const other = asks(bench, "begin", { checkout: lines(line("other")) }, key);
  await same(bench, "another under its key", other, null);
  await same(bench, "one begun without a key", asks(bench, "begin", {}, null), "error,checkout_attempt_required");
  await same(bench, "one with two keys", asks(bench, "begin", { meta: "a" }, "b"), "-32001 idempotency_key_mismatch");
  await same(bench, "one said again without a key", asks(bench, "say", { of: n }, null), unpaid);
  for (const act of ending)
    await same(
      bench,
      `${act} without a key`,
      asks(bench, act, { of: n }, null),
      `-32602 Idempotency-Key is required for ${acts[act]}.`,
    );
  await sameKeys(bench, "the keys of questions", 2);
}

/** An end is made once under a key, wherever that is said, and only by the same arguments. */
export async function repeats(bench: Bench) {
  const { databases } = bench;
  await level(bench);
  await forget(bench);
  const n = await open(bench, 761);
  const another = await open(bench, 762);
  const own = await stored(bench, 764, { buyerAccountId: accounts.owner, ...quoted });
  const key = fresh();
  await same(bench, "one completed", asks(bench, "complete", { of: n }, key), unpaid);
  for (const door of [...doors, ...doors]) {
    await same(bench, `it again, ${door}`, asks(bench, "complete", { of: n }, key), unpaid, { door });
    await same(bench, `another under its key, ${door}`, asks(bench, "complete", { of: another }, key), conflict, {
      door,
    });
  }
  // The order of the arguments does not count, and neither does what is said beside them.
  const more = { z: 1, a: { é: [1.5, null], b: "\u2028", B: true } };
  const turned = { a: { B: true, b: "\u2028", é: [1.5, null] }, z: 1 };
  const second = fresh();
  await same(bench, "one with more", asks(bench, "complete", { of: n, more }, second), unpaid);
  await same(bench, "it with more in another order", asks(bench, "complete", { of: n, more: turned }, second), unpaid);
  const said = asks(bench, "complete", { of: n, more, meta: second }, second);
  await same(bench, "it with its key in both", said, unpaid);
  const less = asks(bench, "complete", { of: n, more: { z: 1 } }, second);
  await same(bench, "it with less", less, conflict);
  // Another operation, and another way to ask, have keys of their own.
  await same(bench, "one cancelled under its key", asks(bench, "cancel", { of: own }, key), canceled);
  const third = asks(bench, "complete", { of: another, meta: fresh() }, null);
  await same(bench, "one with its key among the arguments alone", third, unpaid);
  await sameKeys(bench, "the keys of ends", 4);

  const waits = "status = 'pending', response = NULL, updated_at = now() - interval";
  for (const [name, change, wanted] of [
    ["under way", `${waits} '100 seconds'`, underWay],
    ["that never ended", `${waits} '121 seconds'`, unknown],
    ["of a week ago", "updated_at = now() - interval '7 days'", "error,idempotency_key_too_old"],
  ] as const) {
    const key = fresh();
    await same(bench, `one ${name}, at first`, asks(bench, "complete", { of: another }, key), unpaid);
    for (const side of sides) await databases.control().query(`UPDATE ${keysOf(side)} SET ${change}`);
    await same(bench, `one ${name}`, asks(bench, "complete", { of: another }, key), wanted);
    await forget(bench);
  }
  // One that is over is told so before its key is looked at, and only where it is completed.
  const past = await stored(bench, 763, { buyerAccountId: accounts.owner, ...quoted, handoffExpiresAt: ago(hour) });
  const before = await keptKeys(bench);
  await same(bench, "one that is over, completed", asks(bench, "complete", { of: past }), expired);
  await same(bench, "one that is over, said again", asks(bench, "say", { of: past }), expired);
  bench.compare.note("the key of one that is over", (await keptKeys(bench)) === before ? null : "is kept");
  await same(bench, "one that is over, cancelled", asks(bench, "cancel", { of: past }), canceled);
  await forget(bench);
}

/** An end has to be signed, whatever else there is to say. */
export async function signatures(bench: Bench) {
  const { compare } = bench;
  await level(bench);
  const n = await held(bench, 771, [{}], { caller: accounts.owner, change: quoted });
  const path = "/ucp/mcp";
  for (const by of ["p256", "p384", "ed25519", "rsa"] as const)
    await same(bench, `signed with ${by}`, asks(bench, "complete", { of: n }, fresh(), { by }), unpaid);
  const beyond = asks(bench, "complete", { of: n }, fresh(), { by: "p521" });
  await same(bench, "signed with p521", beyond, unpaid, { relayed: true });
  const queried = { ...bare(bench, "complete", { of: n }), path: `${path}?a=1` };
  await same(bench, "signed with its query", signed(queried, fresh(), { more: ["@query"] }), unpaid);
  const asked = bare(bench, "complete", { of: n });
  const page = { origin: "https://chasesets.com", "sec-fetch-site": "cross-site" };
  const ofPage = signed({ ...asked, headers: { ...asked.headers, ...page } }, fresh(), { more: Object.keys(page) });
  await same(bench, "signed with the page it comes from", ofPage, unpaid);
  const right = await keptKeys(bench);
  for (const [name, how, why] of [
    ["with another key", { by: "p384", as: "p256" }, "HTTP Message Signature verification failed."],
    [
      "with a key nobody has",
      { as: "nobody" },
      "No signing key matched the UCP-Agent profile and Signature-Input keyid.",
    ],
    ["for another body", { body: "{}" }, "Content-Digest did not match the request body."],
    [
      "without its key",
      { covers: ["@method", "@path", "content-digest"] },
      "Signature-Input must cover idempotency-key for signed UCP writes.",
    ],
    [
      "without a digest",
      { without: ["content-digest"] },
      "Missing required UCP signed request header(s): Content-Digest.",
    ],
    ["without its platform", { without: ["ucp-agent"] }, "Missing required UCP signed request header(s): UCP-Agent."],
    ["at no time", { created: null }, "Signature-Input must include a valid created timestamp."],
  ] as const satisfies readonly (readonly [string, Signing, string])[])
    for (const act of ending)
      await same(bench, `${act} signed ${name}`, asks(bench, act, { of: n }, fresh(), how), `-32602 ${why}`);
  // The platform is named among the arguments, and still has to be in the header that is signed.
  const inside = { of: n, from: null, more: { meta: { "ucp-agent": { profile: profiles.granted } } } };
  await same(bench, "a platform among the arguments", asks(bench, "read", inside), unpaid);
  for (const act of ending)
    await same(bench, `${act} for a platform among the arguments`, asks(bench, act, inside), null);

  // An agent let in to manage checkouts may end one without a signature. Then nothing changes.
  for (const act of ending)
    for (const [by, wanted] of [
      [seller, unpaid],
      ["agent", "error,authorization_forbidden"],
      ["owner", "error,authorization_forbidden"],
      ["nobody", "error,authentication_required"],
    ] as const) {
      const title = `${act} without a signature by ${by}`;
      await same(bench, title, bare(bench, act, { of: n, by }), wanted);
      await same(bench, `${title}, without a platform`, bare(bench, act, { of: n, by, from: null }), wanted);
      const tried = bare(bench, act, { of: n, by, headers: { signature: "x" } });
      await same(bench, `${title}, with half of one`, tried, null);
    }
  await ends(bench, "a cancel without a signature", n, 0, 0);
  compare.note("the keys of what nobody signed", (await keptKeys(bench)) === right ? null : "are kept");
  await same(bench, "a cancel that is signed", asks(bench, "cancel", { of: n }), canceled);
  await ends(bench, "a cancel that is signed", n, 1, 1);
  await forget(bench);
}

/** While nobody may check out. */
export async function closed(bench: Bench) {
  await level(bench);
  const n = await stored(bench, 781, { buyerAccountId: accounts.owner, ...quoted });
  const api = await startTypeScriptApi(bench.databases.urls.typescript, false, false, undefined, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const compare = new Comparison(
      () => ({ typescript: { front: api.port, back: api.port }, native: { front: port, back: port } }),
      false,
    );
    const shut = "error,checkout_closed";
    for (const [act, wanted] of [
      ["begin", shut],
      ["say", shut],
      ["complete", shut],
      ["read", null],
      ["cancel", canceled],
    ] as const) {
      const ask = asks(bench, act, { of: act === "begin" ? undefined : n });
      await same({ ...bench, compare }, `${act} while it is closed`, ask, wanted);
    }
    compare.settle();
  } finally {
    await api.close();
    await bench.restart();
    await forget(bench);
  }
}

/** A place that is not there, and a database that fails, on the way to an end. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  await level(bench);
  await forget(bench);
  const n = await held(bench, 785, [{}], { caller: accounts.owner, change: quoted });
  const hold = holder(bench);
  const whom = { accountId: accounts.owner, agentProfileUrl: profiles.granted, clientAddress: "203.0.113.7" };
  const owner = { ...whom, actorId: id("usr", 1) };
  const free = await hold(1, { transport: "ucp-mcp", limitKind: "write", ...owner });
  const key = fresh();
  const cancel = (key: string) => asks(bench, "cancel", { of: n, by: "owner" }, key);
  await compare.same("a cancel beside another change", 200, cancel(key));
  await free();
  await forget(bench);
  const table = "event_store_events";
  const everywhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "checkout").query(sql);
  };
  await everywhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  const failed = fresh();
  await same(bench, "a cancel without its events", cancel(failed), unknown);
  await compare.same("a beginning without its events", 500, asks(bench, "begin"));
  await compare.same("a read without its events", 200, asks(bench, "read", { of: n }));
  await everywhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
  await same(bench, "it again", cancel(failed), underWay);
  await same(bench, "it under another key", cancel(fresh()), canceled);
  await ends(bench, "a cancel after failures", n, 1, 1);
  await forget(bench);
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  await sync("inventory");
  const rows = "SELECT to_jsonb(row)::text AS row FROM";
  for (const [name, sql] of [
    ["events of checkouts", `${rows} event_store_events row ORDER BY global_position`],
    ["checkouts", `${rows} checkout_session_pages row ORDER BY created_at, session_id`],
  ] as const) {
    const count = await compare.rows(name, (side) => databases.on(side, "checkout"), sql);
    compare.note(`${name} at all`, count > 0 ? null : "none");
  }
}

/** Only one side is asked: how often a grant may end one, many at once, and a host that dies. */
export async function crowds(bench: Bench) {
  const { compare, databases, restart } = bench;
  const native = (name: string, ask: Ask, status = 200) => compare.alone(name, "native", ask, "front", status);
  const open1 = await open(bench, 788);
  await restart({ AGENT_GRANT_WRITE_RATE_LIMIT_MAX: "2" });
  for (const wanted of [unpaid, unpaid, "error,agent_grant_rate_limited"])
    expected(
      bench,
      "one under a limit of two",
      await native("one under a limit", asks(bench, "complete", { of: open1 })),
      wanted,
    );
  // The request under /ucp/v1 is the first of the two.
  for (const act of ["begin", "say"] as const) {
    const of = act === "begin" ? undefined : open1;
    await native(`${act} without a tool under a limit`, byRest(bench, act, { of }));
    for (const wanted of [unpaid, "error,agent_grant_rate_limited"])
      expected(
        bench,
        `${act} under a limit of two`,
        await native(`${act} under a limit`, asks(bench, act, { of })),
        wanted,
      );
  }
  for (const _ of [1, 2, 3])
    expected(
      bench,
      "one that is only read",
      await native("one that is read", asks(bench, "read", { of: open1 })),
      unpaid,
    );
  await restart();
  await forget(bench);

  const mine = { caller: accounts.owner, change: quoted };
  const n = await held(bench, 791, [{}], mine);
  const one = asks(bench, "cancel", { of: n });
  const answers = await atOnce(
    bench,
    "one key many times",
    [200],
    times(() => one),
  );
  const told = answers.map(outcome);
  compare.note("one key many times", told.filter((one) => one === canceled).length > 0 ? null : "ends nothing");
  compare.note(
    "one key many times",
    told.every((one) => [canceled, underWay].includes(one)) ? null : "is told of otherwise",
  );
  for (const [name, stream, type] of [
    ["the cancels of many", streamOf(n), over],
    ["the releases of many", holdStream(n), released],
  ] as const) {
    const count = await events(bench, "native", stream, type);
    compare.note(name, count === 1 ? null : `are ${count}`);
  }
  const begin = asks(bench, "begin");
  const begun = await atOnce(
    bench,
    "one beginning many times",
    [200],
    times(() => begin),
  );
  const ids = new Set(begun.map((answer) => answer.json<Told>().result?.structuredContent?.id).filter(Boolean));
  compare.note("the checkouts of one key", ids.size === 1 ? null : `are ${ids.size}`);

  await held(bench, 792, [{}], mine);
  const last = asks(bench, "cancel", { of: 792 });
  await strike(bench, "checkout", "as a cancel is stored", last, committing(over), true);
  expected(bench, "it again", await native("it again", last), underWay);
  await databases
    .control()
    .query(`UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`);
  expected(bench, "it again, later", await native("it again, later", last), unknown);
  expected(bench, "it under another key", await native("another key", asks(bench, "cancel", { of: 792 })), canceled);
  const count = await events(bench, "native", streamOf(792), over);
  compare.note("the cancels after a host that died", count === 1 ? null : `are ${count}`);
  await forget(bench);
}

/** No log holds a token, a key nor what somebody buys. */
export async function logs({ compare, fixture, hosts }: Bench) {
  await until(() => hosts.exported().includes("chase_sets_ucp_idempotency_total"));
  compare.note("the logs", hosts.logs().includes("ucp.signed_write.rejected") ? null : "do not say what is not signed");
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "agent-key-", listing(wares.plain)])
      compare.note(name, text.includes(secret) ? `holds ${secret.slice(0, 6)}` : null);
}
