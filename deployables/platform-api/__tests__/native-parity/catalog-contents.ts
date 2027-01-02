import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { bothAtOnce, changing, whileHeld } from "./catalog-changes";
import { told } from "./catalog-decisions";
import { blueprint, contentType, dimension, hashed, heldLine, inclusionPolicy, item, option } from "./catalog-fixtures";
import { readable, type Answer, type Door } from "./compare";
import { sides } from "./databases";

type Body = Readonly<Record<string, unknown>>;

const { condition, size } = dimension;
const chosen = (dimensionId: string, n: number) => ({ dimensionId, optionId: option(n) });
/** The options of one product of the Blueprint in use. */
const one = [chosen(size, 11), chosen(condition, 1)];
const asQuery = (options: unknown) =>
  `?containerSelectedOptions=${encodeURIComponent(typeof options === "string" ? options : JSON.stringify(options))}`;

const containers = "/product-contents/containers";
const pack = (own: Body = {}) => ({
  contentTypeId: contentType.pack,
  containedCatalogItemId: item.pack,
  quantity: 36,
  ...own,
});
const card = (own: Body = {}) => ({ contentTypeId: contentType.card, ...own });

/** The two sides resolve a fact at two times, so its hash is worked out from what each answered. */
function hashOf({ status, json }: Answer) {
  if (status !== 200) return null;
  const { resolvedFactHash: _hash, version: _version, ...fact } = json<Body>();
  return hashed(fact);
}

async function versionOf({ compare, at }: Bench, container: string) {
  const path = `${containers}/${container}/authoring`;
  const { typescript } = await compare.same("its version", 200, at(path, "platform admin"));
  return typescript.json<{ version: number }>().version;
}

/** How a request is sent. `written` changes the text of its body, which may say what no object can. */
type Sending = Readonly<{ same?: boolean; door?: Door; written?: (body: string) => string }>;

/** Changes what containers hold, each time at the version its stream has reached. */
function contents(bench: Bench) {
  const change = changing(bench);
  const versions = new Map<string, number>([[item.held, 3]]);
  const send = async (
    method: "PUT" | "DELETE",
    name: string,
    container: string,
    body: Body,
    { same = false, door, written = (text) => text }: Sending = {},
  ) => {
    const expectedVersion = versions.get(container) ?? 0;
    const answers = await change(
      name,
      200,
      [method, `${containers}/${container}`],
      written(JSON.stringify({ expectedVersion, ...body })),
      { hashOf, ...(door ? { door } : {}) },
    );
    const version = expectedVersion + (same ? 0 : 2);
    versions.set(container, version);
    for (const side of sides) {
      const told = answers[side].status === 200 ? answers[side].json<Body>().version : version;
      bench.compare.note(name, told === version ? null : `${side} is at ${told}, not ${version}`);
    }
  };
  return {
    put: (name: string, container: string, body: Body, more?: Sending) => send("PUT", name, container, body, more),
    remove: (name: string, container: string, body: Body, more?: Sending) =>
      send("DELETE", name, container, body, more),
  };
}

const asked = [
  ["nothing", ""],
  ["one product", asQuery(one)],
  ["one product in another order", asQuery([...one].reverse())],
  [
    "one product with blanks",
    asQuery(
      one.map(({ dimensionId, optionId }) => ({ dimensionId: ` ${dimensionId}`, optionId: `${optionId}\n`, more: 1 })),
    ),
  ],
  ["no options", asQuery([])],
  ["options that are blank", asQuery([{}, { dimensionId: " ", optionId: "a" }, null, 7, []])],
  ["an option that is a number", asQuery([{ dimensionId: 7, optionId: [1, "a"] }])],
  ["no list", asQuery({})],
  ["no JSON", asQuery("[")],
  ["an empty text", "?containerSelectedOptions="],
  ["a text in a text", asQuery(JSON.stringify(JSON.stringify(one)))],
  ["two answers", `${asQuery([])}&containerSelectedOptions=%5B`],
] as const;

export async function reads(bench: Bench) {
  const { compare, at } = bench;
  const read = (name: string, status: number, path: string) =>
    compare.same(name, status, at(`/product-contents${path}`, "platform admin"));
  await read("content types", 200, "/content-types");
  await read("content types, asked for one", 200, "/content-types?limit=1");
  await read("inclusion policies", 200, "/inclusion-policies");
  for (const id of [...Object.values(item), blueprint.active, "a%20b", "%22", "%C3%A9", item.held.toLowerCase()]) {
    await read(`what ${id} holds`, 200, `/containers/${id}`);
    await read(`what holds ${id}`, 200, `/contained/${id}`);
    await read(`what ${id} is said to hold`, 200, `/containers/${id}/authoring`);
  }
  for (const [name, query] of asked)
    for (const which of ["held", "box"] as const)
      await read(
        `what the ${which} one is said to hold, asked with ${name}`,
        200,
        `/containers/${item[which]}/authoring${query}`,
      );
  // Kept together, the events of this one are more than a request may hold. A page of them is not.
  const filler: JsonObject = { note: "x".repeat(6_000) };
  await told(
    bench,
    "catalog.product-contents-cat_long",
    Array.from({ length: 600 }, () => ["catalog.product-contents.replaced", filler] as const),
  );
  await read("a container with a long history", 200, "/containers/cat_long/authoring");
  await read("with blanks around the id", 200, `/containers/%20${item.held}%20/authoring`);
  await read("with a blank id", 400, "/containers/%20/authoring");
  await read(
    "with one dimension twice",
    400,
    `/containers/${item.box}/authoring${asQuery([chosen(size, 11), chosen(size, 12)])}`,
  );
}

export async function changes(bench: Bench) {
  const { compare, at, databases } = bench;
  const { put, remove } = contents(bench);
  const { box, plain, held, old, archived, astray } = item;

  const first = [
    pack(),
    card({
      quantity: null,
      inclusionPolicyId: ` ${inclusionPolicy.sure} `,
      provenance: { source: "parity", page: 1.5 },
    }),
  ];
  await put("a pack and a card", box, { lines: first });
  await put("the same", box, { lines: first }, { same: true });
  await put("the same at the other host", box, { lines: first }, { same: true, door: "back" });
  await put("in another order", box, { lines: [...first].reverse(), more: 1 }, { same: true });
  await put("something else at the other host", box, { lines: [pack()] }, { door: "back" });
  await put("the first again", box, { lines: first });

  for (const [quantity, same] of [
    [" 0x10 ", false],
    ["36", false],
    [36, true],
    [true, false],
    [undefined, true],
    ["1", true],
    [[7], false],
    [null, false],
    ["1e1", false],
    [2_147_483_647, false],
  ] as const)
    await put(`the quantity ${JSON.stringify(quantity)}`, box, { lines: [pack({ quantity })] }, { same });

  const from = (name: string, provenance: unknown, same = false) =>
    put(`from ${name}`, box, { lines: [card({ provenance })] }, { same });
  await from("nowhere", undefined);
  for (const none of [null, [], ["a"], "a", 7, {}, { "": 1, " \ufeff": 2 }])
    await from(JSON.stringify(none), none, true);
  await from("somewhere with odd names", {
    " b ": 1,
    b: 2,
    B: 3,
    "10": 4,
    "9": 5,
    "01": 6,
    a_b: 7,
    ab: 8,
    "\u00e9": 9,
    e: 10,
    f: 11,
    deep: { z: 1, a: [{ y: null, x: 1e21 }, -0.25], "2": true, "1": false },
  });
  await from(
    "the same in another order",
    {
      deep: { "1": false, a: [{ x: 1e21, y: null }, -0.25], "2": true, z: 1 },
      f: 11,
      e: 10,
      "\u00e9": 9,
      ab: 8,
      a_b: 7,
      "01": 6,
      B: 3,
      b: 2,
      "9": 5,
      "10": 4,
    },
    true,
  );

  await put(
    "from somewhere with names that differ in blanks, a whole number last",
    box,
    { lines: [card({ provenance: { " 1": "a", one: "b", " x": "c", x: "d" } })] },
    { written: (body) => body.replace('"one"', '"1"') },
  );

  await put("one product", box, { containerSelectedOptions: one, lines: first });
  await put(
    "one product, as text",
    box,
    { containerSelectedOptions: JSON.stringify(one), lines: first },
    { same: true },
  );
  await put(
    "one product, in another order",
    box,
    { containerSelectedOptions: [...one].reverse(), lines: first },
    { same: true },
  );
  await put("one product that holds one product", box, {
    containerSelectedOptions: one,
    lines: [
      pack({ containedSelectedOptions: [chosen(condition, 2), chosen(size, 11)] }),
      pack({ containedSelectedOptions: one }),
    ],
  });
  for (const [name, containerSelectedOptions, quantity] of [
    ["null", null, 2],
    ["no list", {}, 3],
    ["no JSON", "[", 4],
  ] as const)
    await put(`every product, asked for with ${name}`, box, {
      containerSelectedOptions,
      lines: [pack({ quantity })],
    });
  await put("every product of one with no options", plain, { lines: [card()] });
  await put("the product of one with no options", plain, { containerSelectedOptions: [], lines: [card()] });
  await put(
    "the product of one with blank options",
    plain,
    { containerSelectedOptions: [{}, null], lines: [card()] },
    { same: true },
  );
  await put("one in the attic", astray, { lines: [pack({ containedCatalogItemId: archived })] });
  await put("one product of what is no more in the Catalog", astray, {
    containerSelectedOptions: [],
    lines: [pack({ containedCatalogItemId: plain, containedSelectedOptions: [] })],
  });
  await put("in the attic", archived, {
    lines: [card({ containedCatalogItemId: "" }), card({ containedCatalogItemId: null, provenance: { a: 1 } })],
  });

  await put("what was said long ago", held, { lines: [heldLine] }, { same: true });
  await put("what was said long ago about one product", held, { containerSelectedOptions: [], lines: [heldLine] });
  await remove("what was said long ago", held, {});
  await remove("one that holds nothing any more", held, {}, { same: true });
  await put("nothing where nothing is", held, { lines: [] }, { same: true });
  await put("nothing where nothing is, by no list", held, { lines: { "0": heldLine } }, { same: true });
  await remove("the lines it names", held, { containerSelectedOptions: [], lines: [heldLine] });
  await put("something after nothing", held, { lines: [heldLine] });
  await remove("one that never held anything", old, {});
  await remove("one product", box, { containerSelectedOptions: one }, { door: "back" });
  await changing(bench)("a draft archived that one in use holds", 400, ["POST", `/items/${item.pack}/archive`]);

  // What a command writes itself, before any projection does it again.
  const rows = await compare.rows(
    "what commands wrote",
    (side) => databases.on(side, "catalog"),
    "SELECT to_jsonb(row)::text AS row FROM catalog_resolved_product_contents row ORDER BY line_id",
  );
  compare.note("what commands wrote", rows >= 5 ? null : `is ${rows} rows`);
  for (const id of Object.values(item)) {
    await compare.same(`what ${id} holds`, 200, at(`${containers}/${id}`, "platform admin"));
    await compare.same(`what holds ${id}`, 200, at(`/product-contents/contained/${id}`, "platform admin"));
    for (const query of ["", asQuery([]), asQuery(one)])
      await compare.same(
        `what ${id} is said to hold ${query}`,
        200,
        at(`${containers}/${id}/authoring${query}`, "platform admin"),
      );
  }
}

export async function refusals(bench: Bench) {
  const change = changing(bench);
  const { box, plain, held, archived, missing } = item;
  const [ofBox, ofPlain] = [await versionOf(bench, box), await versionOf(bench, plain)];
  const put = (name: string, status: number, body: unknown, container: string = box) =>
    change(name, status, ["PUT", `${containers}/${container}`], body);
  const refuse = (name: string, lines: unknown, more: Body = {}) =>
    put(name, 400, { expectedVersion: ofBox, lines, ...more });

  for (const [name, line] of [
    ["a number", 7],
    ["nothing", null],
    ["a list", [contentType.pack]],
    ["no content type", { quantity: 1 }],
    ["a blank content type", { contentTypeId: " " }],
    ["an unknown content type", { contentTypeId: "pct_x" }],
    ["a content type nobody uses any more", { contentTypeId: contentType.retired }],
    ["an unknown policy", card({ inclusionPolicyId: "pip_x" })],
    ["a policy nobody uses any more", card({ inclusionPolicyId: inclusionPolicy.retired })],
    ["an item that is not there", pack({ containedCatalogItemId: missing })],
    ["an item of another kind", pack({ containedCatalogItemId: blueprint.active })],
    ["an item that is a number", pack({ containedCatalogItemId: 7 })],
    ["a blank item", pack({ containedCatalogItemId: " " })],
    ["itself", pack({ containedCatalogItemId: box })],
  ] as const)
    await refuse(`a line that is ${name}`, [line]);
  for (const quantity of [0, -1, 1.5, "x", "", {}, [1, 2], false, "1e999"])
    await refuse(`the quantity ${JSON.stringify(quantity)}`, [pack({ quantity })]);
  for (const [name, containedSelectedOptions] of [
    ["none", []],
    ["not all of them", [chosen(size, 11)]],
    ["one that is not allowed", [chosen(size, 11), chosen(condition, 3)]],
    ["one of no such dimension", [...one, chosen(dimension.draft, 1)]],
    ["two of one dimension", [chosen(size, 11), chosen(size, 11)]],
  ] as const) {
    await refuse(`a pack with options: ${name}`, [pack({ containedSelectedOptions })]);
    await refuse(`a box with options: ${name}`, [pack()], { containerSelectedOptions: containedSelectedOptions });
  }
  await put(
    "options where there are none",
    400,
    {
      expectedVersion: ofPlain,
      containerSelectedOptions: [chosen(size, 11)],
      lines: [card()],
    },
    plain,
  );
  await refuse("one line twice", [pack(), pack({ quantity: 1 })]);
  await refuse("the second line's quantity before the first one's item", [
    pack({ containedCatalogItemId: missing }),
    pack({ quantity: 0 }),
  ]);
  await refuse("a container's options before its lines", [card({ contentTypeId: "pct_x" })], {
    containerSelectedOptions: [],
  });
  await put(
    "what it is in",
    400,
    {
      expectedVersion: ofPlain,
      lines: [pack({ containedCatalogItemId: held })],
    },
    plain,
  );
  await put("a container that is not there", 400, { expectedVersion: 0, lines: [card()] }, missing);
  await put("a container of another kind", 400, { expectedVersion: 0, lines: [card()] }, blueprint.active);

  for (const expectedVersion of [undefined, null, String(ofBox), true, [ofBox], -1, ofBox + 0.5, 2 ** 53, {}]) {
    const name = `the version ${JSON.stringify(expectedVersion)}`;
    await put(name, 400, { expectedVersion, lines: [pack()] });
    await change(`${name}, to remove`, 400, ["DELETE", `${containers}/${box}`], { expectedVersion });
  }
  for (const expectedVersion of [0, ofBox - 1, ofBox + 1]) {
    const name = `the version ${expectedVersion} of ${ofBox}`;
    await put(name, 409, { expectedVersion, lines: [pack()] });
    await change(`${name}, to remove`, 409, ["DELETE", `${containers}/${box}`], { expectedVersion });
  }
  await put("a stale version before an unknown type", 409, { expectedVersion: 0, lines: [{ contentTypeId: "pct_x" }] });
  await put("a stale version before a container that is not there", 409, { expectedVersion: 1, lines: [] }, missing);
  await put("one dimension twice before a stale version", 400, {
    expectedVersion: 0,
    containerSelectedOptions: [chosen(size, 11), chosen(size, 12)],
  });
  await put("an item of another kind before no version", 400, { lines: [pack({ containedCatalogItemId: 7 })] });

  for (const body of ["{", "", "[]", "7", '"a"', "null"]) await put(`the body ${JSON.stringify(body)}`, 400, body);
  for (const body of ["{", "", "[]", "7", '"a"'])
    await change(`the body ${JSON.stringify(body)}, to remove`, 400, ["DELETE", `${containers}/${archived}`], body);
}

/** Two callers say at once what a container holds. */
export async function atOnce(bench: Bench) {
  const { box } = item;
  const body = { expectedVersion: await versionOf(bench, box), lines: [pack({ quantity: 71 })] };
  const ask = bench.at(`${containers}/${box}`, "platform admin", { method: "PUT", body });
  await bothAtOnce(bench, `catalog.product-contents-${box}`, ask, hashOf);
}

/** A command that is slow to write its rows leaves those of what was said since. */
export async function late(bench: Bench) {
  const { compare, at, databases } = bench;
  const { box } = item;
  const stream = `catalog.product-contents-${box}`;
  const version = await versionOf(bench, box);
  const body = { expectedVersion: version, lines: [pack({ quantity: 72 })] };
  const ask = at(`${containers}/${box}`, "platform admin", { method: "PUT", body });
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const pool = databases.on(side, "catalog");
      const [answer] = await whileHeld(
        bench,
        side,
        ["SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", `catalog.product-contents:${box}`],
        [() => compare.alone("late", side, ask, "front", 200)],
        async () => {
          // The one before says again what it said, now after the slow one.
          const said = await pool.query<{ payload: JsonObject }>(
            `SELECT payload FROM event_store_events
              WHERE stream_id = $1 AND stream_version = $2 AND event_type = 'catalog.product-contents.resolved'`,
            [stream, version],
          );
          await createPostgresEventStore({ pool }).appendToStream({
            streamId: stream,
            expectedVersion: version + 2,
            context: {
              tenantId: "tnt_identity",
              audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
            } as unknown as EventStoreContext,
            events: [{ eventType: "catalog.product-contents.resolved", payload: said.rows[0]!.payload }],
          });
        },
      );
      return answer!;
    }),
  );
  const hashes = [hashOf(typescript!), hashOf(native!)] as const;
  if (hashes[0] && hashes[1]) compare.twins.pair(hashes[0], hashes[1]);
  compare.note("late", compare.twins.difference(readable(typescript!.text), readable(native!.text)));
  const holds = await compare.same("what it holds", 200, at(`${containers}/${box}`, "platform admin"));
  for (const side of sides) {
    const quantities = holds[side].json<{ items: readonly { quantity: number }[] }>().items.map((one) => one.quantity);
    compare.note("what it holds", quantities.join() === "71" ? null : `${side} says ${quantities.join()}, not 71`);
  }
}

/** What a container was said to hold can be cleared when its options are none of its Blueprint any more. */
export async function outlived(bench: Bench) {
  const { databases } = bench;
  const change = changing(bench);
  const { box } = item;
  const step = async (name: string, status: number, method: "PUT" | "DELETE", lines?: readonly unknown[]) => {
    const body = { expectedVersion: await versionOf(bench, box), containerSelectedOptions: one, lines };
    await change(name, status, [method, `${containers}/${box}`], body, { hashOf });
  };
  /** A Blueprint in use keeps its Dimensions, so its row is changed as one from before that rule. */
  const rules = (dimensionRules: string, order: string) =>
    Promise.all(
      sides.map((side) =>
        databases
          .on(side, "catalog")
          .query(
            "UPDATE catalog_blueprints SET dimension_rules = $2, canonical_dimension_order = $3 WHERE blueprint_id = $1",
            [blueprint.active, dimensionRules, order],
          ),
      ),
    );
  await step("one product", 200, "PUT", [pack({ quantity: 73 })]);
  const { rows } = await databases.on("typescript", "catalog").query<{ rules: string; dimensions: string }>(
    `SELECT dimension_rules::text AS rules, canonical_dimension_order::text AS dimensions
      FROM catalog_blueprints WHERE blueprint_id = $1`,
    [blueprint.active],
  );
  await rules("[]", "[]");
  await step("other lines after its rules changed", 400, "PUT", [card()]);
  await step("no lines after its rules changed", 200, "DELETE");
  await step("lines again after its rules changed", 400, "PUT", [card()]);
  await rules(rows[0]!.rules, rows[0]!.dimensions);
}
