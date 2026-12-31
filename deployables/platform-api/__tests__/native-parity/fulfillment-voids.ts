import { atOnce, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import type { Script } from "./carrier";
import { strike, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";
import { noObject, refused } from "./fulfillment-choices";
import { addressWords, seedStreams, type Data } from "./fulfillment-histories";
import { attemptOf, dispatched, packageStream } from "./fulfillment-parcels";
import { did, recordOf } from "./fulfillment-picked";
import { confirmed as seeded, pays } from "./fulfillment-postage";
import { looked, opened, placed, says } from "./fulfillment-previews";
import { market, unaddressed } from "./fulfillment-ship-to";
import {
  acted,
  acting,
  applied,
  buying,
  committed,
  confirms,
  forgets,
  free,
  goesOn,
  happens,
  held,
  insured,
  lapsed,
  lapses,
  many,
  notBought,
  of,
  operations,
  post,
  rated,
  reviews,
  sale,
  sells,
  stands,
  updated,
  type Acts,
} from "./fulfillment-purchases";
import { walletOf } from "./settlement-wallets";
import { ago, hour } from "./times";

const context = "fulfillment";
/** Whose orders these are. */
const seller = accounts.recovery;
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const [invalid, unvoidable] = ["validation_failed", "not_voidable"] as const;

type Step = "check" | "void";
/** Asks about one package of a batch, by the first of its orders. */
const about = (bench: Bench, step: Step, batch: string, order: string, more: Data = {}): Ask =>
  post(bench, step, { attempt: attemptOf(batch), recordId: recordOf(order), ...more });
/** Both sides tell the same of it, and each asked its carrier that often. */
const does = (bench: Bench, name: string, ask: Ask, states: string, acts: Acts = {}) =>
  confirms(bench, name, () => ask, states, acts);

/** An order whose label is bought, in a batch of the same name. */
async function labelled(bench: Bench, name: string, record?: Data) {
  await sells(bench, name, record);
  const ask = await reviews(bench, name, of(name), 1);
  await confirms(bench, name, ask, "bought", sale(1));
}
/** What is sold although nobody hears of it, and what is not sold. */
export const [lost, failed] = [{ hangsUp: true }, { status: 500, body: "" }] as const;
/** An order whose label may have been bought. */
async function unknown(bench: Bench, name: string, buy: Script["buy"], record?: Data) {
  await sells(bench, name, record);
  const ask = await reviews(bench, name, of(name), 1);
  says(bench, { buy });
  await confirms(bench, name, ask, "checking", sale(1));
  says(bench);
}

/** Only the TypeScript API asks a channel for an address, so it gets the whole request, and nothing is done before. */
export async function unconnected(bench: Bench) {
  await placed(bench);
  const [batch, order] = ["checked by its channel's address", "checked by its channel"];
  await unaddressed(bench, order);
  await seeded(bench, batch, {
    boxes: { box: { orders: [order], purchase: { status: "ambiguous", provider_mode: "test" } } },
  });
  await bench.compare.same(batch, 200, about(bench, "check", batch, order), { relayed: true });
  acted(bench, batch, {});
}

/** What the carrier says of a label nobody has the answer for. A shipment is never sold twice, whatever it says. */
export async function checked(bench: Bench) {
  await opened(bench);
  const refund = (refund_status: string) => ({ more: { refund_status } });
  const again = { look: 2, buy: 1 };
  for (const [name, buy, script, states, acts, record] of [
    ["one that was sold", lost, {}, "bought", { look: 1 }],
    ["one that was not sold", failed, {}, "bought", again],
    ["one that is not sold again", failed, { buy: failed }, "checking", again],
    ["one that is lost again", failed, { buy: lost }, "checking", again],
    ["one that is refused by now", failed, { buy: { status: 422, body: {} } }, "checking", again],
    ["one whose price rose", failed, { look: rated("5.00") }, "checking", { look: 2 }],
    ["one whose look fails", lost, { look: failed }, "checking", { look: 1 }],
    ["one whose look is lost", lost, { look: lost }, "checking", { look: 1 }],
    ["one of another shipment", lost, { look: { more: { id: "eps_other" } } }, "checking", { look: 1 }],
    ["one that is refunded", lost, { look: refund("refunded") }, notBought, { look: 1 }],
    ["one whose refund waits", lost, { look: refund("submitted") }, "checking", { look: 1 }],
    ["one whose refund was refused", lost, { look: refund("rejected") }, "bought", { look: 1 }],
    ["one without a number", lost, { look: { more: { tracking_code: null } } }, "bought", { look: 1 }],
    [
      "one without its insurance",
      lost,
      { look: { more: { insurance: null } } },
      notBought,
      { look: 2, refund: 1 },
      insured,
    ],
    [
      "one refunded for its insurance",
      lost,
      { look: { more: { insurance: null, refund_status: "refunded" } } },
      notBought,
      { look: 1 },
      insured,
    ],
    [
      "one sold now without insurance",
      failed,
      { buy: { more: { insurance: null } } },
      notBought,
      { look: 3, buy: 1, refund: 1 },
      insured,
    ],
  ] as const satisfies readonly (readonly [string, Script["buy"], Script, string, Acts, Data?])[]) {
    await unknown(bench, name, buy, record);
    const ask = about(bench, "check", name, name);
    says(bench, script);
    await does(bench, `check of ${name}`, ask, states, acts);
    says(bench);
    // What is known by now is not asked for again, and all that is not can still be found out.
    if (states !== "checking") await does(bench, `check of ${name}, again`, ask, states);
  }
  for (const name of ["one whose look fails", "one of another shipment", "one that is lost again"])
    await does(bench, `check of ${name}, by now`, about(bench, "check", name, name), "bought", { look: 1 });

  // Nothing is bought any more for an order that has a label of its channel, and one that was sold is known.
  for (const [name, buy, states] of [
    ["labelled since, not sold", failed, "checking"],
    ["labelled since, and sold", lost, "bought"],
  ] as const) {
    await unknown(bench, name, buy);
    await happens(bench, name, [did("label-attached")]);
    await does(bench, `check of one ${name}`, about(bench, "check", name, name), states, { look: 1 });
  }
}

/** A check of a purchase in every state, whoever has it. */
export async function standing(bench: Bench) {
  await opened(bench);
  const name = "stands";
  await labelled(bench, name);
  const ask = about(bench, "check", name, name);
  const nothing = { provider_label_id: null, tracking_identifier: null, provider_result_json: null };
  for (const [state, change, states, acts] of [
    ["bought", { status: "effect-applied", ...free }, "bought", {}],
    ["paid for", { status: "provider-succeeded", ...free }, "bought", {}],
    ["paid for, by one that is gone", { status: "provider-succeeded", ...lapsed }, "bought", {}],
    ["paid for, by another", { status: "provider-succeeded", ...held }, null, {}],
    ["being bought", { status: "invoking", ...held }, null, {}],
    ["being bought for too long", { status: "invoking", ...lapsed }, "bought", { look: 1 }],
    ["perhaps bought", { status: "ambiguous", ...free }, "bought", { look: 1 }],
    ["perhaps bought, by one that is gone", { status: "ambiguous", ...lapsed }, "bought", { look: 1 }],
    ["perhaps bought, by another", { status: "ambiguous", ...held }, "checking", {}],
    ["recorded", { status: "reserved", ...nothing, ...free }, null, {}],
    ["closed", { status: "failed-safe", closed_reason: "rate-changed", ...nothing, ...free }, notBought, {}],
  ] as const satisfies readonly (readonly [string, Data, string | null, Acts])[]) {
    const what = `check of one that is ${state}`;
    await stands(bench, name, name, change);
    if (states !== null) await does(bench, what, ask, states, acts);
    else {
      await bench.compare.same(what, 200, ask);
      acted(bench, what, acts);
    }
  }
}

export const refunding = { look: 1, refund: 1 };
/** A label that goes back, with what the carrier says to it. Its order can have a new one from then on. */
export async function voided(bench: Bench) {
  await opened(bench);
  const refund = (refund_status: string) => ({ more: { refund_status } });
  for (const [name, script, states, acts, then] of [
    ["a label", {}, notBought, refunding],
    ["a label that is refunded at once", { refund: refund("refunded") }, notBought, refunding],
    ["a label nobody refunds", { refund: refund("rejected") }, notBought, refunding],
    ["a label that was refunded", { look: refund("refunded") }, notBought, { look: 1 }],
    ["a label it takes no request for", { refund: { status: 422, body: {} } }, notBought, { look: 2, refund: 1 }],
    ["a label whose refund fails", { refund: failed }, "bought", { look: 2, refund: 1 }, refunding],
    ["a label whose refund is lost", { refund: lost }, "bought", refunding, { look: 1 }],
    ["a label whose refund nobody can read", { refund: { body: "{" } }, "bought", refunding, refunding],
    ["a label whose refund is not told", { refund: { more: { refund_status: null } } }, "bought", refunding, refunding],
    ["a label whose look fails", { look: failed }, "bought", { look: 1 }, refunding],
  ] as const satisfies readonly (readonly [string, Script, string, Acts, Acts?])[]) {
    await labelled(bench, name);
    const ask = about(bench, "void", name, name);
    says(bench, script);
    await does(bench, `void of ${name}`, ask, states, acts);
    says(bench);
    if (then) await does(bench, `void of ${name}, once more`, ask, notBought, then);
    await does(bench, `void of ${name}, again`, ask, notBought);
    await does(bench, `check of ${name}`, about(bench, "check", name, name), notBought);
    await buying(bench, `${name}, anew`, of(name), { prices: 1, states: "bought", acts: sale(1) });
  }

  // One label for three orders goes back for all of them, and by the first of them only.
  const shipTo = { ...market, name: `Ada ${addressWords} 4003`, line1: "3 Shared St" };
  const three = ["voids 1", "voids 2", "voids 3"];
  for (const order of three) await sells(bench, order, { shipTo });
  const one = { prices: 1, states: "bought", acts: sale(1) };
  await buying(bench, "voids three", of(...three), one);
  const batch = await bench.compare.same("three", 200, post(bench, "batch", { attempt: attemptOf("voids three") }));
  const [{ recordId }] =
    batch.native.json<Readonly<{ packages: readonly [Readonly<{ recordId: string }>] }>>().packages;
  for (const order of three.filter((order) => recordOf(order) !== recordId))
    await refused(bench, "void by another", 409, unvoidable, about(bench, "void", "voids three", order));
  acted(bench, "void by another", {});
  const lead = three.find((order) => recordOf(order) === recordId)!;
  await does(bench, "void of three", about(bench, "void", "voids three", lead), notBought, refunding);
  await buying(bench, "voids three, anew", of(...three), one);
}

/** What cannot go back: a label that is not bought, that was sent, or that this batch does not have. */
export async function unvoided(bench: Bench) {
  await opened(bench);
  const { databases } = bench;
  const no = async (name: string, batch: string, order: string) => {
    await refused(bench, name, 409, unvoidable, about(bench, "void", batch, order));
    acted(bench, name, {});
  };
  await unknown(bench, "not known", lost);
  await no("void of one that is not known", "not known", "not known");

  await labelled(bench, "sent");
  const member = { recordId: recordOf("sent"), kind: "tracking", attemptKey: "first", state: "pending" };
  const left = {
    packageId: recordOf("sent"),
    labelReference: "label of sent",
    occurredAt: ago(hour),
    members: [member],
  };
  for (const side of sides)
    await seedStreams(databases.on(side, context), [
      {
        stream: packageStream(recordOf("sent")),
        events: [[dispatched, left]],
        tenant: "tnt_identity",
        account: seller,
      },
    ]);
  await no("void of one that was sent", "sent", "sent");

  await labelled(bench, "stays");
  await no("void of an order of another batch", "stays", "sent");
  await no("void of an order nobody has", "stays", "that nobody has");
  await does(bench, "check of an order of another batch", about(bench, "check", "stays", "sent"), "bought");
  for (const [state, change] of [
    ["recorded", { status: "reserved" }],
    ["being bought", { status: "invoking", ...held }],
    ["paid for", { status: "provider-succeeded", ...free }],
    ["closed", { status: "failed-safe", closed_reason: "rate-changed", ...free }],
    ["bought with the other account", { status: "effect-applied", provider_mode: "production", ...free }],
    ["bought without a shipment", { status: "effect-applied", provider_mode: "test", provider_shipment_id: null }],
  ] as const) {
    await stands(bench, "stays", "stays", change);
    await no(`void of one that is ${state}`, "stays", "stays");
  }
}

/** What a request may say, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await opened(bench);
  for (const name of ["asked about", "asked without an account"]) await labelled(bench, name);
  const [attempt, recordId] = [attemptOf("asked about"), recordOf("asked about")];
  const [usual, nobodys] = [
    { attempt, recordId },
    { attempt: attemptOf("nobody confirmed this"), recordId },
  ];
  for (const step of ["check", "void"] as const) {
    for (const body of noObject) await refused(bench, `${step} with ${body}`, 400, invalid, post(bench, step, body));
    for (const [what, body] of [
      ["nothing", {}],
      ["no order", { attempt }],
      ["no attempt", { recordId }],
      ["null for its order", { attempt, recordId: null }],
      ["an order in a list", { attempt, recordId: [recordId] }],
      ["another order", { attempt, recordId: "cfr_1" }],
      ["an order in capitals", { attempt, recordId: recordId.toUpperCase() }],
      ["null for its attempt", { attempt: null, recordId }],
      ["an attempt in capitals", { attempt: attempt.toUpperCase(), recordId }],
      ["more", { ...usual, later: true }],
      ["null for its refund", { ...usual, withoutRefund: null }],
      ["a word for its refund", { ...usual, withoutRefund: "true" }],
      ["its refund and more", { ...usual, withoutRefund: true, later: 1 }],
    ] as const)
      await refused(bench, `${step} with ${what}`, 400, invalid, post(bench, step, body));
    await refused(bench, `${step} of no batch`, 404, "not_found", post(bench, step, nobodys));
    for (const [who, caller] of Object.entries(fixture.callers)) {
      const no = refusal(caller, view) ?? refusal(caller, manage);
      await compare.same(`${step} by ${who}`, no ?? 404, post(bench, step, nobodys, who as CallerName));
      if (no) await compare.same(`${step} of no JSON by ${who}`, no, post(bench, step, "{", who as CallerName));
    }
  }
  // Only a void says what becomes of the money.
  for (const withoutRefund of [true, false])
    await refused(bench, `check, ${withoutRefund}`, 400, invalid, post(bench, "check", { ...usual, withoutRefund }));
  acted(bench, "what is no check and no void", {});
  await does(
    bench,
    "void with its refund",
    post(bench, "void", { ...usual, withoutRefund: false }),
    notBought,
    refunding,
  );

  await bench.restart({ EASYPOST_API_KEY: "" });
  const name = "asked without an account";
  await compare.same(`check ${name}`, 200, about(bench, "check", name, name), { relayed: true });
  await compare.same(`void ${name}`, 200, about(bench, "void", name, name), { relayed: true });
  acted(bench, name, refunding);
  await bench.restart();
}

const ofVoid = (when: string) => updated(`NEW.operation_kind = 'void-label' AND ${when}`);
export const begun: Caught = {
  table: operations,
  on: `BEFORE INSERT ON ${operations}`,
  when: "NEW.operation_kind = 'void-label'",
};
export const givesUp = ofVoid("NEW.status = 'provider-succeeded' AND OLD.status = 'reserved'");
export const ends = ofVoid("NEW.status = 'effect-applied' AND OLD.status = 'provider-succeeded'");
export const finds = updated("NEW.status = 'provider-succeeded' AND OLD.status = 'ambiguous'");
export const expires = updated("NEW.status = 'ambiguous' AND OLD.status = 'invoking'");

/** The host dies at each step. Whoever asks again goes on from there, and nothing is sold or refunded twice. */
export async function cut(bench: Bench) {
  const { carriers } = bench;
  await opened(bench);
  for (const [step, at, write, isStored, before, after] of [
    ["void", "its record", begun, false, {}, refunding],
    ["void", "its record's end", committed(begun), true, {}, refunding],
    ["void", "giving up", givesUp, false, refunding, { look: 1 }],
    // What is left of it then is for the reconciliation.
    ["void", "giving up's end", committed(givesUp), true, refunding, {}],
    ["void", "the last step", ends, false, refunding, {}],
    ["void", "the last step's end", committed(ends), true, refunding, {}],
    ["check", "the label", finds, false, { look: 1 }, { look: 1 }],
    ["check", "the label's end", committed(finds), true, { look: 1 }, {}],
    ["check", "the last step", applied, false, { look: 1 }, {}],
    ["check", "the last step's end", committed(applied), true, { look: 1 }, {}],
    ["check", "a lapsed purchase", expires, false, {}, { look: 1 }],
    ["check", "a lapsed purchase's end", committed(expires), true, {}, { look: 1 }],
  ] as const satisfies readonly (readonly [Step, string, Caught, boolean, Acts, Acts])[]) {
    const name = `${step} cut at ${at}`;
    if (step === "void") await labelled(bench, name);
    else await unknown(bench, name, lost);
    if (at.startsWith("a lapsed")) await stands(bench, name, name, { status: "invoking", ...lapsed });
    const ask = about(bench, step, name, name);
    await strike(bench, context, name, ask, write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    await lapses(bench, name);
    await goesOn(bench, name, ask, step === "void" ? notBought : "bought", after);
    await forgets(bench, [name], [name]);
  }
}

/** Many ask about one label, and then many give it back. It is looked at once, and refunded once. */
export async function crowd(bench: Bench) {
  const { carriers } = bench;
  await opened(bench);
  for (const round of [1, 2, 3]) {
    const name = `asked by many, ${round}`;
    await unknown(bench, name, lost);
    // Two TypeScript hosts that void one label at once may lock its void and its purchase in either order, and one
    // of them then fails. So the native host is asked alone.
    for (const [step, allowed, states, acts, doors] of [
      ["check", [200], "bought", { look: 1 }, ["front", "back"]],
      ["void", [200, 409], notBought, refunding, ["front"]],
    ] as const satisfies readonly (readonly [Step, readonly number[], string, Acts, readonly Door[]])[]) {
      const ask = about(bench, step, name, name);
      await atOnce(
        bench,
        `${step} ${name}`,
        allowed,
        many(() => ask),
        doors,
      );
      acting(bench, `${step} ${name}`, "native", carriers!.native.asked(), acts);
      await goesOn(bench, `${step} ${name}`, ask, states, {});
    }
    await forgets(bench, [name], [name]);
  }
}

const { posted, held: spent } = walletOf(seller);
/** A label that is found is charged once, and one that was not sold or was refunded costs nothing. */
export async function charged(bench: Bench) {
  await opened(bench);
  await pays(bench, [posted("led_checks_1", "credit", "200.00")]);
  for (const [name, buy, script, states, acts, record] of [
    ["money for one that was sold", lost, {}, "bought", { look: 1 }],
    ["money for one that was not sold", failed, {}, "bought", { look: 2, buy: 1 }],
    ["money for one that is refunded", lost, { look: { more: { refund_status: "refunded" } } }, notBought, { look: 1 }],
    [
      "money for one whose refund waits",
      lost,
      { look: { more: { refund_status: "submitted" } } },
      "checking",
      { look: 1 },
    ],
    [
      "money for one without insurance",
      lost,
      { look: { more: { insurance: null } } },
      notBought,
      { look: 2, refund: 1 },
      insured,
    ],
  ] as const satisfies readonly (readonly [string, Script["buy"], Script, string, Acts, Data?])[]) {
    await unknown(bench, name, buy, record);
    const ask = about(bench, "check", name, name);
    says(bench, script);
    await does(bench, `check of ${name}`, ask, states, acts);
    says(bench);
    if (states !== "checking") await does(bench, `check of ${name}, again`, ask, states);
  }
}

/** The price of a label that goes back is returned once, when the carrier returned it. */
export async function refunded(bench: Bench) {
  await opened(bench);
  await pays(bench, [posted("led_voids_1", "credit", "200.00")]);
  const tells = (refund_status: string) => ({ refund: { more: { refund_status } } });
  const without = { withoutRefund: true };
  for (const [name, script, more, states, acts] of [
    ["money that is back at once", tells("refunded"), {}, notBought, refunding],
    ["money that comes later", tells("submitted"), {}, notBought, refunding],
    ["money that does not come", tells("rejected"), {}, "bought", refunding],
    ["money nobody asks back", tells("rejected"), without, notBought, refunding],
    ["money that is back all the same", tells("refunded"), without, notBought, refunding],
    ["money whose refund fails", { refund: failed }, {}, "bought", { look: 2, refund: 1 }],
    ["money whose refund is lost", { refund: lost }, {}, "bought", refunding],
  ] as const satisfies readonly (readonly [string, Script, Data, string, Acts])[]) {
    await labelled(bench, name);
    const ask = about(bench, "void", name, name, more);
    says(bench, script);
    await does(bench, `void of ${name}`, ask, states, acts);
    says(bench);
    if (states === notBought) await does(bench, `void of ${name}, again`, ask, notBought);
  }
  // Whoever was not told looks at the shipment first. The refund is not asked for again, and is paid back once.
  const unheard = "money whose refund is lost";
  says(bench, { look: { more: { refund_status: "refunded" } } });
  await does(bench, `void of ${unheard}, once more`, about(bench, "void", unheard, unheard), notBought, { look: 1 });
  says(bench);
  await does(bench, `void of ${unheard}, again`, about(bench, "void", unheard, unheard), notBought);
  // The carrier answers once. Its seller may still give the label up.
  const no = "money that does not come";
  await does(bench, `void of ${no}, again`, about(bench, "void", no, no), "bought");
  await does(bench, `void of ${no}, all the same`, about(bench, "void", no, no, without), notBought);
  await does(bench, `void of ${no}, at last`, about(bench, "void", no, no), notBought);
  await buying(bench, `${no}, anew`, of(no), { prices: 1, states: "bought", acts: sale(1) });
  // No label is bought by a check whose money is gone.
  const gone = "money that is gone by the check";
  await unknown(bench, gone, failed);
  await everyHoldEnds(bench);
  await does(bench, `check of ${gone}`, about(bench, "check", gone, gone), "checking", { look: 1 });
}
/** What was held ended by itself, and the rest went elsewhere. */
export async function everyHoldEnds(bench: Bench) {
  for (const side of sides)
    await bench.databases.on(side, "settlement").query(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{expiresAt}', to_jsonb($2::text))
        WHERE stream_id = $1 AND event_type = 'settlement.wallet.spend-hold-placed'`,
      [`settlement.wallet-${seller}`, ago(hour)],
    );
  await pays(bench, [spent("hold_voids", "5000.00")]);
}
