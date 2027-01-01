import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { trap, type Caught } from "./collections-failures";
import { readable, type Ask, type Door } from "./compare";
import { sides } from "./databases";
import { align, blocking, committing, inserted } from "./identity-attempts";
import { again, shown } from "./inventory-adjustments";
import {
  alike,
  cancelled,
  eventsOf,
  failed,
  heldAs,
  lineKey,
  beside,
  must,
  next,
  notAccepted,
  of,
  opened,
  placed,
  letGo,
  reservations,
  reserve,
  told,
  unavailable,
  wants,
  type Buyer,
  type Line,
} from "./inventory-checkouts";
import { count } from "./inventory-locations";
import { stockEvents } from "./inventory-receipts";
import { cutOff } from "./inventory-returns";
import { event, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";

type Body = Readonly<Record<string, unknown>>;
type Result = Readonly<{ outcome: string; reservation?: Readonly<{ holdId: string }> }>;

const several = (bench: Bench, body: unknown, caller: Parameters<Bench["at"]>[1] = "stranger") =>
  bench.at(`${reservations}/batch`, caller, { method: "POST", body });
/** A line as a batch names it, under an attempt of its own. */
const named = (line: Body, mutationAttemptId: unknown = next()): Body => ({ ...line, mutationAttemptId });
const resultsOf = (text: string) => (JSON.parse(text) as { results: readonly Result[] }).results;
const outcomes = (text: string) =>
  resultsOf(text)
    .map(({ outcome }) => outcome)
    .join();

/** Asks both sides, and looks at what became of each line. */
async function become(bench: Bench, name: string, ask: Ask, expected: string, door: Door = "front") {
  const answers = await bench.compare.same(name, 200, ask, { door });
  const found = answers.native.status === 200 ? outcomes(answers.native.text) : answers.native.text;
  bench.compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  return answers;
}

/** A checkout of these lines, and the request that wants them all. */
async function all(bench: Bench, lines: readonly Line[], caller: Buyer = "stranger") {
  const checkoutSessionId = await opened(bench, lines, { caller });
  const asked = lines.map((line) => named(line));
  const wishes = lines.map((line) => ({ checkoutSessionId, ...line }));
  return { checkoutSessionId, asked, wishes, ask: several(bench, { checkoutSessionId, lines: asked }, caller) };
}

export async function refused(bench: Bench) {
  await stockUp(bench);
  const n = stock.wantedTogether;
  const lines = [wants(n, 1), wants(stock.wantedAfter, 1, { lineKey: beside })] as const;
  const checkoutSessionId = await opened(bench, lines);
  const good = () => named(lines[0]);
  const body = (...lines: readonly unknown[]) => ({ checkoutSessionId, lines });
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  for (const [name, asked] of [
    ["in a body that is no JSON", "{"],
    ["in a list", []],
    ["that are not there", { checkoutSessionId }],
    ["that are none", body()],
    ["that are no list", { checkoutSessionId, lines: { 0: good() } }],
    ["that are too many", body(...Array.from({ length: 51 }, good))],
    ["with a field nobody knows", { ...body(good()), lineKey }],
    ["of which one is nothing", body(good(), null)],
    ["of which one is a list", body(good(), [])],
    ["of which one names the checkout", body(good(), { ...good(), checkoutSessionId })],
    ["of which one has no name", body(good(), lines[1])],
    ["of which one has the name of nothing", body(good(), named(lines[1], "1"))],
    ["of which one has a number for a name", body(good(), named(lines[1], 1))],
    ["of which one has a list for a name", body(good(), named(lines[1], [next()]))],
  ] as const)
    await told(bench, `lines ${name}`, 400, several(bench, asked), notAccepted);
  const odd = { toString: 1, valueOf: 1 };
  for (const [name, status, asked, word] of [
    ["of no checkout", 400, { lines: [good()] }, "checkoutSessionId must start with chk_."],
    ["of no checkout and no item", 400, { lines: [named({})] }, "checkoutSessionId must start with chk_."],
    ["of which one is of no item", 400, body(good(), named({})), "inventoryItemId must start with inv_."],
    [
      "of which one is of no seller",
      400,
      body(good(), named({ ...lines[1], sellerAccountId: "ACC_1" })),
      "sellerAccountId must start with acc_.",
    ],
    ["of which one has no text", 500, body(good(), named({ ...lines[1], lineKey: odd })), "internal_error"],
    ["of which one has no number", 500, body(good(), named({ ...lines[1], quantity: odd })), "internal_error"],
  ] as const)
    await told(bench, `lines ${name}`, status, several(bench, asked), word);

  const two = (rest: Body = {}) => ({ ...body(named(lines[0]), named(lines[1])), ...rest });
  const only = "refused,not-tried";
  await become(bench, "lines of a checkout nobody has", several(bench, two({ checkoutSessionId: "chk_nobody" })), only);
  await become(bench, "lines of another's checkout", several(bench, two(), "owner"), only);
  const most = { checkoutSessionId: "chk_nobody", lines: Array.from({ length: 50 }, good) };
  await become(
    bench,
    "as many lines as may be",
    several(bench, most),
    ["refused", ...Array<string>(49).fill("not-tried")].join(),
  );
  const gone = await opened(bench, lines, {}, cancelled);
  await become(
    bench,
    "lines of a checkout that was cancelled",
    several(bench, two({ checkoutSessionId: gone })),
    "refused,not-tried",
  );
  const unread = await opened(bench, lines, {}, event("checkout.session.other", {}));
  await become(
    bench,
    "lines of a checkout that says what nobody knows",
    several(bench, two({ checkoutSessionId: unread })),
    "unconfirmed,not-tried",
  );
  await become(
    bench,
    "a line of another number",
    several(bench, body(named({ ...lines[0], quantity: 2 }), named(lines[1]))),
    only,
  );
  const after = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  bench.compare.note("refused lines", String(after) === String(before) ? null : `stored ${after}, not ${before}`);
  await align(bench, "inventory");
}

export async function kept(bench: Bench) {
  await stockUp(bench);
  const n = stock.wantedTogether;
  const other = stock.wantedBeside;
  for (const [caller, door] of [
    ["stranger", "front"],
    ["checkout guest", "back"],
  ] as const) {
    const title = `several lines of the ${caller}`;
    // One of them wants more than is free, and the others go on.
    const lines = [
      wants(n, 2),
      wants(stock.wantedLast, 2, { lineKey: beside }),
      wants(other, 1),
      wants(stock.wantedAfter, 1, { lineKey: beside }),
    ] as const;
    const { ask, asked, wishes } = await all(bench, lines, caller);
    const made = await become(bench, title, ask, "held,refused,held,held", door);
    for (const nth of [0, 2, 3])
      bench.compare.note(
        `${title}, number ${nth}`,
        resultsOf(made.native.text)[nth]?.reservation?.holdId === heldAs(wishes[nth]!) ? null : "has another hold",
      );
    bench.compare.note(title, made.native.text.includes(unavailable) ? null : "is not told what is short");
    await again(bench, title, 200, ask, made);
    // Each is the line it would be alone, whichever request it was in.
    for (const nth of [0, 3]) {
      const attempt = String(asked[nth]!.mutationAttemptId);
      const alone = reserve(bench, wishes[nth], { attempt, caller });
      const name = `${title}, number ${nth} alone`;
      await told(bench, name, 201, alone, heldAs(wishes[nth]!), door);
      await told(bench, `${name}: what became of it`, 200, bench.at(`/mutation-attempts/${attempt}`, caller), "hld_");
    }
    await bench.sync();
    await again(bench, `${title}, once the worker saw them`, 200, ask, made);
  }

  // What came of a line before counts, also where it was asked for alone.
  const two = [wants(n, 1), wants(other, 1, { lineKey: beside })] as const;
  const half = await all(bench, two);
  const first = { attempt: String(half.asked[0]!.mutationAttemptId) };
  await told(bench, "one of two lines", 201, reserve(bench, half.wishes[0], first), heldAs(half.wishes[0]!));
  await become(bench, "two lines, one of them held", half.ask, "held,held");

  // Any other refusal ends it, and what was held before stays.
  const torn = await all(bench, [wants(n, 1), wants(other, 1.5), wants(stock.wantedAfter, 1)]);
  const stopped = await become(bench, "lines, one of them of half a card", torn.ask, "held,refused,not-tried");
  bench.compare.note("half a card", stopped.native.text.includes(failed) ? null : "is refused for something else");
  const { checkoutSessionId } = torn;
  const rest = several(bench, { checkoutSessionId, lines: [torn.asked[2]] });
  await become(bench, "the line that was not tried", rest, "held", "back");

  const twice = await all(bench, two);
  const sent = (...lines: readonly Body[]) =>
    several(bench, { checkoutSessionId: twice.checkoutSessionId, lines }, "stranger");
  const attempt = next();
  await become(
    bench,
    "two lines of one name",
    sent(named(two[0], attempt), named(two[1], attempt), named(two[1])),
    "held,refused,not-tried",
  );
  // The list does not show its hold yet.
  await become(
    bench,
    "a line that is there twice",
    sent(named(two[1]), named(two[1]), named(two[0], attempt)),
    "held,refused,not-tried",
  );
  await bench.sync();
  await become(bench, "a line that is there twice, later", sent(named(two[1]), named(two[1])), "held,held");
  const back = letGo(bench, heldAs(twice.wishes[0]!), of(twice.wishes[0]!));
  await told(bench, "one of several, let go", 200, back, `"status":"released"`);
  await bench.sync();
  await shown(bench, "the item of several lines", n, 60);
  await alike(bench);
  await align(bench, "inventory");
}

/** A line whose end nobody knows is the last that is tried, and the same request finds out. */
export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const [n, other] = [stock.wantedTogether, stock.wantedBeside];
  const settled = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`owner_stream:${stockEvents(other)}`]);
  const lines = [wants(n, 1), wants(other, 1), wants(stock.wantedAfter, 1, { lineKey: beside })] as const;
  const { ask } = await all(bench, lines);
  const late = "lines, one of an item somebody settles";
  await blocking(
    bench,
    settled,
    async () => {
      await become(bench, late, ask, "held,unconfirmed,not-tried");
    },
    "inventory",
  );
  await align(bench, "inventory");
  const made = await become(bench, `${late}, asked for again`, ask, "held,held,held");
  await again(bench, `${late}, asked for again`, 200, ask, made);

  // No line is begun once ten seconds have gone.
  const slow = await all(bench, [
    wants(n, 1),
    wants(other, 1),
    wants(stock.wantedAfter, 1, { lineKey: beside }),
    wants(stock.wantedLate, 1),
  ]);
  for (const side of sides)
    await bench.databases.on(side, "inventory").query(`
      CREATE FUNCTION parity_slow() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(3.6); RETURN NEW; END $$;
      CREATE TRIGGER parity_slow BEFORE INSERT ON event_store_events
        FOR EACH ROW WHEN (NEW.event_type = '${placed}') EXECUTE FUNCTION parity_slow()`);
  const title = "lines that take long";
  await become(bench, title, slow.ask, "held,held,held,not-tried");
  for (const side of sides)
    await bench.databases
      .on(side, "inventory")
      .query("DROP TRIGGER parity_slow ON event_store_events; DROP FUNCTION parity_slow()");
  await become(bench, `${title}, asked for again`, slow.ask, "held,held,held,held");
  await bench.sync();
  await alike(bench);
  await align(bench, "inventory");
}

/** The host dies at a second line, and the same is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const [n, other] = [stock.wantedTogether, stock.wantedBeside];
  const second = (caught: Caught): Caught => ({
    ...caught,
    when: `${caught.when} AND NEW.payload ->> 'itemId' = '${item(other)}'`,
  });
  for (const [word, write, isStored] of [
    ["at the hold of a second line", second(inserted(placed)), false],
    ["at the commit of a second line", second(committing(placed)), true],
  ] as const) {
    const lines = [wants(n, 1), wants(other, 1), wants(stock.wantedAfter, 1, { lineKey: beside })] as const;
    // The other side has all of them where the host dies once the second is stored, so that one is then the last.
    const { ask, wishes } = await all(bench, isStored ? lines.slice(0, 2) : lines);
    const native = databases.on("native", "inventory");
    if (isStored) await compare.alone(`what is cut off ${word}, on the other side`, "typescript", ask, "front", 200);
    else {
      const undo = [await trap(native, true, write), await trap(databases.on("typescript", "inventory"), true, write)];
      await become(bench, `what a database refuses ${word}`, ask, "held,unconfirmed,not-tried");
      for (const drop of undo) await drop();
      await align(bench, "inventory");
    }
    const drop = await trap(native, false, write);
    await cutOff(bench, word, ask);
    await drop();
    await align(bench, "inventory");
    await bench.restart();
    const title = `what was cut off ${word}, asked for again`;
    await again(bench, title, 200, ask, await become(bench, title, ask, isStored ? "held,held" : "held,held,held"));
    for (const wish of wishes) must(bench, title, await eventsOf(bench, heldAs(wish), placed), 1);
    await align(bench, "inventory");
  }
  await bench.sync();
  await alike(bench);
  await align(bench, "inventory");
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const placedOf = (n: number) =>
    count(bench, `event_store_events WHERE event_type = '${placed}' AND payload ->> 'itemId' = '${item(n)}'`);

  // One request many times: each line is held once, and told alike wherever it is held.
  const lines = [wants(stock.wantedTogether, 1), wants(stock.wantedBeside, 1, { lineKey: beside })] as const;
  const { ask, wishes } = await all(bench, lines);
  const one = "one batch many times";
  const same = await atOnce(
    bench,
    one,
    [200],
    Array.from({ length: crowd }, () => ask),
  );
  for (const wish of wishes) must(bench, one, await eventsOf(bench, heldAs(wish), placed), 1);
  for (const nth of [0, 1]) {
    const held = same.flatMap(({ text }) => resultsOf(text)[nth]?.reservation ?? []);
    compare.note(`${one}: number ${nth}`, held.length > 0 ? null : "nobody was told of it");
    must(bench, `${one}: answers of number ${nth}`, new Set(held.map((of) => readable(JSON.stringify(of)))).size, 1);
  }

  // Twelve buyers of eight, each with a line more that there is enough of.
  const few = stock.wantedFew;
  const asks: Ask[] = [];
  while (asks.length < crowd)
    asks.push((await all(bench, [wants(few, 1), wants(stock.wantedTogether, 1, { lineKey: beside })])).ask);
  const before = await placedOf(stock.wantedTogether);
  const name = "many batches for few";
  const won = (await atOnce(bench, name, [200], asks)).map(({ text }, nth) => ({
    results: resultsOf(text),
    isShort: text.includes(unavailable),
    isNative: nth % 2 === 0,
  }));
  const heldAt = (nth: number) => won.filter(({ results }) => results[nth]?.outcome === "held").length;
  must(bench, name, await placedOf(few), heldAt(0));
  must(bench, `${name}: the other line`, (await placedOf(stock.wantedTogether)) - before, heldAt(1));
  compare.note(name, heldAt(0) <= 8 ? null : `${heldAt(0)} have one of eight`);
  for (const { results, isShort } of won) {
    const [first, second] = results.map(({ outcome }) => outcome);
    const goesOn = first === "held" || (first === "refused" && isShort);
    compare.note(
      `${name}: the line after one that was ${first}`,
      goesOn === (second !== "not-tried") ? null : `is ${second}`,
    );
  }
  // The TypeScript API gives up on a buyer when others were first three times. The native host keeps what there is.
  const lost = won.filter(({ results, isNative }) => isNative && results[0]?.outcome !== "held").length;
  compare.note(
    name,
    heldAt(0) === 8 || lost === 0 ? null : `${heldAt(0)} have one, ${lost} of the native host have none`,
  );
}
