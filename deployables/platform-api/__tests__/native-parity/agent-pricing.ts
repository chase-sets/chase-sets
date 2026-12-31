import { sameKept, throwAway } from "./agent-call-logs";
import { call, expected, read, same } from "./agent-calls";
import { content, counts, internal, is, misfitting, nobody, pagesOf, said, statusOf, type Row } from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { sides } from "./databases";
import { ownWords } from "./pricing-words";

const recommend = "pricing.recommend-price";
const address = (cardId: string) => `chase-sets://pricing/catalog-items/${cardId}/recommendations`;
const { owner, stranger } = accounts;
/** The card that nearly all recommendations are for, and how many the owner has of it that can still be made. */
const [card, all] = [id("cat", 50), 57];
const its = { accountId: owner, catalogItemId: card };

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = statusOf(bench, name, "pricing.view", null);
    for (const accountId of [owner, stranger]) {
      const what = `what to ask for a card of ${accountId} for ${name}`;
      const answers = await same(compare, what, status, call(recommend, { ...its, accountId }, headers));
      if (may === null) expected(bench, what, answers, nobody);
      if (name === "owner" && accountId === owner) expected(bench, what, answers, null);
    }
    const what = `the recommendations of a card for ${name}`;
    const answers = await same(compare, what, status, read(address(card), headers));
    if (name === "owner") expected(bench, what, answers, null);
  }
  await sameKept(bench, "what was kept of every caller", 60);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await misfitting(bench, { [recommend]: its }, headers);
  for (const [given, words] of [
    [{ accountId: "" }, "MCP tool accountId must match the authenticated actor account."],
    [{ catalogItemId: "" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "nothing" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: card.toUpperCase(), limit: 0 }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "cat_a\u0000b" }, internal],
  ] as const)
    await said(bench, `a card given ${JSON.stringify(given)}`, call(recommend, { ...its, ...given }, headers), words);
  await sameKept(bench, "what was kept of cards that do not fit", 5);
}

export async function recommended(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const page = async (given: Row, right: string | readonly (number | undefined)[]) => {
    const what = `what to ask for given ${JSON.stringify(given)}`;
    const words = typeof right === "string" ? right : null;
    const told = content(await said(bench, what, call(recommend, { ...its, ...given }, headers), words));
    if (words === null) is(bench, what, counts(told), right);
    return told;
  };
  const first = await page({}, [10, all, 10]);
  const one = (first?.items as readonly Row[] | undefined)?.[0];
  is(
    bench,
    "the first of them",
    [first?.recommendationId, first?.recommendedPriceAmount],
    [one?.recommendation_id, one?.recommended_list_amount],
  );
  is(bench, "where they are", first?.resourceUri, address(card));
  // One that goes past the last of them does not say how many there are.
  for (const [given, right] of pagesOf(all, 50))
    await page(given, typeof right === "string" || right[0] !== 0 ? right : [0, 0, 0]);
  await page({ limit: 50 }, [50, all, 50]);
  await page({ catalogItemId: ` ${id("cat", 999)} ` }, [1, 1, 1]);
  await page({ catalogItemId: "cat_a b/c" }, [0, 0, 0]);
  await page({ catalogItemId: "cat_" }, [0, 0, 0]);
  for (const [cardId, words] of [
    [card, null],
    [id("cat", 999), null],
    ["nothing", null],
    [`%20${card}`, null],
    ["%F0%9F%90%89", null],
    ["%00", internal],
  ] as const) {
    const what = `the recommendations of ${cardId}`;
    const told = content(await said(bench, what, read(address(cardId), headers), words));
    if (cardId === card) is(bench, what, [counts(told)[0], told?.total], [10, all]);
  }
  await same(bench.compare, "the recommendations of no name", 200, read(address(""), headers));
  const theirs = call(recommend, { ...its, accountId: stranger }, bench.fixture.callers.stranger.headers);
  await said(bench, "what to ask for a stranger's", theirs, null);
  await sameKept(bench, "what was kept of recommendations", 20);
  // Past the last row a table could have, the TypeScript API asks for what the database refuses.
  const far = "what to ask for far past the end";
  const ask = call(recommend, { ...its, offset: 1e300 }, headers);
  for (const [side, words] of [
    ["typescript", internal],
    ["native", null],
  ] as const) {
    const answer = await bench.compare.alone(far, side, ask, "front", 200);
    expected(bench, `${far}, by ${side}`, { native: answer, typescript: answer }, words);
  }
  await throwAway(bench);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  await same(compare, "the signals behind a price", 200, call("pricing.explain-signals", its, headers), relay);
  for (const [name, setting] of [
    ["without Pricing", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }],
    ["with recommendations left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/recommendations" }],
  ] as const) {
    await restart(setting);
    await same(compare, `what to ask for ${name}`, 200, call(recommend, its, headers), relay);
    await same(compare, `a card's address ${name}`, 200, read(address(card), headers), relay);
  }
  await restart();
  await said(bench, "what to ask for again", call(recommend, its, headers), null);
  await sameKept(bench, "what was kept under every setting", 6);
}

/** Where they cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { databases, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const view = "pricing_recommendation_feed";
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "pricing").query(`ALTER VIEW ${from} RENAME TO ${to}`);
  };
  await move(view, `${view}_away`);
  await said(bench, "what to ask for without a feed", call(recommend, its, headers), internal);
  await said(bench, "a card's address without a feed", read(address(card), headers), internal);
  await move(`${view}_away`, view);
  await sameKept(bench, "what was kept of failures", 2);
}

/** No log says who somebody is, how they are reached or what only a seller may see. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ownWords])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
