import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Ask, Door } from "./compare";
import {
  applied,
  bodies,
  comes,
  ending,
  error,
  many,
  pause,
  pausing,
  price,
  prices,
  send,
  sent,
  succeeded,
  unnamed,
  withdraw,
} from "./marketplace-listing-batches";
import * as own from "./marketplace-listing-changes";
import { listed, named, onSale, seller } from "./marketplace-listing-changes";
import { begin, stocked } from "./marketplace-listing-stock";
import { all, availability, capacity } from "./marketplace-reads";
import { broken, put } from "./marketplace-review-states";
import { align, attempt, context, doors, refused, storing } from "./marketplace-review-told";
import { changed } from "./marketplace-seller-settings";
import { listing, type Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";

const incomplete = "history_incomplete";
const conflict = { status: 409 } as const;
const recorded = "marketplace.listing-batch.recorded";
type Doors = (typeof doors)[number];
type Reference = Readonly<{ batchId: string; mutationKind: string; bulk: boolean }>;

const form = (intent: string, more: Row = {}): Row => ({
  intent,
  idempotencyKey: attempt(),
  listingId: null,
  listingIds: [],
  fields: {},
  ...more,
});
const prepare = (bench: Bench, body: unknown) => send(bench, "batch/prepare", body);
const retry = (bench: Bench, body: unknown) => send(bench, "batch/retry", body);

export async function formRefusals(bench: Bench) {
  const { compare } = bench;
  const one = await listed(bench, [onSale]);
  const long = (length: number) => "\u{1f409}".repeat(length);
  const reference = { batchId: `${attempt()}_${pausing}`, mutationKind: pause, bulk: true };
  const paused = (more: Row) => form("pause", { listingId: one, ...more });
  await storing(bench, "forms that are refused", 0, async () => {
    for (const body of bodies)
      for (const path of ["batch/prepare", "batch/retry"] as const)
        await refused(bench, `${path} of ${body}`, unnamed, send(bench, path, body));
    for (const [n, body] of [
      paused({ note: 1 }),
      ...[7, undefined, null, "", ` ${one}`, "lst:1", "x".repeat(513)].map((listingId) => paused({ listingId })),
      ...[7, undefined, null, "short", "a".repeat(120)].map((idempotencyKey) => paused({ idempotencyKey })),
      ...[null, 7, long(129)].map((intent) => paused({ intent })),
      ...[null, [], "x", { note: "x" }, { scope: null }, { scope: 7 }].map((fields) => paused({ fields })),
      form(pausing),
      ...[null, one, [one, "lst 1"], [one, 7], [long(513)], Array.from({ length: 501 }, () => one)].map((listingIds) =>
        form(pausing, { listingIds }),
      ),
      paused({ retained: null }),
      ...[{ note: 1 }, { batchId: "short" }, { bulk: "true" }, { mutationKind: "listing.create" }].map((more) =>
        paused({ retained: { ...reference, ...more } }),
      ),
    ].entries())
      await refused(bench, `form ${n}`, unnamed, prepare(bench, body));
    for (const [n, more] of [
      { bulk: false },
      { bulk: 1 },
      { mutationKind: "pause" },
      { batchId: "short" },
      { more: 1 },
    ].entries())
      await refused(bench, `retry ${n}`, unnamed, retry(bench, { ...reference, ...more }));
    // Not everything is a form that is kept.
    for (const intent of ["upload", "", long(128), "toString", "constructor", "bulk-pause"])
      await compare.same(`a form for ${intent.slice(0, 12)}`, 200, prepare(bench, form(intent)));
  });
  await align(bench);
}

/** A form is kept at one host, and once more at the other. */
async function kept(bench: Bench, name: string, body: Row, [here, there]: Doors, count = 1) {
  const { native } = await changed(bench, name, count, prepare(bench, body), {}, here);
  await storing(bench, `${name}, at the other`, 0, () =>
    bench.compare.same(`${name}, at the other`, 200, prepare(bench, body), { door: there }),
  );
  return native.json<{ reference: Reference }>().reference;
}

const [far, farther] = ["2050-06-01T08:00:00.000Z", "2050-06-09T08:00:00.000Z"] as const;
/** Every form of one listing: what its command is called, its fields, and what is sent for it. */
const ofOne: Readonly<Record<string, readonly [string, Row, own.Step, Row]>> = {
  pause: ["pauseListing", {}, "pause", {}],
  withdraw: ["withdrawListing", { priceAmount: "x" }, "withdraw", {}],
  publish: ["publishListing", {}, "publish", {}],
  "update-price": [
    "updateListingPrice",
    { priceAmount: " 09.50", priceCurrencyCode: "USD" },
    "price",
    { priceAmount: "9.5", priceCurrencyCode: "USD" },
  ],
  "update-quantity-cap": ["updateListingQuantityCap", { quantityCap: " 3 " }, "quantity-cap", { quantityCap: 3 }],
  "update-purchase-limits": [
    "updateListingPurchaseLimits",
    { maxUnitsPerOrder: "1", maxUnitsPerDay: " ", maxUnitsPerCustomerAccount: "0x3" },
    "purchase-limits",
    { maxUnitsPerOrder: "1", maxUnitsPerCustomerAccount: 3 },
  ],
};
const window = `${availability}/away-window`;
/** Every form for the whole account. */
const ofAll: Readonly<Record<string, readonly [string, Row, string, string, Row?]>> = {
  "disable-listing-availability": [
    "disableSellerListingAvailability",
    { reasonCategory: " travel ", availableAgainOn: "", scope: "both" },
    "POST",
    `${availability}/disable`,
    { reasonCategory: "travel", scope: "both" },
  ],
  "enable-listing-availability": [
    "enableSellerListingAvailability",
    { scope: "both", reasonCategory: "travel" },
    "POST",
    `${availability}/enable`,
    {},
  ],
  "schedule-away-window": [
    "scheduleSellerAwayWindow",
    { awayWindowStartsAt: far, awayWindowEndsAt: ` ${farther}`, awayWindowReasonCategory: "audit", scope: "listings" },
    "POST",
    window,
    { startsAt: far, endsAt: farther, reasonCategory: "audit", scope: "listings" },
  ],
  "cancel-away-window": ["cancelScheduledAwayWindow", {}, "DELETE", window],
  "set-order-capacity": ["setSellerOrderCapacity", { maxOpenOrders: " 7 " }, "POST", capacity, { maxOpenOrders: 7 }],
  "clear-order-capacity": ["clearSellerOrderCapacity", {}, "DELETE", capacity],
};

/** A form is kept, sent as the page sends it, and asked for once more. */
export async function formsPrepared(bench: Bench) {
  const { compare, at } = bench;
  await begin(bench);
  for (const both of doors) {
    const [here, there] = both;
    const through = async (intent: string, command: string, asked: Row, sending: (name: string) => Ask) => {
      const of = (what: string) => `${intent} ${what}, ${here}`;
      const retained = await kept(bench, of("before it is sent"), asked, both);
      const name = `${asked.idempotencyKey as string}_${command}`;
      compare.note(of("by its name"), retained.batchId === name ? null : `is ${retained.batchId}`);
      await compare.same(of("as it is sent"), 200, sending(name), { door: there });
      await storing(bench, of("once it was sent"), 0, () =>
        compare.same(of("once it was sent"), 200, prepare(bench, { ...asked, retained }), { door: here }),
      );
    };
    for (const [intent, [command, fields, step, body]] of Object.entries(ofOne)) {
      const one = await stocked(bench, 5, intent === "publish" ? [] : [onSale]);
      const asked = form(intent, { listingId: one, fields });
      await through(intent, command, asked, (idempotencyKey) =>
        own.post(bench, one, step, { ...body, idempotencyKey }),
      );
      const other = prepare(bench, { ...asked, listingId: listing(999) });
      await refused(bench, `${intent} of another, ${here}`, incomplete, other, { ...conflict, door: there });
    }
    for (const [intent, [command, fields, method, path, body]] of Object.entries(ofAll))
      await through(intent, command, form(intent, { fields, listingId: "whatever it is" }), (name) => {
        const ask = at(path, seller, { method, ...(body === undefined ? {} : { body }) });
        return { ...ask, headers: { ...ask.headers, "idempotency-key": name } };
      });
    const ids = [await listed(bench, [onSale]), await listed(bench, [onSale]), await listed(bench)];
    for (const [intent, family, outcomes, count] of [
      [pausing, pause, [succeeded, succeeded, error], 3],
      [ending, withdraw, [succeeded, succeeded, succeeded], 4],
    ] as const) {
      const of = (what: string) => `${intent} ${what}, ${here}`;
      const asked = form(intent, { listingIds: [...ids, ids[0]] });
      const { batchId } = await kept(bench, of("before it is sent"), asked, both);
      const more = send(bench, "batch", many(family, [await listed(bench, [onSale])], { batchId }));
      await storing(bench, of("for one that is not in it"), 0, async () => {
        const { native } = await compare.same(of("for one that is not in it"), 200, more, { door: here });
        comes(bench, of("for one that is not in it"), native.text, ["conflict"]);
      });
      const ask = send(bench, "batch", many(family, ids, { batchId }));
      await sent(bench, of("as it is sent"), count, ask, outcomes, there);
    }
    // More than two records hold.
    const listingIds = Array.from({ length: 401 }, (_, n) => `lst_crowd_${n}`);
    await kept(bench, `a crowded form, ${here}`, form(pausing, { listingIds }), both, 3);
  }
  // What the change itself would refuse is kept as well.
  for (const [intent, name, values] of [
    ["update-quantity-cap", "quantityCap", ["", "five", "-0", "1e21", "1e400", "0.1", "1e-7"]],
    ["set-order-capacity", "maxOpenOrders", ["", "ten", "1.5", "123456789012345678901234"]],
    ["update-price", "priceAmount", ["", "ten", "1.005", "\u{1f409}", "\ufeff7.0"]],
    ["disable-listing-availability", "availableAgainOn", ["\u00a0", "tomorrow", "\u{1f409}"]],
  ] as const)
    for (const value of values)
      await kept(
        bench,
        `${intent} with ${JSON.stringify(value)}`,
        form(intent, { listingId: "x", fields: { [name]: value } }),
        doors[0],
      );
  await align(bench);
  await bench.sync();
}

/** What a browser that kept a reference is told, whether or not its form is still the same. */
export async function formsKept(bench: Bench) {
  const { compare } = bench;
  const same = "the reference";
  const told = async (name: string, body: Row, expected: string) => {
    await storing(bench, name, 0, async () => {
      for (const door of ["front", "back"] as const) {
        const { native } = await compare.same(`${name}, ${door}`, 200, prepare(bench, body), { door });
        const { recovery } = native.json<{ recovery?: Readonly<{ phase: string }> }>();
        compare.note(`${name}, ${door}`, (recovery?.phase ?? same) === expected ? null : `is told ${native.text}`);
      }
    });
  };
  for (const both of doors) {
    const of = (what: string) => `${what}, ${both[0]}`;
    const one = await listed(bench, [onSale]);
    const asked = form("pause", { listingId: one });
    const retained = await kept(bench, of("a form"), asked, both);
    await told(of("the same form"), { ...asked, retained }, same);
    for (const [name, more] of [
      ["another name", { idempotencyKey: attempt() }],
      ["another listing", { listingId: listing(999) }],
      ["no name", { idempotencyKey: null }],
      ["no listing", { listingId: null }],
      ["another intent", { intent: "withdraw" }],
      ["no intent", { intent: "upload" }],
    ] as const)
      await told(of(`a form with ${name}`), { ...asked, ...more, retained }, "failed-safe");
    for (const [name, more] of [
      ["a name nobody sent", { batchId: `${attempt()}_pauseListing` }],
      ["another family", { mutationKind: withdraw }],
      ["many listings", { bulk: true }],
    ] as const)
      await told(of(`a reference to ${name}`), { ...asked, retained: { ...retained, ...more } }, "ambiguous");
    const sending = own.post(bench, one, "pause", named({ idempotencyKey: retained.batchId }));
    await compare.same(of("the form as it is sent"), 200, sending);
    await told(of("the form that was sent"), { ...asked, retained }, succeeded);
    await told(of("another once it was sent"), { ...asked, listingId: "x", retained }, "failed-safe");

    const ids = [await listed(bench, [onSale]), await listed(bench)];
    const list = form(pausing, { listingIds: ids });
    const ofMany = await kept(bench, of("a form of many"), list, both);
    await told(of("the same of many"), { ...list, retained: ofMany }, same);
    for (const listingIds of [[...ids].reverse(), ids.slice(1), [...ids, "lst_x"], []])
      await told(of(`${listingIds.join()} of many`), { ...list, listingIds, retained: ofMany }, "failed-safe");
    const batch = send(bench, "batch", many(pause, ids, { batchId: ofMany.batchId }));
    await sent(bench, of("the many"), 2, batch, [succeeded, error], both[1]);
    await told(of("the same of many once they were sent"), { ...list, retained: ofMany }, same);
    await told(of("others once they were sent"), { ...list, listingIds: [], retained: ofMany }, "failed-safe");

    // What was sent before its form was kept is taken over as it is.
    const alone = [await listed(bench, [onSale])];
    const late = form(pausing, { listingIds: alone });
    const early = many(pause, alone, { batchId: `${late.idempotencyKey as string}_${pausing}` });
    await sent(bench, of("a batch before its form"), 3, send(bench, "batch", early), [succeeded], both[0]);
    await kept(bench, of("the form of it"), late, both);
    const wider = prepare(bench, { ...late, listingIds: [...alone, ids[0]] });
    await refused(bench, of("a wider form of it"), incomplete, wider, conflict);
  }
  await align(bench);
  await bench.sync();
}

type Recovery = Readonly<{ recovery: Readonly<{ phase: string }>; sent: readonly Readonly<{ outcome: string }>[] }>;
/** Asks to send again what is not settled of a batch, and looks at what was sent and what came of all of it. */
async function again(bench: Bench, name: string, body: unknown, phase: string, sent: readonly string[], door: Door) {
  const { native } = await bench.compare.same(name, 200, retry(bench, body), { door });
  const told = native.json<Recovery>();
  const is = [told.recovery.phase, ...told.sent.map(({ outcome }) => outcome)].join();
  bench.compare.note(name, is === [phase, ...sent].join() ? null : `is told ${native.text}`);
}

/** What was prepared and not sent, or not all of it, is sent from what is recorded of it. */
export async function batchesRetried(bench: Bench) {
  for (const both of doors) {
    const [here, there] = both;
    for (const [intent, step, count, outcomes, phase] of [
      [pausing, "pause", 3, [succeeded, succeeded, error], "partial"],
      [ending, "withdraw", 4, [succeeded, succeeded, succeeded], succeeded],
    ] as const) {
      const of = (what: string) => `${intent} ${what}, ${here}`;
      const three = async () => [await listed(bench, [onSale]), await listed(bench, [onSale]), await listed(bench)];
      const nothing = (name: string, body: unknown, phase: string) =>
        storing(bench, of(name), 0, async () => {
          for (const door of both) await again(bench, `${of(name)}, at the ${door}`, body, phase, [], door);
        });
      const reference = await kept(bench, of("before it is sent"), form(intent, { listingIds: await three() }), both);
      await nothing(
        "of another kind",
        { ...reference, mutationKind: step === "pause" ? withdraw : pause },
        "ambiguous",
      );
      await nothing("nobody sent", { ...reference, batchId: `${attempt()}_${intent}` }, "ambiguous");
      await nothing("under a name of its own", { ...reference, batchId: attempt() }, "ambiguous");
      await nothing("of prices", { ...reference, mutationKind: "listing.update-price" }, "ambiguous");
      await storing(bench, of("from what is recorded"), count, () =>
        again(bench, of("from what is recorded"), reference, phase, outcomes, there),
      );
      await nothing("that is settled", reference, phase);

      // One of them was changed by itself, under the name of the form.
      const ids = await three();
      const other = await kept(bench, of("before one is sent"), form(intent, { listingIds: ids }), both);
      const alone = own.post(bench, ids[0]!, step, { idempotencyKey: other.batchId });
      await changed(bench, of("of one by itself"), 1, alone, {}, here);
      await storing(bench, of("of the others"), count - 1, () =>
        again(bench, of("of the others"), other, phase, outcomes.slice(1), there),
      );
      await nothing("whose others are settled", other, phase);
    }
  }
  await align(bench);
  await bench.sync();
}

/** Batches changed so that no command wrote them. Nothing is changed for one, and nothing is told of it. */
export async function batchesDamaged(bench: Bench) {
  const { compare } = bench;
  const ids = [await listed(bench, [onSale]), await listed(bench, [onSale])];
  const asked = form(pausing, { listingIds: ids });
  const retained = await kept(bench, "a form before the damage", asked, doors[0]);
  const batch = send(bench, "batch", many(pause, ids, { batchId: retained.batchId }));
  for (const [name, set] of [
    ["another account", `for_account_id = '${accounts.owner}'`],
    ["another kind", "event_type = 'marketplace.listing-batch.parked'"],
    ["another family", put("family", `"${withdraw}"`)],
    ["another batch", put("batchKeyFingerprint", `"${"0".repeat(64)}"`)],
    ["no listings", put("entries", "[]")],
    ["another version", put("schemaVersion", "2")],
    ["an outcome there is not", put("entries,0,outcome", '"done"')],
    ["a hash that is none", put("entries,1,requestHash", '"0"')],
    ["more than it says", put("more", "1")],
  ] as const)
    await broken(bench, recorded, set, () =>
      storing(bench, `a batch with ${name}`, 0, async () => {
        for (const door of ["front", "back"] as const) {
          const of = (what: string) => `${what} with ${name}, ${door}`;
          const { native } = await compare.same(of("a batch"), 200, batch, { door });
          comes(bench, of("a batch"), native.text, ["unknown", "unknown"]);
          await refused(bench, of("a form"), incomplete, prepare(bench, asked), { ...conflict, door });
          const known = await compare.same(of("a kept form"), 200, prepare(bench, { ...asked, retained }), { door });
          const { phase } = known.native.json<Recovery>().recovery;
          compare.note(of("a kept form"), phase === "ambiguous" ? null : `is told ${known.native.text}`);
          await again(bench, of("what is open"), retained, "ambiguous", [], door);
        }
      }),
    );
  await sent(bench, "a batch with nothing wrong", 3, batch, [succeeded, succeeded]);

  // A listing nobody can read does not keep the others from being changed.
  const [good, bad] = [await listed(bench, [onSale]), await listed(bench, [onSale])];
  const pauses = send(bench, "batch", many(pause, [bad, good]));
  const priced = send(bench, "prices/bulk", prices([price(bad, "23"), price(good, "23")]));
  await broken(bench, "marketplace.listing.published", "event_type = 'marketplace.listing.parked'", async () => {
    await sent(bench, "prices with one nobody can read", 2, priced, ["unknown", applied]);
    await sent(bench, "a pause with one nobody can read", 2, pauses, ["unknown", succeeded], "back");
  });
  await sent(bench, "the prices once it can be read", 2, priced, [applied, applied], "back");
  await sent(bench, "the pause once it can be read", 2, pauses, [succeeded, succeeded]);
  await align(bench);
  await bench.sync();
}

/** The host dies while a batch is recorded, or when it is, and a caller leaves before the answer. */
export async function batchesBroken(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const made = { of: context, status: 200 } as const;
  const pair = async () => [await listed(bench, [onSale]), await listed(bench, [onSale])];
  for (const [what, failed, make] of [
    ["a pause", 200, async () => send(bench, "batch", many(pause, await pair()))],
    ["prices", 200, async () => send(bench, "prices/bulk", prices((await pair()).map((id) => price(id, "24"))))],
    ["a form", 409, async () => prepare(bench, form(pausing, { listingIds: await pair() }))],
  ] as const)
    for (const [n, death] of strikes.deaths(recorded).entries()) {
      const name = `${what} after a death at ${death[0]}`;
      const ask = await make();
      await strikes.dies(bench, death, ask, failed, made);
      await align(bench);
      // Of the listings nothing is changed again.
      await storing(bench, name, n === 0 ? 1 : 0, async () => {
        for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, ask, { door });
      });
      await align(bench);
    }
  const [[, inserted]] = strikes.deaths("marketplace.listing.paused");
  const left = send(bench, "batch", many(pause, await pair()));
  await strikes.leaves(bench, inserted, left, 3, made);
  await storing(bench, "the pause of a caller who left", 0, async () => {
    const { native } = await compare.same("the pause of a caller who left", 200, left, { door: "back" });
    comes(bench, "the pause of a caller who left", native.text, [succeeded, succeeded]);
  });
  await bench.sync();
}

/** Everything stored on both sides. */
export async function batchesStored(bench: Bench) {
  await own.listingsStored(bench, null);
  for (const path of ["batch", "batch/prepare", "batch/retry", "prices/bulk"]) {
    const word = `/api/marketplace${all}/${path}`;
    bench.compare.note("what was exported", bench.hosts.exported().includes(word) ? null : `does not hold ${word}`);
  }
}

/** One batch many times at once, half of them at either host. Each listing is changed once, and then it is settled. */
export async function batchRaces(bench: Bench) {
  const { compare, databases } = bench;
  await begin(bench);
  for (let round = 0; round < 3; round += 1) {
    const sell = () => listed(bench, [onSale]);
    for (const [name, outcome, isForm, make] of [
      ["one pause", succeeded, false, (ids: readonly string[]) => many(pause, ids)],
      ["one end", succeeded, false, (ids: readonly string[]) => many(withdraw, ids)],
      ["one set of prices", applied, false, (ids: readonly string[]) => prices(ids.map((id) => price(id, "26")))],
      ["one form", succeeded, true, (ids: readonly string[]) => many(pause, ids)],
    ] as const) {
      const ids = [await sell(), await sell(), await sell()];
      const asked = form(pausing, { listingIds: ids });
      const body = isForm ? { ...make(ids), batchId: `${asked.idempotencyKey as string}_${pausing}` } : make(ids);
      const ask = send(bench, "updates" in body ? "prices/bulk" : "batch", body);
      // A form is sent while it is still being kept.
      const asks = strikes.times((n) => (isForm && n % 4 < 2 ? prepare(bench, asked) : ask));
      await atOnce(bench, `${name} many times`, isForm ? [200, 409] : [200], asks);
      for (const door of ["front", "back"] as const) {
        const { text } = await compare.alone(`${name}, settled, ${door}`, "native", ask, door, 200);
        comes(
          bench,
          `${name}, settled, ${door}`,
          text,
          ids.map(() => outcome),
        );
      }
      const { rows } = await databases.on("native", context).query<{
        count: string;
      }>(`SELECT count(*) FROM event_store_events WHERE stream_id = ANY($1)`, [ids.map((id) => `marketplace.listing-${id}`)]);
      // Each was made and put on sale before.
      compare.note(`${name} many times`, rows[0]!.count === `${3 * ids.length}` ? null : `${rows[0]!.count} events`);
    }
  }
  // Prices that go together there are kept waiting together, and here each by itself.
  const { both } = await own.requests(bench);
  const ids = [await listed(bench, [onSale]), await listed(bench, [onSale])];
  await both(ids[0]!, "a request nobody can say the end of before many prices");
  const ask = send(bench, "prices/bulk", prices(ids.map((id) => price(id, "27"))));
  for (const [side, outcomes] of [
    ["typescript", ["unknown", "unknown"]],
    ["native", ["unknown", applied]],
  ] as const) {
    const { text } = await compare.alone(`prices that wait, ${side}`, side, ask, "front", 200);
    comes(bench, `prices that wait, ${side}`, text, outcomes);
  }
  await strikes.gaps(bench, context, 1);
  await bench.sync();
}
