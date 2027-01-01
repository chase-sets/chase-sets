import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { keysOf, logOf, sameKept, throwAway } from "./agent-call-logs";
import { busy, call, expected, same, told, wrong } from "./agent-calls";
import { lacking } from "./agent-carts";
import { forget, sameKeys } from "./agent-kept-keys";
import { internal, invalid, is } from "./agent-reads";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Script } from "./carrier";
import {
  ends,
  events,
  held,
  holdStream,
  kept as keptOfCheckouts,
  later,
  over,
  released,
  stored,
  streamOf,
} from "./checkout-cancels";
import { level } from "./checkout-entry";
import { holdOf, seller } from "./checkout-entry-fixtures";
import { sessionId } from "./checkout-fixtures";
import { asked, corrected, delivery, says } from "./checkout-session-addresses";
import { cancelled, fact, ordered } from "./checkout-sessions";
import { strike } from "./collections-failures";
import { Comparison, isIn, type Answer, type Answers, type Ask, type Door } from "./compare";
import { sides } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { blocking, committing, inserted, waiting } from "./identity-attempts";
import { contextOf, event } from "./inventory-stock";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;

const select = "checkout.select-saved-address";
const giveUp = "checkout.cancel-session";
/** What somebody agrees to, in the words of each. */
const sentences = { [select]: "Select Saved Address.", [giveUp]: "Cancel Checkout Session." } as const;
type Change = keyof typeof sentences;
const tools = [select, giveUp] as const;
const sent = "checkout.session.shipping-address-set";
const doors = ["front", "back"] as const satisfies readonly Door[];
const relay = { relayed: true };

const noAddress = "Saved shipping address not found.";
const notSure = "Confirm the suggested shipping address before continuing.";
const noTry = "dryRun is not supported for checkout cart MCP writes yet.";
const notTheirs = "MCP tool accountId must match the authenticated actor account.";
const movedOn = "Expected stream version does not match current version.";
const tooFar = "This checkout already created orders or started payment, so cancel it from your purchases instead.";
const uncertain = "We couldn't hold the stock for this checkout just now. Nothing was ordered. Try again in a moment.";
const unheld = "That didn't work. Check your checkout, then try again.";
/** What only the TypeScript API says of a hold, beside the words its own route and the native host have for a buyer. */
const reworded = [
  ["API error 404", unheld],
  ["Checkout reservation release is unavailable.", uncertain],
] as const;
const inOurs = (text: string) => reworded.reduce((all, [theirs, ours]) => all.replaceAll(theirs, ours), text);
const ofHolds = { told: (answer: Answer) => inOurs(told(answer)) };
const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const inProgress = "A matching MCP tool call is already in progress. Retry later.";
const otherArguments = "Idempotency key was already used with different MCP tool arguments.";

let keys = 0;
/** A key nobody has used. */
const key = () => `checkout key ${(keys += 1)}`;
const mine = { buyerAccountId: accounts.owner };
const ofOwner = { caller: accounts.owner };

const home = {
  recipient_name: "Marlow Tidewell",
  company: null,
  line1: "12 Lantern St",
  line2: "Unit 4",
  city: "Springfield",
  state: "IL",
  postal_code: "62701",
  country: "US",
  phone: null,
  email: null,
};
/** Addresses by what is special about each. */
const saved = {
  home: {},
  whole: { company: "Tidewell & Co", phone: "5550100188", email: "Marlow@Example.TEST", is_default: true },
  spaced: { recipient_name: " Marlow ", line1: " 12 Lantern St ", state: "il", country: "us", company: " " },
  box: { line1: "P.O. Box 12" },
  territory: { state: "PR" },
  abroad: { country: "CA" },
  nobodys: { recipient_name: " " },
  archived: { is_archived: true },
  theirs: { account_id: accounts.stranger },
} as const satisfies Readonly<Record<string, Row>>;
type Saved = keyof typeof saved;
const addressId = (name: Saved) => id("adr", 801 + Object.keys(saved).indexOf(name));

const given = (tool: Change, n: number, change: Row = {}): Row => ({
  accountId: accounts.owner,
  sessionId: sessionId(n),
  ...(tool === select ? { shippingAddressId: addressId("home") } : {}),
  idempotencyKey: key(),
  confirmed: true,
  confirmationText: sentences[tool],
  ...change,
});
const asks = (bench: Bench, tool: Change, n: number, change: Row = {}, caller: CallerName = "owner") =>
  call(tool, given(tool, n, change), bench.fixture.callers[caller].headers);
/** A checkout of the owner that nothing has come of. */
const open = (bench: Bench, n: number, change: Row = {}) => stored(bench, n, { ...mine, ...change });

/**
 * Both answer the same, which says `wanted`: null for a change that is made, and nothing for a refusal in any words.
 * `more` events are then stored of it. Whoever asks again under its key is told the same, and nothing more is stored.
 */
async function change(
  bench: Bench,
  name: string,
  tool: Change,
  n: number,
  wanted: string | null | undefined,
  { more = wanted === null ? 1 : 0, given: also = {} }: Readonly<{ more?: number; given?: Row }> = {},
) {
  const kind = tool === select ? sent : over;
  const count = () => events(bench, "native", streamOf(n), kind);
  const before = await count();
  const ask = asks(bench, tool, n, also);
  const answers = await same(bench.compare, name, 200, ask, tool === giveUp ? ofHolds : {});
  if (wanted !== undefined) expected(bench, name, answers, wanted);
  else if (!wrong(answers) || wrong(answers)!.startsWith(internal)) bench.compare.note(name, `says ${wrong(answers)}`);
  is(bench, `${name}: its events`, (await count()) - before, more);
  const again = await same(bench.compare, `${name}, again`, 200, ask, { door: "back", ...ofHolds });
  is(bench, `${name}, again: what is told`, told(again.native), told(answers.native));
  is(bench, `${name}, again: its events`, (await count()) - before, more);
  // What was not stored took a place all the same.
  await level(bench);
  return answers;
}

/** Each call is a row that is kept, and so is its key if it came that far. */
async function keptOf(bench: Bench, name: string, calls: number, keys: number) {
  const control = bench.databases.control();
  for (const words of reworded) {
    await control.query(`UPDATE ${logOf("typescript")} SET reason = $2 WHERE reason = $1`, [...words]);
    await control.query(
      `UPDATE ${keysOf("typescript")} SET response = replace(response::text, $1, $2)::jsonb
        WHERE strpos(response::text, $1) > 0`,
      [...words],
    );
  }
  await sameKept(bench, `what was kept of ${name}`, calls);
  await sameKeys(bench, `the keys of ${name}`, keys);
}

export async function everybody(bench: Bench) {
  const { compare, databases, fixture } = bench;
  await level(bench);
  says(bench);
  for (const side of sides)
    for (const [name, its] of Object.entries(saved))
      await insert(databases.on(side, "checkout"), "checkout_ship_from_addresses", {
        shipping_address_id: addressId(name as Saved),
        account_id: accounts.owner,
        label: name,
        updated_at: ago(day),
        ...home,
        ...its,
      });
  const shared = await open(bench, 801);
  for (const [index, [name, { headers, may }]] of Object.entries(fixture.callers).entries()) {
    const own = await open(bench, 810 + index);
    const status = may === null || lacking["orders.manage"].includes(name) ? 401 : 200;
    for (const accountId of [accounts.stranger, accounts.owner])
      for (const tool of tools) {
        const its = `${tool} of ${accountId} for ${name}`;
        const ask = call(tool, given(tool, tool === select ? shared : own, { accountId }), headers);
        const answers = await same(compare, its, status, ask);
        if (name === "owner") expected(bench, its, answers, accountId === accounts.owner ? null : notTheirs);
        if (may !== null && !may.includes("orders.manage"))
          is(bench, `${its} is refused`, wrong(answers)?.startsWith("Missing required"), true);
      }
  }
  await level(bench);
  const often = sides.map((side) => bench.carriers![side].asked().length);
  is(bench, "how often the carrier was asked by everybody", often[1], often[0]);
  await keptOf(bench, "every caller", 60, 8);
}

/** What is refused before a checkout is looked at, and in which order. */
export async function misfits(bench: Bench) {
  const { compare, fixture } = bench;
  says(bench);
  const n = await open(bench, 851);
  const { headers } = fixture.callers.owner;
  for (const tool of tools) {
    const fits = given(tool, n);
    for (const args of [
      undefined,
      null,
      [],
      {},
      { ...fits, accountId: 5 },
      { ...fits, sessionId: undefined },
      { ...fits, idempotencyKey: undefined },
      { ...fits, confirmationText: undefined },
      { ...fits, dryRun: "true" },
      { ...fits, shippingAddressId: null },
      { ...fits, address: {} },
    ]) {
      const its = `${tool} given ${JSON.stringify(args)}`;
      const answers = await same(compare, its, 200, call(tool, args, headers));
      is(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
  }
  is(bench, "the events of what does not fit", await events(bench, "native", streamOf(n), sent), 0);
  const notSession = "sessionId must start with chk_.";
  for (const tool of tools)
    for (const [name, also, words] of [
      ["without a yes", { confirmed: false, idempotencyKey: "" }, "Confirmation is required for this MCP tool."],
      [
        "with another sentence",
        { confirmationText: "Do." },
        `Confirmation text must exactly match '${sentences[tool]}'.`,
      ],
      ["with an empty key", { idempotencyKey: " " }, "An idempotency key is required for this MCP tool."],
      ["as a try for another", { dryRun: true, accountId: accounts.stranger }, notTheirs],
      ["as a try for another checkout", { dryRun: true, sessionId: "one" }, noTry],
      ["for no checkout", { sessionId: " " }, undefined],
      [
        "for an Order",
        { sessionId: id("ord", 1), ...(tool === select ? { shippingAddressId: "home" } : {}) },
        notSession,
      ],
      ["for a checkout nobody began", { sessionId: sessionId(899) }, undefined],
    ] as const)
      await change(bench, `${tool} ${name}`, tool, n, words, { given: also });
  for (const [name, address, words] of [
    ["an address that is an account", accounts.owner, "shippingAddressId must start with adr_."],
    ["an address of no name", " ", undefined],
    ["an address nobody saved", id("adr", 899), noAddress],
    ["an address that is archived", addressId("archived"), noAddress],
    ["an address of another", addressId("theirs"), noAddress],
  ] as const) {
    await change(bench, name, select, n, words, { given: { shippingAddressId: address } });
    const nowhere = { shippingAddressId: address, sessionId: sessionId(899) };
    await change(bench, `${name}, for no checkout`, select, n, words, { given: nowhere });
  }
  // Where a checkout is sent is asked before the checkout is looked up.
  asked(bench, "the addresses of misfits", 1);
  await change(bench, "an address in spaces", select, n, null, {
    given: { shippingAddressId: ` ${addressId("home")} `, sessionId: ` ${sessionId(n)} ` },
  });
  asked(bench, "an address in spaces", 1);
  await keptOf(bench, "misfits", 60, 15);
}

/** An agent is not asked which of two ways an address is meant: it is told to let the buyer say so. */
export async function doubted(bench: Bench) {
  const { compare, sync, at } = bench;
  await level(bench);
  const n = await open(bench, 852);
  says(bench);
  const choose = (name: string, which: Saved, wanted: string | null | undefined) =>
    change(bench, name, select, n, wanted, { given: { shippingAddressId: addressId(which) } });
  await choose("an address", "home", null);
  await choose("an address once more", "home", null);
  await choose("an address with all there is", "whole", null);
  await choose("an address in spaces and small letters", "spaced", null);
  await compare.same("the checkout", 200, at(`/account/checkout-sessions/${sessionId(n)}`, "owner"));
  asked(bench, "addresses that are right", 4);
  for (const which of ["box", "territory", "abroad", "nobodys"] as const)
    await choose(`an address that is ${which}`, which, undefined);
  // What is not served is known once the carrier has read the address.
  asked(bench, "addresses nothing is sent to", 3);
  const cases: readonly (readonly [string, Script, string | null | undefined])[] = [
    ["another way to write it", corrected, notSure],
    ["a post office box", { address: { more: { street1: "PO Box 7", ...delivery(true) } } }, notSure],
    ["an error", { address: { status: 500, body: "{" } }, null],
    ["silence", { address: { hangsUp: true } }, null],
    ["nothing", { address: { body: null } }, null],
    ["doubts", { address: { more: delivery(false, "Try later", " ") } }, null],
    ["that nothing arrives there", { address: { more: delivery(false, "Undeliverable") } }, undefined],
  ];
  for (const [name, script, wanted] of cases) {
    says(bench, script);
    await choose(`a carrier that says ${name}`, "home", wanted);
  }
  asked(bench, "whatever it says", cases.length);
  says(bench);
  await sync();
  await compare.same("its page", 200, at(`/account/checkout-sessions/${sessionId(n)}`, "owner"));
  await level(bench);
  await keptOf(bench, "what the carrier says", 20, 14);
}

const paid = fact("payment-started", { paymentId: id("pay", 801), recordedAt: later });
const offered = fact("offer-submitted", { offerId: id("ofr", 801), recordedAt: later });
const ofOffer = { sourceType: "offer-intent" };

/** How far a checkout is decides whether an agent may still change it. */
export async function states(bench: Bench) {
  await level(bench);
  says(bench);
  for (const [n, name, begun, more, chosen, ended] of [
    [861, "that is open", {}, [], null, null],
    [862, "with a quote", { fulfillmentPreviewRevision: "r1", fulfillmentPreviewSnapshot: {} }, [], null, null],
    [863, "that is cancelled", {}, [cancelled()], undefined, null],
    [864, "that is ordered", {}, [ordered()], undefined, tooFar],
    // A payment alone leaves the address open. What is paid has Orders, which close it.
    [865, "that is paid", {}, [paid], null, tooFar],
    [866, "for an Offer", ofOffer, [], null, null],
    [867, "whose Offer is made", ofOffer, [offered], undefined, tooFar],
    [868, "of another", { buyerAccountId: accounts.stranger }, [], undefined, undefined],
    [869, "under another name", { sessionId: sessionId(898) }, [], undefined, undefined],
  ] as const) {
    await stored(bench, n, { ...mine, ...begun }, more);
    await change(bench, `the address of a checkout ${name}`, select, n, chosen);
    const wasOver = name === "that is cancelled";
    await change(bench, `the end of a checkout ${name}`, giveUp, n, ended, wasOver ? { more: 0 } : {});
    const after = name === "that is paid" ? null : undefined;
    await change(bench, `the address of a checkout ${name}, afterwards`, select, n, after);
    await change(bench, `the end of a checkout ${name}, once more`, giveUp, n, ended, { more: 0 });
  }
  for (const side of sides) bench.carriers![side].asked();
  await keptOf(bench, "states", 60, 30);
}

/** The stock that is held for a checkout is let go before it is over. */
export async function ended(bench: Bench) {
  const { sync } = bench;
  await level(bench);
  const lapsed = { until: "2026-12-20T10:15:00.000Z" };
  const holds = (answers: Answers) =>
    answers.native.json<{ result: { structuredContent?: { releasedReservationIds?: readonly string[] } } }>().result
      .structuredContent?.releasedReservationIds;
  const reason = { reason: "The buyer found it elsewhere." };
  for (const [n, name, kept, more, wanted, releases] of [
    [871, "with a hold", [{}], [], null, 1],
    [872, "with two", [{ quantity: 2 }, {}], [], null, 1],
    [873, "whose hold lapsed", [lapsed], [], null, 1],
    [874, "whose hold has ended", [{ ...lapsed, isOver: true }], [], null, 0],
    [875, "with a hold that is ordered", [{}], [ordered()], tooFar, 0],
  ] as const) {
    await held(bench, n, kept, { ...ofOwner, more });
    const answers = await change(bench, `a checkout ${name}`, giveUp, n, wanted, { given: reason });
    const ids = kept.map((_, at) => holdOf(n, at + 1));
    is(bench, `a checkout ${name}: its holds`, holds(answers), wanted === null ? ids : undefined);
    await ends(bench, `a checkout ${name}`, n, releases, Number(wanted === null));
  }
  // Inventory's list does not show the hold yet, so nothing is let go and the checkout stays.
  await held(bench, 876, [{}], { ...ofOwner, isSeen: false });
  await change(bench, "a checkout before its hold is seen", giveUp, 876, unheld);
  await ends(bench, "a checkout before its hold is seen", 876, 0, 0);
  await sync("inventory");
  await change(bench, "a checkout once its hold is seen", giveUp, 876, null);
  await ends(bench, "a checkout once its hold is seen", 876, 1, 1);
  await level(bench);
  await keptOf(bench, "ends", 14, 7);
}

/** Whoever changes a checkout at the same moment is first. */
export async function overtaken(bench: Bench) {
  const { compare, databases } = bench;
  await level(bench);
  says(bench);
  for (const [index, tool] of tools.entries()) {
    const n = await open(bench, 881 + index);
    const name = `${tool} behind another change`;
    const meanwhile = event("checkout.session.reservations-recorded", { reservations: [], recordedAt: later });
    await blocking(
      bench,
      async (client, side) => {
        const store = createPostgresEventStore({ pool: databases.on(side, "checkout") });
        const append = { streamId: streamOf(n), expectedVersion: 1, context: contextOf(seller.usual) };
        await store.appendToStreamsInTransaction(client, [{ ...append, events: [meanwhile] }]);
      },
      async (free) => {
        const waits = same(compare, name, 200, asks(bench, tool, n));
        await waiting(bench, "checkout");
        await free();
        expected(bench, name, await waits, movedOn);
      },
      "checkout",
    );
    await level(bench);
    await change(bench, `${name}, under another key`, tool, n, null);
  }
  for (const side of sides) bench.carriers![side].asked();
  await keptOf(bench, "who came second", 6, 4);
}

/** What is left to the TypeScript API, call by call, and what a key stands for at either. */
export async function settings(bench: Bench) {
  const { compare, restart } = bench;
  await level(bench);
  says(bench);
  const session = "/api/marketplace/account/checkout-sessions/{sessionId}";
  for (const [index, [name, its, left]] of (
    [
      ["without an account at the carrier", { EASYPOST_API_KEY: "" }, [select]],
      ["with addresses left", { PLATFORM_API_NATIVE_EXCEPT: `POST ${session}/shipping-address` }, [select]],
      ["with ends left", { PLATFORM_API_NATIVE_EXCEPT: `POST ${session}/cancel` }, [giveUp]],
      ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "checkout:writes" }, tools],
    ] as const satisfies readonly (readonly [string, Row, readonly Change[]])[]
  ).entries()) {
    const n = await open(bench, 885 + index);
    const made: (readonly [string, Ask, Answers])[] = [];
    await restart(its);
    for (const tool of tools) {
      const ask = asks(bench, tool, n);
      const title = `${tool} ${name}`;
      const answers = await same(compare, title, 200, ask, left.some((it) => it === tool) ? relay : {});
      expected(bench, title, answers, null);
      made.push([title, ask, answers]);
    }
    await restart();
    for (const [title, ask, answers] of made) {
      const again = await same(compare, `${title}, again here`, 200, ask);
      is(bench, `${title}, again here`, told(again.native), told(answers.native));
    }
    await ends(bench, name, n, 0, 1);
    await level(bench);
  }
  asked(bench, "addresses at either host", 4);
  await keptOf(bench, "either host", 16, 8);
}

/** Whatever fails on the way may have been stored, so the key stays taken. A hold nobody could let go of is a refusal. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  await level(bench);
  says(bench);
  const n = await held(bench, 891, [{}], ofOwner);
  for (const [context, table, tool, isKnown] of [
    ["checkout", "event_store_events", select, false],
    ["checkout", "checkout_ship_from_addresses", select, false],
    ["checkout", "event_store_events", giveUp, false],
    ["inventory", "event_store_events", giveUp, true],
  ] as const) {
    const everywhere = async (sql: string) => {
      for (const side of sides) await databases.on(side, context).query(sql);
    };
    const name = `${tool} without ${table} of ${context}`;
    const ask = asks(bench, tool, n);
    await everywhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    const answers = await same(compare, name, 200, ask, isKnown ? ofHolds : {});
    await everywhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    expected(bench, name, answers, isKnown ? uncertain : `${internal} ${unknown}`);
    for (const door of doors) {
      const again = await same(compare, `${name}, ${door}`, 200, ask, { door, ...(isKnown ? ofHolds : {}) });
      expected(bench, `${name}, ${door}`, again, isKnown ? uncertain : inProgress);
    }
    const other = { ...given(tool, 899), idempotencyKey: `checkout key ${keys - 1}` };
    const { headers } = bench.fixture.callers.owner;
    const answered = await same(compare, `another under its key, ${name}`, 200, call(tool, other, headers));
    expected(bench, `another under its key, ${name}`, answered, otherArguments);
  }
  await ends(bench, "a checkout after failures", n, 0, 0);
  await level(bench);
  await change(bench, "an address once all is there", select, n, null);
  await change(bench, "an end once all is there", giveUp, n, null);
  await ends(bench, "a checkout once all is there", n, 1, 1);
  for (const side of sides) bench.carriers![side].asked();
  await keptOf(bench, "failures", 14, 6);
}

/** Everything stored on both sides. */
export const kept = keptOfCheckouts;

/** While nobody may check out an agent chooses no address, whatever else is wrong. It may still give up. */
export async function closed(bench: Bench) {
  await level(bench);
  const n = await held(bench, 895, [{}], ofOwner);
  const api = await startTypeScriptApi(bench.databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const ports = { typescript: { front: api.port, back: api.port }, native: { front: port, back: port } };
    const compare = new Comparison(() => ports, false);
    const body = { shippingAddress: {} };
    const route = bench.at(`/account/checkout-sessions/${sessionId(n)}/shipping-address`, "owner", {
      method: "POST",
      body,
    });
    await compare.same("the route while it is closed", 503, route);
    compare.settle();
    for (const [name, also, words] of [
      ["an address", {}, "checkout_closed"],
      ["an address for a try", { dryRun: true }, "checkout_closed"],
      ["an address for no checkout", { sessionId: "one" }, "checkout_closed"],
      ["an address of another", { accountId: accounts.stranger }, notTheirs],
    ] as const) {
      const its = `${name} while it is closed`;
      expected(bench, its, await alone(bench, its, asks(bench, select, n, also)), words);
    }
    asked(bench, "an address while it is closed", 0);
    expected(
      bench,
      "an end while it is closed",
      await alone(bench, "an end while it is closed", asks(bench, giveUp, n)),
      null,
    );
    is(bench, "the cancels while it is closed", await events(bench, "native", streamOf(n), over), 1);
  } finally {
    await api.close();
    await bench.restart();
    await throwAway(bench);
    await forget(bench);
  }
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key changes a checkout once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  const { databases } = bench;
  await level(bench);
  says(bench);
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });
  const times = (one: () => Ask) => Array.from({ length: 8 }, one);
  const others = (answers: readonly Answer[], ...known: string[]) =>
    answers
      .map(words)
      .filter((it) => it !== null && !known.includes(it))
      .join();
  // A host that was killed gives back none of its places for a while.
  const freed = () => databases.control().query("DELETE FROM platform_realtime_stream_leases");

  const n = await held(bench, 901, [{}, {}], ofOwner);
  const one = asks(bench, select, n);
  const once = await atOnce(
    bench,
    "one key many times",
    [200],
    times(() => one),
  );
  is(bench, "what else is told of one key", others(once, inProgress), "");
  is(bench, "the addresses of one key", await events(bench, "native", streamOf(n), sent), 1);
  const ending = times(() => asks(bench, giveUp, n));
  const all = await atOnce(bench, "many ends under keys of their own", [200], ending);
  is(bench, "what else is told of many ends", others(all, movedOn, uncertain, busy), "");
  expected(bench, "an end after many", await alone(bench, "an end after many", asks(bench, giveUp, n)), null);
  is(bench, "the cancels of many", await events(bench, "native", streamOf(n), over), 1);
  for (const nth of [1, 2])
    is(bench, `the releases of many, ${nth}`, await events(bench, "native", holdStream(n, nth), released), 1);

  for (const [n, name, tool, where, write, isStored] of [
    [911, "before an address is stored", select, "checkout", inserted(sent), false],
    [912, "as an address is stored", select, "checkout", committing(sent), true],
    [913, "before a hold is let go", giveUp, "inventory", inserted(released), false],
    [914, "as a hold is let go", giveUp, "inventory", committing(released), true],
    [915, "before a checkout is over", giveUp, "checkout", inserted(over), false],
    [916, "as a checkout is over", giveUp, "checkout", committing(over), true],
  ] as const) {
    await freed();
    await held(bench, n, [{}], ofOwner);
    const kind = tool === select ? sent : over;
    const ask = asks(bench, tool, n);
    await strike(bench, where, name, ask, write, isStored);
    await freed();
    const isMade = where === "checkout" && isStored;
    is(bench, name, await events(bench, "native", streamOf(n), kind), Number(isMade));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, ask, door), wanted);
      await databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    // Under another key it goes on from where it was.
    const next = `${name}, under another key`;
    expected(bench, next, await alone(bench, next, asks(bench, tool, n)), null);
    const made = tool === select && isMade ? 2 : 1;
    is(bench, `${next}: its events`, await events(bench, "native", streamOf(n), kind), made);
    if (tool === giveUp) is(bench, `${next}: its releases`, await events(bench, "native", holdStream(n), released), 1);
  }
  await throwAway(bench);
  await forget(bench);
}

/** No log holds a key, a secret, a sentence or where somebody lives. */
export async function logs({ carriers, compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, "checkout key", "Marlow", "Lantern", "62701", "found it elsewhere"])
      compare.note(name, isIn(text, one) ? `holds ${one.slice(0, 12)}` : null);
  for (const side of sides) {
    const { strangers } = carriers![side];
    compare.note(`the carrier of ${side}`, strangers.length ? `was asked without its key: ${strangers}` : null);
  }
}
