import { refusal, type CallerName, type Needs } from "./callers";
import { atOnce, type Bench } from "./bench";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { photosOf, stockOf } from "./ebay-listed-slabs";
import { matchesOf, review } from "./ebay-listing-matches";
import { missingCards } from "./ebay-missing-cards";
import { newListingsOf, wants } from "./ebay-new-listings";
import { listingOf } from "./ebay-new-listings-seed";
import { sellerTokens } from "./ebay-grants";
import { ebaySettings, type EbaySettings } from "./ebay-notices";
import { connectionNames, connectionOf, readable, stateOf, type ConnectionName } from "./ebay-sellers-subject";
import { choiceOf, setupOf } from "./ebay-setups";
import { givenStates } from "./ebay-signing-in";
import * as fresh from "./freshness";

const of = (id: string, more = "") => `/ebay/connections/${id}${more}`;
const shown = (name: ConnectionName) => of(connectionOf(name));
const checked = (name: ConnectionName) => of(connectionOf(name), "/orders/checked");
const labelsOf = (name: ConnectionName) => of(connectionOf(name), "/listing-labels");
const post = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});
const answer = (orderId: unknown, outcome: unknown, lineItemId: unknown = "1") =>
  post({ orderId, lineItemId, outcome });

/** Every permission a route asks for, one after the other. */
export async function callers({ compare, fixture, at }: Bench) {
  const order = ["channels.manage", "orders.view", "orders.manage"] as const;
  const listing = ["channels.view", "channels.manage"] as const;
  const stock = ["channels.manage", "inventory.manage", "listings.manage"] as const;
  const routes: readonly (readonly [method: string, path: string, needs: readonly Needs[], status: number])[] = [
    ["GET", "/ebay/consent", ["channels.view"], 200],
    ["GET", missingCards, listing, 200],
    ["POST", missingCards, ["channels.manage", "listings.manage"], 409],
    ["GET", shown("open"), ["channels.view"], 200],
    ["GET", labelsOf("open"), ["channels.view", "channels.manage"], 200],
    ["POST", "/ebay/declined", ["channels.manage"], 409],
    ["POST", "/ebay/start", ["channels.manage"], 409],
    ["POST", "/ebay/callback", ["channels.manage"], 409],
    ["POST", checked("open"), order, 409],
    ["POST", labelsOf("open"), ["channels.manage"], 409],
    ["GET", newListingsOf("open"), ["channels.view", "channels.manage"], 200],
    ["POST", newListingsOf("open"), ["channels.manage"], 409],
    ["GET", stockOf("open"), listing, 200],
    ["POST", stockOf("open"), stock, 409],
    ["GET", photosOf("open"), listing, 200],
    ["POST", photosOf("open"), stock, 409],
    ["GET", matchesOf("open"), ["channels.view", "channels.manage"], 200],
    ["POST", matchesOf("open"), ["channels.manage"], 409],
    ["GET", setupOf("open"), ["channels.view"], 200],
    ["POST", setupOf("open"), ["channels.manage"], 409],
  ];
  const theirs = [labelsOf("open"), newListingsOf("open"), stockOf("open"), matchesOf("open"), setupOf("open")];
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [method, path, needs, status] of routes)
      for (const verb of method === "GET" ? ["GET", "HEAD"] : [method]) {
        const refused = needs.map((need) => refusal(caller, need)).find((status) => status !== null);
        // The stranger has nothing at the owner's connection.
        const isTheirs = name !== "stranger" && name !== "recovery" && name !== "platform admin";
        const told = theirs.includes(path) && !isTheirs ? 409 : status;
        const body = verb === "POST" ? { method: verb, body: {} } : { method: verb };
        await compare.same(`${verb} ${path} by ${name}`, refused ?? told, at(path, name as CallerName, body));
      }
}

export async function consents({ compare, at }: Bench) {
  for (const [query, status] of [
    ["", 200],
    ["?", 200],
    ["?publication=true", 200],
    ["?publication=false", 200],
    ["?publication=%74rue", 200],
    ["?%70ublication=true", 200],
    ["?publication", 400],
    ["?publication=", 400],
    ["?publication=TRUE", 400],
    ["?publication=true+", 400],
    ["?publication=true&publication=true", 400],
    ["?publication=true&more=1", 400],
    ["?=true", 400],
    ["?&publication=true&", 200],
  ] as const)
    await compare.same(`consent ${query}`, status, at(`/ebay/consent${query}`, "owner"));
}

export async function declines(bench: Bench) {
  const { compare, at } = bench;
  const decline = (state: unknown, more: object = {}) => at("/ebay/declined", "owner", post({ state, ...more }));
  await compare.same("a sign-in", 200, decline(stateOf("first")));
  await compare.same("the same again", 409, decline(stateOf("first")));
  await compare.same("one at the other host", 200, decline(stateOf("second")), { door: "back" });
  await compare.same("the same here", 409, decline(stateOf("second")));
  await compare.same("one of somebody else's", 409, decline(stateOf("foreign")));
  await compare.same("theirs by them", 200, at("/ebay/declined", "stranger", post({ state: stateOf("foreign") })));
  await compare.same("one that is over", 409, decline(stateOf("over")));
  await compare.same("one under another name", 409, decline(stateOf("other-name")));
  await compare.same("one at another eBay", 409, decline(stateOf("other-place")));
  const third = stateOf("third");
  for (const [name, state] of [
    ["nothing", ""],
    ["a word", "a"],
    ["a state nobody gave out", "A".repeat(43)],
    ["a state with more bits", `${"A".repeat(42)}B`],
    ["a state with padding", `${third}=`],
    ["a state with a space", ` ${third}`],
    ["a number", 1],
    ["null", null],
    ["a list", [third]],
  ] as const)
    await compare.same(`a sign-in of ${name}`, 409, decline(state));
  await compare.same("a sign-in with more", 409, decline(third, { more: 1 }));
  for (const body of ["null", "[]", '"a"', "1", "{}", JSON.stringify([third])])
    await compare.same(`a sign-in that is ${body}`, 409, at("/ebay/declined", "owner", post(body)));
  for (const body of ["", "{", "no json", "\ufeff"])
    await compare.same(`a sign-in of no JSON ${JSON.stringify(body)}`, 409, at("/ebay/declined", "owner", post(body)), {
      relayed: true,
    });
  await compare.same(
    "a sign-in after a byte order mark",
    200,
    at("/ebay/declined", "owner", post(`\ufeff{"state":"${third}"}`)),
  );
  const raced = decline(stateOf("raced"));
  const told = await atOnce(bench, "one sign-in at once", [200, 409], [raced, raced, raced, raced]);
  const ended = told.filter(({ status }) => status === 200).length;
  compare.note("one sign-in at once", ended === 1 ? null : `ends ${ended} times`);
  await compare.alone("the same for the TypeScript API", "typescript", raced, "front", 200);
}

/** Its orders could not be read and its last listing ended long ago, so only a card that was added makes that matter. */
async function readProblems({ compare, databases, at }: Bench) {
  const change = async (sql: string) => {
    for (const side of sides) await databases.on(side, "channels").query(sql, [connectionOf("read-only"), "of-a-card"]);
  };
  const sees = async (name: string, problem: string) => {
    const { typescript } = await compare.same(name, 200, at(shown("read-only"), "owner"));
    if (!typescript.text.includes(`"problem":${problem}`)) compare.note(name, `it is not told as ${problem}`);
  };
  await change(`INSERT INTO channels_ebay_listing_stock
    (connection_id, listing_id, account_id, listing, catalog_item_id, grade_id, storage_location_id, status, position)
    SELECT $1, $2, account_id, '{}', 'cat_card', 'grade', 'loc_shelf', 'waiting', 1
      FROM channels_ebay_seller_bindings WHERE current_connection_id = $1`);
  await sees("orders not read, with a card that waits", "null");
  await change(`UPDATE channels_ebay_listing_stock SET status = 'added', item_id = 'inv_of', draft_id = 'lst_of'
    WHERE connection_id = $1 AND listing_id = $2`);
  await sees("orders not read, with a card that was added", '"access-denied"');
  await change("DELETE FROM channels_ebay_listing_stock WHERE connection_id = $1 AND listing_id = $2");
  await sees("orders not read, without the card", "null");
}

export async function connections(bench: Bench) {
  const { compare, at } = bench;
  for (const name of connectionNames)
    for (const caller of ["owner", "viewer", "fulfillment member", "stranger"] as const)
      await compare.same(
        `${name} by ${caller}`,
        name === "torn" && caller !== "stranger" ? 409 : 200,
        at(shown(name), caller),
      );
  await compare.same("one at the other host", 200, at(shown("open"), "owner"), { door: "back" });
  await readProblems(bench);
  for (const id of ["nobody-knows", "a%20b", "%C3%A9", "%F0%9F%98%80", "a".repeat(600), "a%2Fb", "a+b"])
    await compare.same(`a connection ${id.slice(0, 20)}`, 200, at(of(id), "owner"));
  for (const [id, status] of [
    ["%zz", 200],
    ["a%00b", 409],
  ] as const)
    await compare.same(`a connection ${id}`, status, at(of(id), "owner"), { relayed: true });
}

export async function answers(bench: Bench) {
  const { compare, at } = bench;
  const says = (ask: Omit<Ask, "path">, name: ConnectionName = "open") => at(checked(name), "owner", ask);
  const steps: readonly (readonly [name: string, ask: Omit<Ask, "path">])[] = [
    ["nobody's line, recorded", answer("unmapped", "record")],
    ["nobody's line, handled", answer("unmapped", "handled")],
    ["the same again", answer("unmapped", "handled")],
    ["a sale of the check, recorded", answer("in-check", "record")],
    ["the same again, handled", answer("in-check", "handled")],
    ["one without a count, recorded", answer("in-check", "record", "2")],
    ["the same again, recorded", answer("in-check", "record", "2")],
    ["a refused one", answer("refused", "handled")],
    ["a refunded one", answer("refunded", "handled")],
    ["a refunded one, recorded", answer("refunded", "record")],
    ["a cancelled one", answer("cancelled", "handled")],
    ["a changed one", answer("changed", "handled")],
    ["one with nothing to look at", answer("noted", "handled")],
    ["one that is fine", answer("plain", "handled")],
    ["one that waits", answer("waiting", "handled")],
    ["one that was checked", answer("checked", "handled")],
    ["one line of two", answer("two", "handled")],
    ["the other", answer("two", "handled", "2")],
    ["a line nobody has", answer("two", "handled", "3")],
    ["an order nobody has", answer("nobody-knows", "record")],
    ["nothing", answer("", "handled", "")],
    ["one of many words", answer("\u00e9", "record", "\ud83d\ude00")],
    ["the longest names", answer("\u00e9".repeat(128), "handled", "a".repeat(128))],
  ];
  for (const [name, ask] of steps) await compare.same(name, 200, says(ask));
  await compare.same("a sale at the other host", 200, says(answer("back", "record")), { door: "back" });
  await compare.same("the same here", 200, says(answer("back", "record")));
  for (const name of connectionNames)
    if (name !== "open") await compare.same(`a line of ${name}`, 200, says(answer("raced", "handled"), name));
  const theirs = at(checked("open"), "stranger", answer("raced", "handled"));
  await compare.same("a line of somebody else's", 200, theirs);
  await compare.same("a word PostgreSQL cannot keep", 409, says(answer("a\u0000b", "handled")));
  for (const [name, body] of [
    ["another outcome", answer("raced", "recorded")],
    ["an outcome in a list", answer("raced", ["record"])],
    ["an order that is a number", answer(1, "record")],
    ["a line that is null", answer("raced", "record", null)],
    ["an order that is too long", answer("a".repeat(129), "record")],
    ["an order of too many halves", answer("\ud83d\ude00".repeat(65), "record")],
    ["more", post({ orderId: "raced", lineItemId: "1", outcome: "record", more: 1 })],
    ["less", post({ orderId: "raced", outcome: "record" })],
    ["a list", post([])],
    ["null", post("null")],
  ] as const)
    await compare.same(`an answer with ${name}`, 409, says(body));
  await compare.same("an answer that is no JSON", 409, says(post("{")), { relayed: true });
  const raced = says(answer("raced", "record"));
  await atOnce(bench, "one answer at once", [200], [raced, raced, raced, raced]);
  await compare.alone("the same for the TypeScript API", "typescript", raced, "front", 200);
  await compare.same("a connection after them", 200, at(shown("open"), "owner"));
}

const digit = (n: number) => n.toString(16).padStart(64, "0");
const proof = "a".repeat(64);
/** A list as the worker keeps it. */
const list = {
  proof,
  total: 3,
  choices: [1, 2, 3].map((n) => ({
    key: digit(n),
    listingId: `10${n}`,
    title: n === 2 ? null : `parity-title \u00e9 ${n}`,
    quantity: n,
    priceUsd: n === 3 ? null : `${n}.50`,
    itemId: `item-${n}`,
    itemTitle: `Card ${n}`,
    itemSubtitle: null,
    label: `label${n}`,
  })),
  skipped: [{ reason: "labelled", count: 2, titles: ["a", "b"] }],
};
const confirms = (listings: unknown = [digit(1), digit(3)], of: unknown = proof) =>
  post({ intent: "confirm", proof: of, listings });
const read = post({ intent: "read" });

/** Puts a run of labels where the worker would have brought it. */
async function bring({ databases }: Bench, name: ConnectionName, row: Readonly<Record<string, unknown>>) {
  const all = {
    connection_id: connectionOf(name),
    stage: "ready",
    reason: null,
    list: JSON.stringify(list),
    chosen: null,
    due_at: null,
    read_at: "2026-12-30T12:00:00.123456Z",
    task_id: null,
    upload_at: null,
    ...row,
  };
  const names = Object.keys(all);
  for (const side of sides)
    await databases.on(side, "channels").query(
      `INSERT INTO channels_ebay_label_runs AS run (account_id, ${names.join()})
        SELECT account_id, ${names.map((_, n) => `$${n + 1}`).join()} FROM channels_ebay_seller_bindings
          WHERE current_connection_id = $1
        ON CONFLICT (connection_id) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`).join()}`,
      Object.values(all),
    );
}

export async function labels({ compare, at }: Bench) {
  for (const name of connectionNames) {
    await compare.same(`labels of ${name}`, readable.includes(name) ? 200 : 409, at(labelsOf(name), "owner"));
    const asks = readable.includes(name) && name !== "read-only";
    await compare.same(`a list for ${name}`, asks ? 200 : 409, at(labelsOf(name), "owner", read));
    await compare.same(`a confirmation for ${name}`, 409, at(labelsOf(name), "owner", confirms()));
  }
  await compare.same("labels of nobody's", 409, at(of("nobody-knows", "/listing-labels"), "owner"));
  for (const [name, body] of [
    ["another wish", post({ intent: "write" })],
    ["no wish", post({})],
    ["a wish and more", post({ intent: "read", proof })],
    ["no listing", confirms([])],
    ["one listing twice", confirms([digit(1), digit(1)])],
    ["too many listings", confirms(Array.from({ length: 201 }, (_, n) => digit(n)))],
    ["a listing that is a number", confirms([1])],
    ["a listing in capitals", confirms(["A".repeat(64)])],
    ["listings that are none", confirms("a")],
    ["a proof that is none", confirms([digit(1)], "a")],
    ["a list", post([])],
    ["null", post("null")],
  ] as const)
    await compare.same(`a command with ${name}`, 409, at(labelsOf("open"), "owner", body));
  await compare.same("a command that is no JSON", 409, at(labelsOf("open"), "owner", post("")), { relayed: true });
}

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}) => at(labelsOf("open"), "owner", ask);
  await compare.same("a list that is being read", 200, asks(read));
  await compare.same("a confirmation too early", 409, asks(confirms()));
  await bring(bench, "open", {});
  await compare.same("a list", 200, asks());
  await compare.same("a list at the other host", 200, asks(), { door: "back" });
  await compare.same("a confirmation of another list", 409, asks(confirms([digit(1)], "b".repeat(64))));
  await compare.same("a confirmation of what is not in it", 409, asks(confirms([digit(1), digit(4)])));
  await compare.same("a confirmation", 200, asks(confirms()));
  await compare.same("the same again", 409, asks(confirms()));
  await compare.same("a new list too early", 200, asks(read));
  await bring(bench, "open", { stage: "done", chosen: JSON.stringify([digit(1)]) });
  await compare.same("labels that are done", 200, asks());
  await compare.same("a new list", 200, asks(read));
  await bring(bench, "open", { stage: "failed", reason: "incomplete", list: null, read_at: null });
  await compare.same("a list that failed", 200, asks());
  await compare.same("a new one at the other host", 200, asks(read), { door: "back" });
  await compare.same("the same here", 200, asks(read));
  await bring(bench, "open", {});
  await compare.same("a confirmation at the other host", 200, asks(confirms([digit(2)])), { door: "back" });
  await compare.same("what was confirmed there", 200, asks());
  await bring(bench, "open", {
    stage: "sent",
    chosen: JSON.stringify([digit(1)]),
    due_at: "2199-01-01Z",
    task_id: "1",
    upload_at: "2026-12-30Z",
  });
  await compare.same("labels on their way", 200, asks());
  await compare.same("a new list meanwhile", 200, asks(read));

  await bring(bench, "open", {});
  const both = [asks(confirms([digit(1)])), asks(confirms([digit(2)]))];
  const told = await atOnce(bench, "two confirmations at once", [200, 409], [...both, ...both]);
  const taken = told.filter(({ status }) => status === 200).length;
  compare.note("two confirmations at once", taken === 1 ? null : `are taken ${taken} times`);
  // Which of them came first is nobody's matter.
  await bring(bench, "open", {});
  await compare.same("one confirmation after them", 200, asks(confirms([digit(3)])));
}

const writes = (table: string, when = "true"): Caught => ({ table, on: `BEFORE INSERT OR UPDATE ON ${table}`, when });

/** A write that fails on both sides leaves nothing behind. */
export async function ours(bench: Bench) {
  const { compare, databases, at } = bench;
  const failing = async (table: string, name: string, ask: Ask) => {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, writes(table))));
    try {
      await compare.same(`${name}, while it cannot be stored`, 409, ask);
    } finally {
      for (const one of undo) await one();
    }
  };
  const handled = at(checked("open"), "owner", answer("failed", "handled"));
  await failing("channels_ebay_order_lines", "an answer", handled);
  await failing("channels_ebay_order_reads", "a sale", at(checked("open"), "owner", answer("failed", "record")));
  await failing(
    "channels_ebay_oauth_attempts",
    "a sign-in",
    at("/ebay/declined", "owner", post({ state: stateOf("kept") })),
  );
  await failing("channels_ebay_label_runs", "a list", at(labelsOf("stopped"), "owner", read));
  await bring(bench, "stopped", { stage: "done" });
  await failing("channels_ebay_label_runs", "another list", at(labelsOf("stopped"), "owner", read));

  // What is stored is not what anybody here writes.
  await bring(bench, "stopped", { list: JSON.stringify({ proof, choices: null }) });
  await compare.same("a list without choices", 409, at(labelsOf("stopped"), "owner"));
  await bring(bench, "stopped", { stage: "done", chosen: JSON.stringify({}), list: null });
  await compare.same("a choice that is no list", 200, at(labelsOf("stopped"), "owner"), {
    // JavaScript counts nothing in it.
    told: ({ text }) => text.replace(/"chosen":0,?/u, ""),
  });
}

export async function struck(bench: Bench) {
  const { compare, at } = bench;
  const cases = [
    [
      "channels_ebay_order_lines",
      (name: "lost" | "kept") => at(checked("open"), "owner", answer(name, "handled")),
      200,
    ],
    [
      "channels_ebay_oauth_attempts",
      (name: "lost" | "kept") => at("/ebay/declined", "owner", post({ state: stateOf(name) })),
      409,
    ],
    [
      "channels_ebay_new_listings",
      (name: "lost" | "kept") => at(newListingsOf("shop"), "owner", wants([listingOf(name)])),
      200,
    ],
  ] as const;
  for (const [table, asks, again] of cases)
    for (const name of ["lost", "kept"] as const) {
      const isStored = name === "kept";
      const verb = table === "channels_ebay_new_listings" ? "INSERT" : "UPDATE";
      const on = `AFTER ${verb} ON ${table} DEFERRABLE INITIALLY DEFERRED`;
      const write: Caught = isStored ? { table, on, when: "true", kind: "CONSTRAINT" } : writes(table);
      const what = `${table} ${isStored ? "after" : "before"} the write`;
      await strike(bench, "channels", what, asks(name), write, isStored);
      await compare.alone(`${what}, again`, "native", asks(name), "front", isStored ? again : 200);
      await compare.alone(`${what}, TypeScript`, "typescript", asks(name), "front", 200);
    }
}

/** What is read waits for what the caller just stored, and what is changed does not. */
export async function readAfter(bench: Bench) {
  const { compare } = bench;
  const position = await fresh.append(bench, "channels", "channels.parity-sellers", ["channels.parity.noted"]);
  const after = (path: string, ask: Omit<Ask, "path"> = {}): Ask => {
    const { path: to, headers } = fresh.after(bench, path, { channels: position });
    return { ...ask, path: to, headers: { ...headers, ...ask.headers } };
  };
  const listed = [stockOf("slabs"), photosOf("pictured"), matchesOf("matched"), setupOf("open")];
  const reads = ["/ebay/consent", missingCards, shown("open"), labelsOf("open"), newListingsOf("shop"), ...listed];
  for (const path of reads) await compare.same(`${path} of what was just stored`, 503, after(path));
  await compare.same("an answer after it", 200, after(checked("open"), answer("nobody-knows", "handled")));
  await compare.same("a command after it", 409, after(labelsOf("open"), confirms([])));
  await compare.same("a wish after it", 409, after(newListingsOf("shop"), wants([])));
  await compare.same("a choice after it", 409, after(matchesOf("matched"), review([1])));
  await compare.same("a setup after it", 409, after(setupOf("open"), post(choiceOf(7))));
  await compare.same("a word about a card after it", 409, after(missingCards, post({})));
  await compare.same("a sign-in after it", 409, after("/ebay/start", post({})));
  await compare.same("one who comes back after it", 409, after("/ebay/callback", post({})));
  await fresh.applied(bench, "channels", "channels", position, [
    ["channel-connection-projection", 1],
    ["ebay-seller-setup-reconciliation", 1],
    ["platform-policy-document-projection", 1],
    ["channel-owned-publication-state", 1],
    ["tcgplayer-csv-projection", 1],
    ["channel-listing-desired-state-reaction", 1],
  ]);
  await compare.same("a connection with one behind", 503, after(shown("open")));
  await fresh.applied(bench, "channels", "channels", position, [["channel-fulfillment-observation-retry", 1]]);
  for (const path of reads) await compare.same(`${path} of all`, 200, after(path));
}

const without = (...names: readonly string[]): EbaySettings =>
  Object.fromEntries(Object.entries(ebaySettings).filter(([name]) => !names.includes(name)));

export async function settings({ compare, at, hear }: Bench) {
  const asks = async (name: string, statuses: readonly number[]) => {
    const all: readonly Ask[] = [
      at("/ebay/consent", "owner"),
      at("/ebay/consent?more=1", "owner"),
      at("/ebay/declined", "owner", post({ state: "a" })),
      at("/ebay/declined", "owner", post({})),
      at(shown("open"), "owner"),
      at(checked("open"), "owner", answer("plain", "handled")),
      at(labelsOf("open"), "owner"),
      at(labelsOf("open"), "owner", read),
      at(labelsOf("open"), "owner", post({})),
      at(newListingsOf("shop"), "owner"),
      at(newListingsOf("shop"), "owner", wants([listingOf("sealed")])),
      at(matchesOf("matched"), "owner"),
      at(matchesOf("matched"), "owner", review([1])),
      at(setupOf("open"), "owner"),
      at(setupOf("open"), "owner", post(choiceOf(7))),
      at(setupOf("open"), "owner", post({})),
      at(missingCards, "owner"),
      at(missingCards, "owner", post({})),
    ];
    for (const [n, ask] of all.entries())
      await compare.same(`${name}: ${ask.method ?? "GET"} ${ask.path} ${n}`, statuses[n]!, ask);
  };
  const noApplication = [404, 404, 409, 409, 200, 200, 409, 409, 409, 409, 409, 409, 409, 409, 409, 409, 200, 409];
  await hear({ ...ebaySettings, EBAY_LISTING_LABELS_ENABLED: "false" });
  await asks(
    "without labels",
    [200, 400, 409, 409, 200, 200, 200, 409, 409, 200, 409, 200, 409, 200, 409, 409, 200, 409],
  );
  await hear(without("EBAY_OAUTH_RUNAME"));
  await asks("without a name to come back to", noApplication);
  await hear(
    without(
      "EBAY_APPLICATION_CLIENT_ID",
      "EBAY_APPLICATION_CLIENT_SECRET",
      "EBAY_ACCOUNT_DELETION_ENDPOINT",
      "EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN",
    ),
  );
  await asks("without an application", noApplication);
  await hear(without("CHANNELS_CREDENTIAL_KEYRING_JSON"));
  await asks(
    "without keys",
    [200, 400, 409, 409, 200, 200, 409, 409, 409, 409, 409, 409, 409, 409, 409, 409, 200, 409],
  );
  await hear();
}

export async function stored({ compare, databases }: Bench) {
  const far = (column: string) => `'${column}', ${column} > now() + interval '1 day'`;
  const is = (column: string) => `'${column}', ${column} IS NOT NULL`;
  for (const [table, order, times, least, where = ""] of [
    ["channels_ebay_order_lines", "connection_id, order_id, line_item_id", [is("checked_at")], 40],
    ["channels_ebay_order_reads", "connection_id", [far("due_at")], 3],
    ["channels_ebay_sale_links", "connection_id, external_listing_id", [far("check_due_at")], 5],
    ["channel_order_attention", "order_reference, reason", [is("opened_at"), is("resolved_at")], 1],
    ["channels_ebay_label_runs", "connection_id", ["due_at", "asked_at", "read_at", "confirmed_at"].map(is), 3],
    // Both sides have asked anew here at a moment of their own, if they did.
    ["channels_ebay_oauth_attempts", "created_at, state_hash", [is("consumed_at")], 20],
  ] as const) {
    const names = times.map((time) => /'(\w+)'/u.exec(time)![1]!);
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, "channels"),
      `SELECT (to_jsonb(told) - ARRAY['${names.join("', '")}'] || jsonb_build_object(${times.join(", ")}))::text AS row
        FROM ${table} AS told ${where} ORDER BY ${order}`,
    );
    compare.note(table, rows >= least ? null : `has only ${rows} rows`);
  }
  await compare.rows(
    "the events",
    (side) => databases.on(side, "channels"),
    "SELECT count(*)::text AS row FROM event_store_events",
  );
}

export async function logs({ compare, fixture, hosts }: Bench) {
  const said = hosts.logs() + hosts.exported();
  for (const [name, text] of [
    ["the application's secret", ebaySettings.EBAY_APPLICATION_CLIENT_SECRET],
    ["a seller's token", sellerTokens.access],
    ["a seller at eBay", "parity-seller-"],
    ["what a seller sells", "parity-title"],
    ["what a seller has at eBay", "parity-policy"],
    ["a key", "AQEBAQEB"],
    ["what eBay gives a seller to come back with", "parity-code"],
    ...givenStates.map((state) => ["the state of a sign-in", state] as const),
    ...fixture.secrets.map((secret) => ["a secret", secret] as const),
  ] as const)
    compare.note("the logs", said.includes(text) ? `hold ${name}` : null);
}
