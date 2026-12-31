import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { begun, give, usual, type Special } from "./channels-endings";
import * as paused from "./channels-held";
import * as sync from "./channels-manual";
import { later, paired } from "./channels-panel";
import { connections, listing, named, words, type Row } from "./channels-words";
import { align, context, count, dies, doors, everywhere } from "./channels-writes";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day } from "./times";
import { deaths, times } from "./writes";

const { composed, met, refused } = sync;
const clamps = "marketplace_channel_inbound_clamps";
const names = ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price", words, "Photo URL"];

type Of = Readonly<{ runId: string; connection: number | string }>;
type How = "download" | "retry-clamp";
const ask = (
  { at }: Bench,
  { runId, connection }: Of,
  how: How,
  revision: number | string | null = 0,
  body?: string,
  caller: CallerName = "owner",
): Ask => {
  const query = revision === null ? "" : `?expectedRevision=${revision}`;
  return at(sync.path(connection, `runs/${runId}/${how}${query}`), caller, { method: "POST", body });
};
/** A run nobody has the file of yet. */
const ready = (bench: Bench, special: readonly Special[] = usual, change: Row = {}) =>
  begun(bench, special, { state: "composed", csv_header: names, ...change }, 1);
/** The same, with its listings on sale here. */
async function selling(bench: Bench, special: readonly Special[] = usual) {
  const of = await ready(bench, special);
  for (const n of of.listings) await paused.onSale(bench, n, 3);
  return of;
}

const quoted = (text: string) => (/[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
const text = (...rows: readonly Readonly<Record<string, string>>[]) =>
  [names, ...rows.map((row) => names.map((name) => row[name] ?? ""))]
    .map((line) => line.map(quoted).join(","))
    .join("\r\n");
/** The seller has the file, and the run says so. */
async function gives(bench: Bench, name: string, of: Of, right: string, door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask(bench, of, "download"), { door });
  bench.compare.note(name, native.text === right ? null : "is another file");
  const told = () =>
    ["content-type", "content-disposition", "x-channel-sync-run-revision"].map((n) => native.headers[n]);
  const disposition = `attachment; filename="tcgplayer-staged-${of.runId}.csv"`;
  expected(bench, name, native, told, ["text/csv; charset=utf-8", disposition, "1"]);
}
type Panel = Readonly<{ actions: readonly string[] }>;
/** The listings are held, and the file can be had. */
async function retries(bench: Bench, name: string, of: Of, door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask(bench, of, "retry-clamp"), { door });
  expected(bench, name, native, () => native.json<Panel>().actions, ["download"]);
}
const settled = async (bench: Bench, when: string) => {
  await paused.settle(bench);
  await paused.alike(bench, when);
};

/** The seller gets the file of a run once. What it is over is off sale until it ends, unless sales are seen. */
export async function files(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const usually = text(composed.csvRow);
  for (const door of doors) {
    const of = await selling(bench);
    await gives(bench, "a file", of, usually, door);
    await paused.settle(bench);
    await paused.holds(bench, "listings of a file", of, "engaged", 3);
    for (const again of doors) {
      await compare.same("a file, again", 400, ask(bench, of, "download"), { door: again });
      await compare.same("a file, once more", 400, ask(bench, of, "download", 1), { door: again });
      await compare.same("its listings, again", 400, ask(bench, of, "retry-clamp", 1), { door: again });
    }
    await compare.same("the end of a file", 200, give(bench, of, "release"), { door, counts: paused.counts });
    await paused.settle(bench);
    await paused.holds(bench, "listings of a file that ended", of, "released", 0);
  }

  // Pauses them, does nothing the second time, and then gives the file. Either host goes on with the other's.
  for (const [here, there] of [doors, ["back", "front"]] as const) {
    const of = await selling(bench);
    await retries(bench, "listings before a file", of, here);
    await paused.settle(bench);
    await paused.holds(bench, "listings before a file", of, "engaged", 3);
    const before = await paused.stored(bench);
    await retries(bench, "listings before a file, again", of, there);
    compare.note("a second pause", (await paused.stored(bench)) === before ? null : "is stored");
    await gives(bench, "a file after a pause", of, usually, there);
    await paused.settle(bench);
  }

  const more = [
    { kind: composed },
    {
      kind: {
        ...composed,
        externalKey: "product:1002",
        csvRow: { ...composed.csvRow, "TCGplayer Id": "1002", "Photo URL": "a\r\nb", [words]: words, Other: "x" },
      },
    },
    { kind: { ...composed, externalKey: "product:1003", csvRow: { "TCGplayer Id": "1003" } } },
    { kind: met },
    { kind: refused },
  ] satisfies readonly Special[];
  const [, second, third] = more.map(({ kind }) => (kind as { csvRow?: Readonly<Record<string, string>> }).csvRow);
  await gives(bench, "a file of three cards", await selling(bench, more), text(composed.csvRow, second!, third!));

  // The seller's extension tells of every sale, so nothing is paused. An earlier try may have thought otherwise.
  for (const door of doors)
    for (const state of [null, "recovery", "engaged", "released"] as const) {
      const of = await selling(bench);
      await paired(bench, {}, {}, { of: of.connection });
      if (state) await paused.says(bench, of, state);
      const before = await paused.stored(bench);
      const name = `a file beside the extension, ${state}`;
      if (state !== null) await retries(bench, name, of, door);
      await gives(bench, name, of, usually, door);
      compare.note(name, (await paused.stored(bench)) === before ? null : "pauses something");
    }
  // One whose pairing is over tells of none any more.
  const over = await selling(bench);
  await paired(bench, {}, { expires_at: ago(day) }, { of: over.connection });
  await gives(bench, "a file after the extension", over, usually);
  await paused.holds(bench, "a file after the extension", over, "engaged", 3);
  const code = await selling(bench);
  await paired(bench, { state: "code", code_expires_at: later }, null, { of: code.connection });
  await gives(bench, "a file before the extension", code, usually);
  await settled(bench, "after every file");
}

type Setup = (of: paused.Run, runId: string) => Promise<unknown>;
/** What a listing may have been through before a run pauses it, and what comes of the first try and of the second. */
export async function pauses(bench: Bench) {
  await sync.seeded(bench);
  const { databases } = bench;
  const first = (of: paused.Run) => of.listings[0]!;
  const command = (n: number, told: Parameters<typeof paused.commanded>[3]) =>
    Promise.all(sides.map((side) => paused.commanded(bench, side, n, told)));
  /** A run that wrote down what it is about to pause, and got no further. */
  const pending: Setup = async (of, runId) => {
    for (const side of sides)
      await databases.on(side, "marketplace").query(
        `INSERT INTO ${clamps} (account_id, connection_id, run_id, listing_id, inventory_item_id, state,
            observed_stream_version, observed_updated_at, created_at, updated_at)
          SELECT account_id, $1, $2, listing_id, inventory_item_id, 'pending', listing_stream_version,
              $3::timestamptz, $3::timestamptz, $3::timestamptz
            FROM marketplace_listing_pages WHERE listing_id = $4`,
        [named(of.connection), runId, ago(day), listing(first(of))],
      );
  };
  const engaged: Setup = (of, runId) => paused.engage(bench, of, runId);
  const forgot = (of: paused.Run, runId: string, state: string) =>
    paused.everywhere(
      bench,
      `UPDATE ${clamps} SET state = $1, paused_stream_version = NULL WHERE run_id = $2 AND listing_id = $3`,
      [state, runId, listing(first(of))],
    );
  const another = (of: paused.Run) => `another of ${of.runId}`;
  const price = {
    type: "UpdateListingPrice",
    priceAmount: "11.00",
    priceCurrencyCode: "USD",
    feeLocks: [paused.feeLock],
  } as const;
  const sold = { type: "SellListingQuantity", orderId: id("ord", 1), units: 1 } as const;
  const cases: readonly (readonly [string, readonly [number, number], number, (of: paused.Run) => Promise<unknown>])[] =
    [
      ["one that a try was about to pause", [200, 200], 3, (of) => pending(of, of.runId)],
      [
        "one that a try paused without saying so",
        [200, 200],
        3,
        async (of) => {
          await engaged(of, of.runId);
          await forgot(of, of.runId, "pending");
        },
      ],
      [
        "one that changed since a try",
        [409, 200],
        3,
        async (of) => {
          await pending(of, of.runId);
          await command(first(of), price);
        },
      ],
      [
        "one that the seller paused since a try",
        [409, 200],
        2,
        async (of) => {
          await pending(of, of.runId);
          await command(first(of), { type: "PauseListing", reason: "seller" });
        },
      ],
      ["one that another run holds", [200, 200], 3, (of) => engaged(of, another(of))],
      [
        "one that another run paused without saying so",
        [200, 200],
        3,
        async (of) => {
          await engaged(of, another(of));
          await forgot(of, another(of), "pending");
        },
      ],
      [
        "one that another run left paused",
        [200, 200],
        3,
        async (of) => {
          await engaged(of, another(of));
          await forgot(of, another(of), "released");
        },
      ],
      ["one that another run is about to pause", [200, 200], 3, (of) => pending(of, another(of))],
      [
        "one that a person looks at",
        [409, 409],
        3,
        async (of) => {
          await engaged(of, of.runId);
          await forgot(of, of.runId, "recovery");
        },
      ],
      [
        "one that the seller paused",
        [200, 200],
        2,
        (of) => command(first(of), { type: "PauseListing", reason: "seller" }),
      ],
      ["one that is withdrawn", [200, 200], 2, (of) => command(first(of), { type: "WithdrawListing" })],
      ["one that is sold", [200, 200], 2, (of) => command(first(of), sold)],
      [
        "one that is sold while it is paused",
        [200, 200],
        3,
        async (of) => {
          await engaged(of, of.runId);
          await command(first(of), sold);
        },
      ],
      ["one that has a second listing", [200, 200], 4, (of) => paused.onSale(bench, 100_000 + first(of), 3, first(of))],
      [
        "one that somebody put back on sale",
        [409, 409],
        3,
        async (of) => {
          await engaged(of, of.runId);
          await command(first(of), {
            type: "PublishListing",
            publishedAt: ago(day),
            readiness: {
              ready: true,
              requirementHash: "sha256:requirements",
              unmetCodes: [],
              coverage: { complete: true, unmetCodes: [], slots: [], activePhotoCount: 0, minimumPhotoCount: 0 },
            },
          });
        },
      ],
    ];
  for (const [n, [name, [once, twice], holds, prepare]] of cases.entries()) {
    const of = await selling(bench);
    await prepare(of);
    await paused.align(bench);
    const [here, there] = n % 2 ? (["back", "front"] as const) : doors;
    await bench.compare.same(`${name}, ${here}`, once, ask(bench, of, "retry-clamp"), { door: here });
    await paused.settle(bench);
    await bench.compare.same(`${name}, again`, twice, ask(bench, of, "retry-clamp"), { door: there });
    await paused.settle(bench);
    await paused.holds(bench, name, of, twice === 200 ? "engaged" : "recovery", holds);
    await bench.compare.same(`the file of ${name}`, twice, ask(bench, of, "download"), { door: here });
    await settled(bench, `after ${name}`);
  }
}

/** Nothing is given, and nothing is stored. */
export async function refusals(bench: Bench) {
  await sync.seeded(bench);
  const { compare, fixture } = bench;
  const of = await ready(bench);
  const other = await ready(bench);
  for (const how of ["download", "retry-clamp"] as const) {
    for (const [name, status, asked] of [
      ["another revision", 400, ask(bench, of, how, 1)],
      ["no revision", 400, ask(bench, of, how, null)],
      ["a revision that is empty", 400, ask(bench, of, how, "")],
      ["a revision that is half", 400, ask(bench, of, how, "0.0")],
      ["a revision that is none", 400, ask(bench, of, how, "-1")],
      ["something more", 400, ask(bench, of, how, 0, "{}")],
      ["another connection", 400, ask(bench, { ...of, connection: other.connection }, how)],
      ["no run", 400, ask(bench, { ...of, runId: id("csr", 9_999) }, how)],
      ["a connection that is paused", 400, ask(bench, { ...of, connection: connections.resting }, how)],
      ["somebody else's connection", 404, ask(bench, { ...of, connection: connections.ofStranger }, how)],
      ["no connection", 404, ask(bench, { ...of, connection: "nobody" }, how)],
      ["something more for no connection", 400, ask(bench, { ...of, connection: "nobody" }, how, 0, "{}")],
    ] as const)
      for (const door of doors) await compare.same(`${how} with ${name}, ${door}`, status, asked, { door });
    for (const [name, { may }] of Object.entries(fixture.callers)) {
      const isIn = (may as readonly string[] | null)?.includes("channels.manage");
      const asked = ask(bench, { ...of, connection: "nobody" }, how, 0, undefined, name as CallerName);
      await compare.same(`${how} by ${name}`, may === null ? 401 : isIn ? 404 : 403, asked);
    }
    const extension = { claimant_kind: "connector", manual_claim_lease_policy_snapshot: null };
    for (const [name, status, special, change] of [
      ["a run of the extension", 400, usual, extension],
      ["a run that lost a row", 400, usual, { member_count: 4 }],
      ["a run that ended", 400, usual, { state: "abandoned" }],
      ["a run that somebody has", 400, usual, { state: "claimed" }],
      ["a run whose listings Marketplace does not have", 500, usual, {}],
    ] as const satisfies readonly (readonly [string, number, readonly Special[], Row])[])
      await compare.same(`${how} of ${name}`, status, ask(bench, await ready(bench, special, change), how));
    // One listing for two changes.
    const twice = await ready(bench);
    await everywhere(bench, "UPDATE channel_sync_run_rows SET listing_id = $1 WHERE run_id = $2", [
      listing(twice.listings[0]!),
      twice.runId,
    ]);
    await compare.same(`${how} of one listing twice`, 400, ask(bench, twice, how));
    // Its record is of a later revision, so the run has moved on.
    const moved = await selling(bench);
    await paused.says(bench, moved);
    await compare.same(`${how} of a run that moved on`, 400, ask(bench, moved, how));
  }
  // The listings are off sale by then, and stay so until the run ends.
  for (const [name, special, change] of [
    ["nothing that changes", usual.slice(1), {}],
    ["no headings", usual, { csv_header: [] }],
    ["headings that are none", usual, { csv_header: ["TCGplayer Id", 1] }],
  ] as const) {
    const without = await ready(bench, special, change);
    for (const n of without.listings) await paused.onSale(bench, n, 3);
    await compare.same(`a file with ${name}`, 400, ask(bench, without, "download"));
    await paused.settle(bench);
    await paused.holds(bench, `a file with ${name}`, without, "engaged", special.length);
  }
  await settled(bench, "after the files nobody got");
}

/** Marketplace waits or fails, the run ends meanwhile, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const usually = text(composed.csvRow);
  const row = (of: paused.Run) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [
      `marketplace.listing-${listing(of.listings[1]!)}`,
    ]);
  const waits = await selling(bench);
  await held.blocking(
    bench,
    row(waits),
    async (release) => {
      const answered = gives(bench, "a file that waits", waits, usually);
      await held.waiting(bench, "marketplace");
      await release();
      await answered;
    },
    "marketplace",
  );
  await paused.settle(bench);
  await paused.holds(bench, "a file that waits", waits, "engaged", 3);
  // Somebody else ended the run, and put back what was paused by then. The rest goes back too.
  for (const how of ["download", "retry-clamp"] as const) {
    const ended = await selling(bench);
    const name = `${how} of a run that ends meanwhile`;
    await held.blocking(
      bench,
      row(ended),
      async (release) => {
        const answered = compare.same(name, 400, ask(bench, ended, how), { counts: paused.counts });
        await held.waiting(bench, "marketplace");
        await everywhere(bench, "UPDATE channel_sync_runs SET state = 'abandoned', revision = 1 WHERE run_id = $1", [
          ended.runId,
        ]);
        await everywhere(
          bench,
          "UPDATE channels_manual_sync_clamp_status SET state = 'released', run_revision = 1 WHERE run_id = $1",
          [ended.runId],
        );
        await release();
        await answered;
      },
      "marketplace",
    );
    await paused.settle(bench);
    await paused.holds(bench, name, ended, "released", 0);
  }
  await settled(bench, "after files that waited");

  const pause = deaths("marketplace.listing.paused");
  const table = { table: clamps, on: `BEFORE UPDATE ON ${clamps}`, when: "NEW.state = 'engaged'" };
  for (const death of [...pause, ["what a run holds", table, false] as const])
    for (const how of ["download", "retry-clamp"] as const) {
      const of = await selling(bench);
      const isUntold = death[0] === "what a run holds";
      await paused.dies(bench, death, ask(bench, of, how), isUntold ? 500 : 409);
      await align(bench);
      const name = `${how} after a death at ${death[0]}`;
      // The other side has gone on where this one died, or has paused one before it failed.
      if (death[2] || isUntold)
        for (const side of sides) {
          if (side === "native" || isUntold) await compare.alone(name, side, ask(bench, of, how), "front", 200);
        }
      else if (how === "download") await gives(bench, name, of, usually);
      else await retries(bench, name, of);
      await paused.settle(bench);
      await paused.holds(bench, name, of, "engaged", 3);
      await paused.forgets(bench, of);
    }
  for (const death of deaths("channels.tcgplayer-sync-run.transitioned")) {
    const of = await selling(bench);
    await dies(bench, death, ask(bench, of, "download"), 500);
    await paused.align(bench);
    const name = `a file after a death at ${death[0]}`;
    if (death[2]) await compare.same(name, 400, ask(bench, of, "download"));
    else await gives(bench, name, of, usually);
    await paused.settle(bench);
    await paused.holds(bench, name, of, "engaged", 3);
  }

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  const alone = await selling(bench);
  await retries(bench, "listings with one connection", alone);
  await gives(bench, "a file with one connection", alone, usually);
  await paused.holds(bench, "a file with one connection", alone, "engaged", 3);
  await bench.restart();
  await settled(bench, "after every death at a file");
}

/** One of many gets the file, and its listings are paused once. */
export async function races(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  for (let round = 0; round < 3; round += 1) {
    const of = await selling(bench);
    const before = await paused.stored(bench);
    const answers = await Promise.all(
      times((n) => ask(bench, of, n % 3 ? "download" : "retry-clamp")).map((asked, n) =>
        compare.alone("a file of many", "native", asked, doors[n % 2]!),
      ),
    );
    const statuses = answers.map(({ status }) => status);
    const isKnown = statuses.every((status) => [200, 400, 409].includes(status));
    compare.note("many who ask for a file", isKnown ? null : `${statuses}`);
    const given = answers.filter(({ status, headers }) => status === 200 && "content-disposition" in headers).length;
    const revision = await count(bench, "SELECT revision AS count FROM channel_sync_runs WHERE run_id = $1", [
      of.runId,
    ]);
    compare.note(
      "many who ask for a file",
      given === revision && given <= 1 ? null : `${given} have it at ${revision}`,
    );
    if (given === 0) {
      const { status } = await compare.alone("the file after many", "native", ask(bench, of, "download"));
      compare.note("the file after many", status === 200 ? null : `is ${status}`);
    }
    const more = (await paused.stored(bench)) - before;
    compare.note("many who ask for a file", more === 3 ? null : `pause ${more} times`);
    await paused.holds(bench, "many who ask for a file", of, "engaged", 3, true);
  }
}
