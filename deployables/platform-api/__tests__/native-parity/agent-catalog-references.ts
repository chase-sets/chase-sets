import { sameKept } from "./agent-call-logs";
import { expected, nobody, told, unavailable, wrong } from "./agent-calls";
import {
  changes as changesOf,
  doors,
  found,
  granted,
  inProgress,
  internal,
  operator,
  unknown,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { heldStream, inTurn, tables } from "./catalog-changes";
import { card, counted, detach as route, holding, made, sku } from "./catalog-detach";
import { item } from "./catalog-fixtures";
import { sides } from "./databases";
import { events } from "./identity-attempts";

const detach = "catalog.detach-promotion-target-reference";
const { asks, alike } = changesOf("catalog", { [detach]: "Detach Promotion Target Reference." }, told);

const nowhere = { catalogItemId: item.missing, references: [] };
const code = (why: string) => `promotion-target-detach-${why}`;

let asking = 0;
/**
 * Takes references from an item, and asks again at the other host. `says` is null where they are taken, the words it is
 * refused in, or "refused" for whatever words both have. The second answer is the first, and nothing more is stored.
 */
async function take(bench: Bench, name: string, given: Row, says: string | null, added?: number) {
  const door = doors[(asking += 1) % 2]!;
  const ask = asks(detach, given, operator(bench));
  const before = await events(bench, "native", "catalog");
  const answers = await alike(bench, name, 200, ask, door);
  if (says === "refused") bench.compare.note(name, wrong(answers) === null ? "is not refused" : null);
  else expected(bench, name, answers, says);
  if (wrong(answers)?.startsWith(internal)) bench.compare.note(name, "failed");
  const stored = (await events(bench, "native", "catalog")) - before;
  const wanted = says === null ? added : 0;
  if (wanted !== undefined) found(bench, `${name}: its events`, stored, wanted);
  const again = await alike(bench, `${name}, again`, 200, ask, door === "front" ? "back" : "front");
  found(bench, `${name}, again: its words`, wrong(again), wrong(answers));
  found(bench, `${name}, again: its events`, (await events(bench, "native", "catalog")) - before, stored);
}

const from = (n: number, ...references: readonly unknown[]) => ({ catalogItemId: made(n), references });

/** Whoever does not operate the platform is told nothing of what this does. */
export async function everybody(bench: Bench) {
  const before = await events(bench, "native", "catalog");
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers)) {
    const answers = await alike(bench, name, may === null ? 401 : 200, asks(detach, nowhere, headers));
    expected(bench, name, answers, may === null ? nobody : unavailable);
  }
  found(bench, "the events of who may not", await events(bench, "native", "catalog"), before);
  await sameKept(bench, "what was kept of every caller", 10);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** What was sent is judged before anything is read. */
export async function misfits(bench: Bench) {
  const kept = { catalogItemId: item.kept };
  for (const [name, given] of Object.entries({
    "nothing but its key": {},
    "no consent": { ...nowhere, confirmed: false },
    "more than it takes": { ...nowhere, more: 1 },
    "no list": kept,
    "a list that is none": { ...kept, references: card("a") },
    "51 references": { ...kept, references: Array(51).fill(card("a")) },
    "51 references without a key": { ...kept, references: Array(51).fill(card("")) },
  }))
    await take(bench, name, given, "refused");
  for (const [name, one] of Object.entries({
    null: null,
    "a text": "item",
    "a member": { level: "member", observationId: "obs_1" },
    "another level": { ...card("a"), level: "set" },
    "no provider": { level: "item", externalKey: "a" },
    "an empty provider": card("a", ""),
    "an empty key": card(""),
    "a number": { ...card("a"), externalKey: 7 },
    "something more": { ...card("a"), more: true },
    blanks: card(" \u00a0"),
    "blanks at both": sku(" ", "\n"),
    "a long key": card("a".repeat(2049)),
    "a long provider and blanks": card(" ", "a".repeat(2049)),
    // The small form of this letter is two characters.
    "a key that grows": card("\u0130".repeat(2048)),
  }))
    await take(bench, `a reference that is ${name}`, { ...kept, references: [card("b"), one] }, "refused");
  const words = "catalogItemId must start with cat_.";
  for (const odd of ["", " ", "item_1", item.kept.toUpperCase()])
    await take(
      bench,
      `of ${JSON.stringify(odd)}`,
      { catalogItemId: odd, references: [card(" ")] },
      odd === "" ? "refused" : words,
    );
  await take(bench, "a key of 2,048 characters", { ...kept, references: [card("\u{1f0cf}".repeat(2048))] }, null, 0);
  await take(bench, "50 references", { ...kept, references: Array(50).fill(card("a")) }, null, 0);
  await take(bench, "no reference", { catalogItemId: ` ${item.kept}\n`, references: [] }, null, 0);
  await take(bench, "no reference of nothing", nowhere, code("item-not-found"));
  await sameKept(bench, "what was kept of misfits", 50);
  await sameKeys(bench, "the keys of misfits", 15);
}

/** What an item has and what imports count as its own may differ. Each is taken where it is. */
export async function taken(bench: Bench) {
  const [both, had, only, other] = [card("product:1"), sku("sku:1"), card("product:2"), sku("sku:2")];
  await holding(bench, made(1), [both, had, other]);
  await counted(bench, both, made(1));
  await counted(bench, only, made(1));
  const spelled = { ...both, providerKey: " TCGplayer ", externalKey: "PRODUCT:1" };
  await take(bench, "each in its own way", from(1, only, had, spelled, both, card("nobody")), null, 4);
  await take(bench, "the same under another key", from(1, only, had, both), null, 0);
  await take(bench, "what is left", from(1, other), null, 1);

  const old = card(" Product:3 ", "TCGplayer");
  await holding(bench, made(2), [card("product:3")]);
  await counted(bench, old, made(2), { version: 1 });
  await take(bench, "one of an older claim", from(2, old), null);

  const link = { providerKey: "tcgplayer", externalKey: "product:4" };
  const batch = [{ eventType: "catalog.catalog-item.external-catalog-item-reference-linked", payload: link }];
  const execution = { planFingerprint: "a".repeat(64), baselineVersion: 1, batches: [batch, []] };
  await holding(bench, made(3), [card("product:4")]);
  await counted(bench, card("product:4"), made(3), { execution });
  await take(bench, "one that an import has written", from(3, card("product:4")), null, 2);

  // An item that has ended is still counted, and it can no longer be changed.
  await holding(bench, made(5), [], [["catalog.catalog-item.archived", {}]]);
  await counted(bench, card("product:6"), made(5));
  await take(bench, "one of an item that has ended", from(5, card("product:6")), null, 1);
  await sameKept(bench, "what was kept of what was taken", 12);
  await sameKeys(bench, "the keys of what was taken", 6);
}

/** Nothing at all is taken while one of them is in use elsewhere, or an import has not ended. */
export async function kept(bench: Bench) {
  const [free, elsewhere, begun] = [card("product:20"), card("product:21"), card("product:22")];
  await holding(bench, made(20), [free, elsewhere, begun]);
  await holding(bench, made(21), []);
  await counted(bench, free, made(20));
  await counted(bench, elsewhere, made(21));
  const batches = [[{ eventType: "catalog.catalog-item.published", payload: { blueprintId: "bpr_1" } }]];
  const execution = { planFingerprint: "b".repeat(64), baselineVersion: 4, batches };
  await counted(bench, begun, made(20), { execution });
  await take(bench, "one that is another item's", from(20, free, elsewhere), code("bound-elsewhere"));
  await take(bench, "one that an import is writing", from(20, free, begun), code("execution-incomplete"));
  await take(bench, "both, and the first is told", from(20, begun, elsewhere), code("execution-incomplete"));
  await take(bench, "of nothing", { ...nowhere, references: [free] }, code("item-not-found"));
  await holding(bench, made(22), [card("product:23")], [["catalog.catalog-item.archived", {}]]);
  await take(bench, "one that an item had when it ended", from(22, card("product:23")), "refused");
  await sameKept(bench, "what was kept of what stays", 10);
  await sameKeys(bench, "the keys of what stays", 5);
}

/** What a promotion cannot read, it does not decide about. Nothing applies these histories any more. */
export async function unread(bench: Bench) {
  await bench.sync();
  await holding(bench, made(23), [card("product:24")], [["catalog.catalog-item.created", { itemId: made(23) }]]);
  await take(bench, "one of an item with a broken history", from(23, card("product:24")), "refused");
  await holding(bench, made(24), [card("product:25")]);
  await counted(bench, card("product:25"), made(24), {
    since: [["catalog.promotion-target.other", { version: 2 }]],
  });
  await take(bench, "one that is counted by something unknown", from(24, card("product:25")), "refused");
}

/** An agent that takes what somebody takes at the same time, and is the later one, is told to look again. */
export async function overtaken(bench: Bench) {
  const key = card("product:30");
  await holding(bench, made(30), [key]);
  await counted(bench, key, made(30));
  const before = await events(bench, "native", "catalog");
  // Both sides ask at once, and an operator has places for two calls.
  const somebody = bench.at(route(made(30)), "platform admin", { method: "POST", body: { references: [key] } });
  await inTurn(bench, "two at once", heldStream(`catalog.item-${made(30)}`), [
    ["back", 200, somebody],
    ["front", 200, asks(detach, from(30, key), operator(bench))("native")],
  ]);
  found(bench, "the events of two at once", (await events(bench, "native", "catalog")) - before, 2);
  await sameKeys(bench, "the keys of two at once", 1);
}

/** Without what it searches by it says so. Where it cannot store, nobody knows what came of it. */
export async function failures(bench: Bench) {
  const move = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  const key = card("product:31");
  await holding(bench, made(31), [key]);
  await move("event_store_events", "event_store_events_away");
  const unsearched = await alike(bench, "without the events", 200, asks(detach, from(31, key), operator(bench)));
  await move("event_store_events_away", "event_store_events");
  bench.compare.note("without the events", wrong(unsearched) === null ? "is not refused" : null);

  const ask = asks(detach, from(31, key), operator(bench));
  await move("event_store_streams", "event_store_streams_away");
  expected(bench, "without the streams", await alike(bench, "without the streams", 200, ask), `${internal} ${unknown}`);
  await move("event_store_streams_away", "event_store_streams");
  for (const door of doors) {
    const its = `without the streams, ${door}`;
    expected(bench, its, await alike(bench, its, 200, ask, door), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 2);
  await sameKeys(bench, "the keys of failures", 2);
}

/** Both sides have stored the same, in every column. */
export async function stored({ compare, databases }: Bench) {
  for (const [name, sql] of Object.entries(tables))
    await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
}

/** One key takes something once, however many ask at once. */
export async function crowds(bench: Bench) {
  const key = card("product:32");
  await holding(bench, made(32), [key]);
  const ask = asks(detach, from(32, key), operator(bench))("native");
  const before = await events(bench, "native", "catalog");
  const crowd = Array.from({ length: 8 }, () => ask);
  const once = await atOnce(bench, "one key many times", [200], crowd);
  const odd = once.map((native) => wrong({ native, typescript: native }));
  found(bench, "what else is told of one key", odd.filter((it) => it !== null && it !== inProgress).length, 0);
  found(bench, "the events of one key", await events(bench, "native", "catalog"), before + 1);
  await forget(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers)) {
      const its = `the ${name} ${when}`;
      const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
      const answers = await alike(bench, its, 200, asks(detach, nowhere, headers));
      bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
    }
  });
  await forget(bench);
}

/** No log says what an operator wrote or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, said] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, "product:20", "changed 1"])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
}
