import type { Bench } from "./bench";
import { everyCaller } from "./bench";
import type { CallerName } from "./callers";
import type { Answers } from "./compare";
import { waiting } from "./channels-attention";
import { path as earnings } from "./channels-earnings";
import { changed, ended } from "./channels-ebay";
import { streams } from "./channels-fixtures";
import { cards, edits, elsewhere, logged, open } from "./channels-listings";
import { checks, history as past, more, untold } from "./channels-orders";
import { connections, credential, named, onChannel } from "./channels-words";
import { expected } from "./payments-reads";
import { ago, day } from "./times";

export const all = "/connections";
export const holds = "/connections/sync/holds";
export const history = "/order-history";
export const publications = "/publication";
export const one = (connection: number | string) =>
  `/connections/${typeof connection === "number" ? named(connection) : connection}`;
export const attention = (connection: number | string) => `${one(connection)}/attention`;
export const drift = (connection: number | string) => `${one(connection)}/drift`;
export const differences = (connection: number | string) => `${one(connection)}/listing-differences`;
export const log = (connection: number | string) => `${one(connection)}/outbound-operations`;
export const coverage = (connection: number | string) => `${one(connection)}/market-coverage`;
export const sales = (connection: number | string) => `${one(connection)}/automatic-sales`;
export const publication = (connection: number | string) =>
  `/publication/${typeof connection === "number" ? named(connection) : connection}`;
/** Every read of one connection. */
export const ofOne = [one, attention, drift, differences, log, coverage, sales, publication] as const;

const { selling, ebay, setup, gone, resting, quiet, ofStranger, ofRecovery } = connections;
const coded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const query = (values: Readonly<Record<string, string>>) => `?${String(new URLSearchParams(values))}`;

/** Asks both sides, and looks that no answer says where a credential is kept. */
async function same({ compare, at }: Bench, status: number, path: string, caller: CallerName = "owner") {
  const name = `${path.slice(0, 200)} by ${caller}`;
  const answers = await compare.same(name, status, at(path, caller));
  compare.note(name, answers.native.text.includes(credential) ? "tells where the credential is" : null);
  return answers;
}

/** Follows a list from page to page, and says what each page had. */
async function pages<Page>(
  bench: Bench,
  path: string,
  own: Readonly<Record<string, string>>,
  read: (page: Page) => Readonly<{ size: number; next: string | null | undefined }>,
) {
  const sizes: number[] = [];
  let cursor: string | null | undefined;
  do {
    const { native } = await same(bench, 200, path + query({ ...own, ...(cursor ? { cursor } : {}) }));
    const page = read(native.json<Page>());
    sizes.push(page.size);
    cursor = page.next;
  } while (cursor && sizes.length < 40);
  return sizes;
}

type Listed = Readonly<{ items: readonly Readonly<{ connectionId: string }>[]; nextCursor?: string }>;

export async function lists(bench: Bench) {
  const { native } = await same(bench, 200, all);
  // Those that ended are only told to who asks for them.
  const right = [8, 6, 5, 3, 2, 1].map((n) => (n === 8 ? connections.elsewhere : n)).map(named);
  expected(
    bench,
    "the owner's connections",
    native,
    () => native.json<Listed>().items.map((c) => c.connectionId),
    right,
  );
  for (const path of [
    `${all}?status=active`,
    `${all}?status=paused`,
    `${all}?status=pending-setup`,
    `${all}?status=disconnected`,
    `${all}?limit=100`,
    `${all}?status=active&limit=1`,
  ])
    await same(bench, 200, path);
  for (const caller of ["stranger", "recovery", "manager"] as const) await same(bench, 200, all, caller);
  for (const [own, sizes] of [
    [{ limit: "1" }, [1, 1, 1, 1, 1, 1]],
    [{ limit: "4" }, [4, 2]],
    [{ limit: "2", status: "active" }, [2, 1]],
  ] as const) {
    const read = ({ items, nextCursor }: Listed) => ({ size: items.length, next: nextCursor });
    const told = await pages<Listed>(bench, all, own, read);
    bench.compare.note(
      `pages of ${JSON.stringify(own)}`,
      String(told) === String(sizes) ? null : `have ${String(told)}`,
    );
  }
  const first = (await same(bench, 200, `${all}?limit=1`)).native.json<Listed>().nextCursor!;
  const held = JSON.parse(Buffer.from(first, "base64url").toString()) as Readonly<Record<string, unknown>>;
  for (const wrong of [
    "?limit=0",
    "?limit=101",
    "?limit=01",
    "?limit=1.0",
    "?limit=%201",
    "?limit=",
    "?limit=1&limit=1",
    "?status=gone",
    "?status=",
    "?cursor=",
    "?cursor=abc",
    "?offset=1",
    "?=1",
    `?cursor=${first}=`,
    `?cursor=${first}&status=active`,
    `?cursor=${coded({ ...held, accountId: named(1) })}`,
    `?cursor=${coded({ ...held, version: "v0" })}`,
    `?cursor=${coded({ ...held, more: 1 })}`,
    `?cursor=${coded({ ...held, createdAt: "2026-06-01" })}`,
    `?cursor=${coded({ ...held, connectionId: "" })}`,
    `?cursor=${coded([])}`,
    `?cursor=${"a".repeat(513)}`,
  ])
    await same(bench, 400, all + wrong);
  await same(bench, 400, `${all}?cursor=${first}`, "stranger");
}

export async function single(bench: Bench) {
  for (const n of Object.values(connections)) {
    const isOwners = n !== ofStranger && n !== ofRecovery;
    await same(bench, isOwners ? 200 : 404, one(n));
    await same(bench, n === ofStranger ? 200 : 404, one(n), "stranger");
  }
  // One whose page is still to be written is told from its events.
  await same(bench, 200, one(streams.unread));
  for (const n of [
    streams.headless,
    streams.twice,
    streams.unknownKind,
    streams.another,
    streams.more,
    streams.onAfterTheEnd,
    streams.placeless,
  ])
    await same(bench, 400, one(n));
  await same(bench, 400, one("a".repeat(129)));
  await same(bench, 404, one("a".repeat(128)));
  await same(bench, 404, one("%F0%9F%90%89".repeat(128)));
  await same(bench, 200, `${one(selling)}?limit=0&anything=1`);
  for (const read of ofOne.slice(1)) {
    await same(bench, 404, read("nobody"));
    await same(bench, 404, read(ofStranger));
    await same(bench, 404, read(streams.unread));
  }
}

type Attention = Readonly<{
  healthState: string;
  health: readonly Readonly<{ reasonCode: string }>[];
  manual: Readonly<{ reason: string }> | null;
  orders: Readonly<{ items: readonly unknown[]; count: number; hasMore: boolean; nextCursor: string | null }>;
  connector: Readonly<{ signInNeeded: boolean; unknownOutcomes: readonly Readonly<{ kind: string }>[] }> | null;
  drift?: Readonly<{ affectedListingCount: number }>;
}>;

export async function asking(bench: Bench) {
  for (const [n, right] of [
    [
      selling,
      ["failing", "polling,provider-rate,sale-follow-up,connector-liveness", "recovery", true, 3, open.length + 2],
    ],
    [ebay, ["degraded", "drift", undefined, undefined, undefined, undefined]],
    [setup, ["unknown", "", undefined, undefined, undefined, changed.length + ended.length]],
    [gone, ["unknown", "", undefined, false, 0, undefined]],
    [resting, ["unknown", "", "unknown", undefined, undefined, undefined]],
    [quiet, ["healthy", "", "ready", false, 2, 2]],
  ] as const) {
    const { native } = await same(bench, 200, attention(n));
    const shown = () => {
      const { healthState, health, manual, connector, drift } = native.json<Attention>();
      return [
        healthState,
        health.map(({ reasonCode }) => reasonCode).join(),
        manual?.reason,
        connector?.signInNeeded,
        connector?.unknownOutcomes.length,
        drift?.affectedListingCount,
      ];
    };
    expected(bench, `what ${n} asks`, native, shown, right);
  }
  await same(bench, 200, attention(ofStranger), "stranger");
  await same(bench, 200, attention(ofRecovery), "recovery");

  const sizes: number[] = [];
  for (let cursor: string | null = ""; cursor !== null && sizes.length < 5; ) {
    const { native } = await same(bench, 200, attention(ebay) + query({ orderCursor: cursor }));
    const { orders } = native.json<Attention>();
    sizes.push(orders.items.length);
    cursor = orders.nextCursor;
  }
  bench.compare.note("pages of orders", String(sizes) === String(waiting) ? null : `have ${String(sizes)}`);
  const after = (value: unknown) => `${attention(ebay)}?orderCursor=${coded(value)}`;
  for (const right of [
    after(["", ""]),
    after(["zzz", ""]),
    after(["12-00007-é", "channel-order-unmapped"]),
    after(["🐉", "\\"]),
    `${attention(ebay)}?orderCursor=&orderCursor=abc`,
    `${after(["12-00090", ""])}&orderCursor=abc&anything=1`,
  ])
    await same(bench, 200, right);
  for (const wrong of [
    `${attention(ebay)}?orderCursor=abc`,
    `${after(["12", ""])}=`,
    `${after(["12", ""])}%20`,
    `${attention(ebay)}?orderCursor=${"a".repeat(2_049)}`,
    after([]),
    after(["12"]),
    after(["12", 1]),
    after(["12", "", ""]),
    after({ 0: "12", 1: "" }),
    after(null),
    attention("a".repeat(129)),
    attention("a.b"),
    attention("-a"),
    attention("%F0%9F%90%89"),
  ])
    await same(bench, 400, wrong);
  await same(bench, 404, attention("a".repeat(128)));
  // A connection that is not there is that, whatever is asked of it.
  await same(bench, 404, `${attention("nobody")}?orderCursor=abc`);
}

type Compared = Readonly<{
  total: number;
  otherCount: number;
  incomplete: boolean;
  comparedAt: string | null;
  rows: readonly Readonly<{ key: string; maybeSold: boolean }>[];
  ended?: Readonly<{ total: number; rows: readonly unknown[] }>;
}>;
type Drift = Readonly<{ kind: string; rows: readonly unknown[]; hasMore: number; cursor: string | null }>;

export async function compared(bench: Bench) {
  const { native } = await same(bench, 200, differences(selling));
  const shown = () => {
    const { total, otherCount, incomplete, rows } = native.json<Compared>();
    return [total, otherCount, incomplete, rows.length];
  };
  expected(bench, "what a seller changed", native, shown, [open.length, 2, false, 50]);
  const { native: other } = await same(bench, 200, differences(quiet));
  const sold = () => other.json<Compared>().rows.map(({ key, maybeSold }) => [key.split(".").at(-1), maybeSold]);
  const right = [
    [onChannel(elsewhere.repriced), false],
    [onChannel(elsewhere.sold), true],
  ];
  expected(bench, "what may have been sold", other, sold, right);
  await same(bench, 200, differences(resting));
  for (const [n, right] of [
    [setup, [changed.length, 50, ended.length, ended.length, true, false]],
    [ebay, [0, 0, 0, 0, false, true]],
  ] as const) {
    const { native } = await same(bench, 200, differences(n));
    const shown = () => {
      const { total, rows, ended, incomplete, comparedAt } = native.json<Compared>();
      return [total, rows.length, ended?.total, ended?.rows.length, incomplete, comparedAt === null];
    };
    expected(bench, `what somebody changed on eBay, of ${n}`, native, shown, right);
  }
  await same(bench, 404, differences(gone));
  await same(bench, 200, differences(ofStranger), "stranger");

  for (const [connection, sizes] of [
    [selling, [50, 12]],
    [quiet, [50, 7]],
    [ebay, [0]],
  ] as const) {
    const read = ({ rows, cursor }: Drift) => ({ size: rows.length, next: cursor });
    const told = await pages<Drift>(bench, drift(connection), {}, read);
    bench.compare.note(
      `drift of ${connection}`,
      String(told) === String(sizes) ? null : `has pages of ${String(told)}`,
    );
  }
  for (const n of [setup, gone, resting]) await same(bench, 200, drift(n));
  await same(bench, 200, drift(ofStranger), "stranger");
  const first = (await same(bench, 200, drift(quiet))).native.json<Drift>().cursor!;
  const held = JSON.parse(Buffer.from(first, "base64url").toString()) as Readonly<Record<string, unknown>>;
  for (const wrong of [
    `${drift(selling)}?cursor=${first}`,
    `${drift(resting)}?cursor=${first}`,
    `${drift(quiet)}?cursor=`,
    `${drift(quiet)}?cursor=abc`,
    `${drift(quiet)}?cursor=${first}=`,
    `${drift(quiet)}?cursor=${coded({ ...held, basis: "a".repeat(64) })}`,
    `${drift(quiet)}?cursor=${coded({ ...held, scope: "a".repeat(64) })}`,
    `${drift(quiet)}?cursor=${coded({ ...held, kind: "else" })}`,
    `${drift(quiet)}?cursor=${coded({ ...held, more: 1 })}`,
  ]) {
    const { native: stale } = await same(bench, 200, wrong);
    expected(bench, wrong.slice(0, 200), stale, () => stale.json<Drift>().kind, "stale-page");
  }
  for (const wrong of ["?limit=1", "?cursor=a&cursor=b", `?cursor=${first}&limit=1`, "?Cursor=a"])
    await same(bench, 400, drift(quiet) + wrong);
}

type Log = Readonly<{
  log: Readonly<{ items: readonly unknown[]; nextCursor?: string; completeness: { kind: string } }>;
}>;
type Holds = Readonly<{ items: readonly Readonly<{ heldListings: number }>[] }>;

export async function sent(bench: Bench) {
  const { native } = await same(bench, 200, holds);
  const counted = () => native.json<Holds>().items.map(({ heldListings }) => heldListings);
  expected(bench, "what is held", native, counted, [5, 1, 1, 1, 3, 1, 1]);
  await same(bench, 200, holds, "stranger");
  await same(bench, 200, holds, "recovery");
  for (const wrong of ["?a=1", "?=1", "?a", "?=", "?limit=1&limit=2"]) await same(bench, 400, holds + wrong);
  for (const right of ["?", "?&", "?&&"]) await same(bench, 200, holds + right);

  for (const limit of [7, 50, 100]) {
    const read = ({ log }: Log) => ({ size: log.items.length, next: log.nextCursor });
    const sizes = await pages<Log>(bench, log(selling), { limit: String(limit) }, read);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    bench.compare.note(`the log by ${limit}`, total === logged ? null : `has ${total} of ${logged}`);
  }
  for (const n of [ebay, setup, gone, resting, quiet]) await same(bench, 200, log(n));
  const span = (from: number, to: number) => query({ from: ago(from), to: ago(to) });
  for (const right of [
    span(90 * day, 0),
    span(day, 0),
    span(90 * day, 80 * day),
    "?from=2026-01-01T00:00:00Z&to=2026-01-01T00:00:01%2B00:00",
    "?to=2026-12-20T00:00:00%2B02:00",
    "?limit=1e1",
    "?limit=%207%20",
    "?limit=0x10",
    "?cursor=",
    "?anything=1",
  ])
    await same(bench, 200, log(selling) + right);
  const first = (await same(bench, 200, `${log(selling)}?limit=7`)).native.json<Log>().log.nextCursor!;
  const held = JSON.parse(Buffer.from(first, "base64url").toString()) as Readonly<Record<string, unknown>>;
  for (const wrong of [
    "?limit=0",
    "?limit=101",
    "?limit=1.5",
    "?limit=ten",
    "?limit=",
    "?from=",
    "?to=",
    "?to=soon",
    "?from=2027-06-01T00:00:00Z",
    span(day, day),
    "?cursor=abc",
    `?cursor=${first}=`,
    `?cursor=${coded({ ...held, connectionId: named(ebay) })}`,
    `?cursor=${coded({ ...held, emittedCount: 0 })}`,
    `?cursor=${coded({ ...held, emittedCount: 1_000 })}`,
    `?cursor=${coded({ ...held, authoritativeTotal: 7.5 })}`,
    `?cursor=${coded({ ...held, enqueuedAt: "soon" })}`,
    `?cursor=${coded({ ...held, more: 1 })}`,
  ])
    await same(bench, 400, log(selling) + wrong);
  // A total that is another by now, and a last page that does not add up to it.
  for (const change of [{ authoritativeTotal: 1_000 }, { emittedCount: 9 }])
    await same(bench, 200, `${log(selling)}?limit=100&cursor=${coded({ ...held, ...change })}`);
}

type Published = Readonly<{
  mappingReview: Readonly<{
    items: readonly unknown[];
    nextCursor: string | null;
    completeness: Readonly<{ total: number }>;
  }>;
  blockedListings: Readonly<{ items: readonly unknown[]; total: number }>;
  configurationStreamVersion: number;
}>;

export async function published(bench: Bench) {
  for (const caller of ["owner", "stranger", "recovery"] as const) await same(bench, 200, publications, caller);
  const { native } = await same(bench, 200, publication(selling));
  const shown = () => {
    const { mappingReview, blockedListings, configurationStreamVersion } = native.json<Published>();
    return [
      mappingReview.items.length,
      mappingReview.completeness.total,
      blockedListings.items.length,
      blockedListings.total,
      configurationStreamVersion,
    ];
  };
  expected(bench, "how listings are published", native, shown, [50, 57, 25, 27, 95]);
  for (const n of [ebay, setup, gone, resting, quiet, connections.elsewhere]) await same(bench, 200, publication(n));
  for (const limit of ["7", "30", "1000"]) {
    const read = ({ mappingReview: { items, nextCursor } }: Published) => ({ size: items.length, next: nextCursor });
    const sizes = await pages<Published>(bench, publication(selling), { limit }, read);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    bench.compare.note(`mappings by ${limit}`, total === 57 ? null : `has ${total}`);
  }
  for (const odd of [
    "?limit=0",
    "?limit=-3",
    "?limit=1.5",
    "?limit=ten",
    "?limit=",
    "?limit=Infinity",
    "?limit=9007199254740992",
    "?limit=2&limit=3",
    "?cursor=",
    "?cursor=abc",
    `?cursor=${coded({})}`,
    `?cursor=${coded(["condition"])}`,
    `?cursor=${coded(["condition", 1])}`,
    `?cursor=${coded(["condition", "source 3", "more"])}`,
    `?cursor=${coded(["condition", "source 3"])}=`,
    `?cursor=${coded(["zzz", ""])}`,
    `?cursor=${coded(["condition", "🐉"])}`,
  ])
    await same(bench, 200, publication(selling) + odd);
}

type Sales = Readonly<{
  enabled: boolean;
  openGaps: number;
  toCheck: Readonly<{ count: number; orders: readonly Readonly<{ reasons: readonly string[]; moreItems: number }>[] }>;
}>;
type History = Readonly<{ count: number; items: readonly unknown[]; next: number | null; previous: number | null }>;
type Coverage = Readonly<{ total: number; fresh: number; notChecked: number; unmatched: number; fiveSales: number }>;

export async function sold(bench: Bench) {
  const { native } = await same(bench, 200, sales(selling));
  const shown = () => {
    const { enabled, openGaps, toCheck } = native.json<Sales>();
    return [
      enabled,
      openGaps,
      toCheck.count,
      toCheck.orders.slice(0, 7).map(({ reasons, moreItems }) => [reasons, moreItems]),
    ];
  };
  expected(bench, "sales that are recorded", native, shown, [
    true,
    3,
    Object.keys(checks).length - 1 + more.length,
    [
      [["unmapped"], 0],
      [["location"], 0],
      [["unmapped"], 0],
      [["unidentified"], 3],
      [["refused"], 0],
      [["in-check"], 0],
      [["sale-absent"], 0],
    ],
  ]);
  for (const n of [gone, resting, quiet]) await same(bench, 200, sales(n));
  await same(bench, 200, sales(ofRecovery), "recovery");
  for (const n of [ebay, setup]) await same(bench, 404, sales(n));

  const { native: looked } = await same(bench, 200, coverage(selling));
  const counts = () => {
    const { total, fresh, notChecked, unmatched, fiveSales } = looked.json<Coverage>();
    return [total, fresh, notChecked, unmatched, fiveSales];
  };
  expected(bench, "what was looked at", looked, counts, [Object.keys(cards).length, 1, 4, 3, 1]);
  for (const n of [resting, quiet]) await same(bench, 200, coverage(n));
  for (const n of [ebay, setup, gone]) await same(bench, 404, coverage(n));
  await same(bench, 200, coverage(ofRecovery), "recovery");
  await same(bench, 200, coverage(ofStranger), "stranger");

  for (const [path, right] of [
    [history, [20, 20, null]],
    [`${history}?offset=20`, [20, 40, 0]],
    [`${history}?offset=40`, [past.length - untold.length - 40, null, 20]],
    [`${history}?offset=5`, [20, 25, 0]],
    [`${history}?offset=1000000`, [0, null, 999_980]],
    [`${history}?offset=`, [20, 20, null]],
    [`${history}?offset=2e1`, [20, 40, 0]],
    [`${history}?offset=-0`, [20, 20, null]],
  ] as const) {
    const { native: page } = await same(bench, 200, path);
    const told = () => {
      const { items, next, previous } = page.json<History>();
      return [items.length, next, previous];
    };
    expected(bench, path, page, told, right);
  }
  for (const wrong of ["-1", "1.5", "ten", "1000001", "Infinity"]) await same(bench, 400, `${history}?offset=${wrong}`);
  for (const caller of ["stranger", "recovery"] as const) await same(bench, 200, history, caller);
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "channels.view", [
    ["GET", all, 200],
    ["GET", holds, 200],
    ["GET", one("nobody"), 404],
    ["GET", attention("nobody"), 404],
    ["GET", drift("nobody"), 404],
    ["GET", differences("nobody"), 404],
    ["GET", log("nobody"), 404],
    ["GET", `${one("nobody")}/manual-sync`, 404],
    ["GET", publications, 200],
    ["GET", publication("nobody"), 404],
  ]);
  // These ask for more than the rest does, once the mount has let a caller in.
  for (const [name, { may }] of Object.entries(bench.fixture.callers))
    for (const [path, status, needs] of [
      [history, 200, ["orders.view", "listings.view"]],
      [sales("nobody"), 404, ["orders.view"]],
      [coverage("nobody"), 404, ["inventory.view"]],
      [earnings, 200, ["orders.view", "inventory.view", "payouts.view"]],
    ] as const) {
      const isIn = may !== null && ["channels.view", ...needs].every((permission) => may.includes(permission));
      await same(bench, may === null ? 401 : isIn ? status : 403, path, name as CallerName);
    }
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [named(selling), named(ebay), onChannel(edits.sold), "24A8E7B2"];
