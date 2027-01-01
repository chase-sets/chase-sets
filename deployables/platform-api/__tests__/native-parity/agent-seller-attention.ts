import { sameKept } from "./agent-call-logs";
import { call, expected, same } from "./agent-calls";
import {
  agentOf,
  agentWith,
  content,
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
import { accounts, id, type CallerName } from "./callers";
import { sides } from "./databases";
import { everywhere } from "./fulfillment-choices";
import { recordOf } from "./fulfillment-picked";

export { logs } from "./agent-reads";

const getQueue = "marketplace.get-seller-attention-queue";
const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const its = { accountId: owner };
const scopes = ["fulfillment:read", "inventory:read", "listings:read", "offers:read", "payouts:read"];
/** Whose orders were sold on other channels. */
const picker = "recovery" satisfies CallerName;

type Source = Readonly<{ id: string; status: string; reason?: string; reasonCode?: string }>;
type Queue = Readonly<{
  rollup: Readonly<{ total: number }>;
  items: readonly Readonly<{ id: string; source: string }>[];
  sources: readonly Source[];
}>;

const told = async (bench: Bench, name: string, headers: Readonly<Record<string, string>>, accountId: string = owner) =>
  content(await said(bench, name, call(getQueue, { accountId }, headers), null)) as Queue | undefined;
/** The sources nothing is told of, with why. */
const missing = (queue: Queue | undefined) =>
  (queue?.sources ?? []).filter(({ status }) => status !== "available").map(({ id, reasonCode }) => [id, reasonCode]);

const withheld = [
  ["channel-action", "permission-required"],
  ["pricing-repricing", "permission-required"],
];

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    // No agent among them was granted all that it takes.
    const status = statusOf(bench, name, "payouts.view", "every scope it takes");
    for (const accountId of [owner, stranger]) {
      const title = `what waits for ${accountId}, for ${name}`;
      const answers = await same(compare, title, status, call(getQueue, { accountId }, headers));
      if (may === null) expected(bench, title, answers, nobody);
      else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : another);
    }
  }
  const all = await told(bench, "what waits for the owner", fixture.callers.owner.headers);
  is(bench, "what the owner is not told", missing(all), []);
  is(bench, "whether something waits for the owner", (all?.items.length ?? 0) > 0, true);
  // No scope gives an agent the permissions of the two others.
  const agent = await told(bench, "what waits for an agent of all of it", await agentWith(bench, ...scopes));
  is(bench, "what an agent is not told", missing(agent), withheld);
  for (const left of scopes) {
    const part = await agentWith(bench, ...scopes.filter((scope) => scope !== left));
    await same(compare, `what waits for an agent without ${left}`, 401, call(getQueue, its, part));
  }
  await sameKept(bench, "what was kept of every caller", 40);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await misfitting(bench, { [getQueue]: its }, headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    await said(bench, `what waits for ${JSON.stringify(accountId)}`, call(getQueue, { accountId }, headers), another);
  await sameKept(bench, "what was kept of what does not fit", 6);
}

/** One call tells the most urgent, and counts the others. */
export async function many(bench: Bench) {
  const { fixture, databases } = bench;
  const { headers } = fixture.callers.owner;
  const before = await told(bench, "what waits before there is more", headers);
  const listing = before?.items.find(({ source }) => source === "listing-action")?.id.split(":")[1];
  const copies = 120;
  for (const side of sides)
    await databases.on(side, "marketplace").query(
      `INSERT INTO marketplace_listing_pages
       SELECT (jsonb_populate_record(page, jsonb_build_object('listing_id', page.listing_id || '-' || n))).*
       FROM marketplace_listing_pages page, generate_series(1, $2::int) n WHERE page.listing_id = $1`,
      [listing, copies],
    );
  const after = await told(bench, "what waits when there is more", headers);
  is(bench, "how much one call tells", after?.items.length, 100);
  is(bench, "how much it counts", after?.rollup.total, (before?.rollup.total ?? 0) + copies);
  for (const side of sides)
    await databases
      .on(side, "marketplace")
      .query("DELETE FROM marketplace_listing_pages WHERE listing_id LIKE $1", [`${listing}-%`]);
  await told(bench, "what waits when there is no more", headers);
  await sameKept(bench, "what was kept of many", 3);
}

/** Why a source has nothing is told in fixed words, and who may not see it is told that instead. */
export async function unread(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const agent = await agentWith(bench, ...scopes);
  for (const [context, table, source] of [
    ["fulfillment", "fulfillment_shipment_pages", "fulfillment-ship-by"],
    ["channels", "channel_connection_health", "channel-action"],
    ["settlement", "settlement_payout_pages", "settlement-blocked-payout"],
    ["pricing", "pricing_repricing_listing_outcomes", "pricing-repricing"],
  ] as const)
    await without(bench, context, table, async () => {
      const name = `without ${table}`;
      is(bench, `what is missing ${name}`, missing(await told(bench, name, headers)), [[source, "read-failed"]]);
      const all = missing(await told(bench, `${name}, for an agent`, agent));
      const right = withheld.some(([id]) => id === source) ? 2 : 3;
      is(bench, `what an agent is not told ${name}`, all.length, right);
    });
  await sameKept(bench, "what was kept without a source", 8);
}

/** The TypeScript API answers these, and keeps what became of them. Neither host keeps them twice. */
export async function relayed(bench: Bench) {
  const { fixture, compare, restart } = bench;
  // More is read for who signed in than for an agent, who may not see every source.
  const agent = await agentOf(bench, [id("usr", 4), accounts[picker]], ...scopes);
  const asks = async (name: string, isLeft: boolean, before = async () => {}) => {
    const how = isLeft ? { relayed: true } : {};
    const ask = (headers: Readonly<Record<string, string>>) => call(getQueue, { accountId: accounts[picker] }, headers);
    await before();
    await same(compare, `${name}, for an agent`, 200, ask(agent), how);
    await before();
    return content(await same(compare, name, 200, ask(fixture.callers[picker].headers), how)) as Row | undefined;
  };
  // Whoever asks the TypeScript API has it prepared.
  const unprepared = () =>
    everywhere(
      bench,
      `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary = NULL
       WHERE channel_fulfillment_record_id = $1`,
      [recordOf("observed")],
    );
  await asks("an order that is not prepared", true, unprepared);
  const queue = await asks("once it is prepared", false);
  is(bench, "what is told once it is prepared", Object.keys(queue ?? {}).includes("items"), true);
  await restart({ EASYPOST_API_KEY: "" });
  await asks("a host without the carrier's account", true);
  await restart();
  await asks("a host with the account again", false);
  await sameKept(bench, "what was kept of what was left", 8);
}

/** What the host needs for it. */
export async function settings(bench: Bench) {
  const asks = { queue: call(getQueue, its, bench.fixture.callers.owner.headers) };
  await underSettings(bench, asks, [
    ["without the seller's desk", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, ["queue"]],
    [
      "with its route left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/seller-attention-queue" },
      ["queue"],
    ],
  ]);
  await sameKept(bench, "what was kept under every setting", 2);
}
