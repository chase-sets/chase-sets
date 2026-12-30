import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { ended, goingOn, jobId, missing, uncounted, type Store } from "./job-streams";
import {
  adjustments as adjusted,
  entries,
  held,
  jobs,
  openOfStranger,
  operations as operated,
  payouts as paid,
} from "./settlement-fixtures";

type Page = Readonly<{ items: readonly unknown[]; total: number; count: number }>;

export const payout = (n: number) => `/payouts/${id("pay", n)}`;
export const job = (n: number) => `/payouts/reconciliation/jobs/${id("job", n)}`;
export const hold = (n: number) => `/accounts/${id("acc", n)}/payout-review-hold`;
const adjustment = (n: number) => `/wallet-adjustments/${id("wad", n)}`;
const adjustedOf = (account: string) => `/wallet-adjustments/accounts/${account}`;

/** A page of a list, of which so many rows are expected. */
async function listed({ compare, at }: Bench, path: string, caller: CallerName, count: number, total?: number) {
  const { native } = await compare.same(`${path} of ${caller}`, 200, at(path, caller));
  if (native.status !== 200) return;
  const page = native.json<Page>();
  const told = [page.items.length, page.count, total === undefined ? "" : page.total].join();
  compare.note(`${path} of ${caller}`, told === [count, count, total ?? ""].join() ? null : `has ${told}`);
}

/** How a limit is read, as the number of rows it gives of a list that is long enough. */
const limits = (usual: number, most: number) =>
  [
    ["", usual],
    ["?limit=7", 7],
    [`?limit=${most}`, most],
    [`?limit=${most + 1}`, most],
    ["?limit=Infinity", most],
    ["?limit=0", 1],
    ["?limit=-3", 1],
    ["?limit=", 1],
    ["?limit=%20+7", 7],
    ["?limit=1e1", 10],
    ["?limit=0x10", 16],
    ["?limit=5&limit=7", 5],
    ["?unknown=1&=2&&", usual],
  ] as const;

export async function wallets(bench: Bench) {
  const { compare, at } = bench;
  // Ten payouts were debited, and eight of them came back.
  const all = entries + 18;
  for (const [query, count] of limits(50, 250)) await listed(bench, `/wallet/entries${query}`, "owner", count, all);
  for (const [query, count] of [
    ["?offset=5", 50],
    ["?offset=-5&limit=3", 3],
    ["?offset=&limit=3", 3],
    [`?offset=${all - 2}`, 2],
    [`?offset=${all}`, 0],
    ["?offset=1e3", 0],
    ["?offset=9223372036854774784", 0],
  ] as const)
    await listed(bench, `/wallet/entries${query}`, "owner", count, all);
  for (const caller of ["owner", "viewer", "stranger", "recovery", "agent of payouts only"] as const)
    for (const path of ["/wallet", "/wallet/entries", "/account-status", "/payouts/quick-amounts"])
      await compare.same(`${path} of ${caller}`, 200, at(path, caller));
  for (const [name, reference, status] of [
    ["its id", id("wad", adjusted.posted), 200],
    ["its reference", `WA-${adjusted.posted}`, 200],
    ["the reference of a reversed one", `WA-${adjusted.reversed}`, 200],
    ["the reference of a reversal", `WA-${adjusted.reversal}`, 200],
    ["its id, without a reference", id("wad", 22), 200],
    ["its reference in another case", `wa-${adjusted.posted}`, 200],
    ["its reference with a space after it", `WA-${adjusted.posted}%20`, 200],
    ["another account's", `WA-${adjusted.ofStranger}`, 404],
    ["nobody's", "WA-0", 404],
  ] as const)
    await compare.same(`an adjustment by ${name}`, status, at(`/wallet/adjustments/${reference}`, "owner"));
  await compare.same("a stranger's adjustment", 200, at(`/wallet/adjustments/WA-${adjusted.ofStranger}`, "stranger"));
}

export async function payouts(bench: Bench) {
  const { compare, at } = bench;
  const all = 16 + 27 + 30;
  for (const [query, count] of limits(50, 250))
    await listed(bench, `/payouts${query}`, "owner", Math.min(count, all), all);
  for (const [query, count] of [
    ["?offset=60", all - 60],
    [`?offset=${all}`, 0],
    ["?limit=250&offset=-1", all],
  ] as const)
    await listed(bench, `/payouts${query}`, "owner", count, all);
  await listed(bench, "/payouts?limit=250", "stranger", 250, openOfStranger);
  await listed(bench, "/payouts", "recovery", 0, 0);
  await listed(bench, "/payouts?limit=1", "viewer", 1, all);

  const { native } = await compare.same("open payouts", 200, at("/payouts", "owner"));
  const told = native.json<Readonly<{ blocked_payouts: readonly Readonly<{ kind: string }>[] }>>().blocked_payouts;
  const missing = ["stale-requested", "missing-provider-reference", "failed"].filter(
    (kind) => !told.some((one) => one.kind === kind),
  );
  compare.note("open payouts", missing.length === 0 ? null : `none is ${missing.join()}`);

  for (let n = 1; n <= 47; n += 1) {
    const known = n <= 16 || (n >= 20 && n <= 46) ? 200 : 404;
    await compare.same(`payout ${n}`, known, at(payout(n), "owner"));
    await compare.same(`the timeline of payout ${n}`, known, at(`${payout(n)}/timeline`, "owner"));
  }
  for (const [name, path] of [
    ["another account's", payout(1_001)],
    ["nobody's", payout(9_999)],
    ["one in capitals", payout(paid.busy).replace("pay_", "PAY_")],
  ] as const) {
    await compare.same(`payout: ${name}`, 404, at(path, "owner"));
    await compare.same(`timeline: ${name}`, 404, at(`${path}/timeline`, "owner"));
  }
  await compare.same("a stranger's own payout", 200, at(payout(1_001), "stranger"));
  await compare.same("a stranger's own timeline", 200, at(`${payout(1_001)}/timeline`, "stranger"));
}

export async function operations(bench: Bench) {
  const { compare, at } = bench;
  const path = "/payouts/reconciliation";
  for (const query of [
    "",
    "?limit=500",
    "?limit=501",
    "?limit=3",
    "?limit=0",
    "?filter=in-transit",
    "?filter=failed",
    "?filter=stale-requested",
    "?filter=missing-provider-reference",
    "?filter=nonsense",
    "?filter=",
    "?filter=failed&filter=in-transit",
    "?filter=failed&limit=2",
  ])
    await compare.same(`${path}${query}`, 200, at(`${path}${query}`, "platform admin"));
  // Everything on its way, what nobody sent, and what failed while its money is not back.
  const { native } = await compare.same("every unfinished payout", 200, at(`${path}?limit=500`, "platform admin"));
  const { items } = native.json<Readonly<{ items: readonly Readonly<{ payout_id: string }>[] }>>();
  const named = new Set(items.map(({ payout_id }) => payout_id));
  for (const [name, n, expected] of [
    ["one just asked for", paid.recent, false],
    ["one nobody sent", paid.stale, true],
    ["one that was returned", paid.returned, false],
    ["one that was not returned", paid.notReturned, true],
    ["one whose transfer is left", paid.transferLeft, true],
    ["one whose transfer was sent", paid.transferSent, true],
    ["one whose transfer came back", paid.transferReversed, false],
    ["one whose transfer did not come back", paid.reversalFailed, true],
    ["one of which nothing was sent", paid.nothingSent, false],
  ] as const)
    compare.note(name, named.has(id("pay", n)) === expected ? null : `is ${expected ? "not " : ""}listed`);

  for (const [query, count] of limits(25, 100)) {
    await listed(bench, `${path}/runs${query}`, "platform admin", count, count);
    await listed(bench, `/payouts/provider-idempotency${query}`, "platform admin", count, count);
  }
  compare.note("runs", operated > 100 ? null : "are too few");
  for (const [name, n] of Object.entries(jobs))
    await compare.same(`the job ${name}`, 200, at(job(n), "platform admin"));
  await compare.same("no such job", 404, at(job(99), "platform admin"));
}

const watched: Store = {
  name: "reconciliation",
  context: "settlement",
  table: "settlement_payout_reconciliation_job",
  idOf: jobId,
  path: (of) => `/payouts/reconciliation/jobs/${of}/events`,
  by: "platform admin",
  owned: (_, accountId) => ({ payload: { accountId }, event_context: {} }),
};

/** Who may see every account reads every job. */
export async function streams(bench: Bench) {
  await everyCaller(bench, ["payouts.reconcile", "payouts.platform.view"], [["GET", missing(watched), 404]]);
  await ended(bench, watched);
  await goingOn(bench, watched, `account:${accounts.platform}`);
  await uncounted(bench, [watched]);
}

export async function adjustments(bench: Bench) {
  const { compare, at } = bench;
  const by = "platform admin";
  // Each up to 23, and from 40 on. The one numbered 40 is the stranger's.
  const all = 23 + adjusted.last - 39;
  const ofOwner = adjustedOf(accounts.owner);
  const report = "/wallet-adjustments/reconciliation";
  for (const [query, count] of [
    ["", 50],
    ["?limit=7", 7],
    ["?limit=100", 100],
    ["?limit=101", 100],
    ["?limit=1e1", 10],
    ["?limit=%20+7", 7],
    ["?limit=", 50],
    ["?limit=3&offset=", 3],
    ["?limit=5&limit=0", 5],
  ] as const) {
    await listed(bench, `/wallet-adjustments${query}`, by, count, all);
    await listed(bench, `${ofOwner}/adjustments${query}`, by, count, all - 1);
    await listed(bench, `${ofOwner}/ledger${query}`, by, count);
    await compare.same(`the report${query}`, 200, at(`${report}${query}`, by));
  }
  for (const path of ["/wallet-adjustments", report, `${ofOwner}/adjustments`, `${ofOwner}/ledger`])
    for (const query of ["limit=0", "limit=-1", "limit=1.5", "limit=ten", "offset=-1", "offset=0.5", "offset=x"])
      await compare.same(`${path}?${query}`, 400, at(`${path}?${query}`, by));

  const codes = new Set<string>();
  for (const offset of [0, 60, 100, all, 1_000]) {
    const name = `the report from ${offset}`;
    const { native } = await compare.same(name, 200, at(`${report}?limit=100&offset=${offset}`, by));
    const { findings } = native.json<Readonly<{ findings: readonly Readonly<{ code: string }>[] }>>();
    for (const { code } of findings) codes.add(code);
  }
  const missing = [
    "approved-not-posted",
    "posted-without-ledger-entry",
    "duplicate-ledger-linkage",
    "unexpected-balance-delta",
    "stale-pending-approval",
    "reversal-mismatch",
  ].filter((code) => !codes.has(code));
  compare.note("the report", missing.length === 0 ? null : `never says ${missing.join()}`);

  for (const status of ["requested", "approved", "rejected", "posted", "reversed", ""])
    for (const path of ["/wallet-adjustments", `${ofOwner}/adjustments`])
      await compare.same(`${path} that are ${status}`, 200, at(`${path}?status=${status}`, by));
  for (const [query, status] of [
    ["status=Posted", 400],
    ["status=nonsense", 400],
    [`targetAccountId=${accounts.stranger}`, 200],
    [`targetAccountId=%20${accounts.stranger}%20`, 200],
    [`targetAccountId=${accounts.stranger}&status=posted&limit=5`, 200],
    ["targetAccountId=", 200],
    ["targetAccountId=acc_", 200],
    ["targetAccountId=usr_1", 400],
    ["targetAccountId=x&limit=0", 400],
    ["targetAccountId=x&status=x", 400],
  ] as const)
    await compare.same(`adjustments with ${query}`, status, at(`/wallet-adjustments?${query}`, by));

  for (let n = 1; n <= 23; n += 1) await compare.same(`adjustment ${n}`, 200, at(adjustment(n), by));
  for (const [path, status] of [
    [adjustment(9_999), 404],
    ["/wallet-adjustments/wad_", 404],
    ["/wallet-adjustments/acc_1", 400],
    [`${adjustment(adjusted.posted)}%20`, 200],
    [`${ofOwner}/summary`, 200],
    [`${adjustedOf(accounts.stranger)}/summary`, 200],
    [`${adjustedOf(accounts.recovery)}/summary`, 404],
    [`${adjustedOf(`%20${accounts.owner}`)}/summary`, 200],
    [`${adjustedOf("x")}/summary`, 400],
    [`${adjustedOf("x")}/adjustments`, 400],
    [`${adjustedOf("x")}/ledger`, 400],
    [`${adjustedOf(accounts.recovery)}/adjustments`, 200],
    [`${adjustedOf(accounts.recovery)}/ledger`, 200],
    [`${adjustedOf(accounts.stranger)}/ledger`, 200],
  ] as const)
    await compare.same(path, status, at(path, by));
}

export async function holds({ compare, at }: Bench) {
  const by = "platform admin";
  for (const [name, n] of [...Object.entries(held), ["undecided", 105] as const])
    await compare.same(`a hold that is ${name}`, 200, at(hold(n), by));
  const spaced = hold(held.placed).replace("/acc_", "/%20acc_");
  await compare.same("a hold by an id with a space before it", 200, at(spaced, by));
  await compare.same("a hold of what is no account id", 200, at("/accounts/x/payout-review-hold", by));
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "payouts.view", [
    ["GET", "/account-status", 200],
    ["GET", "/wallet", 200],
    ["GET", "/wallet/entries?limit=2", 200],
    ["GET", "/wallet/adjustments/WA-0", 404],
    ["GET", "/payout-readiness", 200],
    ["GET", "/payout-setup/progress", 200],
    ["GET", "/payouts?limit=2", 200],
    ["GET", payout(9_999), 404],
    ["GET", `${payout(9_999)}/timeline`, 404],
    ["GET", "/payouts/quick-amounts", 200],
  ]);
  await everyCaller(
    bench,
    ["payouts.reconcile", "payouts.platform.view"],
    [
      ["GET", "/payouts/reconciliation?limit=2", 200],
      ["GET", "/payouts/reconciliation/runs?limit=2", 200],
      ["GET", job(99), 404],
      ["GET", "/payouts/provider-idempotency?limit=2", 200, { needs: "payouts.reconcile" }],
      ["GET", hold(held.placed), 200, { needs: ["payout-review-holds.manage", "payouts.platform.view"] }],
    ],
  );
  await everyCaller(bench, "wallet-adjustments.view", [
    ["GET", "/wallet-adjustments?limit=2", 200],
    ["GET", adjustment(adjusted.posted), 200],
    ["GET", "/wallet-adjustments/reconciliation?limit=2", 200],
    ["GET", `${adjustedOf(accounts.owner)}/summary`, 200],
    ["GET", `${adjustedOf(accounts.owner)}/adjustments?limit=2`, 200],
    ["GET", `${adjustedOf(accounts.owner)}/ledger?limit=2`, 200],
  ]);
}

/** A limit or an offset that is no whole number. The two servers use different statuses for it. */
export async function refused({ compare, at }: Bench) {
  for (const [caller, path, queries] of [
    ["owner", "/wallet/entries", ["limit=ten", "limit=2.5", "offset=0.5", "offset=1e19"]],
    ["owner", "/payouts", ["limit=ten", "limit=2.5", "offset=0.5", "offset=1e19"]],
    ["platform admin", "/payouts/reconciliation", ["limit=ten", "limit=2.5"]],
    ["platform admin", "/payouts/reconciliation/runs", ["limit=ten", "limit=2.5"]],
    ["platform admin", "/payouts/provider-idempotency", ["limit=ten", "limit=2.5"]],
  ] as const)
    for (const query of queries) {
      const name = `${path}?${query}`;
      await compare.alone(name, "typescript", at(name, caller), "front", 500);
      const answer = await compare.alone(name, "native", at(name, caller), "front", 400);
      const { code } = answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error;
      compare.note(name, code === "invalid_query" ? null : `is ${code}`);
    }
}
