import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { allowing, knownSince, startedAt } from "./added-money";
import { agreedAll, agreedTo, current, inForce, notAgreed, type Said } from "./agreements";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { inputs, orderId, payment, retried, retryOf } from "./payments-fixtures";
import { expected, unread } from "./payments-reads";
import { tellWallet, walletOf, type WalletEvent } from "./settlement-wallets";
import { ago, day, hour } from "./times";

export const status = "/account/checkout/status";
export const preview = "/account/checkout/preview-status";
export const recovery = "/account/checkout/recovery";

type Query = Readonly<Record<string, string>>;
const asked = (path: string, orders: readonly number[], more: Query = {}) =>
  `${path}?${new URLSearchParams([...orders.map((n) => ["orderId", orderId(n)]), ...Object.entries(more)])}`;

type Quote = Readonly<{ payment_method_category: string; marketplace_checkout_fee_amount: string }>;
type Status = Readonly<{
  amount: string;
  marketplace_checkout_fee: Quote;
  payment_method_quotes: readonly Quote[];
  unavailable_reasons: readonly string[];
}>;
export const feesOf = (answer: Answer) =>
  answer.json<Status>().payment_method_quotes.map((quote) => quote.marketplace_checkout_fee_amount);

const nothing = "no-payable-order-balance";
const terms = "wallet-terms-not-accepted";

/** What is refused, and in which words. */
async function refused({ compare, at }: Bench, name: string, path: string, code: string, message: string) {
  const { native } = await compare.same(name, 400, at(path, "owner"));
  if (native.status !== 400) return;
  const { error } = native.json<Readonly<{ error: Readonly<{ code: string; message: string }> }>>();
  const told = `${error.code} ${error.message}`;
  compare.note(name, told === `${code} ${message}` ? null : `says ${told}`);
}

export async function costs(bench: Bench) {
  const { compare, at } = bench;
  const { pictured, plain } = inputs;
  const told = async (name: string, path: string, amount: string, reasons: readonly string[] = [], by?: CallerName) => {
    const { native } = await compare.same(name, 200, at(path, by ?? "owner"));
    expected(bench, name, native, () => native.json<Status>().amount, amount);
    expected(bench, name, native, () => native.json<Status>().unavailable_reasons, reasons);
    return native;
  };

  const none = [nothing];
  for (const [amount, right] of [
    ["0.01", "0.01"],
    ["17.97", "17.97"],
    [" 12.5 ", "12.50"],
    ["\ufeff7", "7.00"],
    ["007", "7.00"],
    ["9000000000.00", "9000000000.00"],
    ["0", "0.00"],
    ["0.00", "0.00"],
  ] as const) {
    const path = asked(preview, [], { amount });
    await told(`a checkout of ${amount}`, path, right, right === "0.00" ? none : []);
  }
  await told("a checkout of nothing named", preview, "0.00", none);
  await told("the first amount counts", `${preview}?amount=1&amount=2`, "1.00");
  for (const amount of [
    "",
    " ",
    "-0",
    "-1",
    "+1",
    "1.001",
    "1.",
    ".5",
    "1e2",
    "0x1",
    "1,5",
    "NaN",
    "\uff11",
    "10000000000",
  ]) {
    const path = asked(preview, [], { amount });
    await refused(
      bench,
      `a checkout of "${amount}"`,
      path,
      "validation_failed",
      "Checkout amount must be a valid decimal.",
    );
  }
  // The fee is more than money can be.
  await compare.same("the largest checkout", 500, at(asked(preview, [], { amount: "9999999999.99" }), "owner"));

  for (const [paymentMethodCategory, right] of [
    ["card", "card"],
    ["bank-account", "bank-account"],
    ["bank_account", "bank-account"],
    [" bank ", "bank-account"],
    ["platform-credit", "platform-credit"],
    ["platform_credit", "platform-credit"],
    ["credit", "platform-credit"],
    ["Bank", "card"],
    ["", "card"],
    ["cash", "card"],
  ] as const)
    for (const amount of ["20", "0"]) {
      const name = `${amount} by "${paymentMethodCategory}"`;
      const native = await told(
        name,
        asked(preview, [], { amount, paymentMethodCategory }),
        `${amount}.00`,
        amount === "0" ? none : [],
      );
      const chosen = () => native.json<Status>().marketplace_checkout_fee.payment_method_category;
      expected(bench, name, native, chosen, amount === "0" ? "platform-credit" : right);
    }
  await told("a currency in capitals", asked(preview, [], { amount: "1", currencyCode: " USD " }), "1.00");

  await told("one order", asked(status, [plain]), "17.97");
  await told("two orders", asked(status, [plain, pictured]), "35.94");
  await told("one order twice", asked(status, [plain, plain]), "17.97");
  await told("orders by the other name", `${status}?orderIds=${orderId(plain)},%20${orderId(pictured)},`, "35.94");
  await told("a guest's order", asked(status, [inputs.ofGuest]), "17.97", [], "checkout guest");
  await compare.same("the largest order", 500, at(asked(status, [inputs.largest]), "owner"));
  await compare.same("more than money can be", 500, at(asked(status, [inputs.largest, inputs.largestToo]), "owner"));

  const odd = { currencyCode: "eur", requestedBalanceCreditAmount: "x" };
  const dollars = "Only USD payments are supported.";
  const credit = "Balance credit amount must be a valid decimal.";
  const unfit = (n: number, as: string) => `Order ${orderId(n)} is not eligible for payment in status ${as}.`;
  const absent = (n: number) => `Order ${orderId(n)} was not found.`;
  for (const [name, orders, more, code, message] of [
    ["no order", [], {}, "validation_failed", "Payments must include at least one order."],
    ["no order, in euros", [], odd, "validation_failed", "Payments must include at least one order."],
    ["an order nobody made", [9_999], {}, "order_input_not_ready", absent(9_999)],
    ["an order of another", [plain, inputs.ofStranger], {}, "order_input_not_ready", absent(inputs.ofStranger)],
    [
      "an order that waits",
      [inputs.waiting],
      {},
      "order_not_payment_ready",
      unfit(inputs.waiting, "pending-reservation"),
    ],
    ["an order that is paid", [inputs.paid], {}, "validation_failed", unfit(inputs.paid, "paid")],
    ["the first that is not fit", [inputs.paid, 9_999], {}, "validation_failed", unfit(inputs.paid, "paid")],
    ["an order for nothing", [inputs.free], {}, "validation_failed", "Order total must be greater than zero."],
    ["a negative order", [inputs.negative], {}, "validation_failed", "Order total must be a valid decimal."],
  ] as const satisfies readonly (readonly [string, readonly number[], Query, string, string])[]) {
    await refused(bench, `the cost of ${name}`, asked(status, orders, more), code, message);
    // It tells one code for all.
    await refused(bench, `a retry of ${name}`, asked(recovery, orders, more), "validation_failed", message);
  }
  for (const [name, more, message] of [
    ["in euros", { currencyCode: "eur" }, dollars],
    ["in no currency", { currencyCode: "" }, dollars],
    ["in euros, with odd credit", odd, dollars],
    ["with odd credit", { requestedBalanceCreditAmount: "x" }, credit],
    ["with no credit", { requestedBalanceCreditAmount: "" }, credit],
    ["with less than no credit", { requestedBalanceCreditAmount: "-1" }, credit],
  ] as const satisfies readonly (readonly [string, Query, string])[])
    for (const path of [preview, status, recovery])
      await refused(
        bench,
        `${path} ${name}`,
        asked(path, path === preview ? [] : [plain], more),
        "validation_failed",
        message,
      );
  // Which of two reasons is told.
  await refused(
    bench,
    "a paid order in euros",
    asked(status, [inputs.paid], odd),
    "validation_failed",
    unfit(inputs.paid, "paid"),
  );
  await refused(
    bench,
    "a retry of a paid order in euros",
    asked(recovery, [inputs.paid], odd),
    "validation_failed",
    dollars,
  );
  await refused(
    bench,
    "an odd amount in euros",
    asked(preview, [], { ...odd, amount: "x" }),
    "validation_failed",
    "Checkout amount must be a valid decimal.",
  );
}

type Recovery = Readonly<{ recovery_reference_id: string; can_recover: boolean; recommended_action: string }>;

export async function retries(bench: Bench) {
  const { compare, at } = bench;
  const { pictured, plain } = inputs;
  const bank = { paymentMethodCategory: "bank" };
  for (const [name, orders, more, reference, action] of [
    [
      "the third try",
      [pictured],
      {},
      `${retryOf([pictured])}:after:${payment(retried.cancelled)}`,
      "use-existing-payment",
    ],
    ["a try that failed", [plain], {}, `${retryOf([plain])}:after:${payment(retried.failedAlone)}`, "start-payment"],
    ["a try that only began", [pictured, plain], {}, retryOf([plain, pictured]), "use-existing-payment"],
    ["the same orders the other way", [plain, pictured], {}, retryOf([plain, pictured]), "use-existing-payment"],
    ["a try without events", [plain], bank, retryOf([plain], "bank-account"), "start-payment"],
    [
      "a try of another",
      [plain],
      { paymentMethodCategory: "credit" },
      retryOf([plain], "platform-credit"),
      "start-payment",
    ],
    ["no try", [pictured], bank, retryOf([pictured], "bank-account"), "start-payment"],
    [
      "no try with credit",
      [pictured],
      { requestedBalanceCreditAmount: " 1.5" },
      retryOf([pictured], "card", "1.50"),
      "start-payment",
    ],
  ] as const satisfies readonly (readonly [string, readonly number[], Query, string, string])[]) {
    const { native } = await compare.same(name, 200, at(asked(recovery, orders, more), "owner"));
    const shown = () => {
      const one = native.json<Recovery>();
      return [one.recovery_reference_id, one.can_recover, one.recommended_action];
    };
    expected(bench, name, native, shown, [reference, true, action]);
  }
  const odd = asked(recovery, [plain], { requestedBalanceCreditAmount: "7" });
  await unread(bench, "a try nobody can read", at(odd, "owner"));
}

type Event = readonly [kind: string, payload: JsonObject];

/** The owner's wallet, as both sides have it. */
function purseOf({ databases }: Bench) {
  const account = accounts.owner;
  const when = ago(hour);
  const everywhere = async (sql: string, values: readonly unknown[]) => {
    for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
  };
  const wallet = async (available: string, prepaid = "0.00") => {
    for (const table of ["settlement_wallet_spend_holds", "settlement_wallet_pages"])
      await everywhere(`DELETE FROM ${table} WHERE account_id = $1`, [account]);
    for (const side of sides)
      await insert(databases.on(side, "settlement"), "settlement_wallet_pages", {
        account_id: account,
        currency_code: "usd",
        pending_balance_amount: "100.00",
        available_balance_amount: available,
        prepaid_balance_amount: prepaid,
        total_credited_amount: "0.00",
        total_debited_amount: "0.00",
        opened_at: when,
        updated_at: when,
      });
  };
  const hold = async (n: number, amount: string, prepaid = "0.00", state = "active", of: string = account) => {
    for (const side of sides)
      await insert(databases.on(side, "settlement"), "settlement_wallet_spend_holds", {
        hold_id: id("wsh", n),
        account_id: of,
        amount,
        prepaid_amount: prepaid,
        currency_code: "usd",
        status: state,
        placed_at: when,
        updated_at: when,
      });
  };
  return { everywhere, wallet, hold };
}

/** While nobody agreed to the Terms of Service in force no balance is spent, and who asks for it is told so. */
export async function balances(bench: Bench) {
  const { compare, at, databases } = bench;
  const { everywhere, wallet, hold } = purseOf(bench);
  const account = accounts.owner;
  const stream = `settlement.wallet-${account}`;
  const when = ago(hour);
  const told = async (name: string, reasons: readonly string[], more: Query = {}) => {
    const by = { requestedBalanceCreditAmount: "3", amount: "10", ...more };
    for (const path of [
      asked(preview, [], by),
      asked(status, [inputs.plain], by),
      asked(recovery, [inputs.pictured], by),
    ]) {
      const { native } = await compare.same(`${name}, ${path}`, 200, at(path, "owner"));
      const shown = () => {
        const answer = native.json<Status & Readonly<{ checkout_status?: Status }>>();
        return (answer.checkout_status ?? answer).unavailable_reasons;
      };
      expected(bench, `${name}, ${path}`, native, shown, reasons);
    }
  };

  await told("no wallet", []);
  await wallet("0.00");
  await told("an empty wallet", []);
  await wallet("5.00");
  await told("some money", [terms]);
  await told("some money, not asked for", [], { requestedBalanceCreditAmount: "0" });
  const free = asked(preview, [], { requestedBalanceCreditAmount: "3" });
  const { native } = await compare.same("nothing to pay with it", 200, at(free, "owner"));
  expected(bench, "nothing to pay with it", native, () => native.json<Status>().unavailable_reasons, [nothing]);
  await hold(901, "4.99");
  await hold(902, "50.00", "0.00", "released");
  await hold(903, "50.00", "0.00", "active", accounts.stranger);
  await told("a cent that is not held", [terms]);
  await hold(904, "0.01");
  await told("all of it held", []);
  await wallet("5.00");
  await hold(905, "7.00", "3.00");
  await told("held partly from money added by card", [terms]);
  await wallet("-5.00");
  await told("money owed", []);

  /** Money added by card is only told by the wallet's own events. */
  const written = async (events: readonly Event[]) => {
    await everywhere("DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, "settlement") }).appendToStream({
        streamId: stream,
        expectedVersion: "no_stream",
        context: {
          tenantId: "tnt_identity",
          audit: { performedByUserId: id("usr", 9), forAccountId: account },
        } as unknown as EventStoreContext,
        events: events.map(([kind, payload]) => ({
          eventType: `settlement.wallet.${kind}`,
          payload: { accountId: account, ...payload },
        })),
      });
  };
  const addedAt = (capturedAt: string): readonly Event[] => [
    ["opened", { currencyCode: "usd", openedAt: when }],
    [
      "prepaid-funded.v1",
      {
        fundingId: "wfp_1",
        requestedAmount: "10.00",
        feeAmount: "0.89",
        grossAmount: "10.89",
        currencyCode: "usd",
        capturedAt,
      },
    ],
  ];
  /** Longer ago than any added money waits. */
  const begun = addedAt(ago(4 * day));
  const heldAll: Event = [
    "spend-hold-placed",
    {
      holdId: "wsh_1",
      paymentId: "pmt_1",
      amount: "10.00",
      placedAt: when,
      expiresAt: null,
      prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }],
    },
  ];
  await wallet("0.00", "10.00");
  await written(begun);
  await told("money added by card", [terms]);
  await written([...begun, heldAll]);
  await told("all of the added money held", []);
  // Added money that waits pays for nothing yet, and what was earned does.
  await written(addedAt(when));
  await told("added money that waits", []);
  const earned: Event = [
    "ledger-entry-posted",
    {
      ledgerEntryId: "led_1",
      kind: "sale",
      direction: "credit",
      amount: "5.00",
      currencyCode: "usd",
      fundsStatus: "available",
      orderId: null,
      paymentId: null,
      payoutId: null,
      description: null,
      postedAt: when,
    },
  ];
  await wallet("5.00", "10.00");
  await written([...addedAt(when), earned]);
  await told("some money beside added money that waits", [terms]);
  await wallet("0.00", "10.00");
  await written(addedAt(when));
  await knownSince(bench, account, ago(60 * day));
  await startedAt(bench, account, "wfp_1", when);
  await told("added money of an account of long standing", [terms]);
  await allowing(bench, { more: 1 });
  await told("added money under limits nobody can read", []);
  await told("added money under limits nobody can read, not asked for", [], { requestedBalanceCreditAmount: "0" });
  await allowing(bench, null);
  await startedAt(bench, account, "wfp_1", null);
  await knownSince(bench, account, null);
  await written([...begun, ["nobody-knows", {}]]);
  const odd = asked(preview, [], { requestedBalanceCreditAmount: "3", amount: "10" });
  await unread(bench, "a wallet nobody can read", at(odd, "owner"), 500);
  // The native host asks for a balance only when some of it could be spent.
  const idle = at(asked(preview, [], { amount: "10" }), "owner");
  await compare.alone("a wallet nobody can read, not asked for", "native", idle, "front", 200);
  await everywhere("DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await wallet("0.00");
}

/** Once who pays agreed in the account to the Terms of Service in force, its balance pays what it is asked to. */
export async function spending(bench: Bench) {
  const { compare, at } = bench;
  const { everywhere, wallet, hold } = purseOf(bench);
  const { stream, opened, funded, posted } = walletOf(accounts.owner);
  const text = "terms-of-service";
  const total = 1_797;
  const money = (cents: number) => (cents / 100).toFixed(2);
  type Told = Status & Readonly<{ wallet_credit: Readonly<{ applied_amount: string; external_amount: string }> }>;
  /** What is applied of the credit, in cents, by each way to ask what the same amount costs. */
  const is = async (name: string, credit: string, applied: number, why: readonly string[] = [], method = "card") => {
    const by = { requestedBalanceCreditAmount: credit, paymentMethodCategory: method };
    for (const path of [
      asked(preview, [], { ...by, amount: money(total) }),
      asked(status, [inputs.plain], by),
      asked(recovery, [inputs.pictured], by),
    ]) {
      const what = `${name}, ${path}`;
      const { native } = await compare.same(what, 200, at(path, "owner"));
      const shown = () => {
        const answer = native.json<Told & Readonly<{ checkout_status?: Told }>>();
        const { wallet_credit, marketplace_checkout_fee, unavailable_reasons } = answer.checkout_status ?? answer;
        const { applied_amount, external_amount } = wallet_credit;
        return [
          applied_amount,
          external_amount,
          marketplace_checkout_fee.payment_method_category,
          unavailable_reasons.join(),
        ];
      };
      const chosen = applied === total ? "platform-credit" : method;
      expected(bench, what, native, shown, [money(applied), money(total - applied), chosen, why.join()]);
    }
  };

  await wallet("5.00");
  await agreedTo(bench, text, [{}]);
  for (const [name, kinds] of [
    ["nobody registered", []],
    ["are only registered", ["registered"]],
    ["are of an older version", ["registered", "activated"]],
    ["are not in force any more", [...current, "deactivated"]],
    ["nobody can read", [...current, "deactivated", "deactivated"]],
  ] as const satisfies readonly (readonly [string, readonly Said[]])[]) {
    await inForce(bench, text, kinds);
    await is(`terms that ${name}`, "3", 0, [terms]);
  }
  await inForce(bench, text, current);
  for (const [name, all] of notAgreed[text]) {
    await agreedTo(bench, text, all);
    await is(`terms that ${name}`, "3", 0, [terms]);
  }
  for (const [name, all] of agreedAll[text]) {
    await agreedTo(bench, text, all);
    await is(`terms that ${name}`, "3", 300);
  }
  await agreedTo(bench, text, [{}]);
  // An agent pays for whom it acts for. A colleague in the same account has to agree as well, and a guest cannot.
  for (const [caller, applied] of [
    ["agent that sells", "3.00"],
    ["manager", "0.00"],
    ["checkout guest", "0.00"],
  ] as const satisfies readonly (readonly [CallerName, string])[]) {
    const path = asked(preview, [], { amount: money(total), requestedBalanceCreditAmount: "3" });
    const { native } = await compare.same(`the balance for ${caller}`, 200, at(path, caller));
    expected(
      bench,
      `the balance for ${caller}`,
      native,
      () => native.json<Told>().wallet_credit.applied_amount,
      applied,
    );
  }
  for (const [name, credit, applied, method] of [
    ["a part", "3", 300, "card"],
    ["a part, by bank", " 3.5", 350, "bank-account"],
    ["all there is", "5.00", 500, "card"],
    ["more than there is", "17.97", 500, "card"],
    ["a cent", "0.01", 1, "card"],
    ["nothing", "0", 0, "card"],
    ["a part, by the balance", "3", 300, "platform-credit"],
  ] as const)
    await is(name, credit, applied, [], method);
  await wallet("50.00");
  for (const [name, credit, applied] of [
    ["almost all of it", "17.96", 1_796],
    ["all of it", "17.97", total],
    ["more than it costs", "20", total],
  ] as const)
    for (const method of ["card", "bank-account"]) await is(`${name}, by ${method}`, credit, applied, [], method);
  const free = asked(preview, [], { requestedBalanceCreditAmount: "3" });
  await compare.same("nothing to pay with it", 200, at(free, "owner"));

  await wallet("5.00");
  await hold(911, "4.99");
  await is("a cent that is not held", "3", 1);
  await hold(912, "0.01");
  await is("all of it held", "3", 0);
  await wallet("-5.00");
  await is("money owed", "3", 0);

  /** Money added by card is only told by the wallet's own events. */
  const written = async (events: readonly WalletEvent[]) => {
    await everywhere("DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
    await tellWallet(bench, accounts.owner, [opened, ...events]);
  };
  await wallet("0.00", "10.00");
  await written([funded("wfp_1", "10.00")]);
  await is("money added by card", "12", 1_000);
  await wallet("5.00", "10.00");
  await written([funded("wfp_1", "10.00"), posted("led_1", "credit", "5.00")]);
  await is("money added by card beside what was earned", "12", 1_200);
  await is("all of both", "17.97", 1_500);
  // Added money that waits pays for nothing yet.
  await written([funded("wfp_1", "10.00", ago(hour)), posted("led_1", "credit", "5.00")]);
  await is("added money that waits beside what was earned", "12", 500);

  await everywhere("DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await wallet("0.00");
  await is("an empty wallet", "3", 0);
  await inForce(bench, text, []);
  await agreedTo(bench, text, []);
}
