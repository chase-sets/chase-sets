import { atOnce, type Bench } from "./bench";
import { refusal, type CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import { Comparison, readable, type Answer, type Ask } from "./compare";
import { sides } from "./databases";
import { under } from "./environment";
import { startTypeScriptApi } from "./hosts";
import { codeOf } from "./payments-funding";
import { align, dies, gaps, leaves, stored } from "./payments-saved";
import {
  ambiguous,
  both,
  does,
  inProgress,
  makes,
  most,
  paying,
  ready,
  recovers,
  same,
  starts,
  type Says,
} from "./payments-start";
import { keeping, there } from "./payments-start-again";
import { keeps, newCard, withCard } from "./payments-start-cards";
import { on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import { deaths, times, type Death } from "./writes";

const reservations = "payments_payment_creation_reservations";
const operations = "payments_provider_operations";
const recorded = "payments.payment.creation-recorded.v1";
const attached = "payments.payment.provider-session-attached.v1";

/** How often the native side has asked Stripe for a payment since it was last told what it says. */
const madeAt = (bench: Bench) =>
  stripeOf(bench)
    .asked()
    .native.filter(
      ({ method, path }) => method === "POST" && /^\/v1\/(?:payment_intents|checkout\/sessions)$/u.test(path),
    ).length;
const row = (name: string, table: string, on: "INSERT" | "UPDATE", when = "true"): Death => [
  name,
  { table, on: `BEFORE ${on} ON ${table}`, when },
  false,
];
const slowly =
  (says: Says): Says =>
  (path, body, side) => ({ ...says(path, body, side), after: 100 });

/** The host dies or its caller leaves while a step is stored. Stripe is never asked for the same payment again. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  /** The same request again at either host, and how often Stripe was asked for a payment in all. */
  const again = async (name: string, status: number, ask: Ask, right: number, code?: string) => {
    for (const door of ["front", "back"] as const) {
      const is = codeOf(await compare.alone(name, "native", ask, door, status));
      if (code !== undefined) compare.note(name, is === code ? null : `is refused for ${is}, not ${code}`);
    }
    const is = madeAt(bench);
    compare.note(name, is === right ? null : `asked Stripe ${is} times, not ${right}`);
  };

  const [records, isRecorded] = deaths(recorded);
  const [attaches, isAttached] = deaths(attached);
  const reserves = row("the row", reservations, "INSERT");
  const operates = row("the row", operations, "INSERT");
  const claims = row("the row", "payments_work_claims", "INSERT");
  const sends = row(
    "the row",
    operations,
    "UPDATE",
    "NEW.inline_dispatched_at IS DISTINCT FROM OLD.inline_dispatched_at",
  );
  const ends = row("the row", operations, "UPDATE", "NEW.status <> 'pending'");
  for (const [step, death, refused, status, asked] of [
    ["its orders", reserves, 400, 201, 1],
    ["what is to be made", records, 409, 409, 0],
    ["what is to be made", isRecorded, 409, 409, 0],
    ["what has to be done", operates, 409, 409, 0],
    ["who does it", claims, 409, 409, 0],
    ["what was made", attaches, 409, 409, 1],
    ["what was made", isAttached, 409, 201, 1],
    ["its end", ends, 409, 201, 1],
  ] as const) {
    const { ask } = await paying(bench);
    stripe.answers([], makes());
    await dies(bench, death, ask, refused, 201);
    const name = `a payment after a death at ${step}, ${death[0]}`;
    await again(name, status, ask, asked, status === 409 ? inProgress : undefined);
  }
  for (const [step, death, status, asked] of [
    ["its orders", reserves, 201, 1],
    ["what is to be made", records, 409, 0],
    ["what is to be made", isRecorded, 409, 0],
    ["the card that is sent", sends, 409, 0],
    ["what was made", attaches, 409, 1],
    ["what was made", isAttached, 201, 1],
    ["its end", ends, 201, 1],
  ] as const) {
    const { ask } = await paying(bench, newCard());
    stripe.answers([], withCard());
    await dies(bench, death, ask, 409, 201);
    const name = `a new card after a death at ${step}, ${death[0]}`;
    await again(name, status, ask, asked, status === 409 ? ambiguous : undefined);
  }

  for (const [name, body, says] of [
    ["a payment", {}, makes()],
    ["a saved card", await keeps(bench), makes()],
    ["a new card", newCard(), withCard()],
  ] as const) {
    const { ask } = await paying(bench, body);
    stripe.answers([], says);
    const write: Caught = attaches[1];
    await leaves(bench, write, ask, 2, 201);
    await again(`${name} that nobody waited for`, 201, ask, 1);
  }
  await gaps(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const is = (name: string, one: number, right: number) =>
    compare.note(name, one === right ? null : `there are ${one}, not ${right}`);
  /** The payments that are on record for an order on the native side. */
  const paymentsOf = async (order: string) => {
    const { rows } = await on(bench, "native").query<{ count: number }>(
      "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1 AND payload->'orderIds' ? $2",
      [recorded, order],
    );
    return rows[0]!.count;
  };

  const saved = await keeps(bench);
  for (const [name, path, body, says] of [
    ["one payment", starts, {}, makes()],
    ["one payment without a name", starts, { sourceContext: null }, makes()],
    ["one payment with a saved card", starts, saved, makes()],
    ["one payment with a new card", starts, newCard(), withCard()],
    ["one try", recovers, {}, makes()],
  ] as const) {
    const { ids, ask } = await paying(bench, body, { path });
    stripe.answers([], slowly(says));
    await atOnce(
      bench,
      `${name} asked for many times`,
      [201, 409],
      times(() => ask),
    );
    is(`${name} at Stripe`, madeAt(bench), 1);
    is(name, await paymentsOf(ids[0]!), 1);
    await compare.alone(`${name}, again`, "native", ask, "front", 201);
  }

  const { ids, again } = await paying(bench);
  stripe.answers([], slowly(makes()));
  await atOnce(
    bench,
    "many payments for the same orders",
    [201, 400, 409],
    times((n) => again({ sourceReferenceId: `parity-many-${n}` })),
  );
  is("many payments for the same orders, at Stripe", madeAt(bench), 1);
  is("many payments for the same orders", await paymentsOf(ids[0]!), 1);

  // The declined one before them is over before another is made, whoever ends it.
  const { of } = await there(bench);
  const after = await paying(bench, {}, { of });
  const status = (name: string) => ({ intent: { status: name } });
  stripe.answers([], slowly(keeping(status("requires_payment_method"), { after: status("canceled") })));
  await atOnce(
    bench,
    "many payments after a declined one",
    [201, 409],
    times(() => after.ask),
  );
  const { native } = stripe.asked();
  const create = native.findIndex(({ method, path }) => method === "POST" && path === "/v1/checkout/sessions");
  const end = native.findIndex(({ path }) => path.endsWith("/cancel"));
  compare.note("a declined one", end >= 0 && end < create ? null : `was ended at ${end}, and followed at ${create}`);
  is("the payments after a declined one", await paymentsOf(of[0]!), 1);
  await gaps(bench);
}

/** Nobody starts a payment before launch, whoever asks and whatever for. Those that are there are read as ever. */
export async function closed(bench: Bench) {
  const { databases, fixture, at } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const first = await paying(bench);
  await does(bench, "a payment before checkout is closed", 201, first.ask, { says: makes(), times: 1 });
  const asks = [
    ["the same payment", first.ask],
    ["another payment", (await paying(bench)).ask],
    ["a payment with a new card", (await paying(bench, newCard())).ask],
    ["another try", (await paying(bench, {}, { path: recovers })).ask],
  ] as const;
  const before = await stored(bench);
  stripe.answers([], makes());

  const urls = [databases.urls.typescript, stripe.urls.typescript] as const;
  const api = await startTypeScriptApi(urls[0], false, false, undefined, false, true, undefined, undefined, urls[1]);
  try {
    await under(bench, { CHASE_SETS_CHECKOUT_CLOSED: "true" }, async () => {
      const { port } = bench.native();
      const compare = new Comparison(() => ({
        typescript: { front: api.port, back: api.port },
        native: { front: port, back: port },
      }));
      const refuses = async (name: string, ask: Ask) => {
        const is = codeOf((await compare.same(name, 503, ask)).native);
        compare.note(name, is === "checkout_closed" ? null : `is refused for ${is}`);
      };
      for (const path of [starts, recovers]) {
        for (const [name, caller] of Object.entries(fixture.callers)) {
          const right = refusal(caller, ["orders.manage", "guest-checkout.manage"]) ?? 503;
          const ask = at(path, name as CallerName, { method: "POST", body: {} });
          await compare.same(`${path} by ${name}`, right, ask);
        }
        for (const body of ["", "{", "null"])
          await refuses(`${path} with ${body || "no body"}`, at(path, "owner", { method: "POST", body }));
      }
      for (const [name, ask] of asks) await refuses(name, ask);
      await compare.same("the payments there are", 200, at("/account/checkout/saved-instruments", "owner"));
      compare.settle();
      const log = bench.native().log();
      for (const said of ["checkout_closed_refusal", `/api/marketplace${starts}`, `/api/marketplace${recovers}`])
        bench.compare.note("the refusals that are logged", log.includes(said) ? null : `do not say ${said}`);
    });
  } finally {
    await api.close();
  }
  bench.compare.note("what is asked while it is closed", stripe.difference(0));
  bench.compare.note("what is asked while it is closed", (await stored(bench)) === before ? null : "was stored");
  await same(bench, "what is asked while it is closed");
  await does(bench, "a payment once it is open", 201, asks[1][1], { says: makes(), times: 1 });
}

/** What the native host cannot do here is left to the TypeScript API before anything is stored. */
export async function handedBack(bench: Bench) {
  const { compare } = bench;
  const control = bench.databases.control();
  await ready(bench);
  for (const [name, settings] of [
    ["no database of proofs", { PLATFORM_CONTROL_DATABASE_URL: "" }],
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }],
    ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "payments:writes" }],
  ] as const)
    await under(bench, settings, async () => {
      for (const path of [starts, recovers]) {
        const { ask } = await paying(bench, {}, { path });
        await does(bench, `${path} with ${name}`, 201, ask, { says: makes(), times: 1, relayed: true });
      }
      const card = await paying(bench, newCard());
      await does(bench, `a new card with ${name}`, 201, card.ask, { says: withCard(), times: 2, relayed: true });
    });

  // Until the proof is over, both hosts say the same of what was asked for, for it is one of them who answers.
  await control.query(
    `INSERT INTO evidence_window (window_id, state, opened_at, expires_at, retention_seconds, observed_mode, version)
      VALUES (repeat('a', 32), 'open', now(), now() + interval '1 hour', 3600, 'test', 1)`,
  );
  for (const path of [starts, recovers]) {
    const { ask } = await paying(bench, {}, { path });
    await leftAlone(bench, `${path} during a proof`, ask);
    const declined = await paying(bench, {}, { path, of: (await there(bench)).of });
    await leftAlone(bench, `${path} after a declined one, during a proof`, declined.ask);
  }
  await control.query("DELETE FROM evidence_window");

  await control.query("REVOKE SELECT ON evidence_window FROM platform_api_native");
  const unknown = await paying(bench);
  await does(bench, "a payment when nobody can tell of a proof", 201, unknown.ask, {
    says: makes(),
    times: 1,
    relayed: true,
  });
  await control.query("GRANT SELECT ON evidence_window TO platform_api_native");
  await both(bench, "a payment when nobody could tell of a proof, again", 201, unknown.ask);
}
/** The other host answers it, whatever it says, and both have asked and stored the same. */
async function leftAlone(bench: Bench, name: string, ask: Ask) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers([], keeping({ intent: { status: "canceled" } }));
  // Which answer it is depends on the proof. The same again is compared whole.
  const { typescript, native } = await compare.ask(ask);
  compare.note(name, typescript.status === native.status ? null : `is ${typescript.status} and ${native.status}`);
  await compare.same(`${name}, again`, typescript.status, ask);
  compare.note(name, stripe.difference(undefined, { twins: compare.twins }));
  await same(bench, name);
}

/** An account starts so many payments and no more, on each host. It has asked for fewer than twenty before this. */
export async function limited(bench: Bench) {
  const { compare } = bench;
  const nothing = bench.at(starts, "stranger", { method: "POST", body: {} });
  const passed = { typescript: 0, native: 0 };
  for (let sent = 0; sent <= most; sent += 20)
    for (const answers of await Promise.all(Array.from({ length: 20 }, () => compare.ask(nothing))))
      for (const side of sides) passed[side] += answers[side].status === 429 ? 0 : 1;
  const isRight = sides.every((side) => passed[side] <= most && passed[side] > most - 20);
  compare.note("how many payments one may start", isRight ? null : `is ${passed.typescript} and ${passed.native}`);
  const soon = ({ text }: Answer) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0"));
  for (const [name, ask] of [
    ["a payment too many", nothing],
    ["a try too many", bench.at(recovers, "stranger", { method: "POST", body: {} })],
    ["a payment too many, unread", bench.at(starts, "stranger", { method: "POST", body: "{" })],
  ] as const)
    // The native host was started again since, so it counts from a later time.
    await compare.same(name, 429, ask, { told: soon, within: 600 });
  await compare.same("a payment of another account", 400, bench.at(starts, "owner", { method: "POST", body: {} }));
}
