import { sameKept } from "./agent-call-logs";
import { call, expected, same } from "./agent-calls";
import {
  agentWith,
  content,
  internal,
  is,
  misfitting,
  nobody,
  said,
  statusOf,
  underSettings,
  without,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";

export { logs } from "./agent-reads";

const getEarnings = "channels.get-sale-earnings";
const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const noPeriod = "days must be one of 7, 30, 90, and offset a whole number from 0.";
const its = { accountId: owner };

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    // No agent among them was granted all that it takes.
    const status = statusOf(bench, name, "payouts.view", "every scope it takes");
    for (const accountId of [owner, stranger]) {
      const title = `the earnings of ${accountId} for ${name}`;
      const answers = await same(compare, title, status, call(getEarnings, { accountId }, headers));
      if (may === null) expected(bench, title, answers, nobody);
      else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : another);
    }
  }
  const whole = await agentWith(bench, "dev.ucp.shopping.order:read", "inventory:read", "payouts:read");
  await said(bench, "the earnings for an agent of all of it", call(getEarnings, its, whole), null);
  const part = await agentWith(bench, "dev.ucp.shopping.order:read", "payouts:read");
  await same(compare, "the earnings for an agent of a part of it", 401, call(getEarnings, its, part));
  await sameKept(bench, "what was kept of every caller", 40);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await misfitting(bench, { [getEarnings]: its }, headers);
  for (const given of [{ days: "30" }, { days: null }, { days: 7.5 }, { offset: 0.5 }, { offset: null }]) {
    const what = `the earnings given ${JSON.stringify(given)}`;
    await same(bench.compare, what, 200, call(getEarnings, { ...its, ...given }, headers));
  }
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"]) {
    const what = `the earnings of ${JSON.stringify(accountId)}`;
    await said(bench, what, call(getEarnings, { accountId }, headers), another);
  }
  await sameKept(bench, "what was kept of what does not fit", 11);
}

export async function periods(bench: Bench) {
  const { fixture } = bench;
  for (const [given, right] of [
    [{}, 46],
    [{ days: 7 }, 21],
    [{ days: 30, offset: 0 }, 46],
    [{ days: 90 }, 48],
    [{ days: 90, offset: 40 }, 48],
    [{ offset: 46 }, 46],
    [{ offset: 10_000 }, 46],
    [{ offset: 10_001 }, noPeriod],
    [{ offset: -1 }, noPeriod],
    [{ offset: 1e300 }, noPeriod],
    [{ days: 0 }, noPeriod],
    [{ days: 8 }, noPeriod],
    [{ days: -7 }, noPeriod],
    [{ days: 8, offset: -1 }, noPeriod],
  ] as readonly (readonly [Row, number | string])[]) {
    const what = `the earnings given ${JSON.stringify(given)}`;
    const ask = call(getEarnings, { ...its, ...given }, fixture.callers.owner.headers);
    const page = content(await said(bench, what, ask, typeof right === "string" ? right : null));
    if (typeof right === "number") is(bench, what, [page?.accountId, page?.orderCount], [owner, right]);
  }
  for (const caller of ["stranger", "recovery"] as const) {
    const { headers } = fixture.callers[caller];
    const ask = call(getEarnings, { accountId: accounts[caller], days: 90 }, headers);
    const page = content(await said(bench, `the earnings of ${caller}`, ask, null));
    is(bench, `the earnings of ${caller}`, page?.accountId, accounts[caller]);
  }
  await sameKept(bench, "what was kept of periods", 16);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const asks = { earnings: call(getEarnings, its, bench.fixture.callers.owner.headers) };
  await underSettings(bench, asks, [
    ["without Channels", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, ["earnings"]],
    ["with their route left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/channels/sale-earnings" }, ["earnings"]],
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "channels:writes" }, []],
  ]);
  await sameKept(bench, "what was kept under every setting", 3);
}

/** Where a part of them cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const ask = call(getEarnings, its, bench.fixture.callers.owner.headers);
  for (const [context, table] of [
    ["channels", "channel_order_lines"],
    ["fulfillment", "fulfillment_postage_label_operations"],
    ["inventory", "event_store_events"],
    ["ordering", "ordering_order_line_pages"],
    ["settlement", "settlement_ledger_entry_pages"],
  ] as const)
    await without(bench, context, table, () => said(bench, `the earnings without ${table}`, ask, internal));
  await sameKept(bench, "what was kept of failures", 5);
}
