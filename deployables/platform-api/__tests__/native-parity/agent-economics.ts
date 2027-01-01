import { sameKept } from "./agent-call-logs";
import { call, expected, read, same } from "./agent-calls";
import { during, throughMemberships } from "./agent-operators";
import { content, internal, is, nobody, said, unavailable, underSettings, without, type Row } from "./agent-reads";
import type { Bench } from "./bench";
import { insert } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { schedule } from "./platform-reads-fixtures";

export { logs } from "./agent-reads";

const getEconomics = "platform-operations.get-offer-economics-summary";
const economics = "chase-sets://platform-operations/offer-economics/summary";
const november = { from: "2025-11-01", to: "2025-11-30" };
const noDay = (name: string) => `${name} must be a real date written as YYYY-MM-DD, for example 2026-12-28.`;

/** It is the operators' alone. */
export async function everybody(bench: Bench) {
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const [what, ask] of [
      ["what offers bring", call(getEconomics, november, headers)],
      ["the address of it", read(economics, headers)],
    ] as const) {
      const title = `${what} for ${name}`;
      const answers = await same(bench.compare, title, may === null ? 401 : 200, ask);
      expected(bench, title, answers, may === null ? nobody : unavailable);
    }
  await sameKept(bench, "what was kept of every caller", 40);
}

export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const [what, ask] of [
        ["what offers bring", call(getEconomics, november, headers)],
        ["the address of it", read(economics, headers)],
      ] as const) {
        const words = operates && name !== "agent without operations" ? null : unavailable;
        await said(bench, `${what} for the ${name} ${when}`, ask, words);
      }
    if (when === during) {
      await days(bench, callers["platform admin"]!);
      await fees(bench, callers["platform admin"]!);
      await settings(bench, callers["platform admin"]!);
    }
    await sameKept(bench, `what was kept of operators ${when}`);
  });
}

async function days(bench: Bench, headers: Ask["headers"]) {
  const what = "what offers brought in November";
  const told = content(await said(bench, what, call(getEconomics, november, headers), null));
  const snapshot = (told?.snapshot ?? {}) as Row;
  const known = ["from", "to", "listingsCreatedCount", "lockedSellerAccountCount", "standardFeePercentageBps"];
  const right = [november.from, november.to, 10, 2, 650];
  is(
    bench,
    what,
    known.map((name) => snapshot[name]),
    right,
  );
  for (const [given, words] of [
    [{}, null],
    [{ to: november.to }, null],
    [{ from: "2025-11-20" }, null],
    [{ from: "2025-12-01", to: "2025-11-01" }, null],
    [{ from: "", to: "" }, null],
    [{ ...november, accountType: "business" }, null],
    [{ to: "1000-01-01" }, null],
    [{ to: "2025-02-29" }, noDay("to")],
    [{ from: "2025-11-31" }, noDay("from")],
    [{ from: "yesterday", to: "2025-1-01" }, noDay("to")],
    [{ from: " ", to: november.to }, noDay("from")],
    [{ to: "2025-11-01T00:00:00Z" }, noDay("to")],
    [{ to: "0999-12-31" }, noDay("to")],
    [{ to: " 2025-11-01" }, noDay("to")],
  ] as readonly (readonly [Row, string | null])[])
    await said(bench, `what offers bring given ${JSON.stringify(given)}`, call(getEconomics, given, headers), words);
  for (const given of [undefined, null, [], { more: 1 }, { from: 5 }, { to: null }, { accountType: "none" }]) {
    const ask = call(getEconomics, given, headers);
    await same(bench.compare, `what offers bring by ${JSON.stringify(given)}`, 200, ask);
  }
}

/** Two fees at once, and tables nobody finds. */
async function fees(bench: Bench, headers: Ask["headers"]) {
  const { databases, compare } = bench;
  const asks = { "what offers bring": call(getEconomics, november, headers), "its address": read(economics, headers) };
  for (const side of sides)
    await insert(databases.on(side, "commercial-terms"), "platform_policy_documents", schedule("cts_second"));
  for (const [what, ask] of Object.entries(asks)) await same(compare, `${what} with two fees at once`, 200, ask);
  for (const side of sides)
    await databases
      .on(side, "commercial-terms")
      .query("DELETE FROM platform_policy_documents WHERE document_id = 'cts_second'");
  for (const [context, table] of [
    ["pricing", "pricing_market_trades"],
    ["marketplace", "marketplace_listing_pages"],
    ["commercial-terms", "platform_policy_documents"],
    ["settlement", "settlement_protection_reserve_facts"],
  ] as const)
    await without(bench, context, table, async () => {
      for (const [what, ask] of Object.entries(asks)) await said(bench, `${what} without ${table}`, ask, internal);
    });
}

/** What the host needs, and what is left to the TypeScript API. */
async function settings(bench: Bench, headers: Ask["headers"]) {
  const asks = { economics: call(getEconomics, november, headers), address: read(economics, headers) };
  const route = "GET /api/platform/insights/offer-economics/summary";
  await underSettings(bench, asks, [
    ["without the platform's own reads", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    ["with their route left", { PLATFORM_API_NATIVE_EXCEPT: route }, Object.keys(asks)],
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "platform-control:writes" }, []],
  ]);
}
