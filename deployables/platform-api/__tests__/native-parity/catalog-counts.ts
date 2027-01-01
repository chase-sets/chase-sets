import { randomUUID } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { confirms, counts, fingerprint, prepare } from "./catalog-batch-confirms";
import { chosen, id, mapped, mapping, records, versions } from "./catalog-batch-previews";
import type { Row } from "./catalog-overview";
import { staging, well, withScrydex } from "./catalog-readiness";
import { readable, type Answer } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { turnedAway } from "./operator-session";
import type { Scrydex } from "./scrydex";

const path = "/scope-sync-batches/counts/quote";
export const admin = "platform admin";
export const history = "catalog_scope_sync_count_history";
export const authority = "catalog_scope_sync_count_usage_authority";
const cards = "scrydex:one-piece:single-card:source-observation-import";
/** What a browser sends from our own page. */
export const site = { origin: `http://${publicHost}`, "sec-fetch-site": "same-origin" };

type Quote = Readonly<{
  quoteId: string;
  fingerprint: string;
  plannedCredits: number;
  cap: number;
  targets: readonly Readonly<{ source: unknown; blocked: boolean }>[];
}>;
export type Quotes = Readonly<Record<Side, Quote>>;

export const desk = (bench: Bench, scrydex: Scrydex) => {
  const it = confirms(bench, scrydex);
  const { compare, databases, at } = bench;
  const made = new Set<string>();
  /**
   * What is told, and whether the quote in it has the fingerprint of itself or of one that was made before. Each
   * request that was made for it names the one that the quote was made with. The requests have one of their own.
   */
  const told = ({ status, text }: Answer) => {
    if (status !== 200) return readable(text);
    const body = JSON.parse(text) as
      | Quote
      | Readonly<{ quote: Quote; debits?: Readonly<{ fingerprint: string; rows: unknown }> }>;
    const { fingerprint: own, ...value } = "quote" in body ? body.quote : body;
    if (fingerprint(value) === own) made.add(own);
    const requests = "quote" in body ? body.debits : undefined;
    if (requests && fingerprint(requests.rows) === requests.fingerprint) made.add(requests.fingerprint);
    return readable([...made].reduce((left, one) => left.replaceAll(one, "its own"), text));
  };
  const asking = (body: unknown, headers: Readonly<Record<string, string>> = site) =>
    at(path, admin, { method: "POST", body, headers });
  const stored = async (name: string) =>
    compare.rows(
      `${name}: what is stored`,
      (side) => databases.on(side, "catalog"),
      `SELECT jsonb_set(to_jsonb(row) - 'position', '{payload,quote,fingerprint}', '"its own"')::text AS row
         FROM ${history} row WHERE event_kind = 'quoted' ORDER BY position`,
    );
  /** Asks both for a quote, and says whether that stored one. */
  const quote = async (name: string, body: unknown, status = 200, relayed = false): Promise<Quotes | null> => {
    const before = await stored(name);
    const { typescript, native } = await compare.same(name, status, asking(body), { relayed, told });
    const added = (await stored(name)) - before;
    compare.note(name, added === Number(status === 200) ? null : `stored ${added} quotes`);
    if (typescript.status !== 200 || native.status !== 200) return null;
    return { typescript: typescript.json<Quote>(), native: native.json<Quote>() };
  };
  /** Both ways to read a quote. */
  const read = async (name: string, of: Quotes, status = 200) => {
    for (const view of ["", "?view=preparation"])
      await compare.same(`${name}${view}`, status, (side) => at(`${path}/${of[side].quoteId}${view}`, admin), { told });
  };
  /** Rows that somebody stored for a quote since. */
  const give = async (of: Quotes, ...rows: readonly Row[]) => {
    for (const side of sides)
      for (const row of rows)
        await insert(databases.on(side, "catalog"), history, { quote_id: of[side].quoteId, ...row });
  };
  const only = async (sql: (side: Side) => string) => {
    for (const side of sides) await databases.on(side, "catalog").query(sql(side));
  };
  /** One check of the account, the same on both sides: each makes its own, at a time of its own. */
  const checked = async () => {
    await it.both(`DELETE FROM ${history}`);
    await it.both(`DELETE FROM ${authority}`);
    await compare.ask(at("/source-observations/integration-control-plane/readiness", admin));
    const db = databases.on("typescript", "catalog");
    const own = async (table: string) => {
      const { rows } = await db.query<{ row: Row }>(`SELECT to_jsonb(one) - 'position' AS row FROM ${table} one`);
      await it.both(`DELETE FROM ${table}`);
      await it.add(
        table,
        rows.map(({ row }) => row),
      );
      return rows.length;
    };
    const kept = [await own(history), await own(authority)];
    await it.both(`UPDATE ${authority} SET folded_through = (SELECT max(position) FROM ${history})`);
    compare.note("one check", kept.join() === "1,1" ? null : `is kept as ${kept.join()}`);
  };
  const paid = (own: Awaited<ReturnType<typeof prepare>>, more: Row = {}) =>
    own.flatMap((one, n) =>
      one.provider_key === "scrydex" && one.unit.startsWith("scrydex:one-piece:")
        ? [mapping(one, "paid", n, more)]
        : [],
    );
  return { ...it, asking, quote, read, give, only, checked, paid, toldOfQuote: told };
};

/** Who may ask for a quote, what of, and what is stored of it. */
export const quotedCounts = withScrydex(async (bench, scrydex) => {
  const it = desk(bench, scrydex);
  const { add, both, quote, asking, checked, start } = it;
  const { compare, at } = bench;
  scrydex.answer(well);
  const own = await prepare(it);
  await checked();
  for (const side of sides) scrydex.asked(side);
  const body = chosen("paid");

  // Whoever has the right is still refused without the page that asks.
  await everyCaller(bench, "catalog.manage", [["POST", path, 403, { body }]]);
  for (const [name, headers, status] of [
    ["another page", { ...site, origin: "http://other.test" }, 403],
    ["a page that hides", { ...site, origin: "null" }, 403],
    ["our page over TLS", { ...site, origin: `https://${publicHost}` }, 403],
  ] as const)
    await compare.same(name, status, asking(body, headers), { told: it.toldOfQuote });
  // The native host itself refuses what a browser says is from elsewhere.
  for (const from of ["cross-site", "same-site"])
    await turnedAway(bench, `our page, by ${from}`, asking(body, { ...site, "sec-fetch-site": from }));
  const other = asking(body, { ...site, "sec-fetch-site": "cross-site" });
  await compare.alone("our page, by another site", "typescript", other, "front", 403);

  const first = await quote("a set that nobody counted", body);
  const two = first?.native.plannedCredits === 2 && first.native.targets.every(({ source }) => source === null);
  compare.note("a set that nobody counted", two ? null : `is quoted as ${JSON.stringify(first?.native)}`);
  await quote("with a cap of nothing", { ...body, cap: 0 });
  await quote("with a cap below it", { ...body, cap: 1 });
  await quote("with a cap above it", { ...body, cap: 10_000 });
  await quote("nothing chosen", chosen());
  await quote("sets that are not counted", chosen("magic_set", "Upper", "alone"));
  await quote("a set twice, and others", chosen("paid", "one-piece_set", "paid", "Upper"));
  for (const query of [
    { productDomain: "one-piece", scopeKind: "set", languageCode: "en" },
    { productDomain: " Magic ", scopeKind: null, more: 1 },
    { scopeKind: "product-line", languageCode: "ja" },
  ])
    await quote(`what matches ${JSON.stringify(query)}`, { selection: { mode: "matching-scope", query } });
  const limited = { CATALOG_INTEGRATION_IMPORTS_DISABLED: "scrydex" };

  // What a set cannot be quoted for.
  const again = async (more: Row, scope: Row = {}) => {
    await both(`DELETE FROM ${mapped} WHERE scope_record_id = '${id("paid")}'`);
    await both(`DELETE FROM catalog_scope_records WHERE scope_record_id = '${id("paid")}'`);
    const record = records.find(({ scope_record_id }) => scope_record_id === id("paid"));
    await add("catalog_scope_records", [{ ...record, ...scope }]);
    await add(mapped, it.paid(own, more));
  };
  for (const [name, more, scope, status] of [
    ["no set of theirs", { set_id: " ", set_name: 'a "b"' }, {}, 409],
    ["a set that is no name", { set_id: ".." }, {}, 409],
    ["a name for a set", { set_id: null }, {}, null],
    ["a scope that is no set", {}, { scope_kind: "series" }, 409],
    ["a set of another game", {}, { product_domain: "pokemon" }, 409],
    ["a unit of another game", {}, { product_domain: "lorcana" }, 409],
    ["a set they have nothing like", { disposition: "no-equivalent", disposition_reason: "Not there." }, {}, 200],
  ] as const) {
    await again(more, scope);
    if (status !== null) await quote(name, body, status);
    else {
      const { typescript } = await compare.same(name, 200, asking(body), { told: it.toldOfQuote });
      compare.note(name, typescript.status === 200 ? null : typescript.text);
    }
  }
  await again({});
  for (const one of ["pokemon_set", "lorcana_set"]) {
    const { typescript, native } = await compare.ask(asking(chosen(one)));
    const isSame = typescript.status === native.status && it.toldOfQuote(typescript).length > 0;
    compare.note(one, isSame ? null : `is told ${typescript.text} and ${native.text}`);
  }
  const off = `provider_key = 'scrydex' AND ingestion_unit_key = '${cards}' AND lifecycle = 'active'`;
  await both(`UPDATE ${versions} SET active = false WHERE ${off}`);
  await quote("no version in force", body, 409);
  await both(`UPDATE ${versions} SET active = true WHERE ${off}`);
  await quote("the version in force again", body);

  // What a request may not be.
  for (const [name, sent] of Object.entries({
    "no object": [],
    nothing: null,
    "more than is asked for": { ...body, more: 1 },
    "a cap as a text": { ...body, cap: "5" },
    "a cap that is null": { ...body, cap: null },
    "half a credit": { ...body, cap: 1.5 },
    "a cap below nothing": { ...body, cap: -1 },
    "a cap above all": { ...body, cap: 10_001 },
  }))
    await quote(name, sent, 400);
  for (const [name, sent, is, status = 500] of [
    ["no selection", {}, "selection is required.", 400],
    ["another mode", { selection: { mode: "all" } }, "validation_failed"],
    ["a blank id", { selection: { mode: "ids", scopeRecordIds: [" "] } }, "scopeRecordId is required."],
    ["a scope that is not there", chosen("paid", "nothing"), "complete active selection"],
    ["a scope that is no longer active", chosen("paid", "draft"), "complete active selection"],
    ["no JSON", "{", ""],
  ] as const)
    for (const side of sides) {
      const answer = await compare.alone(name, side, asking(sent), "front", side === "native" ? 400 : status);
      if (side === "native" && !answer.text.includes(is)) compare.note(name, `is told ${answer.text}`);
    }

  // More than are quoted here.
  const many = Array.from({ length: 251 }, (_, n) => `many_${n}`);
  await add(
    "catalog_scope_records",
    many.map((name) => ({
      ...records.find(({ scope_record_id }) => scope_record_id === id("alone")),
      ...{ scope_record_id: id(name), reference_record_id: `ref_batch_${name}`, reference_record_key: name, name },
    })),
  );
  await quote("as many as are quoted here", chosen(...many.slice(1)));
  await quote("one more", chosen(...many), 200, true);
  await both("DELETE FROM catalog_scope_records WHERE scope_record_id LIKE 'csr\\_batch\\_many\\_%'");

  await it.without(history, async () => {
    await compare.same("a quote that cannot be stored", 500, asking(body));
  });
  await quote("after that", body);
  await it.without(authority, async () => {
    await compare.same("credits that cannot be read", 500, asking(body));
  });
  await both(`UPDATE ${authority} SET payload = '{}'`);
  await quote("credits that nobody knows", body);
  await both(`DELETE FROM ${authority}`);
  await quote("credits that nobody looked at", body);
  await start();
  await checked();

  await start(limited);
  await quote("while nothing is imported from them", body, 500, true);
  const small = { DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" };
  await bench.restart({ ...staging, ...it.own, ...small });
  await start();
  await bench.restart({ ...staging, ...it.own, ...small });
  const one = await quote("with one connection", body);
  if (one) await it.read("with one connection", one);
  for (const side of sides) {
    const asked = scrydex.asked(side).length;
    compare.note(`the quotes, ${side}`, asked <= 1 ? null : `asked Scrydex ${asked} times`);
  }
  await bench.restart(it.own);
  await compare.same("without a key", 200, asking(body), { relayed: true, told: it.toldOfQuote });
  await compare.same("a quote without a key", 400, at(`${path}/none`, admin), { relayed: true });
  await both(`DELETE FROM ${history} WHERE event_kind = 'quoted'`);
});

/** A quote that is read again: what was counted since, what it holds, and whose it is. */
export const retainedCounts = withScrydex(async (bench, scrydex) => {
  const it = desk(bench, scrydex);
  const { both, quote, read, give, only, checked } = it;
  const { compare, at } = bench;
  scrydex.answer(well);
  const own = await prepare(it);
  await checked();
  const { slot, when, count } = await counts(bench, it, own);
  const body = chosen("paid");
  const made = await quote("a quote", body);
  if (!made) return;
  await everyCaller(bench, "catalog.view", [["GET", `${path}/${randomUUID()}`, 409, { isGetOnly: true }]]);
  const head = at(`${path}/${randomUUID()}`, admin, { method: "HEAD" });
  await compare.alone("the head of a quote", "typescript", head, "front", 403);
  await compare.alone("the head of a quote", "native", head, "front", 409);
  await read("a quote", made);

  for (const [name, which, status] of [
    ["no id", "none", 400],
    ["an id of nothing", randomUUID(), 409],
    ["the id of all zeros", "00000000-0000-0000-0000-000000000000", 409],
    ["another view", `${randomUUID()}?view=all`, 400],
    ["a blank view", `${randomUUID()}?view=`, 400],
    ["something else", `${randomUUID()}?more=1`, 400],
    ["a view twice", `${randomUUID()}?view=preparation&view=all`, 409],
  ] as const)
    await compare.same(name, status, at(`${path}/${which}`, admin));
  await compare.same("in capitals", 409, (side) => at(`${path}/${made[side].quoteId.toUpperCase()}`, admin));

  // What it holds, and what became of its requests.
  const row = (kind: string, payload: Row, more: Row = {}): Row => ({
    ...{ account_slot: slot, event_id: randomUUID(), event_kind: kind, payload, recorded_at: when(1_000) },
    ...more,
  });
  const free = (kind: string) =>
    only(
      (side) => `DELETE FROM ${history}
      WHERE quote_id = '${made[side].quoteId}' AND event_kind IN (${kind})`,
    );
  const allocation = (expiresAt: string, more: Row = {}) =>
    row("allocated", {
      ...{ schemaVersion: "catalog-count-quote-allocation/v1", admission: "whole-quote", plannedCredits: 2 },
      ...{ quoteFingerprint: "a".repeat(64), authorityFingerprint: "f", expiresAt, ...more },
    });
  await give(made, allocation(when(-600_000)));
  await read("one that holds its credits", made);
  await give(made, row("allocation-ended", {}));
  await read("one that held them", made);
  await free("'allocated', 'allocation-ended'");
  await give(made, allocation(when(1_000)));
  await read("one whose time is over", made);
  await free("'allocated'");
  await give(made, allocation(when(-600_000), { plannedCredits: "2" }));
  await read("one whose credits cannot be read", made);
  await free("'allocated'");

  const scope = { scope_record_id: id("paid"), query_key: "b".repeat(64), count_kind: "cards" };
  const debit = row("debit", { query: null, credits: 1 }, { ...scope, event_id: randomUUID() });
  await give(made, debit);
  await read("one whose request went out", made);
  await give(made, row("result", { outcome: "uncertain", evidence: null }, { ...scope, debit_id: debit.event_id }));
  await read("one whose request is uncertain", made);
  await free("'debit', 'result'");

  await count(null);
  const held = await quote("a set whose requests are open", body);
  const isHeld = held?.native.targets.every(({ blocked }) => blocked);
  compare.note("a set whose requests are open", isHeld ? null : "is not held back");
  await read("one from before they went out", made);
  await count(300);
  const counted = await quote("a set that was counted", body);
  compare.note("a set that was counted", counted?.native.plannedCredits === 0 ? null : "is to be counted again");
  await read("one from before it was counted", made);
  await quote("a set that was counted, in another language", {
    selection: { mode: "matching-scope", query: { productDomain: "one-piece", scopeKind: "set", languageCode: "ja" } },
  });

  // Only whoever asked for it is told of it, as it was made.
  const change = (at: string, value: string) =>
    both(`UPDATE ${history} SET payload = jsonb_set(payload, '{${at}}', '${value}') WHERE event_kind = 'quoted'`);
  await change("quote,cap", "1");
  await read("one that was changed", made, 409);
  await change("quote,cap", String(made.native.cap));
  await read("one that was put right", made);
  await change("owner", '"somebody else"');
  await read("one of somebody else", made, 409);
  await both(`UPDATE ${history} SET payload = '{}' WHERE event_kind = 'quoted'`);
  await read("one that cannot be read", made, 409);
  await both(`DELETE FROM ${history}`);
  await read("one that is gone", made, 409);
});
