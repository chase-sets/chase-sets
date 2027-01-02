import type { Bench } from "./bench";
import { forgotten, inForce, withdrawn } from "./channels-closures";
import { named } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { AskOf, Door } from "./compare";
import * as held from "./connector-pairing";
import { granted, oauth, paired, past, type Both } from "./connector-pairing";
import { sides, type Side } from "./databases";

const transport = "channels.connector-transport";
const shipping = "channel-order-fulfillment-observation/v1";
const launched = {
  leaseMs: 1_800_000,
  pollWindowSeconds: 60,
  maxOperationsPerClaim: 100,
  maxIngestBytes: 33_554_432,
  maxIngestRecords: 100_000,
};
const canary = `cor_canary_${"0".repeat(36)}`;

export const brings =
  (access: Both, connection: number | string, body: unknown, isUnsaid = false): AskOf =>
  (side) => ({
    method: "POST",
    path: `${oauth}/connections/${typeof connection === "number" ? named(connection) : connection}/ingest`,
    headers: { authorization: `Bearer ${access[side]}` },
    body,
    isUnsaid,
  });

type Row = Readonly<Record<string, unknown>>;
const order = (externalReference: unknown, records: unknown = [{ orderId: "1" }], more: Row = {}) => ({
  inboundKind: "order",
  externalReference,
  payload: { version: 1, records },
  ...more,
});

const header = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
];
const listing = (n: number, more: Row = {}) => ({
  externalKey: `product:${1_000 + n}`,
  conditionText: "Near Mint",
  totalQuantity: n,
  pendingQuantityDelta: 0,
  priceAmountText: "1.50",
  priceAmountMinor: 150,
  referenceColumns: { "TCGplayer Id": `${1_000 + n}`, "Set Name": "Ünïted \u{1f0cf}" },
  rowNumber: n + 1,
  ...more,
});
/** One the seller has with photos of their own, which is no row of the export. */
const photographed = (n: number, more: Row = {}) => ({
  externalId: `C-${n}`,
  productLine: "Pokemon",
  setName: "\u00dcn\u00efted \u{1f0cf}",
  productName: "Glurak",
  title: "Graded 9",
  number: "4/102",
  conditionText: "Near Mint",
  quantity: 1,
  priceAmountText: "120.00",
  priceAmountMinor: 12_000,
  photoUrl: `https://pictures.example.test/${n}.jpg`,
  rowNumber: n + 1,
  ...more,
});
const withPhotos = (...customListings: unknown[]) => snapshot([listing(1)], { customListings });
const snapshot = (rows: readonly Row[], parsed: Row = {}, more: Row = {}) => ({
  parsed: {
    kind: "parsed",
    surface: "live",
    header,
    conditionColumn: "present",
    parsedRowCount: rows.length,
    completeness: "unverified",
    rows,
    ...parsed,
  },
  fileSha256: "a".repeat(64),
  capturedAt: "2026-07-01T10:00:00.000Z",
  ...more,
});
const sheet = (externalReference: string, payload: unknown = snapshot([listing(1)])) => ({
  inboundKind: "export",
  externalReference,
  payload,
});

/** What both sides have stored, but for when. */
async function alike(bench: Bench, when: string) {
  await held.alike(bench, when);
  for (const table of ["channel_connector_inbound_events", "channel_connector_inbound_payloads"])
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, context),
      `SELECT (to_jsonb(row) - 'received_at')::text AS row FROM ${table} row ORDER BY provider_event_id`,
    );
}
/** How much is kept of a connection, on both sides. */
async function keeps(bench: Bench, name: string, connection: number, right: number) {
  for (const side of sides) {
    const sql = `SELECT count(payload.payload)::int AS n FROM channel_connector_inbound_events event
      JOIN channel_connector_inbound_payloads payload USING (provider_event_id, received_at) WHERE connection_id = $1`;
    const { rows } = await bench.databases.on(side, context).query<{ n: number }>(sql, [named(connection)]);
    bench.compare.note(`${name}, ${side}`, rows[0]!.n === right ? null : `keeps ${rows[0]!.n}, not ${right}`);
  }
}

export async function takes(bench: Bench, name: string, ask: AskOf, door: Door) {
  const whole = `${name}, ${door}`;
  const { native } = await bench.compare.same(whole, 202, ask, { door });
  bench.compare.note(whole, native.text === "{}" ? null : `says ${native.text}`);
}
export async function says(bench: Bench, name: string, status: number, code: string, ask: AskOf, door: Door) {
  const whole = `${name}, ${door}`;
  const { native } = await bench.compare.same(whole, status, ask, { door });
  bench.compare.note(whole, native.text === JSON.stringify({ code }) ? null : `says ${native.text}, not ${code}`);
}

/** Each thing is kept once and as it came. */
export async function kept(bench: Bench) {
  await withdrawn(bench, transport);
  await forgotten();
  for (const door of doors) {
    const { connection, access } = await paired(bench, door);
    const brought = (name: string, body: unknown) => takes(bench, name, brings(access, connection, body), door);
    await brought("an order", order("orders:1"));
    await brought("the order again", order("orders:1"));
    await brought("the order with something else", order("orders:1", [{ orderId: "2" }]));
    await keeps(bench, "one order", connection, 1);
    await brought("how it is sent", { ...order("orders:1"), inboundKind: shipping });
    await brought("an export", sheet("orders:1"));
    await brought("a name as long as they get", order(`a${":".repeat(511)}`));
    await brought("many kinds of records", order("orders:2", [{}, { a: [null, true, { b: "é \u{1f0cf} \u2028" }] }]));
    await brought(
      "numbers as somebody else writes them",
      `{"payload":{"records":[{"a":1.0,"b":2e3,"c":-0,"d":1e-7,"e":9007199254740991,"a":1.50}],"version":1.0},
        "externalReference":"orders:3","inboundKind":"order"}`,
    );
    await brought("a pull that is no canary", order("orders:4", [{ pullId: "a" }, { pullId: 1 }]));
    await brought("how a canary is sent", {
      ...order("orders:5", [{ pullId: "ready-to-ship-canary:1" }]),
      inboundKind: shipping,
    });
    await brought(
      "an export of more",
      sheet(
        "orders:6",
        snapshot([listing(1), listing(2, { conditionText: null, priceAmountMinor: null }), listing(5)]),
      ),
    );
    await brought("an export without listings with photos", sheet("orders:9", withPhotos()));
    const unknown = {
      conditionText: null,
      quantity: null,
      priceAmountText: "",
      priceAmountMinor: null,
      photoUrl: null,
    };
    await brought(
      "an export with listings with photos",
      sheet(
        "orders:10",
        withPhotos(photographed(2), photographed(5, { ...unknown, externalId: `C-${"0".repeat(32)}` })),
      ),
    );
    await keeps(bench, "all of it", connection, 11);

    await held.goesOn(bench, connection, "paused");
    await brought("an order in a pause", order("orders:7"));
    await held.belongs(bench, 1, "revoked");
    await brought("an order of who left", order("orders:8"));
    await held.belongs(bench, 1, "active");
    await keeps(bench, "what came later", connection, 13);
    await held.shows(bench, connection, "paired", door);
  }
  await alike(bench, "after everything that was brought");
}

/** What is none of the three kinds, or none that is whole. */
export async function malformed(bench: Bench) {
  const { connection, access } = await paired(bench);
  const no = (name: string, body: unknown) =>
    says(bench, name, 400, "invalid-input", brings(access, connection, body), "front");
  const deep = (levels: number): unknown => (levels === 0 ? 1 : { a: deep(levels - 1) });
  const bodies: Readonly<Record<string, unknown>> = {
    "an empty list": [],
    "no kind": {},
    "a kind nobody knows": { ...order("a"), inboundKind: "orders" },
    "a kind in a list": { ...order("a"), inboundKind: ["order"] },
    "something else": { ...order("a"), more: 1 },
    "no name": order(undefined),
    "an empty name": order(""),
    "a name of two words": order("a b"),
    "a name that begins with a dot": order(".a"),
    "a name on two lines": order("a\n"),
    "a name too long": order("a".repeat(513)),
    "a name that is a number": order(1),
    "no payload": { inboundKind: "order", externalReference: "a" },
    "another version": { ...order("a"), payload: { version: 2, records: [{}] } },
    "a version in words": { ...order("a"), payload: { version: "1", records: [{}] } },
    "no records": order("a", []),
    "records that are none": order("a", {}),
    "a record that is a list": order("a", [{}, []]),
    "a record that is nothing": order("a", [null]),
    "a record with a NUL": order("a", [{ a: "\0" }]),
    "a name with a NUL": order("a", [{ "a\0": 1 }]),
    "an empty member": order("a", [{ "": 1 }]),
    "a member too long": order("a", [{ ["a".repeat(513)]: 1 }]),
    "a member of every object": order("a", [{ constructor: 1 }]),
    "a prototype": `{"inboundKind":"order","externalReference":"a","payload":{"version":1,"records":[{"__proto__":1}]}}`,
    "a number too large": order("a", [{ a: 2 ** 53 }]),
    "a record too deep": order("a", [deep(33)]),
    "a canary of nothing": order("a", [{}], { canaryReservationId: null }),
    "a canary too short": order("a", [{}], { canaryReservationId: "cor_canary_1" }),
    "another name of a canary": order("a", [{}], { canaryReservationId: "a".repeat(47) }),
    "a canary of an export": { ...sheet("a"), canaryReservationId: canary },
    "an export with an order in it": sheet("a", { version: 1, records: [{}] }),
    "an order with an export in it": { ...sheet("a"), inboundKind: "order" },
    "an export of nothing": sheet("a", snapshot([])),
    "an export of another count": sheet("a", snapshot([listing(1)], { parsedRowCount: 2 })),
    "an export of another place": sheet("a", snapshot([listing(1)], { surface: "staged" })),
    "an export with other headings": sheet("a", snapshot([listing(1)], { header: header.slice(1) })),
    "an export of no file": sheet("a", snapshot([listing(1)], {}, { fileSha256: "A".repeat(64) })),
    "the same listing twice": sheet("a", snapshot([listing(1), listing(1, { rowNumber: 3 })])),
    "listings out of order": sheet("a", snapshot([listing(2), listing(1)])),
    "a listing of no product": sheet("a", snapshot([listing(1, { externalKey: "product:0" })])),
    "a listing with half of one": sheet("a", snapshot([listing(1, { totalQuantity: 0.5 })])),
    "a listing with a NUL": sheet("a", snapshot([listing(1, { conditionText: "a\0" })])),
    "a listing with another column": sheet("a", snapshot([listing(1, { referenceColumns: { Other: "1" } })])),
    "listings with photos that are no list": sheet("a", snapshot([listing(1)], { customListings: null })),
    "listings with photos alone": sheet("a", snapshot([], { customListings: [photographed(2)] })),
    "a listing with photos that is nothing": sheet("a", withPhotos(null)),
    "a listing with photos and something else": sheet("a", withPhotos(photographed(2, { more: 1 }))),
    "a listing with photos without its price": sheet("a", withPhotos(photographed(2, { priceAmountMinor: undefined }))),
    "one listing with photos twice": sheet("a", withPhotos(photographed(2), photographed(3, { externalId: "C-2" }))),
    "listings with photos out of order": sheet("a", withPhotos(photographed(3), photographed(2))),
    "a listing with photos in the place of a row": sheet("a", withPhotos(photographed(1))),
    "a listing with photos of a product's number": sheet("a", withPhotos(photographed(2, { externalId: "2" }))),
    "a number too long": sheet("a", withPhotos(photographed(2, { externalId: `C-${"1".repeat(33)}` }))),
    "a photo's address with a query": sheet("a", withPhotos(photographed(2, { photoUrl: "https://a.test/b?c" }))),
    "a photo's address that is not safe": sheet("a", withPhotos(photographed(2, { photoUrl: "http://a.test/b" }))),
    "too many of a listing with photos": sheet("a", withPhotos(photographed(2, { quantity: 1_000_001 }))),
    "a listing with photos with a NUL": sheet("a", withPhotos(photographed(2, { title: "a\0" }))),
  };
  for (const [name, body] of Object.entries(bodies)) await no(name, body);
  await says(
    bench,
    "a canary",
    403,
    "authorization-refused",
    brings(access, connection, order("a", [{}], { canaryReservationId: canary })),
    "front",
  );
  await says(
    bench,
    "a pull of a canary",
    403,
    "authorization-refused",
    brings(access, connection, order("a", [{}, { pullId: "ready-to-ship-canary:" }])),
    "front",
  );
  await takes(bench, "a record as deep as they go", brings(access, connection, order("deep", [deep(32)])), "front");
  await keeps(bench, "only the last", connection, 1);

  await inForce(bench, transport, { ...launched, maxIngestRecords: 2, maxIngestBytes: 1_048_576 });
  await forgotten();
  await takes(bench, "as many as there may be", brings(access, connection, order("two", [{}, {}])), "front");
  await no("one more than that", order("three", [{}, {}, {}]));
  await no("an export of one more", sheet("four", snapshot([listing(1), listing(2), listing(3)])));
  await no("one more with photos", sheet("four", withPhotos(photographed(2), photographed(3))));
  const both = brings(access, connection, sheet("four", withPhotos(photographed(2))));
  await takes(bench, "as many with one with photos", both, "front");
  const long = JSON.stringify(order("long", [{ a: "here" }])).replace('"here"', `[${"1e9,".repeat(200_000)}1]`);
  const goesOn = (name: string, status: number) =>
    bench.compare.same(name, status, brings(access, connection, long), { relayed: true });
  await goesOn("what is too long once it is written", 400);
  await withdrawn(bench, transport);
  await forgotten();
  await goesOn("the same where there is more room", 202);
  await alike(bench, "after everything that was malformed");
}

/** Who is not let in has nothing read. */
export async function refusals(bench: Bench) {
  for (const door of doors) {
    const { connection, access, refresh } = await paired(bench, door);
    const no = async (name: string, by: Both, to: number | string = connection) => {
      for (const body of [order("a"), "{"])
        await says(bench, `${name}, ${typeof body}`, 403, "authorization-refused", brings(by, to, body), door);
    };
    for (const header of [undefined, "", "Bearer", "bearer x", "Bearer a b", "Basic abc"])
      await says(
        bench,
        `the header ${header}`,
        403,
        "authorization-refused",
        {
          method: "POST",
          path: `${oauth}/connections/${named(connection)}/ingest`,
          headers: header === undefined ? {} : { authorization: header },
          body: order("a"),
        },
        door,
      );
    await no("access nobody has", { typescript: "cc_at_none", native: "cc_at_none" });
    await no("a token that is too long", {
      typescript: `cc_at_${"t".repeat(513)}`,
      native: `cc_at_${"t".repeat(513)}`,
    });
    await no("a refresh token", refresh);
    await no("another connection", access, connection - 1);
    await no("a connection of two words", access, "a%20b");
    await everywhere(
      bench,
      "UPDATE channel_connector_liveness_authority SET live_pairing_id = 'another' WHERE connection_id = $1",
      [named(connection)],
    );
    await takes(bench, "one that is not the last to be there", brings(access, connection, order("a")), door);
    for (const change of [`access_expires_at = ${past}`, `expires_at = ${past}`, `revoked_at = ${past}`]) {
      const gone = await paired(bench, door);
      await granted(bench, gone.connection, change);
      await no(`after ${change.split(" ")[0]}`, gone.access, gone.connection);
    }
    const left = await paired(bench, door);
    await held.coded(bench, left.connection, door);
    await no("a pairing that was replaced", left.access, left.connection);
    const over = await paired(bench, door);
    await held.goesOn(bench, over.connection, "disconnected");
    await no("a connection that ended", over.access, over.connection);
  }
  await held.forgotten(bench);
  await alike(bench, "after everyone who was refused");
}

/** What is not stored whole is not taken, and may be brought again. */
export async function unanswered(bench: Bench) {
  const { databases } = bench;
  for (const door of doors) {
    const { connection, access } = await paired(bench, door);
    const ask = brings(access, connection, order("orders:1"));
    for (const [name, table] of [
      ["auth", "auth_connector_grants"],
      [context, "channel_connector_pairings"],
      [context, "channel_connector_inbound_events"],
      [context, "channel_connector_inbound_payloads"],
    ] as const) {
      await forgotten();
      await held.away(bench, name, table, () => says(bench, `without ${table}`, 503, "unavailable", ask, door));
    }
    for (const table of ["channel_connector_inbound_payloads", "channel_connector_audit"]) {
      const broken = { table, on: `BEFORE INSERT ON ${table}`, when: "true" };
      const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, broken)));
      await says(bench, `an order nobody can write to ${table}`, 503, "unavailable", ask, door);
      for (const drop of undo) await drop();
      // The note comes after the order, which stays.
      await keeps(bench, `after ${table}`, connection, table.endsWith("audit") ? 1 : 0);
    }
    await takes(bench, "the order after all", ask, door);
    await keeps(bench, "the order after all", connection, 1);
  }
  await alike(bench, "after everything that had no answer");
}

/** The same order from several places at once is one order. */
export async function races(bench: Bench) {
  const { connection, access } = await paired(bench);
  const ask = brings(access, connection, order("orders:1"));
  const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
  for (const { typescript, native } of all) {
    const said = `${typescript.status}, ${native.status}`;
    bench.compare.note("the same order at once", said === "202, 202" ? null : said);
  }
  await held.ordered(bench, connection);
  await keeps(bench, "the same order at once", connection, 1);
}

/** What answers a question of ours goes on as it came, and so does what is too large or no JSON here. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  const { connection, access } = await paired(bench);
  const large = order("large", [{ a: "a".repeat(1_048_576) }]);
  const cases: readonly (readonly [name: string, status: number, body: unknown, isUnsaid?: boolean])[] = [
    [
      "an order of the last day there is",
      400,
      { inboundKind: "order-history/v1", result: { order: { soldAt: "9999-12-31T23:00:00-05:00" } } },
    ],
    ["half of JSON", 400, "{"],
    ["nothing", 400, ""],
    ["half a pair", 400, '{"inboundKind":"order","externalReference":"\\ud800"}'],
    ["an order behind a mark", 202, `\ufeff${JSON.stringify(order("mark"))}`],
    ["a large order", 202, large],
    ["an order of unsaid length", 202, order("unsaid"), true],
  ];
  for (const [name, status, body, isUnsaid] of cases)
    await compare.same(name, status, brings(access, connection, body, isUnsaid), { relayed: true });
  await keeps(bench, "what went on", connection, 3);
  await alike(bench, "after everything that went on");
}
