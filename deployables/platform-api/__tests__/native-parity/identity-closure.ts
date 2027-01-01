import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides } from "./databases";
import { does, same } from "./identity-commands";
import { account } from "./identity-fixtures";
import { relied, without } from "./identity-memberships";
import { all, one } from "./identity-reads";
import { ago, hour } from "./times";

type Event = readonly [kind: string, payload: JsonObject];
const when = ago(hour);
const staff: CallerName = "platform admin";

export const opened: Event = ["opened", { currencyCode: "usd", openedAt: when }];
export const entry = (n: number, direction: "credit" | "debit", amount: string, more: JsonObject = {}): Event => [
  "ledger-entry-posted",
  {
    ledgerEntryId: id("led", n),
    kind: "sale",
    direction,
    amount,
    currencyCode: "usd",
    fundsStatus: "available",
    orderId: null,
    paymentId: null,
    payoutId: null,
    description: "",
    postedAt: when,
    ...more,
  },
];
const funded: Event = [
  "prepaid-funded.v1",
  {
    fundingId: "wfp_1",
    requestedAmount: "10.00",
    feeAmount: "0.89",
    grossAmount: "10.89",
    currencyCode: "usd",
    capturedAt: when,
  },
];
const hold: Event = [
  "spend-hold-placed",
  { holdId: "wsh_1", paymentId: "pmt_1", amount: "5.00", placedAt: when, expiresAt: null },
];
const released: Event = [
  "spend-hold-released",
  { holdId: "wsh_1", paymentId: "pmt_1", amount: "5.00", reason: "payment-voided", releasedAt: when },
];
const reserved: Event = [
  "prepaid-refund-reserved.v1",
  { reservationId: "prr_1", fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", reservedAt: when },
];
const disputed: Event = [
  "prepaid-dispute-lost-recorded.v1",
  {
    disputeId: "dp_1",
    fundingId: "wfp_1",
    disputeAmount: "10.00",
    disputeFeeAmount: "0.00",
    currencyCode: "usd",
    recordedAt: when,
  },
];

/** What a payout of 12.21 and its fee took out of the wallet, or what puts it back. */
const paid = (direction: "credit" | "debit", from = 1, payout = 1): readonly Event[] => [
  entry(from, direction, "12.21", { kind: "payout", payoutId: id("pyo", payout) }),
  entry(from + 1, direction, "0.29", { kind: "payout-fee", payoutId: id("pyo", payout) }),
];
const sold = entry(9, "credit", "12.50");

/** An account's wallet is what these events say, whatever it was before. */
export async function holds({ databases }: Bench, of: string, events: readonly Event[]) {
  const streamId = `settlement.wallet-${of}`;
  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 9), forAccountId: of },
  } as unknown as EventStoreContext;
  for (const side of sides) {
    const pool = databases.on(side, "settlement");
    await pool.query("DELETE FROM event_store_streams WHERE stream_id = $1", [streamId]);
    if (events.length > 0)
      await createPostgresEventStore({ pool }).appendToStream({
        streamId,
        expectedVersion: "no_stream",
        context,
        events: events.map(([kind, payload]) => ({
          eventType: `settlement.wallet.${kind}`,
          payload: { accountId: of, ...payload },
        })),
      });
  }
}

const closed = (version: number) => ({ version, is: "closed" });
const why = (reason: string) => ({ reason, reference: null });

/** An account is closed once its wallet is empty, or by an operator for a reason of enforcement. */
export async function ended(bench: Bench) {
  const { compare, databases, at } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
  };
  const close = (of: string, body?: unknown, caller = staff) => does(bench, `${one(of)}/close`, body, caller);
  const said = async (name: string, caller: CallerName, body: unknown, parts: readonly string[]) => {
    const { native } = await compare.same(name, 409, close(accounts.owner, body, caller));
    const missing = ["account_close_wallet_not_empty", ...parts].filter((part) => !native.text.includes(part));
    compare.note(name, missing.length === 0 ? null : `does not say ${missing.join(", ")}`);
    const isOperator = native.text.includes("Money Health");
    compare.note(`${name}, for whom`, isOperator === (caller === staff) ? null : "told as somebody else");
  };

  const own = accounts.owner;
  for (const [name, events, ...parts] of [
    ["money", [entry(1, "credit", "1234567.89")], "$1,234,567.89 from sales. Withdraw"],
    ["a cent", [entry(1, "credit", "0.01")], "$0.01"],
    ["a debt", [entry(1, "debit", "1000.00", { kind: "refund" })], "owes $1,000.00."],
    ["money that waits", [entry(1, "credit", "12.30", { fundsStatus: "pending" })], "$12.30 from sales isn't"],
    ["money added by card", [funded], "$10.00 was added by card"],
    ["a hold", [entry(1, "credit", "5.00"), hold], "$5.00", "isn't finished yet"],
    ["a refund to a card", [funded, reserved], "$10.00", "isn't finished yet"],
    ["a lost dispute", [funded, disputed], "$10.00", "isn't finished yet"],
  ] as const) {
    await holds(bench, own, [opened, ...events]);
    await said(`closed over ${name}`, "owner", undefined, parts);
    await said(`closed over ${name}, by staff`, staff, why("seller-requested"), parts);
  }
  await said("closed over a dispute, for a reason only staff may give", "owner", why("policy-violation"), []);
  await said("closed over a dispute, by staff for no reason", staff, {}, []);
  // Nothing is asked of the wallet before the request is one.
  await same(bench, "closed for a reason nobody knows", 400, close(own, why("x")));

  // A report about added money that is still to be recorded.
  await holds(bench, own, []);
  const kept = { event_id: id("evt", 900), account_id: own, funding_id: "wfp_1" };
  for (const side of sides)
    await insert(databases.on(side, "settlement"), "settlement_wallet_funding_kept_facts", {
      ...kept,
      event_type: "payments.wallet-funding.captured.v1",
      event_data: {},
      event_context: {},
    });
  await said("closed before a report is recorded", "owner", undefined, ["isn't finished yet"]);
  await everywhere("DELETE FROM settlement_wallet_funding_kept_facts WHERE event_id = $1", [kept.event_id]);
  const away = "settlement_wallet_funding_kept_facts";
  await everywhere(`ALTER TABLE ${away} RENAME TO ${away}_away`);
  await same(bench, "closed while the wallet cannot be read", 503, close(own, undefined, "owner"));
  await everywhere(`ALTER TABLE ${away}_away RENAME TO ${away}`);

  // A payout has left the balance: without a page, with one that says where it is, and once it is put back.
  const page = async (accountId: string, status: string) => {
    await everywhere("DELETE FROM settlement_payout_pages");
    for (const side of sides)
      await insert(databases.on(side, "settlement"), "settlement_payout_pages", {
        payout_id: id("pyo", 1),
        account_id: accountId,
        amount: "12.21",
        currency_code: "usd",
        status,
        requested_at: when,
        updated_at: when,
      });
  };
  const onItsWay =
    "closed yet. A payout is still on its way to the bank. The account can be closed once it has arrived.";
  await holds(bench, own, [opened, sold, ...paid("debit")]);
  await said("closed over a payout without a page", "owner", undefined, [`${onItsWay}"`]);
  await page(own, "in-transit");
  await said("closed over a payout on its way", "owner", undefined, [`${onItsWay}"`]);
  await said("closed over a payout on its way, by staff", staff, why("seller-requested"), [onItsWay]);
  await page(own, "failed");
  await said("closed over a payout that failed", "owner", undefined, [
    "closed yet. A payment, refund or dispute isn't",
  ]);
  // Another payout has no page yet, so one failed and one is on its way.
  await holds(bench, own, [opened, sold, ...paid("debit"), entry(10, "credit", "12.50"), ...paid("debit", 11, 2)]);
  await said("closed over two payouts", "owner", undefined, [`${onItsWay} A payment, refund or dispute isn't`]);
  await holds(bench, own, [opened, sold, ...paid("debit"), ...paid("credit", 3)]);
  await said("closed over a payout that is put back", "owner", undefined, ["yet. The wallet has $12.50 from sales"]);

  const [empty, spent, owing, left] = [id("acc", 330), id("acc", 331), id("acc", 332), id("acc", 333)];
  const arrived = id("acc", 334);
  for (const accountId of [empty, spent, owing, left, arrived]) {
    const made = does(bench, all, { accountId, name: "", accountType: "personal", displayName: "Closing" });
    await same(bench, `${accountId} is made`, 201, made, { version: 1, is: "active" });
  }
  await same(bench, "nobody's account, closed", 400, close(account.nobody));
  await same(bench, "a closed account, closed", 400, close(account.closed));

  await same(bench, "an account without a wallet, closed", 200, close(empty), closed(2));
  await same(bench, "closed again", 400, close(empty), {}, "back");
  await same(bench, "suspended once it is closed", 400, does(bench, `${one(empty)}/suspend`));
  await same(bench, "given back once it is closed", 400, does(bench, `${one(empty)}/reactivate`));

  await holds(bench, spent, [
    opened,
    entry(1, "credit", "5.00"),
    hold,
    released,
    entry(2, "debit", "5.00", { kind: "payout" }),
  ]);
  const suspended = { version: 2, is: "suspended" };
  await same(bench, "suspended first", 200, does(bench, `${one(spent)}/suspend`), suspended, "back");
  await same(bench, "a suspended account whose wallet is empty", 200, close(spent, {}), closed(3), "back");

  await holds(bench, arrived, [opened, sold, ...paid("debit")]);
  await page(arrived, "completed");
  await same(bench, "an account whose payout arrived, closed", 200, close(arrived), closed(2));

  await holds(bench, owing, [opened, entry(1, "debit", "3.00", { kind: "refund" })]);
  const reference = { kind: "support-request", supportRequestId: id("sup", 6) };
  await relied(bench, `account/${owing}`);
  const risk = close(owing, { reason: "payment-risk", reference });
  await without(bench, "event_configuration_guard_history", () =>
    same(bench, "closed while Marketplace cannot be asked", 409, risk),
  );
  await same(bench, "an account that owes, closed for enforcement", 200, risk, closed(2));

  await holds(bench, left, [opened, funded, disputed]);
  // An operator with a reason of enforcement does not wait for the wallet either.
  await everywhere(`ALTER TABLE ${away} RENAME TO ${away}_away`);
  const broken = close(left, why("identity-verification"));
  await same(bench, "closed for enforcement without a look at the wallet", 200, broken, closed(2), "back");
  await everywhere(`ALTER TABLE ${away}_away RENAME TO ${away}`);
  await bench.sync();
  for (const of of [empty, spent, owing, left, arrived]) await compare.same(`${of} after all`, 200, at(one(of), staff));
}
