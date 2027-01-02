import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { id } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { sides, type Side } from "./databases";
import {
  account,
  align,
  allWell,
  dies,
  does,
  earned,
  gaps,
  has,
  kept,
  leaves,
  look,
  on,
  paying,
  pays,
  reserves,
  same,
  stored,
  ten,
  transferred,
  twelve,
  unstored,
} from "./settlement-payout-request";
import { refusal } from "./settlement-preview";
import { plenty, stripeOf } from "./settlement-stripe";
import { tellWallet, walletOf } from "./settlement-wallets";
import type { Reply } from "./stripe";
import { deaths, times, type Death } from "./writes";

const final = refusal(400, "payouts_not_allowed");
const requested = "settlement.payout.requested";
const wallet = walletOf(account);

/** The seller's payouts on one side, the last one first. */
export async function payouts(bench: Bench, side: Side): Promise<readonly string[]> {
  const { rows } = await on(bench, side).query<{ id: string }>(
    `SELECT payload->>'payoutId' AS id FROM event_store_events
      WHERE event_type = '${requested}' AND payload->>'accountId' = $1 ORDER BY global_position DESC`,
    [account],
  );
  return rows.map((row) => row.id);
}

/** What somebody does on one side while the payout is made, which has no name before it is stored. */
export type Meanwhile = (side: Side, payout: string) => Promise<unknown>;

/** Asks for a payout, and does something on both sides while this write of it waits. */
export async function duringIt(bench: Bench, write: Caught, meanwhile: Meanwhile, ask: () => Promise<unknown>) {
  const [first, second] = sides.map((side) => on(bench, side));
  const undo = [await trap(first!, false, write), await trap(second!, false, write)];
  let asked: Promise<unknown> = Promise.resolve();
  try {
    await holding(first!, (one) =>
      holding(second!, async (other) => {
        asked = ask();
        // It is waited for below, and fails there.
        asked.catch(() => {});
        await Promise.all([one(), other()]);
        for (const side of sides) await meanwhile(side, (await payouts(bench, side))[0]!);
      }),
    );
  } finally {
    await asked.catch(() => {});
    for (const drop of undo) await drop();
  }
  await asked;
}

/** Stores what somebody else says of a payout that was only asked for. */
const tells =
  (bench: Bench, events: readonly (readonly [kind: string, payload: JsonObject])[]): Meanwhile =>
  (side, payout) =>
    createPostgresEventStore({ pool: on(bench, side) }).appendToStream({
      streamId: `settlement.payout-${payout}`,
      expectedVersion: 1,
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: account },
      } as unknown as EventStoreContext,
      events: events.map(([kind, payload]) => ({
        eventType: `settlement.payout.${kind}`,
        payload: { payoutId: payout, ...payload },
      })),
    });

const amounts = { requestedAmount: "10.00", feeAmount: "0.28", netAmount: "9.72" };
const references = {
  providerTransferReference: "tr_parity_9",
  providerPayoutReference: "po_parity_9",
  providerStatus: "pending",
};

/** Others write to the wallet between the look at it and the write of the payout, which then looks at it again. */
export async function overtaken(bench: Bench) {
  const { compare } = bench;
  // The head of the wallet is locked after the payout's.
  const isPayout = "starts_with(NEW.stream_id, 'settlement.payout-pyo_')";
  const head: Caught = {
    table: "event_store_streams",
    on: "BEFORE INSERT ON event_store_streams",
    when: isPayout,
  };
  for (const [amount, status, replies] of [
    ["15.00", 400, [look, plenty]],
    ["7.51", 400, [look, plenty]],
    ["7.50", 201, allWell],
  ] as const) {
    const name = `${amount} is reserved meanwhile`;
    await has(bench, { events: earned("20.00") });
    const places: Meanwhile = async (side) => {
      if (side === "native") await tellWallet(bench, account, [reserves(amount)], 2);
    };
    const ask = () => does(bench, name, status, pays(bench, twelve, "a key"), replies, "in-transit", "elsewhere");
    await duringIt(bench, head, places, ask);
    if (status === 400) await unstored(bench, name);
    const { left } = await sound(bench, name);
    compare.note(name, left === (status === 400 ? 2_000 : 750) ? null : `the wallet has ${left}`);
  }

  // Somebody is first each time. A sequence counts what is rolled back as well.
  const name = "others are first each time";
  await has(bench);
  for (const side of sides)
    await on(bench, side).query(`
      CREATE SEQUENCE parity_tries;
      CREATE FUNCTION parity_ahead() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        PERFORM nextval('parity_tries');
        UPDATE event_store_streams SET current_version = current_version + 1 WHERE stream_id = '${wallet.stream}';
        RETURN NEW;
      END $$;
      CREATE TRIGGER parity_ahead BEFORE INSERT ON event_store_streams
        FOR EACH ROW WHEN (${isPayout}) EXECUTE FUNCTION parity_ahead()`);
  await does(bench, name, 400, pays(bench, ten, "a key"), [look, plenty]);
  await unstored(bench, name);
  for (const side of sides) {
    const { rows } = await on(bench, side).query<{ tries: number }>(
      "SELECT last_value::int AS tries FROM parity_tries",
    );
    compare.note(name, rows[0]?.tries === 5 ? null : `${side} tried ${rows[0]?.tries} times`);
    await on(bench, side).query("DROP FUNCTION parity_ahead CASCADE; DROP SEQUENCE parity_tries");
  }
  await does(bench, `${name}, and then not`, 201, pays(bench, ten, "a key"), allWell, "in-transit");
  await gaps(bench);
}

/** A check of the workers has the payout, or finished it, while the request for it stood still. */
export async function takenOver(bench: Bench) {
  const hold: Caught = {
    table: "settlement_work_claims",
    on: "BEFORE INSERT ON settlement_work_claims",
    when: "NEW.owner_id <> 'another'",
  };
  const at = new Date().toISOString();
  const takes: Meanwhile = (side, payout) =>
    on(bench, side).query(
      `INSERT INTO settlement_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
        VALUES ('payout-provider-attempt', $1, 'another', now() + INTERVAL '10 minutes', 1, now())`,
      [payout],
    );
  const named: readonly [string, JsonObject] = ["provider-references-recorded", { ...references, recordedAt: at }];
  const sent: readonly [string, JsonObject] = ["in-transit-recorded", { ...references, ...amounts, sentAt: at }];
  const failed: readonly [string, JsonObject] = [
    "failed",
    {
      failureReason: "Stopped.",
      providerStatus: "failed",
      providerFailureCode: null,
      providerFailureMessage: null,
      ...amounts,
      failedAt: at,
    },
  ];
  for (const [name, meanwhile, status] of [
    ["somebody has it", takes, "requested"],
    ["somebody sent it", tells(bench, [named, sent]), "in-transit"],
    ["somebody closed it", tells(bench, [failed]), "failed"],
  ] as const) {
    await has(bench);
    const ask = () => does(bench, name, 201, pays(bench, ten, "a key"), [look, plenty], status);
    await duringIt(bench, hold, meanwhile, ask);
    await does(bench, `${name}, again`, 201, pays(bench, ten, "a key"), [], status);
  }

  // Somebody asked Stripe for it and is gone. Whatever is on record of that, a check looks at Stripe first.
  const asks =
    (kind: string, status: string): Meanwhile =>
    (side, payout) =>
      on(bench, side).query(
        `INSERT INTO settlement_provider_operations
            (operation_key, provider_name, operation_kind, account_id, payout_id, idempotency_key, status, created_at, updated_at)
          VALUES ('payout:' || $1 || ':' || $2, 'stripe', $2, $3, $1, 'settlement:payout:' || $1, $4, $5, $5)`,
        [payout, kind, account, status, at],
      );
  for (const [kind, status] of [
    ["platform-transfer-create", "pending"],
    ["platform-transfer-create", "succeeded"],
    ["platform-transfer-create", "failed"],
    ["connected-account-payout-create", "pending"],
  ] as const) {
    const name = `a ${kind} is ${status}`;
    await has(bench);
    const ask = () => does(bench, name, 201, pays(bench, ten, "a key"), [look, plenty], "requested");
    await duringIt(bench, hold, asks(kind, status), ask);
    await does(bench, `${name}, again`, 201, pays(bench, ten, "a key"), [], "requested");
  }

  // The hold is gone by the time Stripe answers.
  const slow = (reply: Reply): Reply => ({ ...reply, after: 1_500 });
  const loses = [
    ["taken", "owner_id = 'another', claim_expires_at = now() + INTERVAL '10 minutes'"],
    ["over", "claim_expires_at = now()"],
  ] as const;
  for (const [how, change] of loses)
    for (const [name, replies, status] of [
      ["a transfer", [look, plenty, slow(transferred)], "requested"],
      ["a transfer it refuses", [look, plenty, slow(final)], "requested"],
      ["a payout", [look, plenty, transferred, kept, slow(paying)], "in-transit"],
      ["a payout it refuses", [look, plenty, transferred, kept, slow(final)], "requested"],
    ] as const) {
      const what = `the hold is ${how} during ${name}`;
      await has(bench);
      const asked = does(bench, what, 201, pays(bench, ten, "a key"), replies, status);
      asked.catch(() => {});
      const stripe = stripeOf(bench);
      await until("the last request", async () =>
        Object.values(stripe.asked()).every(({ length }) => length === replies.length),
      );
      for (const side of sides)
        await on(bench, side).query(`UPDATE settlement_work_claims SET ${change} WHERE entity_id = $1`, [
          (await payouts(bench, side))[0],
        ]);
      await asked;
      await does(bench, `${what}, again`, 201, pays(bench, ten, "a key"), [], status);
    }
}

/** What each thing was named that Stripe was asked to make on the native side. */
export const namesAsked = (bench: Bench) =>
  stripeOf(bench)
    .asked()
    .native.flatMap(({ headers }) => headers.filter((header) => header.startsWith("idempotency-key: ")));

type Entry = Readonly<{ payout: string | null; entry: string; direction: string; amount: string }>;

/** The native side took and gave nothing twice, and has never paid out more than there was. */
export async function sound(bench: Bench, name: string) {
  const { compare } = bench;
  const { rows } = await on(bench, "native").query<Entry>(
    `SELECT payload->>'payoutId' AS payout, payload->>'ledgerEntryId' AS entry, payload->>'direction' AS direction,
        payload->>'amount' AS amount
      FROM event_store_events WHERE stream_id = $1 AND event_type = 'settlement.wallet.ledger-entry-posted'
      ORDER BY stream_version`,
    [wallet.stream],
  );
  const twice = rows.length - new Set(rows.map(({ entry }) => entry)).size;
  compare.note(name, twice === 0 ? null : `${twice} entries are there twice`);
  let left = 0;
  const costs = new Map<string, number>();
  for (const { payout, direction, amount } of rows) {
    const cents = Math.round(Number(amount) * 100) * (direction === "credit" ? 1 : -1);
    left += cents;
    if (left < 0) compare.note(name, `the wallet has ${left}`);
    if (payout !== null) costs.set(payout, (costs.get(payout) ?? 0) + cents);
  }
  for (const [payout, cost] of costs) if (cost > 0) compare.note(name, `${payout} gave ${cost} more than it took`);
  return { left, costs };
}

/** The host dies or its caller leaves while a payout is made. Asked again, nothing is taken or sent twice. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const row = (name: string, table: string, on: "INSERT" | "UPDATE", when = "true"): Death => [
    name,
    { table, on: `BEFORE ${on} ON ${table}`, when },
    false,
  ];
  const entry = (kind: string): Death => {
    const [, write, isStored] = deaths("settlement.wallet.ledger-entry-posted")[0];
    return [
      `the entry of the ${kind}`,
      { ...write, when: `${write.when} AND NEW.payload->>'kind' = '${kind}'` },
      isStored,
    ];
  };
  const operations = "settlement_provider_operations";
  // How the TypeScript API answers when its database fails there, how many things Stripe was asked to make, and what
  // the same key is told then: the payout is made now, or it is as it was.
  type Then = "anew" | "requested" | "in-transit";
  const found: readonly (readonly [Death, refused: number, made: number, Then])[] = [
    [row("the key", "settlement_payout_request_idempotency", "INSERT"), 503, 0, "anew"],
    [deaths(requested)[0], 400, 0, "anew"],
    [entry("payout"), 400, 0, "anew"],
    [entry("fee"), 400, 0, "anew"],
    [deaths(requested)[1], 400, 0, "requested"],
    [row("the hold", "settlement_work_claims", "INSERT"), 201, 0, "requested"],
    [row("what is asked", operations, "INSERT"), 201, 0, "requested"],
    [row("what was made", operations, "UPDATE", "NEW.status = 'succeeded'"), 201, 1, "requested"],
    [deaths("settlement.payout.provider-references-recorded")[0], 201, 1, "requested"],
    [deaths("settlement.payout.provider-references-recorded")[1], 201, 1, "requested"],
    [
      row(
        "the word that the payout was made",
        operations,
        "UPDATE",
        "NEW.status = 'succeeded' AND NEW.operation_kind = 'connected-account-payout-create'",
      ),
      201,
      3,
      "requested",
    ],
    [deaths("settlement.payout.in-transit-recorded")[0], 201, 3, "requested"],
    [deaths("settlement.payout.in-transit-recorded")[1], 201, 3, "in-transit"],
  ];
  for (const [n, [death, refused, made, then]] of found.entries()) {
    const name = `${n}: ${death[0]}`;
    const ask = pays(bench, ten, "a key");
    await has(bench);
    await align(bench);
    stripe.answers(allWell);
    await dies(bench, death, ask, refused, 201);
    const before = namesAsked(bench);
    compare.note(name, before.length === made ? null : `Stripe was asked for ${before.length} things, not ${made}`);
    compare.note(name, new Set(before).size === before.length ? null : "asked for one thing twice");
    stripe.answers(then === "anew" ? allWell : []);
    const again = await compare.alone(`${name}, again`, "native", ask, "front", 201);
    const { status } = again.json<{ status: string }>();
    compare.note(name, status === (then === "anew" ? "in-transit" : then) ? null : `is ${status}`);
    if (then !== "anew") compare.note(name, namesAsked(bench).length === 0 ? null : "asked Stripe again");
    const many = (await payouts(bench, "native")).length;
    compare.note(name, many === 1 ? null : `there are ${many} payouts`);
    const { left } = await sound(bench, name);
    compare.note(name, left === 49_000 ? null : `the wallet has ${left}`);
  }

  const name = "nobody waits";
  await has(bench);
  await align(bench);
  stripe.answers(allWell);
  // How the setup is, the month and what it counts, the payout, two debits, two references and that it is on its way.
  await leaves(bench, deaths(requested)[0][1], pays(bench, ten, "a key"), 9, 201);
  await until("the end of the hold", async () => {
    const { rows } = await on(bench, "native").query(
      "SELECT FROM settlement_work_claims WHERE entity_id = $1 AND claim_expires_at > now()",
      [(await payouts(bench, "native"))[0]],
    );
    return rows.length === 0;
  });
  compare.note(name, stripe.difference(allWell.length, { twins: compare.twins }));
  await same(bench, name);
  await gaps(bench);
}

/** Many requests at once, at either host: with one key they are one, and without they never take what is not there. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const reply = (path: string): Reply => {
    if (path.startsWith("/v2/core/accounts/")) return look;
    if (path.startsWith("/v1/balance_settings")) return kept;
    if (path.startsWith("/v1/balance")) return plenty;
    return path.startsWith("/v1/transfers") ? transferred : paying;
  };
  const once = (name: string, payouts: number) => {
    const names = namesAsked(bench);
    compare.note(name, new Set(names).size === names.length ? null : "asked Stripe for one thing twice");
    const transfers = names.filter((one) => one.endsWith(":transfer")).length;
    compare.note(name, transfers === payouts ? null : `${transfers} transfers for ${payouts} payouts`);
  };
  type Told = Readonly<{ id: string; status: string }>;

  await has(bench);
  stripe.answers([], reply);
  const one = "one key";
  const ask = pays(bench, ten, "a key");
  // Each looks the setup up first. With this many at once some lose every turn at storing it, and give the key back
  // while nothing is stored. So one that comes later may be the one that makes the payout.
  const looked = async () => {
    const { rows } = await on(bench, "native").query(
      "SELECT FROM event_store_events WHERE event_type = 'settlement.payout-readiness.recorded' AND payload->>'accountId' = $1",
      [account],
    );
    return rows.length;
  };
  const first = await stored(bench);
  const together = await atOnce(
    bench,
    one,
    [201, 503],
    times(() => ask),
  );
  const alike = together.filter(({ status }) => status === 201);
  const again = await compare.alone(`${one}, again`, "native", ask, "front", 201);
  const ids = new Set([...alike, again].map((answer) => answer.json<Told>().id));
  compare.note(one, ids.size === 1 ? null : `${ids.size} payouts`);
  const [more, looks] = [(await stored(bench)) - first, await looked()];
  compare.note(one, more === looks + 8 && looks > 0 ? null : `${more} events, ${looks} of them of the setup`);
  once(one, 1);
  const { left } = await sound(bench, one);
  compare.note(one, left === 49_000 ? null : `the wallet has ${left}`);
  await compare.alone(`${one}, once more`, "native", ask, "front", 201);
  once(`${one}, once more`, 1);

  await has(bench);
  stripe.answers([], reply);
  const many = "no key";
  const before = await stored(bench);
  // The page of the wallet has enough for each of them, and the wallet for five.
  const answers = await atOnce(
    bench,
    many,
    [201, 400, 503],
    times(() => pays(bench, { amount: "100.00" })),
  );
  const done = answers.filter(({ status }) => status === 201).map((answer) => answer.json<Told>());
  const all = await payouts(bench, "native");
  compare.note(many, done.length === all.length ? null : `${done.length} answers for ${all.length} payouts`);
  const others = answers.filter(
    ({ status, text }) => status === 400 && !/too low for this payout|Your payout wasn't requested/.test(text),
  );
  for (const { text } of others) compare.note(many, `says ${text}`);
  const unsure = answers.filter(
    ({ status, text }) => status === 503 && !text.includes("payout_destination_unavailable"),
  );
  for (const { text } of unsure) compare.note(many, `says ${text}`);
  const sent = done.filter(({ status }) => status === "in-transit").map((payout) => payout.id);
  const isSound = sent.length > 0 && sent.length <= 5 && sent.length === done.length;
  compare.note(many, isSound ? null : `${sent.length} of ${done.length} were sent`);
  once(many, sent.length);
  const { costs } = await sound(bench, many);
  for (const payout of sent) if (costs.get(payout) !== -10_000) compare.note(many, `${payout} was not paid for`);
  const { rows: months } = await on(bench, "native").query(
    "SELECT FROM event_store_events WHERE event_type = 'settlement.payout.monthly-baseline-recorded' AND payload->>'accountId' = $1",
    [account],
  );
  compare.note(many, months.length === 1 ? null : `${months.length} months began`);
  compare.note(many, (await stored(bench)) > before ? null : "nothing is stored");
  await gaps(bench);
}

/** A host without an account at Stripe leaves payouts to the TypeScript API, and so does one that is told to. */
export async function handedBack(bench: Bench) {
  for (const [name, settings] of [
    ["no account", { NATIVE_STRIPE_SECRET_KEY: "" }],
    ["told to", { PLATFORM_API_NATIVE_EXCEPT: "settlement:writes" }],
  ] as const) {
    await bench.restart(settings);
    const stripe = stripeOf(bench);
    await has(bench);
    await align(bench);
    stripe.answers(allWell);
    await bench.compare.same(name, 201, pays(bench, ten, "a key"), { relayed: true });
    bench.compare.note(name, stripe.difference(allWell.length, { twins: bench.compare.twins }));
    await same(bench, name);
    stripe.answers([]);
    await bench.compare.same(`${name}, nothing`, 400, pays(bench, {}), { relayed: true });
  }
  await bench.restart();
}
