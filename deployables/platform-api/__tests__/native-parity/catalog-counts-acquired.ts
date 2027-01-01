import { randomUUID } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { counts, fingerprint, prepare } from "./catalog-batch-confirms";
import { chosen, id, mapped } from "./catalog-batch-previews";
import type { Row } from "./catalog-overview";
import { admin, authority, desk, history, site, type Quotes } from "./catalog-counts";
import { staging, well, withScrydex } from "./catalog-readiness";
import { sides, type Side } from "./databases";
import type { Reply, Scrydex } from "./scrydex";

const path = "/scope-sync-batches/counts/acquire";
const body = chosen("paid");

/** The first page of a set of so many. */
const page = (pageSize: number, total: number, more: Row = {}): Reply => {
  const data = Array.from({ length: Math.min(pageSize, total) }, () => ({}));
  return { status: 200, text: JSON.stringify({ data, page: 1, page_size: pageSize, total_count: total, ...more }) };
};
/** What is told of the account, and of each set or the same of all. */
const told = (reply?: Reply) => (asked: string) => {
  if (asked.startsWith("account/")) return well;
  return reply ?? (asked.includes("/sealed?") ? page(100, 1) : page(250, 3));
};

const till = async (bench: Bench, scrydex: Scrydex) => {
  const it = desk(bench, scrydex);
  const { compare, databases, at } = bench;
  scrydex.answer(told());
  const own = await prepare(it);
  await it.checked();
  /** What is asked of sets, which costs a credit each time. */
  const paidFor = (side: Side) => scrydex.asked(side).filter((one) => !one.path.startsWith("account/"));
  const quoted = async (name: string, more: Row = {}) => {
    const made = (await it.quote(name + ", before", { ...body, ...more }))!;
    compare.twins.pair(made.typescript.fingerprint, made.native.fingerprint);
    return made;
  };
  /** What the account owes beside the counts, as of now. */
  const reserve = async (more: Row = {}) => {
    const { rows } = await databases.on("typescript", "catalog").query<{
      period: Row;
    }>(`SELECT jsonb_path_query_first(payload, '$.**.billingPeriod') AS period FROM ${authority}`);
    const { startsAt, endsAt } = rows[0]!.period;
    return {
      runId: "run",
      startsAt,
      endsAt,
      observedAt: new Date(Date.now() - 1_000).toISOString(),
      credits: 0,
      ...more,
    };
  };
  const asking = (sent: unknown) => at(path, admin, { method: "POST", body: sent, headers: site });
  const paying = (of: Quotes, more: Row) => (side: Side) =>
    asking({ quoteId: of[side].quoteId, fingerprint: of[side].fingerprint, ...more });
  const kept = (name: string) =>
    compare.rows(
      `${name}: what is stored`,
      (side) => databases.on(side, "catalog"),
      `SELECT jsonb_set(to_jsonb(row) - 'position', '{payload,quote,fingerprint}', '"its own"')::text AS row
         FROM ${history} row ORDER BY position`,
    );
  /** Pays for a quote. Scrydex is asked so many times, for the same on both sides, and both tell and store the same. */
  const pay = async (name: string, of: Quotes, times: number, more: Row = {}, status = 200) => {
    for (const side of sides) scrydex.asked(side);
    const sent = { periodReserve: await reserve(), ...more };
    const { native } = await compare.same(name, status, paying(of, sent), { told: it.toldOfQuote });
    const [one, other] = [paidFor("typescript"), paidFor("native")];
    compare.note(
      name,
      one.length === times && other.length === times ? null : `asked ${one.length} and ${other.length}`,
    );
    const [left, right] = [one, other].map((asked) => JSON.stringify(asked));
    compare.note(name, left === right ? null : `asked ${left} and ${right}`);
    await kept(name);
    return native.status === 200 ? native.json<Row>() : null;
  };
  const is = (name: string, answer: Row | null, state: string) =>
    compare.note(name, answer?.state === state ? null : `is ${String(answer?.state)}`);
  /** As if nobody had quoted or paid for anything. */
  const afresh = () => it.both(`DELETE FROM ${history} WHERE event_kind <> 'usage'`);
  const host = (more: Readonly<Record<string, string>> = {}) => bench.restart({ ...staging, ...it.own, ...more });
  return { ...it, stock: own, paidFor, quoted, reserve, asking, paying, kept, pay, is, afresh, host };
};

const whole = { admission: "whole-quote" };

/** Who may pay for a quote, what has to be known before, and what is stored of it. */
export const acquiredCounts = withScrydex(async (bench, scrydex) => {
  const it = await till(bench, scrydex);
  const { both, add, read, quoted, reserve, asking, pay, is, afresh, host } = it;
  const { compare, databases, at } = bench;
  const sent = { quoteId: randomUUID(), fingerprint: "0".repeat(64) };
  await everyCaller(bench, "catalog.manage", [["POST", path, 403, { body: sent }]]);
  const away = { ...site, origin: "http://other.test" };
  await compare.same("another page", 403, at(path, admin, { method: "POST", body: sent, headers: away }));
  for (const [name, wrong] of Object.entries({
    "no object": [],
    nothing: null,
    "no id": { fingerprint: sent.fingerprint },
    "an id that is none": { ...sent, quoteId: "quote" },
    "no fingerprint": { quoteId: sent.quoteId },
    "a fingerprint in capitals": { ...sent, fingerprint: "A".repeat(64) },
    "a fingerprint that is cut": { ...sent, fingerprint: "0".repeat(63) },
    "another admission": { ...sent, admission: "ordinary" },
    "no admission": { ...sent, admission: null },
    "more than is asked for": { ...sent, cap: 1 },
  }))
    await compare.same(name, 400, asking(wrong));
  await compare.alone("no JSON", "typescript", asking("{"), "front", 500);
  await compare.alone("no JSON", "native", asking("{"), "front", 400);

  // Without room in the period that is known, nothing is asked.
  let made = await quoted("a period");
  await compare.same("without a reserve", 409, it.paying(made, {}));
  for (const [name, of] of [
    ["a reserve of nothing", null],
    ["a reserve that is empty", {}],
    ["a reserve of no run", await reserve({ runId: "" })],
    ["a run too long", await reserve({ runId: "r".repeat(201) })],
    ["a reserve with more", await reserve({ more: 1 })],
    ["less than nothing", await reserve({ credits: -1 })],
    ["credits that nobody knows", await reserve({ credits: null })],
    ["a reserve of another period", await reserve({ startsAt: "2020-01-02T00:00:00.000Z" })],
    ["a reserve of an hour ago", await reserve({ observedAt: new Date(Date.now() - 3_600_000).toISOString() })],
    ["a reserve of tomorrow", await reserve({ observedAt: new Date(Date.now() + 86_400_000).toISOString() })],
    ["a period that is full", await reserve({ credits: 50_000 })],
    ["one credit too many", await reserve({ credits: 49_901 - made.native.cap })],
  ] as const) {
    await pay(name, made, 0, { periodReserve: of }, 409);
    await pay(`${name}, for all of it`, made, 0, { periodReserve: of, ...whole }, 409);
  }
  is(
    "the last credit",
    await pay("the last credit", made, 2, { periodReserve: await reserve({ credits: 49_900 - made.native.cap }) }),
    "complete",
  );
  await read("the last credit", made);
  is("paid for again", await pay("paid for again", made, 0), "complete");
  await pay("all of what was paid for", made, 0, whole, 409);
  await afresh();

  made = await quoted("all of it");
  is("all of it", await pay("all of it", made, 2, whole), "complete");
  await read("all of it", made);
  await pay("all of it again", made, 0, whole, 409);
  await pay("the rest of it", made, 0);
  await afresh();

  made = await quoted("a cap of one", { cap: 1 });
  await pay("all of it with a cap of one", made, 0, whole, 409);
  is("a cap of one", await pay("a cap of one", made, 1), "failed");
  await read("a cap of one", made);
  await afresh();
  made = await quoted("a cap of nothing", { cap: 0 });
  is("a cap of nothing", await pay("a cap of nothing", made, 0), "failed");
  await afresh();

  // A quote is paid for as it was made, and by whom it was made for.
  made = await quoted("a quote");
  await pay("another fingerprint", made, 0, { fingerprint: "0".repeat(64) }, 409);
  await pay("another quote", made, 0, { quoteId: randomUUID() }, 409);
  const change = async (name: string, by: (payload: { quote: Row; owner: string }) => unknown) => {
    for (const side of sides) {
      const db = databases.on(side, "catalog");
      const where = `WHERE event_kind = 'quoted' AND quote_id = '${made[side].quoteId}'`;
      const { rows } = await db.query<{ payload: { quote: Row; owner: string } }>(
        `SELECT payload FROM ${history} ${where}`,
      );
      await db.query(`UPDATE ${history} SET payload = $1 ${where}`, [JSON.stringify(by(rows[0]!.payload))]);
    }
    await pay(name, made, 0, {}, 409);
    await pay(`${name}, all of it`, made, 0, whole, 409);
    await afresh();
    made = await quoted(name);
  };
  await change("somebody else's", (payload) => ({ ...payload, owner: "somebody else" }));
  await change("one that was changed", ({ quote, owner }) => ({ owner, quote: { ...quote, cap: 9 } }));
  const expired = new Date(Date.now() - 1_000).toISOString();
  for (const side of sides) {
    const db = databases.on(side, "catalog");
    const { rows } = await db.query<{ quote: Row }>(
      `SELECT payload->'quote' AS quote FROM ${history} WHERE event_kind = 'quoted'`,
    );
    const { fingerprint: _, ...value }: Row = { ...rows[0]!.quote, expiresAt: expired };
    const sealed = { ...value, fingerprint: fingerprint(value) };
    await db.query(`UPDATE ${history} SET payload = jsonb_set(payload, '{quote}', $1) WHERE event_kind = 'quoted'`, [
      JSON.stringify(sealed),
    ]);
    made = { ...made, [side]: { ...made[side], fingerprint: sealed.fingerprint } };
  }
  await pay("one whose time is over", made, 0, {}, 409);
  await pay("all of one whose time is over", made, 0, whole, 409);
  await afresh();

  // What it was made of has changed since.
  made = await quoted("a set less");
  await both(`DELETE FROM ${mapped} WHERE scope_record_id = '${id("paid")}' AND unit_key LIKE '%:sealed-product:%'`);
  await pay("a set less", made, 0, {}, 409);
  await pay("all of a set less", made, 0, whole, 409);
  await both(`DELETE FROM ${mapped} WHERE scope_record_id = '${id("paid")}'`);
  await add(mapped, it.paid(it.stock));
  await pay("one that was put back", made, 2);
  await afresh();
  made = await quoted("credits that nobody knows any more");
  const hide = async (to: string) => {
    await both(`UPDATE ${authority} SET account_slot = ${to}`);
    await both(`UPDATE ${history} SET account_slot = ${to} WHERE event_kind = 'usage'`);
  };
  await hide("'-' || account_slot");
  await pay("credits that nobody knows any more", made, 0, {}, 409);
  await pay("all of it, with credits that nobody knows", made, 0, whole, 409);
  await hide("substr(account_slot, 2)");

  // Somebody else counted it meanwhile.
  const { count } = await counts(bench, it, it.stock);
  await count(300);
  is("counted meanwhile", await pay("counted meanwhile", made, 0), "complete");
  await afresh();
  made = await quoted("asked for meanwhile");
  await count(null);
  is("asked for meanwhile", await pay("asked for meanwhile", made, 0), "failed");
  await pay("all of what was asked for meanwhile", made, 0, whole, 409);
  await afresh();

  // What was stopped after the quote is told by the TypeScript API, and nothing is stored or asked for.
  made = await quoted("a unit that is stopped");
  await host({ CATALOG_INTEGRATION_IMPORTS_DISABLED: "scrydex" });
  for (const [name, more] of [
    ["a unit that is stopped", {}],
    ["all of a unit that is stopped", whole],
  ] as const) {
    for (const side of sides) scrydex.asked(side);
    const stopped = it.paying(made, { periodReserve: await reserve(), ...more });
    await compare.same(name, 500, stopped, { relayed: true });
    for (const side of sides) {
      const times = it.paidFor(side).length;
      compare.note(name, times === 0 ? null : `${side} asked ${times} times`);
    }
    await it.kept(name);
  }
  await host();
  is("a unit that is open again", await pay("a unit that is open again", made, 2), "complete");
  await afresh();

  await host({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  made = await quoted("with one connection");
  is("with one connection", await pay("with one connection", made, 2), "complete");
  await bench.restart(it.own);
  await compare.same("without a key", 400, asking({}), { relayed: true });
  await both(`DELETE FROM ${history} WHERE event_kind <> 'usage'`);
});

/** What Scrydex answers, and what a request costs of which nobody knows what became. */
export const answeredCounts = withScrydex(async (bench, scrydex) => {
  const it = await till(bench, scrydex);
  const { read, quoted, reserve, paying, paidFor, pay, is, afresh, host } = it;
  const { compare, databases } = bench;
  const cut = (more: Row) => page(250, 3, more);
  for (const [name, reply, state] of [
    ["no credits", { status: 402, text: "{}" }, "failed"],
    ["too many at once", { status: 429, headers: { "retry-after": "1" }, text: "{}" }, "failed"],
    ["a fault", { status: 503, text: "credit" }, "failed"],
    [
      "another address",
      { status: 302, headers: { location: "https://api.scrydex.com/account/v1/usage" }, text: "" },
      "failed",
    ],
    ["no answer", { text: "" }, "uncertain"],
    ["no JSON", { status: 200, text: "<html>" }, "failed"],
    ["nothing", { status: 200, text: "" }, "failed"],
    ["no page", { status: 200, text: "[]" }, "failed"],
    ["another page", cut({ page: 2 }), "failed"],
    ["fewer than it says", cut({ total_count: 4 }), "failed"],
    ["another count", cut({ count: 2 }), "failed"],
    ["two totals", cut({ totalCount: 4 }), "failed"],
    ["a total as a text", cut({ total_count: "3" }), "failed"],
    ["pages of nothing", cut({ page_size: 0 }), "failed"],
  ] as const satisfies readonly (readonly [string, Reply, string])[])
    for (const [how, more] of [
      [name, {}],
      [`${name}, all of it`, whole],
    ] as const) {
      scrydex.answer(told());
      const made = await quoted(how);
      scrydex.answer(told(reply));
      is(how, await pay(how, made, 1, more), state);
      await read(how, made);
      // What was asked for is not asked for again for a while, whatever came of it.
      scrydex.answer(told());
      const again = await quoted(`${how}, again`);
      is(`${how}, again`, await pay(`${how}, again`, again, 0), "failed");
      await afresh();
    }
  for (const [name, text] of [
    ["numbers as fractions", '{"data":[{},{}],"page":1.0,"page_size":2e2,"total_count":2.0,"count":2}'],
    ["other names", '{"data":[],"page":1,"pageSize":100,"totalCount":0}'],
    ["a mark of the encoding", '\u{feff}{"data":[{}],"page":1,"page_size":1,"total_count":9}'],
  ] as const) {
    scrydex.answer(told());
    const made = await quoted(name);
    scrydex.answer(told({ status: 200, text }));
    is(name, await pay(name, made, 2), "complete");
    await read(name, made);
    await afresh();
  }

  // Two who pay at once ask for each set once.
  scrydex.answer(told());
  for (const [name, more] of [
    ["two at once", {}],
    ["two at once for all of it", whole],
  ] as const) {
    const made = await quoted(name);
    for (const side of sides) scrydex.asked(side);
    const ask = paying(made, { periodReserve: await reserve(), ...more });
    await Promise.all([compare.ask(ask), compare.ask(ask)]);
    for (const side of sides) {
      const asked = paidFor(side).map((one) => one.path);
      compare.note(name, asked.length === 2 && new Set(asked).size === 2 ? null : `${side} asked ${asked.join()}`);
    }
    await afresh();
  }

  // A host that dies while Scrydex is asked leaves a request that nobody makes again.
  const made = await quoted("a host that dies");
  scrydex.answer(told({ status: 200, text: "{}", after: 5_000 }));
  scrydex.asked("native");
  const sent = { periodReserve: await reserve() };
  const left = compare.alone("a host that dies", "native", paying(made, sent)("native")).catch(() => null);
  const deadline = Date.now() + 20_000;
  while (!paidFor("native").length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  await bench.native().stop("SIGKILL");
  compare.note("a host that dies", (await left) === null ? null : "has answered");
  const { rows } = await databases
    .on("native", "catalog")
    .query<{ kind: string }>(`SELECT event_kind AS kind FROM ${history} WHERE event_kind <> 'usage' ORDER BY position`);
  const kinds = rows.map(({ kind }) => kind).join();
  compare.note("a host that dies", kinds === "quoted,approved,debit" ? null : `has stored ${kinds}`);
  await host();
  scrydex.answer(told());
  const after = await compare.alone("paid for after it died", "native", paying(made, sent)("native"), "front", 200);
  is("paid for after it died", after.json<Row>(), "failed");
  const asked = paidFor("native").length;
  compare.note("paid for after it died", asked === 0 ? null : `asked ${asked} times`);
  await afresh();
});
