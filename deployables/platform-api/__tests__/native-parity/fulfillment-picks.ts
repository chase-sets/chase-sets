import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { cut, everywhere, noObject, refused } from "./fulfillment-choices";
import type { Data } from "./fulfillment-histories";
import { largest, recordOf, smallOnes } from "./fulfillment-picked";
import * as held from "./identity-attempts";

const context = "fulfillment";
/** Whose orders these are. */
const picker: CallerName = "recovery";
export const readyPicks = "/account/sales/channel-picks/ready";

const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const invalid = "validation_failed";
const gone = "selection_unavailable";
const sessionOf = (name: string) => `fulfillment.channel-pick-session-${recordOf(name)}`;
const counted = "fulfillment.channel-pick-session.counted";

const page = ({ at }: Bench, cursor?: string, caller: CallerName = picker, method = "GET") =>
  at(cursor === undefined ? readyPicks : `${readyPicks}?cursor=${cursor}`, caller, { method });
const post = ({ at }: Bench, step: "preview" | "session", body: unknown, caller: CallerName = picker): Ask =>
  at(`/account/sales/channel-picks/${step}`, caller, { method: "POST", body });
const pick = (...names: readonly string[]) => ({ recordIds: names.map(recordOf) });

type Page = Readonly<{
  orderCount: number;
  blockedCount: number;
  items: readonly Readonly<{ externalOrderReference: string }>[];
  nextCursor: string | null;
  resume: readonly unknown[];
}>;
type Row = Readonly<{ rowId: string; quantity: number; refusedQuantity: number }>;
type List = Readonly<{
  rows: readonly Row[];
  revision: string;
  sort: string;
  pickedQuantity: number;
  replacesSaved?: true;
}>;
type Count = Readonly<{ rowId: string; pickedQuantity: number; shortageQuantity: number }>;
const count = ({ rowId, refusedQuantity }: Row, pickedQuantity = 0): Count => ({
  rowId,
  pickedQuantity,
  shortageQuantity: refusedQuantity,
});

/** The orders that are ready, by the page, and those that wait for something. */
export async function pages(bench: Bench) {
  const { compare, databases, fixture } = bench;
  const read = async (name: string, cursor?: string) => {
    await compare.same(`${name}, at the back`, 200, page(bench, cursor), { door: "back" });
    return (await compare.same(name, 200, page(bench, cursor))).native.json<Page>();
  };
  const first = await read("the first page");
  const told = first.items.map((order) => order.externalOrderReference);
  let cursor = first.nextCursor;
  for (let n = 2; cursor !== null; n += 1) {
    const next = await read(`page ${n}`, cursor);
    told.push(...next.items.map((order) => order.externalOrderReference));
    cursor = next.nextCursor;
  }
  const is = [new Set(told).size, told.length, first.nextCursor !== null, first.blockedCount];
  const right = [first.orderCount, first.orderCount, true, 9];
  compare.note("the pages", String(is) === String(right) ? null : `are ${String(is)}, not ${String(right)}`);

  const next = first.nextCursor ?? "";
  for (const odd of ["", "x", next.toUpperCase(), `${next}0`, next.slice(1), `x&cursor=${next}`])
    await refused(bench, `the cursor ${odd.slice(0, 9)}`, 400, invalid, page(bench, odd));
  const unsigned = `${next.slice(0, 64)}${"0".repeat(64)}`;
  await refused(bench, "a cursor nobody signed", 409, gone, page(bench, unsigned));
  await refused(bench, "a cursor of somebody else", 409, gone, page(bench, next, "owner"));
  await compare.same("HEAD the first page", 200, page(bench, undefined, picker, "HEAD"));
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const status = refusal(caller, view) ?? 200;
    // The pages of an agent are signed with what only the TypeScript API has.
    const relayed = status === 200 && name.includes("agent");
    await compare.same(`what ${name} is to pick`, status, page(bench, undefined, name as CallerName), { relayed });
  }

  // What an order is told by is made, or made again, by the TypeScript API alone.
  const summarize = (name: string, summary: string | null) =>
    everywhere(
      bench,
      `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary = $2
       WHERE channel_fulfillment_record_id = $1`,
      [recordOf(name), summary],
    );
  for (const [name, summary, blocked] of [
    ["observed", null, 9],
    // This one can be made after all, and that of an order that was cancelled cannot.
    ["failed", '{"repairFailedAt":"2026-12-01T00:00:00Z"}', 8],
    ["cancelled", null, 9],
  ] as const) {
    await summarize(name, summary);
    await compare.same(`before ${name} is told`, 200, page(bench), { relayed: true });
    const { blockedCount } = await read(`once ${name} is told`);
    compare.note(`once ${name} is told`, blockedCount === blocked ? null : `${blockedCount} are blocked`);
  }

  for (const [source, table] of [
    ["channels", "channel_fulfillment_orders"],
    ["channels", "channels_ebay_order_lines"],
    ["catalog", "catalog_reference_records"],
    ["inventory", "inventory_channel_sku_links"],
  ] as const) {
    const rename = async (from: string, to: string) => {
      for (const side of sides) await databases.on(side, source).query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    await rename(table, "parity_hidden");
    // They differ in one header: the 500 of the native host is that of every route.
    const name = `what is to pick without ${table}`;
    const [typescript, native] = await Promise.all(
      sides.map((side) => compare.alone(name, side, page(bench), "front", 500)),
    );
    compare.note(name, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
    await rename("parity_hidden", table);
  }
}

/** Lists that can be made together, by what is special about each. */
const lists: readonly (readonly string[])[] = [
  ["linked", "observed", "bare"],
  ["unconfirmed", "listed"],
  ["eBay \u00ab1\u00bb", "eBay 2"],
  ["labelled"],
  ["large"],
  smallOnes,
  ["small 1", "bare", "eBay 2", "linked", "listed", "observed", "unconfirmed", "eBay \u00ab1\u00bb", "small 0"],
];
/** Orders no list can have. */
const others = [
  ...["unknown", "no size", "no plan", "two packages", "nameless", "foreign", "dispatched", "no sale"],
  ...["another quantity", "another place", "half refused", "shipped", "quarantined", "of a stranger", "cancelled"],
];

/** What is no choice of orders, for either step. */
const choicesOfNothing: readonly (readonly [string, unknown])[] = [
  ["nothing", {}],
  ["no orders", { recordIds: [] }],
  ["one that is no list", { recordIds: recordOf("linked") }],
  ["one twice", pick("linked", "linked")],
  ["too many", { recordIds: Array.from({ length: 101 }, (_, n) => `cfr_${String(n).padStart(64, "0")}`) }],
  ["another id", { recordIds: [recordOf("linked").toUpperCase()] }],
  ["a longer id", { recordIds: [`${recordOf("linked")}0`] }],
  ["something else besides", { ...pick("linked"), later: null }],
  ["another sort", { ...pick("linked"), sort: "bin" }],
  ["no sort", { ...pick("linked"), sort: null }],
];
const oddCounts = ([row]: readonly Row[]): readonly (readonly [string, unknown])[] => [
  ["none", null],
  ["one that is none", [null]],
  ["more", [{ ...count(row!), later: 1 }]],
  ["less", [{ rowId: row!.rowId }]],
  ["another row id", [{ ...count(row!), rowId: "x" }]],
  ["a half", [{ ...count(row!), pickedQuantity: 0.5 }]],
  ["a text", [{ ...count(row!), pickedQuantity: "1" }]],
  ["a large number", [{ ...count(row!), pickedQuantity: 9_007_199_254_740_992 }]],
];
/** What no row can have been counted as. */
const wrongCounts = ([row, ...rest]: readonly Row[]): readonly (readonly [string, readonly Count[]])[] => [
  ["fewer than none", [count(row!, -1), ...rest.map((row) => count(row))]],
  ["too many", [count(row!, row!.quantity + 1), ...rest.map((row) => count(row))]],
  ["another row", [...[row!, ...rest].map((row) => count(row)), { ...count(row!), rowId: "0".repeat(64) }]],
  ["a row twice", [count(row!), ...[row!, ...rest].map((row) => count(row))]],
];

/** What a list would be. */
export async function previews(bench: Bench) {
  const { compare, fixture } = bench;
  for (const body of noObject) await refused(bench, `a list of ${body}`, 400, invalid, post(bench, "preview", body));
  for (const [name, body] of choicesOfNothing)
    await refused(bench, `a list of ${name}`, 400, invalid, post(bench, "preview", body));
  for (const names of lists)
    for (const sort of [undefined, "set", "name"] as const) {
      const name = `a list of ${names.slice(0, 3).join(", ")} by ${sort ?? "nothing"}`;
      const { native } = await compare.same(name, 200, post(bench, "preview", { ...pick(...names), sort }));
      const told = native.json<List>();
      compare.note(name, told.sort === (sort ?? "set") ? null : `is by ${told.sort}`);
    }
  for (const name of others)
    for (const names of [[name], ["linked", name]])
      await refused(bench, `a list of ${names.join(", ")}`, 409, gone, post(bench, "preview", pick(...names)));

  const chosen = pick("linked", "bare");
  const { native } = await compare.same("a list to count", 200, post(bench, "preview", chosen));
  const { rows } = native.json<List>();
  for (const [name, counts] of oddCounts(rows))
    await refused(bench, `counts with ${name}`, 400, invalid, post(bench, "preview", { ...chosen, counts }));
  for (const [name, counts] of [
    ...wrongCounts(rows),
    ["fewer missing than were refused", rows.map((row) => ({ ...count(row), shortageQuantity: 0 }))],
  ] as const)
    await refused(bench, `counts of ${name}`, 400, "invalid_counts", post(bench, "preview", { ...chosen, counts }));
  const older = ({ rowId, ...rest }: Count) => ({ ...rest, rowId: `${rowId.slice(0, 32)}${"0".repeat(32)}` });
  for (const [name, counts] of [
    ["nothing", []],
    ["one", [count(rows[0]!, 1)]],
    ["everything", rows.map((row) => count(row, row.quantity - row.refusedQuantity))],
    ["what is missing", rows.map((row) => ({ ...count(row), shortageQuantity: row.quantity }))],
    ["what was known less of", [older(count(rows[0]!, 1))]],
  ] as const)
    await compare.same(`a list with ${name} counted`, 200, post(bench, "preview", { ...chosen, counts }));

  for (const [name, caller] of Object.entries(fixture.callers)) {
    const status = refusal(caller, view) ?? (name === picker ? 200 : 409);
    await compare.same(`a list for ${name}`, status, post(bench, "preview", chosen, name as CallerName));
  }
}

const opened = async (bench: Bench, name: string, ask: Ask, door: "front" | "back" = "front") =>
  (await bench.compare.same(name, 200, ask, { door })).native.json<List>();

/** Lists that are opened, counted and opened again, by either host. */
export async function saved(bench: Bench) {
  const { compare, fixture } = bench;
  const session = (body: unknown, caller?: CallerName) => post(bench, "session", body, caller);
  for (const body of noObject) await refused(bench, `a list of ${body}`, 400, invalid, session(body));
  const names = ["linked", "observed", "bare"] as const;
  const chosen = pick(...names);
  const before = await opened(bench, "a list nobody saved", session(chosen));
  const { rows, revision } = before;
  const none = rows.map((row) => count(row));
  for (const [name, body] of [
    ...choicesOfNothing,
    ["a state and no counts", { ...chosen, revision }],
    ["counts and no state", { ...chosen, counts: none }],
    ["another state", { ...chosen, counts: none, revision: "0" }],
    ["a state that is null", { ...chosen, counts: none, revision: null }],
    ["leave to replace and no state", { ...chosen, replace: true }],
    ["no leave to replace", { ...chosen, counts: none, revision, replace: false }],
    ...oddCounts(rows).map(([name, counts]) => [`counts with ${name}`, { ...chosen, revision, counts }] as const),
  ] as const)
    await refused(bench, `a list with ${name}`, 400, invalid, session(body));
  for (const [name, counts] of wrongCounts(rows))
    await refused(bench, `a save of ${name}`, 400, "invalid_counts", session({ ...chosen, revision, counts }));
  for (const name of others) await refused(bench, `a list of ${name}`, 409, gone, session(pick(name)));
  const unknown = { recordIds: [`cfr_${"0".repeat(64)}`] };
  await refused(bench, "a list of an order nobody has", 409, gone, session(unknown));

  const start = await held.events(bench, "native", context);
  await compare.same("a save of nothing counted", 200, session({ ...chosen, revision, counts: none }));
  compare.note("nothing counted", (await held.events(bench, "native", context)) === start ? null : "is stored");
  const older = none.map(({ rowId, ...rest }) => ({ ...rest, rowId: `${rowId.slice(0, 32)}${"0".repeat(32)}` }));
  await refused(bench, "a save of older rows", 409, "rows_changed", session({ ...chosen, revision, counts: older }));

  // Each save is sent twice, as after an answer that was lost, and opened at the host that did not save it.
  let now = revision;
  for (const [n, picked] of [1, 2, 0].entries()) {
    const counts = rows.map((row, at) => count(row, at === 0 ? picked : 0));
    const [door, other] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const save = session({ ...chosen, revision: now, counts });
    const after = await opened(bench, `${picked} picked`, save, door);
    compare.note(`${picked} picked`, after.revision !== now && after.pickedQuantity === picked ? null : "is not so");
    for (const again of [door, other]) await opened(bench, `${picked} picked, again at the ${again}`, save, again);
    const { pickedQuantity } = await opened(bench, `${picked} picked, opened`, session(chosen), other);
    compare.note(`${picked} picked, opened`, pickedQuantity === picked ? null : `is ${pickedQuantity}`);
    if (n > 0)
      await refused(bench, `${picked} picked, over an older state`, 409, "progress_changed", {
        ...session({ ...chosen, revision, counts: rows.map((row, at) => count(row, at === 1 ? 1 : 0)) }),
      });
    now = after.revision;
  }
  const resumed = (await compare.same("the queue with a saved list", 200, page(bench))).native.json<Page>().resume;
  compare.note("the queue with a saved list", resumed.length === 1 ? null : `has ${resumed.length}`);

  // One of its orders is wanted for another list, which only somebody who was told may take.
  const taking = pick("observed", "unconfirmed");
  const list = await opened(bench, "a list with another's order", session(taking));
  compare.note("a list with another's order", list.replacesSaved ? null : "says nothing of it");
  const take = { ...taking, revision: list.revision, counts: list.rows.map((row) => count(row, 1)) };
  await refused(bench, "taking an order from another list", 409, "selection_in_use", session(take));
  const taken = await opened(bench, "taking it on purpose", session({ ...take, replace: true }), "back");
  await opened(bench, "taking it on purpose, again", session({ ...take, replace: true }));
  compare.note("taking it on purpose", taken.replacesSaved ? "still replaces" : null);
  await opened(bench, "the list that lost it", session(chosen));
  await refused(
    bench,
    "a save of the list that lost it",
    409,
    "progress_changed",
    session({ ...chosen, revision: now, counts: rows.map((row) => count(row, 1)) }),
  );
  await compare.same("the queue after that", 200, page(bench));

  // How somebody sorts is theirs alone, and stays.
  for (const [n, sort] of (["name", "name", "set", "name"] as const).entries()) {
    const door = n % 2 ? "back" : "front";
    await opened(bench, `a list by ${sort}, ${n}`, session({ ...taking, sort }), door);
    for (const step of ["session", "preview"] as const) {
      const told = (await opened(bench, `a ${step} after it was by ${sort}, ${n}`, post(bench, step, taking))).sort;
      compare.note(`a ${step} after it was by ${sort}`, told === sort ? null : `is by ${told}`);
    }
  }

  for (const [name, caller] of Object.entries(fixture.callers)) {
    if (name === picker) continue;
    const who = name as CallerName;
    const sees = refusal(caller, view);
    await compare.same(`a list opened by ${name}`, sees ?? 409, session(chosen, who));
    const status = sees ?? refusal(caller, manage) ?? 409;
    await compare.same(`a list saved by ${name}`, status, session({ ...chosen, revision, counts: none }, who));
    // Who may not save is told so before anybody looks at what they sent.
    await compare.same(`a save that is none, by ${name}`, status === 409 ? 400 : status, session({ revision: 1 }, who));
  }
  await large(bench);
}

/** Counts that one event cannot hold. */
async function large(bench: Bench) {
  const { compare } = bench;
  const session = (more: Data = {}) => post(bench, "session", { ...pick("large", "small 5"), ...more });
  const { rows, revision } = await opened(bench, "the largest list", session());
  compare.note("the largest list", rows.length === largest + 1 ? null : `has ${rows.length} rows`);
  const save = session({ revision, counts: rows.map((row) => count(row, 1)) });
  const { revision: now } = await opened(bench, "all of it", save);
  await opened(bench, "all of it, again", save, "back");
  for (const door of ["front", "back"] as const) {
    const { pickedQuantity } = await opened(bench, `all of it, opened at the ${door}`, session(), door);
    compare.note(`all of it, opened at the ${door}`, pickedQuantity === rows.length ? null : `is ${pickedQuantity}`);
  }
  const less = rows.map((row, n) => count(row, n === 300 ? 0 : 1));
  await opened(bench, "all of it but one", session({ revision: now, counts: less }), "back");
  await opened(bench, "all of it but one, opened", session());
}

/** A save of one small order, with all of it picked. */
async function saveOf(bench: Bench, name: string) {
  const { rows, revision } = await opened(bench, `${name}, opened`, post(bench, "session", pick(name)));
  const counts = rows.map((row) => count(row, row.quantity));
  return post(bench, "session", { ...pick(name), revision, counts });
}

/** Somebody else is first with an order while it is saved. */
export async function picksHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  const [mine, sent] = ["small 6", "small 7"] as const;
  const beside =
    (tenantId: string, streamId: string, expectedVersion: number | "no_stream", eventType: string, payload: Data) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion,
          context: {
            tenantId,
            audit: { performedByUserId: id("usr", 4), forAccountId: accounts.recovery },
          } as unknown as EventStoreContext,
          events: [{ eventType, payload: payload as never }],
        },
      ]);
  const list = { batch: "beside", size: 1, records: [recordOf(mine)], parts: 0, counts: [] };
  const dispatched = "fulfillment.channel-fulfillment-record.dispatched";
  const record = `fulfillment.channel-fulfillment-record-${recordOf(sent)}`;
  for (const [name, hold, ask, again, code] of [
    [
      "a list somebody else saves first",
      beside("tnt_identity", sessionOf(mine), "no_stream", counted, list),
      await saveOf(bench, mine),
      409,
      "progress_changed",
    ],
    [
      "an order that is sent meanwhile",
      beside("tnt_channels_worker", record, 1, dispatched, {}),
      await saveOf(bench, sent),
      409,
      gone,
    ],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = refused(bench, name, 409, "progress_changed", ask);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await held.align(bench, context);
    await refused(bench, `${name}, again`, again, code, ask);
  }
  await compare.same("the queue without it", 200, page(bench));
}

/** The host dies before or while a list is saved. */
export async function picksCut(bench: Bench) {
  await cut(bench, "a saved list", await saveOf(bench, "small 8"), held.inserted(counted), 500);
  await cut(bench, "the commit of a list", await saveOf(bench, "small 9"), held.committing(counted), 200);
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function picksAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const length = async (stream: string) => {
    const sql = "SELECT count(*) FROM event_store_events WHERE stream_id = $1";
    return Number((await native.query<{ count: string }>(sql, [stream])).rows[0]!.count);
  };
  const must = (name: string, found: number, right: number) =>
    compare.note(name, found === right ? null : `${found}, not ${right}`);
  for (let round = 0; round < 3; round += 1) {
    const chosen = pick(...smallOnes.slice(10 + round * crowded, 10 + (round + 1) * crowded));
    const open = async () =>
      (await compare.alone("a list", "native", post(bench, "session", chosen), "front", 200)).json<List>();
    const streams = async () => {
      const lengths = chosen.recordIds.map((id) => length(`fulfillment.channel-pick-session-${id}`));
      return (await Promise.all(lengths)).reduce((sum, more) => sum + more, 0);
    };
    const { rows, revision } = await open();
    const saving = (seen: string, counts: readonly Count[]) =>
      post(bench, "session", { ...chosen, revision: seen, counts });
    const crowd = (name: string, ask: (n: number) => Ask) =>
      atOnce(
        bench,
        name,
        [200, 409],
        Array.from({ length: crowded }, (_, n) => ask(n)),
      );
    const all = rows.map((row) => count(row, 1));
    await crowd("one list many times", () => saving(revision, all));
    must("one list many times", await streams(), crowded);
    const now = (await open()).revision;
    const many = await crowd("many lists", (n) =>
      saving(
        now,
        rows.map((row, at) => count(row, at === n ? 0 : 1)),
      ),
    );
    must("many lists", many.filter(({ status }) => status === 200).length, 1);
    must("many lists", await streams(), crowded + 1);
  }
}
