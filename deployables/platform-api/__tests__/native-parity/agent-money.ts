import type { PlatformApiContextName } from "../../src/config";
import { sameKept } from "./agent-call-logs";
import { call, expected, read, same, wrong } from "./agent-calls";
import { during, throughMemberships } from "./agent-operators";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { expected as found } from "./checkout-cart-changes";
import type { Answers, Ask } from "./compare";
import { sides } from "./databases";
import { broken, pages, payment, streams } from "./payments-fixtures";
import { own as waiting } from "./settlement-attention";
import { failed, openOfStranger, payout } from "./settlement-fixtures";
import { seeded as holds, seller } from "./settlement-support-holds";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Told = Row & Readonly<{ items: readonly Row[]; count: number; total: number; payment?: Row }>;

const getWallet = "settlement.get-wallet";
const listEntries = "settlement.list-ledger-entries";
const listPayouts = "settlement.list-payouts";
const getPayout = "settlement.get-payout";
const listAttention = "settlement.list-prepaid-attention";
const listHolds = "settlement.list-support-holds";
const getPayment = "payments.get-payment";
const getRefund = "payments.get-refund-status";
const walletOf = (account: string) => `chase-sets://settlement/${account}/wallet`;
const payoutOf = (account: string, payoutId: string) => `chase-sets://settlement/${account}/payouts/${payoutId}`;
const paymentOf = (account: string, paymentId: string) => `chase-sets://payments/${account}/payments/${paymentId}`;

const owner = accounts.owner;
const internal = "Internal server error.";
const unavailable = "This MCP capability is not available to the authenticated actor.";
const by = (bench: Bench, caller: CallerName = "owner") => bench.fixture.callers[caller].headers;
const said = (answers: Answers) =>
  answers.native.json<Readonly<{ result?: Readonly<{ structuredContent?: Told }> }>>().result?.structuredContent;
const relay = { relayed: true };

/** Everybody asks for everybody's. More scopes would let in an agent whose member may. */
async function everybody(
  bench: Bench,
  permission: string,
  asksOf: (account: string, headers: Record<string, string>) => Readonly<Record<string, Ask>>,
  options: object = {},
) {
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const isAgent = headers.authorization?.startsWith("Bearer ucp_at_") && !name.startsWith("platform admin's");
    const mayRead = may?.includes(permission) ?? false;
    const status = may === null || (isAgent && !mayRead) ? 401 : 200;
    for (const [whose, account] of Object.entries(accounts))
      for (const [what, ask] of Object.entries(asksOf(account, headers))) {
        const its = `${what} of ${whose} for ${name}`;
        const answers = await same(compare, its, status, ask, options);
        if (!mayRead) found(bench, `${its} is refused`, wrong(answers) !== null, true);
      }
  }
  await sameKept(bench, "what was kept of every caller", 100);
}

const pyo = (n: number) => id("pyo", n);
const [paid, broke, ofStranger] = [1, 2, 3] as const;

/** The payouts of the other cases have ids that no tool takes. */
async function seedPayouts({ databases }: Bench) {
  for (const side of sides)
    for (const [n, change] of [
      [paid, {}],
      [
        broke,
        failed(day, { provider_failure_code: "account_closed", provider_failure_message: "Words of the provider." }),
      ],
      [ofStranger, { account_id: accounts.stranger }],
    ] as const)
      await insert(
        databases.on(side, "settlement"),
        "settlement_payout_pages",
        payout(5_000 + n, { payout_id: pyo(n), updated_at: ago(day), ...change }),
      );
}

export async function ofWallets(bench: Bench) {
  await seedPayouts(bench);
  await everybody(bench, "payouts.view", (accountId, headers) => ({
    "the wallet": call(getWallet, { accountId }, headers),
    "the wallet by its address": read(walletOf(accountId), headers),
    "the entries": call(listEntries, { accountId, limit: 2 }, headers),
    "the payouts": call(listPayouts, { accountId, limit: 2 }, headers),
    "a payout": call(getPayout, { accountId, payoutId: pyo(paid) }, headers),
    "a payout by its address": read(payoutOf(accountId, pyo(paid)), headers),
  }));
}

/** How a page is read, as the number of rows of a list that is long enough. */
const paged = [
  [{}, 50],
  [{ limit: 7 }, 7],
  [{ limit: 250 }, 250],
  [{ limit: 251 }, 250],
  [{ limit: 1e300 }, 250],
  [{ limit: 3, offset: 5 }, 3],
  [{ offset: 1_000_000 }, 0],
] as const;

export async function wallets(bench: Bench) {
  const { compare } = bench;
  for (const caller of ["owner", "viewer", "stranger", "recovery", "agent of payouts only"] as const) {
    const accountId = caller === "stranger" ? accounts.stranger : owner;
    const headers = by(bench, caller);
    for (const [what, ask] of [
      ["wallet", call(getWallet, { accountId }, headers)],
      ["wallet by its address", read(walletOf(accountId), headers)],
      ["entries", call(listEntries, { accountId }, headers)],
      ["payouts", call(listPayouts, { accountId }, headers)],
    ] as const)
      await same(compare, `the ${what} of ${caller}`, 200, ask);
  }
  for (const [given, count] of paged) {
    const its = `entries given ${JSON.stringify(given)}`;
    const told = said(await same(compare, its, 200, call(listEntries, { accountId: owner, ...given }, by(bench))));
    found(bench, its, `${told?.items.length} ${told?.count}`, `${count} ${count}`);
  }
  await sameKept(bench, "what was kept of wallets", 20);
}

export async function payouts(bench: Bench) {
  const { compare } = bench;
  const stranger = by(bench, "stranger");
  for (const [given, count] of paged) {
    const its = `payouts given ${JSON.stringify(given)}`;
    const ask = call(listPayouts, { accountId: accounts.stranger, ...given }, stranger);
    const told = said(await same(compare, its, 200, ask));
    found(bench, its, `${told?.items.length} ${told?.count}`, `${count} ${count}`);
    found(bench, `${its}, in all`, (told?.total ?? 0) >= openOfStranger, true);
  }
  const missing = "Payout not found.";
  const kind = "payoutId must start with pyo_.";
  for (const [name, payoutId, byTool, byAddress] of [
    ["paid", pyo(paid), null, null],
    ["that failed", pyo(broke), null, null],
    ["of another account", pyo(ofStranger), missing, missing],
    ["of nobody", pyo(99), missing, missing],
    ["in capitals", pyo(paid).toUpperCase(), kind, missing],
    ["by nothing", "", "payoutId must start with pyo_.", "Unsupported settlement payout resource URI."],
    ["of another kind", id("pay", 1), kind, null],
  ] as const) {
    const its = `a payout ${name}`;
    const ask = call(getPayout, { accountId: owner, payoutId }, by(bench));
    const answers = await same(compare, its, 200, ask);
    expected(bench, its, answers, byTool);
    found(bench, `${its} in the provider's words`, answers.native.text.includes("Words of the provider"), false);
    const address = read(payoutOf(owner, payoutId), by(bench));
    expected(bench, `${its} by its address`, await same(compare, `${its} by its address`, 200, address), byAddress);
  }
  const spaced = call(getPayout, { accountId: owner, payoutId: ` ${pyo(paid)}\ufeff` }, by(bench));
  expected(bench, "a payout with spaces", await same(compare, "a payout with spaces", 200, spaced), null);
  await sameKept(bench, "what was kept of payouts", 20);
}

/** What operators read of all accounts, for as long as Identity says that they operate the platform. */
export async function operators(bench: Bench) {
  const { compare } = bench;
  await waiting(bench);
  await holds(bench);
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers)) {
      const words = operates && name !== "agent without operations" ? null : unavailable;
      for (const [what, ask] of [
        ["what waits", call(listAttention, { limit: 2 }, headers)],
        ["the holds", call(listHolds, { accountId: seller }, headers)],
      ] as const) {
        const its = `${what} for the ${name} ${when}`;
        expected(bench, its, await same(compare, its, 200, ask), words);
      }
    }
    if (when !== during) return;
    const headers = callers["platform admin"]!;
    for (const [given, items, held, failing, actions] of [
      [undefined, 6, 4, 3, 6],
      [{ limit: 1 }, 1, 1, 1, 1],
      [{ limit: 9_999 }, 6, 4, 3, 6],
      [{ offset: 5, heldOffset: 3, failingOffset: 2, actionsOffset: 5 }, 1, 1, 1, 1],
      [{ offset: 99, heldOffset: 99, failingOffset: 99, actionsOffset: 99 }, 0, 0, 0, 0],
    ] as const) {
      const its = `what waits given ${JSON.stringify(given)}`;
      const told = said(await same(compare, its, 200, call(listAttention, given, headers)));
      const lists = ["items", "held_funding_facts", "failing_funding_facts", "kept_funding_fact_actions"];
      const lengths = lists.map((list) => (told?.[list] as readonly unknown[] | undefined)?.length);
      found(bench, its, lengths.join(), [items, held, failing, actions].join());
    }
    for (const [given, words] of [
      [{ limit: 0 }, "limit must be a positive integer."],
      [{ limit: -1, offset: -1 }, "limit must be a positive integer."],
      [{ offset: -1, heldOffset: -1 }, "offset must be a non-negative integer."],
      [{ heldOffset: -1 }, "heldOffset must be a non-negative integer."],
      [{ failingOffset: -1 }, "failingOffset must be a non-negative integer."],
      [{ actionsOffset: -1 }, "actionsOffset must be a non-negative integer."],
    ] as const) {
      const its = `what waits given ${JSON.stringify(given)}`;
      expected(bench, its, await same(compare, its, 200, call(listAttention, given, headers)), words);
    }
    for (const [accountId, words] of [
      [` ${seller} `, null],
      [owner, null],
      ["nobody", null],
      ["", "accountId is required."],
      [" ", "accountId is required."],
      ["a\u0000b", internal],
    ] as const) {
      const its = `the holds of ${JSON.stringify(accountId)}`;
      expected(bench, its, await same(compare, its, 200, call(listHolds, { accountId }, headers)), words);
    }
  });
  await sameKept(bench, "what was kept of operators", 30);
}

export async function misfits(bench: Bench) {
  const { compare } = bench;
  const invalid = "Invalid MCP tool arguments.";
  for (const tool of [getWallet, listEntries, listPayouts, getPayout])
    for (const given of [undefined, null, [], {}, { accountId: 5 }, { accountId: owner, more: 1 }]) {
      const its = `${tool} given ${JSON.stringify(given)}`;
      const answers = await same(compare, its, 200, call(tool, given, by(bench)));
      found(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
  for (const tool of [listEntries, listPayouts])
    for (const [given, words] of [
      [{ limit: 0 }, "limit must be a positive integer."],
      [{ limit: 0, offset: -1 }, "limit must be a positive integer."],
      [{ offset: -1 }, "offset must be a non-negative integer."],
    ] as const) {
      const its = `${tool} given ${JSON.stringify(given)}`;
      const answers = await same(compare, its, 200, call(tool, { accountId: owner, ...given }, by(bench)));
      expected(bench, its, answers, words);
    }
  for (const accountId of ["", " ", ` ${owner}`, owner.toUpperCase()]) {
    const its = `the wallet of ${JSON.stringify(accountId)}`;
    await same(compare, its, 200, call(getWallet, { accountId }, by(bench)));
    await same(compare, `${its} by its address`, 200, read(walletOf(encodeURIComponent(accountId)), by(bench)));
  }
  await sameKept(bench, "what was kept of misfits", 30);
}

/** Changes are the TypeScript API's, and so is every tool whose route is. */
export async function left(bench: Bench) {
  const { compare, restart } = bench;
  for (const [name, tool] of [
    ["a payout that is asked for", "settlement.request-payout"],
    ["a setup that is looked at again", "settlement.refresh-readiness"],
    ["a payment", getPayment],
  ] as const)
    await same(compare, name, 200, call(tool, { accountId: owner }, by(bench)), relay);
  await restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/settlement/wallet" });
  await same(compare, "a wallet that is left", 200, call(getWallet, { accountId: owner }, by(bench)), relay);
  await same(compare, "entries that are not", 200, call(listEntries, { accountId: owner }, by(bench)));
  await restart();
}

async function without(
  bench: Bench,
  context: PlatformApiContextName,
  table: string,
  asks: Readonly<Record<string, Ask>>,
) {
  const { compare, databases } = bench;
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, context).query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await move(table, `${table}_away`);
  for (const [name, ask] of Object.entries(asks))
    expected(bench, `${name} without ${table}`, await same(compare, `${name} without ${table}`, 200, ask), internal);
  await move(`${table}_away`, table);
}

export async function noWallets(bench: Bench) {
  const headers = by(bench);
  await without(bench, "settlement", "settlement_wallet_pages", {
    "a wallet": call(getWallet, { accountId: owner }, headers),
    "a wallet by its address": read(walletOf(owner), headers),
    "the payouts": call(listPayouts, { accountId: owner }, headers),
  });
  await without(bench, "settlement", "settlement_payout_pages", {
    "a payout": call(getPayout, { accountId: owner, payoutId: pyo(paid) }, headers),
  });
  await sameKept(bench, "what was kept of failures", 4);
}

/** What confirms a payment is for its buyer's browser, so no agent is told it. */
const secret = /\\?"processor_(?:client_secret|redirect_url)\\?":\\?"/;

async function samePayment(bench: Bench, name: string, ask: Ask) {
  const answers = await same(bench.compare, name, 200, ask);
  const { text } = answers.native;
  found(bench, `${name} tells what confirms it`, text.search(secret) >= 0 || text.includes("_secret_"), false);
  return answers;
}

export const ofPayments = (bench: Bench) =>
  everybody(bench, "orders.view", (accountId, headers) => ({
    "a payment": call(getPayment, { accountId, paymentId: payment(pages.captured) }, headers),
    "a refund": call(getRefund, { accountId, paymentId: payment(pages.refunded) }, headers),
    "a payment by its address": read(paymentOf(accountId, payment(pages.captured)), headers),
  }));

const callerOf = (name: string): readonly [CallerName, string] =>
  name === "ofStranger" ? ["stranger", accounts.stranger] : ["owner", owner];

export async function payments(bench: Bench) {
  for (const [kind, all] of Object.entries({ page: pages, "stream alone": streams }))
    for (const [name, n] of Object.entries(all)) {
      if (name === "ofGuest") continue;
      const [caller, accountId] = callerOf(name);
      const given = { accountId, paymentId: payment(n) };
      for (const [what, ask] of [
        ["the payment", call(getPayment, given, by(bench, caller))],
        ["the refund", call(getRefund, given, by(bench, caller))],
        ["the address", read(paymentOf(accountId, payment(n)), by(bench, caller))],
      ] as const) {
        const its = `${what} ${name}, from its ${kind}`;
        const answers = await samePayment(bench, its, ask);
        expected(bench, its, answers, null);
        // What happened is told only of one that has a page.
        const told = said(answers);
        if (told) found(bench, `what happened to ${its}`, told.moneyTimeline !== null, kind === "page");
        if (what === "the payment") {
          const page = `https://shop.example.test/account/payments/${given.paymentId}`;
          const leads = told?.payment?.status === "pending-confirmation" ? page : undefined;
          found(bench, `where ${its} is paid`, told?.payment?.payment_page_url, leads);
        }
      }
    }
  const missing = "Payment not found.";
  const kind = "paymentId must start with pay_.";
  for (const [name, paymentId, byTool, byAddress] of [
    ["of another", payment(pages.ofStranger), missing, missing],
    ["of a guest", payment(pages.ofGuest), missing, missing],
    ["of another, from its stream", payment(streams.ofStranger), missing, missing],
    ["of nobody", payment(9_999), missing, missing],
    ["by its reference", "pi_parity_1", kind, missing],
    ["by a space", " ", kind, missing],
    ["by nothing", "", kind, "Unsupported payments payment resource URI."],
    ["by an odd name", "pay_\u{1f409}", missing, missing],
    ["with spaces", ` ${payment(pages.open)}\ufeff`, null, missing],
  ] as const) {
    for (const tool of [getPayment, getRefund]) {
      const ask = call(tool, { accountId: owner, paymentId }, by(bench));
      expected(bench, `${tool} ${name}`, await samePayment(bench, `${tool} ${name}`, ask), byTool);
    }
    const ask = read(paymentOf(owner, encodeURIComponent(paymentId)), by(bench));
    expected(bench, `an address ${name}`, await samePayment(bench, `an address ${name}`, ask), byAddress);
  }
  for (const given of [undefined, {}, { accountId: owner }, { accountId: owner, paymentId: 5 }]) {
    const its = `a payment given ${JSON.stringify(given)}`;
    const answers = await samePayment(bench, its, call(getPayment, given, by(bench)));
    found(bench, its, wrong(answers)?.startsWith("Invalid MCP tool arguments."), true);
  }
  await sameKept(bench, "what was kept of payments", 80);
}

/** The native host does not tell what is wrong with a history that no payment has. */
export async function unreadable(bench: Bench) {
  const { compare } = bench;
  for (const [name, n] of Object.entries(broken))
    for (const ask of [
      call(getPayment, { accountId: owner, paymentId: payment(n) }, by(bench)),
      read(paymentOf(owner, payment(n)), by(bench)),
    ]) {
      await compare.alone(name, "typescript", ask, "front", 200);
      const native = await compare.alone(name, "native", ask, "front", 200);
      expected(bench, name, { native, typescript: native }, internal);
    }
}

export async function leftOfPayments(bench: Bench) {
  const { compare, restart } = bench;
  const given = { accountId: owner, paymentId: payment(pages.captured) };
  const setup = call("payments.start-payment-method-setup", { accountId: owner }, by(bench));
  await same(compare, "a setup that is begun", 200, setup, relay);
  await restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/payments/{id}/timeline" });
  for (const tool of [getPayment, getRefund])
    await same(compare, `${tool} that is left`, 200, call(tool, given, by(bench)), relay);
  await restart();
}

export async function noPayments(bench: Bench) {
  const given = { accountId: owner, paymentId: payment(pages.captured) };
  const asks = {
    "a payment": call(getPayment, given, by(bench)),
    "a refund": call(getRefund, given, by(bench)),
    "a payment by its address": read(paymentOf(owner, given.paymentId), by(bench)),
  };
  await without(bench, "payments", "payments_payment_pages", asks);
  await without(bench, "payments", "payments_provider_idempotency_keys", asks);
}
