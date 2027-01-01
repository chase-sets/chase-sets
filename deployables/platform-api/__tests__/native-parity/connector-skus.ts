import { randomUUID } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { named, print } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import { alike as standing, rests } from "./connector-claims";
import { brings, says, takes } from "./connector-ingests";
import * as held from "./connector-pairing";
import { paired, type Both } from "./connector-pairing";
import { sides, type Side } from "./databases";
import { card, type Row } from "./inventory-words";
import { ago, hour } from "./times";

const inventory = "inventory";
const claimed = "channel_connector_sku_read_claims";
const links = "inventory_channel_sku_links";
const then = "2026-12-20T10:00:00.000Z";
const later = ago(-hour);

const dimension = (name: string, codes: readonly string[]) => ({
  dimensionId: name.toLowerCase(),
  dimensionName: name,
  required: true,
  appliesWhen: [],
  allowedOptions: codes.map((code) => ({ optionId: code, code, label: `Of ${code}` })),
});
const schema = (...dimensions: readonly ReturnType<typeof dimension>[]) => ({
  canonicalDimensionOrder: dimensions.map(({ dimensionId }) => ({ dimensionId })),
  dimensions,
});
const condition = dimension("Condition", ["near-mint", "good"]);
const printing = dimension("Printing", ["normal", "holofoil"]);
/** TCGplayer's products: one whose SKUs say all there is to know, one that leaves a question, and one nobody knows. */
export const products = { plain: 9_801, asks: 9_802, unknown: 9_803 } as const;

const prepared = new WeakSet<Bench>();
export async function prepare(bench: Bench) {
  if (prepared.has(bench)) return;
  prepared.add(bench);
  for (const side of sides) {
    const db = bench.databases.on(side, inventory);
    for (const [n, product_schema] of [
      [products.plain, schema(condition, printing)],
      [products.asks, schema(condition, printing, dimension("Edition", ["first", "unlimited"]))],
    ] as const) {
      await insert(db, "inventory_catalog_items", {
        catalog_item_id: card(n),
        title: `Asked about ${n}`,
        status: "active",
        language_code: "en",
        product_schema,
        card_number: "25",
        updated_at: then,
      });
      await insert(db, "inventory_catalog_external_catalog_item_references", {
        provider_key: "tcgplayer",
        external_key: `product:${n}`,
        catalog_item_id: card(n),
        updated_at: then,
      });
    }
  }
}

type Question = Readonly<{
  /** The product the SKU is asked of. */
  of?: number;
  link?: Row;
  isAsked?: boolean;
  until?: string;
  /** How the link stands once it is answered. */
  ends?: string;
  outcome: unknown;
}>;
const evidence = (sku: number) => print(`sku ${sku}`);
const facts = (sku: number, product: number, more: Row = {}) => ({
  skuId: `${sku}`,
  productId: `${product}`,
  condition: "Near Mint",
  printing: "Holofoil",
  language: "English",
  ...more,
});
const answer = (sku: number, outcome: unknown, more: Row = {}) => ({
  skuId: `${sku}`,
  evidenceDigest: evidence(sku),
  claim: 1,
  outcome,
  ...more,
});
const just = (kind: string) => ({ kind });
const observed = (sku: number, product: number, more: Row = {}) => ({
  kind: "observed",
  facts: facts(sku, product, more),
});
const sent = (results: unknown, more: Row = {}) => ({ inboundKind: "sku-facts/v1", results, ...more });

let last = 70_000;
const next = () => (last += 1);

/** An extension that may read SKUs. */
async function reader(bench: Bench, door: "front" | "back" = "front") {
  await prepare(bench);
  const of = await paired(bench, door);
  await held.changed(bench, of.connection, "sku_reads_granted = true");
  return of;
}

/** Asks the last pairing of a connection about SKUs, as a claim of it does. */
async function asks(bench: Bench, connection: number, questions: ReadonlyMap<number, Question>) {
  const lease = randomUUID();
  for (const side of sides) {
    for (const [sku, { of = products.plain, link }] of questions)
      await insert(bench.databases.on(side, inventory), links, {
        account_id: accounts.owner,
        provider_key: "tcgplayer",
        sku_id: `${sku}`,
        connection_id: named(connection),
        evidence_digest: evidence(sku),
        listing: {
          productLine: "Pokemon",
          setName: "Set",
          productName: `SKU ${sku}`,
          number: "025/102",
          condition: "NM",
        },
        state: "matching",
        candidate_product_id: `${of}`,
        attempts: 1,
        claim_generation: 1,
        next_attempt_at: then,
        updated_at: then,
        ...link,
      });
    const db = bench.databases.on(side, context);
    await db.query(
      `INSERT INTO channel_connector_dispatch_windows
         (connection_id, pairing_id, reservation_id, nonce, cooldown_ms, not_before, completed)
       SELECT connection_id, pairing_id, 'sku-reads:' || $2::text, $2::uuid, 10000, $3, false
       FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired'
       ON CONFLICT (connection_id) DO UPDATE SET pairing_id = EXCLUDED.pairing_id, nonce = EXCLUDED.nonce,
         reservation_id = EXCLUDED.reservation_id, not_before = EXCLUDED.not_before, completed = false`,
      [named(connection), lease, later],
    );
    for (const [sku, { of = products.plain, isAsked = true, until = later }] of questions)
      if (isAsked)
        await db.query(
          `INSERT INTO ${claimed}
             (connection_id, sku_id, pairing_id, grant_id, account_id, product_id, evidence_digest, claim, lease, lease_until)
           SELECT connection_id, $2, pairing_id, grant_id, $3, $4, $5, 1, $6, $7
           FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired'`,
          [named(connection), `${sku}`, accounts.owner, `${of}`, evidence(sku), lease, until],
        );
  }
  return [...questions].map(([sku, { outcome }]) => answer(sku, outcome));
}
/** One question, which waits for its answer. */
async function one(bench: Bench, connection: number, more: Partial<Question> = {}) {
  const sku = next();
  const outcome = observed(sku, more.of ?? products.plain);
  const results = await asks(bench, connection, new Map([[sku, { outcome, ...more }]]));
  return { sku, results };
}

/** What both sides have stored: the questions, whose turn it is and what the SKUs are. */
async function alike(bench: Bench, when: string) {
  await standing(bench, when);
  for (const [name, table, key] of [
    [context, claimed, "connection_id, sku_id"],
    [inventory, links, "sku_id"],
    [inventory, "inventory_channel_sku_form_assertions", "account_id"],
  ] as const)
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, name),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}
/** A SKU stands like this on both sides. */
async function stands(bench: Bench, name: string, sku: number, right: string) {
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, inventory).query<{ stands: string }>(
      `SELECT concat_ws(' ', state, reason, 'after ' || attempts, 'claim ' || claim_generation,
         CASE WHEN facts IS NULL THEN 'unread' ELSE 'read' END) AS stands FROM ${links} WHERE sku_id = $1`,
      [`${sku}`],
    );
    bench.compare.note(`${name}, ${side}`, rows[0]!.stands === right ? null : `is ${rows[0]!.stands}, not ${right}`);
  }
}
/** So many questions of a connection still wait. */
async function waits(bench: Bench, name: string, connection: number, right: number) {
  for (const side of sides) {
    const { rows } = await bench.databases
      .on(side, context)
      .query<{ n: number }>(`SELECT count(*)::int AS n FROM ${claimed} WHERE connection_id = $1`, [named(connection)]);
    bench.compare.note(`${name}, ${side}`, rows[0]!.n === right ? null : `${rows[0]!.n} wait, not ${right}`);
  }
}

/** Each answer is taken once, and tells what the SKU is. */
export async function answered(bench: Bench) {
  for (const door of doors) {
    const { connection, access } = await reader(bench, door);
    const questions: Readonly<Record<string, (sku: number) => Question>> = {
      "one that says all": (sku) => ({
        ends: "matched after 1 claim 1 read",
        outcome: observed(sku, products.plain),
      }),
      "one the seller is asked about": (sku) => ({
        of: products.asks,
        ends: "needs-you choose-details after 1 claim 1 read",
        outcome: observed(sku, products.asks),
      }),
      "one of a product nobody knows": (sku) => ({
        of: products.unknown,
        outcome: observed(sku, products.unknown),
      }),
      "one in words nobody knows": (sku) => ({ outcome: observed(sku, products.plain, { condition: "Chewed" }) }),
      "one the product does not list": () => ({
        ends: "matching after 0 claim 2 unread",
        outcome: just("sku-absent"),
      }),
      "one no product lists": () => ({
        link: { candidate_product_id: null },
        ends: "excluded not-found-on-channel after 1 claim 1 unread",
        outcome: just("sku-absent"),
      }),
      "one that could not be read": () => ({ ends: "matching after 1 claim 2 unread", outcome: just("unreadable") }),
      "one that could not be read often": () => ({
        link: { attempts: 10 },
        ends: "matching after 10 claim 2 unread",
        outcome: just("incomplete"),
      }),
      "one of another product than was asked": (sku) => ({
        ends: "matching after 1 claim 1 unread",
        outcome: observed(sku, products.asks),
      }),
      "one nobody asked about": (sku) => ({
        isAsked: false,
        ends: "matching after 1 claim 1 unread",
        outcome: observed(sku, products.plain),
      }),
      "one that was asked too long ago": (sku) => ({
        until: ago(hour),
        ends: "matching after 1 claim 1 unread",
        outcome: observed(sku, products.plain),
      }),
      "one that was asked about again": (sku) => ({
        link: { claim_generation: 2 },
        ends: "matching after 1 claim 2 unread",
        outcome: observed(sku, products.plain),
      }),
      "one that is listed otherwise now": (sku) => ({
        link: { evidence_digest: print("another") },
        ends: "matching after 1 claim 1 unread",
        outcome: observed(sku, products.plain),
      }),
      "one that is known by now": (sku) => ({
        link: { state: "excluded", reason: "not-found-on-channel" },
        ends: "excluded not-found-on-channel after 1 claim 1 unread",
        outcome: observed(sku, products.plain),
      }),
      "one that resembles another by now": (sku) => ({
        link: { candidate_product_id: `${products.asks}` },
        ends: "matching after 1 claim 2 unread",
        outcome: observed(sku, products.plain),
      }),
    };
    const all = Object.entries(questions).map(([name, question]) => {
      const sku = next();
      return { name, sku, question: question(sku) };
    });
    const results = await asks(bench, connection, new Map(all.map(({ sku, question }) => [sku, question])));
    await takes(bench, "many answers", brings(access, connection, sent(results)), door);
    for (const { name, sku, question } of all)
      if (question.ends) await stands(bench, `${name}, ${door}`, sku, question.ends);
    await waits(bench, "after many answers", connection, 1);
    await rests(bench, "after an answer", connection, 0);
    await says(
      bench,
      "the answers again",
      403,
      "authorization-refused",
      brings(access, connection, sent(results)),
      door,
    );

    const { sku, results: wrong } = await one(bench, connection);
    for (const [name, more] of [
      ["another question", { claim: 2 }],
      ["another listing", { evidenceDigest: print("another") }],
    ] as const) {
      const other = [{ ...wrong[0]!, ...more }];
      await says(bench, name, 403, "authorization-refused", brings(access, connection, sent(other)), door);
    }
    await stands(bench, "after answers to something else", sku, "matching after 1 claim 1 unread");
    await takes(bench, "the answer to the question", brings(access, connection, sent(wrong)), door);
    await held.shows(bench, connection, "paired", door);
  }
  await alike(bench, "after every answer");
}

/** How long TCGplayer is left alone after an answer. */
export async function rested(bench: Bench) {
  const { connection, access } = await reader(bench);
  const cases: readonly (readonly [name: string, rest: number, outcome: unknown, asked?: number])[] = [
    ["nothing read", 10_000, just("incomplete")],
    ["nothing to read", 10_000, just("unreadable")],
    ["nothing there", 0, just("sku-absent")],
    ["a short wait", 10_000, just("sku-absent"), 1],
    ["a wait", 90_000, just("incomplete"), 90],
    ["a wait of a day", 3_600_000, just("incomplete"), 86_400],
  ];
  for (const [name, rest, outcome, asked] of cases) {
    const { results } = await one(bench, connection, { outcome });
    const body = sent(results, asked === undefined ? {} : { retryAfterSeconds: asked });
    await takes(bench, name, brings(access, connection, body), "front");
    await rests(bench, name, connection, rest);
  }
  // A turn that somebody else has by now, or that is over, is not ended.
  const { results } = await one(bench, connection);
  await everywhere(bench, "UPDATE channel_connector_dispatch_windows SET nonce = $2 WHERE connection_id = $1", [
    named(connection),
    randomUUID(),
  ]);
  await takes(bench, "an answer in the turn of another", brings(access, connection, sent(results)), "front");
  await alike(bench, "after every rest");
}

/** What is no answer, and who may not give one. */
export async function refusals(bench: Bench) {
  const { connection, access } = await reader(bench);
  const { sku, results } = await one(bench, connection);
  const only = results[0]!;
  const bodies: Readonly<Record<string, unknown>> = {
    "no answers": sent([]),
    "answers that are none": sent({}),
    "no list": sent(undefined),
    "an answer that is nothing": sent([null]),
    "an answer that is a list": sent([[]]),
    "an answer twice": sent([only, only]),
    "more answers than are asked for": sent(Array.from({ length: 21 }, (_, n) => answer(n + 1, just("incomplete")))),
    "something else": sent(results, { more: 1 }),
    "a name for them": sent(results, { externalReference: "a" }),
    "an answer with something else": sent([{ ...only, more: 1 }]),
    "a SKU that is a number": sent([{ ...only, skuId: sku }]),
    "a SKU that begins with nothing": sent([{ ...only, skuId: "01" }]),
    "a SKU too long": sent([{ ...only, skuId: "1".repeat(17) }]),
    "evidence in capitals": sent([{ ...only, evidenceDigest: evidence(sku).toUpperCase() }]),
    "no evidence": sent([{ ...only, evidenceDigest: undefined }]),
    "no question": sent([{ ...only, claim: 0 }]),
    "half a question": sent([{ ...only, claim: 1.5 }]),
    "a question in words": sent([{ ...only, claim: "1" }]),
    "a question too large": sent([{ ...only, claim: 2 ** 53 }]),
    "no outcome": sent([{ ...only, outcome: undefined }]),
    "an outcome nobody knows": sent([{ ...only, outcome: just("seen") }]),
    "facts that are none": sent([{ ...only, outcome: just("observed") }]),
    "facts of another SKU": sent([{ ...only, outcome: observed(sku + 1, products.plain) }]),
    "facts with something else": sent([{ ...only, outcome: observed(sku, products.plain, { more: 1 }) }]),
    "facts of no printing": sent([{ ...only, outcome: observed(sku, products.plain, { printing: "" }) }]),
    "facts of a printing with room": sent([{ ...only, outcome: observed(sku, products.plain, { printing: " Foil" }) }]),
    "facts of what is not there": sent([
      { ...only, outcome: { ...observed(sku, products.plain), kind: "sku-absent" } },
    ]),
    "an outcome with something else": sent([{ ...only, outcome: { kind: "incomplete", more: 1 } }]),
    "no wait": sent(results, { retryAfterSeconds: 0 }),
    "half a wait": sent(results, { retryAfterSeconds: 1.5 }),
    "a wait of nothing": sent(results, { retryAfterSeconds: null }),
    "a wait of more than a day": sent(results, { retryAfterSeconds: 86_401 }),
  };
  for (const [name, body] of Object.entries(bodies))
    await says(bench, name, 400, "invalid-input", brings(access, connection, body), "front");
  await waits(bench, "after what was no answer", connection, 1);

  for (const door of doors) {
    const no = async (name: string, by: Both, to: number, body: unknown) => {
      await says(bench, `${name}, ${door}`, 403, "authorization-refused", brings(by, to, body), door);
      await waits(bench, name, to, 1);
    };
    const may = await reader(bench, door);
    const { results: waiting } = await one(bench, may.connection);
    await held.changed(bench, may.connection, "sku_reads_granted = false");
    await no("an extension that may read none", may.access, may.connection, sent(waiting));
    await held.changed(bench, may.connection, "sku_reads_granted = true");
    await held.belongs(bench, 1, "revoked");
    await no("an extension of who left", may.access, may.connection, sent(waiting));
    await held.belongs(bench, 1, "active");
    await no("no access", { typescript: "cc_at_none", native: "cc_at_none" }, may.connection, sent(waiting));
    await everywhere(bench, `UPDATE ${claimed} SET grant_id = 'another' WHERE connection_id = $1`, [
      named(may.connection),
    ]);
    await says(
      bench,
      `what another was asked, ${door}`,
      403,
      "authorization-refused",
      brings(may.access, may.connection, sent(waiting)),
      door,
    );
    const pauses = await reader(bench, door);
    const { results: paused } = await one(bench, pauses.connection);
    await held.goesOn(bench, pauses.connection, "paused");
    await no("an extension in a pause", pauses.access, pauses.connection, sent(paused));
  }
  await alike(bench, "after everyone who was refused");
}

/** An answer that is taken is not taken again, also where what the SKU is was not kept. */
export async function unanswered(bench: Bench) {
  for (const door of doors) {
    const { connection, access } = await reader(bench, door);
    const { results } = await one(bench, connection);
    const ask = brings(access, connection, sent(results));
    for (const table of [claimed, "channel_connector_dispatch_windows"]) {
      await held.away(bench, context, table, () => says(bench, `without ${table}`, 503, "unavailable", ask, door));
    }
    await waits(bench, "after Channels had no answer", connection, 1);
    await held.away(bench, inventory, links, () => says(bench, `without ${links}`, 503, "unavailable", ask, door));
    await waits(bench, "after Inventory had no answer", connection, 0);
    await says(bench, "the same answer", 403, "authorization-refused", ask, door);

    const [first, second, third] = [next(), next(), next()];
    const three = new Map([first, second, third].map((sku) => [sku, { outcome: observed(sku, products.plain) }]));
    const answers = await asks(bench, connection, three);
    const broken = { table: links, on: `BEFORE UPDATE ON ${links}`, when: `NEW.sku_id = '${second}'` };
    const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, inventory), true, broken)));
    const all = brings(access, connection, sent(answers));
    await says(bench, "three answers of which one cannot be kept", 503, "unavailable", all, door);
    for (const drop of undo) await drop();
    await stands(bench, "the first of three", first, "matched after 1 claim 1 read");
    await stands(bench, "the second of three", second, "matching after 1 claim 1 unread");
    await stands(bench, "the third of three", third, "matching after 1 claim 1 unread");
    await waits(bench, "after three answers", connection, 0);
  }
  await alike(bench, "after everything that had no answer");
}

/** The same answer from several places at once is taken once. */
export async function races(bench: Bench) {
  const { connection, access } = await reader(bench);
  const { sku, results } = await one(bench, connection);
  const ask = brings(access, connection, sent(results));
  const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
  for (const side of sides) {
    const said = all.map((answers) => answers[side].status).sort();
    bench.compare.note(`the same answer at once, ${side}`, `${said}` === "202,403,403,403,403,403" ? null : `${said}`);
  }
  await held.ordered(bench, connection);
  await stands(bench, "the same answer at once", sku, "matched after 1 claim 1 read");
}
