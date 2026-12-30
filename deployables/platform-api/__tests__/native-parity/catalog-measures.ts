import { everyCaller, type Bench } from "./bench";
import { changing, inTurn } from "./catalog-changes";
import { blueprint, field, words } from "./catalog-fixtures";
import { sides } from "./databases";

const admin = "platform admin";
const all = "/product-measure-profiles";
type Body = Readonly<Record<string, unknown>>;

/** Not a card, and nothing in code knows it. */
const shirt = {
  profileId: "pmp_shirt",
  key: "shirt",
  name: "Shirt",
  matchBlueprintId: "bpr_shirt",
  unitLengthInches: 12,
  unitWidthInches: 10.5,
  unitHeightInches: 1.0,
  unitWeightOunces: 6,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-height",
  confidence: "measured",
  // The one that every product of the fixture has its size from.
  acceptedProfileIds: ["pmp_parity"],
};
const size = (optionId: string, dimensionId = "dim_shirt") => ({ dimensionId, optionId });
const fabric = (value: string, fieldId = "fld_shirt") => ({ fieldId, value });

/** Shirts of two sizes: some of wool, some in a category, one that is still a draft. */
const made = [
  `INSERT INTO catalog_dimensions (dimension_id, key, name, status) VALUES
    ('dim_shirt', 'shirt-size', 'Size', 'active'), ('dim_fit', 'shirt-fit', 'Fit', 'active')`,
  `INSERT INTO catalog_dimension_options (option_id, dimension_id, code, applies_when) VALUES
    ('chc_s', 'dim_shirt', 's', '[]'), ('chc_m', 'dim_shirt', 'm', '[]'), ('chc_slim', 'dim_fit', 'slim', '[]'),
    ('chc_wide', 'dim_fit', 'wide', '[{"dimensionId":"dim_shirt","optionIds":["chc_m"]}]')`,
  `INSERT INTO catalog_categories (category_id, key, name, status) VALUES
    ('ctg_tops', 'tops', 'Tops', 'active'), ('ctg_past', 'past', 'Past', 'archived'),
    ('ctg_none_yet', 'none-yet', 'None yet', 'active')`,
  `INSERT INTO catalog_fields (field_id, key, name, status) VALUES ('fld_shirt', 'fabric', 'Fabric', 'active')`,
  `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order) VALUES
    ('bpr_shirt', 'shirt', 'Shirt', 'active',
      '[{"dimensionId":"dim_shirt","required":true,"allowedOptionIds":["chc_s","chc_m"]},
        {"dimensionId":"dim_fit","required":false,"allowedOptions":[{"optionId":"chc_slim"},{"optionId":"chc_wide"}]}]',
      '["dim_shirt","dim_fit"]'),
    ('bpr_scarf', 'scarf', 'Scarf', 'draft', '[]', '[]')`,
  `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id, category_ids, field_values) VALUES
    ('cat_shirt_1', 'active', 'bpr_shirt', '["ctg_tops","ctg_past"]', '[{"fieldId":"fld_shirt","value":"wool"}]'),
    ('cat_shirt_2', 'active', 'bpr_shirt', '["ctg_tops"]', '[{"fieldId":"fld_shirt","value":"cotton"}]'),
    ('cat_shirt_3', 'active', 'bpr_shirt', '[]', '[{"fieldId":"fld_shirt","value":["wool"]},{"fieldId":"fld_other"}]'),
    ('cat_shirt_4', 'draft', 'bpr_shirt', '[]', '[]'),
    ('cat_scarf_1', 'active', 'bpr_scarf', '["ctg_tops"]', '[{"value":"wool","fieldId":"fld_shirt","more":1}]')`,
];
const gone = [
  "DELETE FROM catalog_items WHERE catalog_item_id LIKE 'cat_shirt_%' OR catalog_item_id = 'cat_scarf_1'",
  "DELETE FROM catalog_blueprints WHERE blueprint_id IN ('bpr_shirt', 'bpr_scarf')",
  "DELETE FROM catalog_fields WHERE field_id = 'fld_shirt'",
  "DELETE FROM catalog_categories WHERE category_id IN ('ctg_tops', 'ctg_past', 'ctg_none_yet')",
  "DELETE FROM catalog_dimension_options WHERE dimension_id IN ('dim_shirt', 'dim_fit')",
  "DELETE FROM catalog_dimensions WHERE dimension_id IN ('dim_shirt', 'dim_fit')",
];

async function everywhere({ databases }: Bench, statements: readonly string[]) {
  for (const side of sides) for (const sql of statements) await databases.on(side, "catalog").query(sql);
}

/** The profiles as both sides list and store them. */
async function kept({ compare, databases, at }: Bench, name: string) {
  await compare.same(`the profiles ${name}`, 200, at(all, admin));
  await compare.rows(
    `profiles ${name}`,
    (side) => databases.on(side, "catalog"),
    "SELECT to_jsonb(row)::text AS row FROM catalog_product_measure_profiles row ORDER BY profile_id",
  );
}

/** What a request cannot say, each told in the words of the schema. */
const wrong: readonly unknown[] = [
  "{",
  "",
  "null",
  "[]",
  "7",
  '"a"',
  {},
  { profileId: "pmp_shirt" },
  { ...shirt, profileId: "bpr_shirt" },
  { ...shirt, profileId: 7 },
  { ...shirt, acceptedProfileIds: "pmp_parity" },
  { ...shirt, acceptedProfileIds: ["pmp_parity", 7, null] },
  { ...shirt, matchBlueprintId: "ctg_1" },
  { ...shirt, matchBlueprintId: 7 },
  { ...shirt, matchCategoryIds: ["ctg_tops", "bpr_shirt"] },
  { ...shirt, matchCategoryIds: {} },
  { ...shirt, matchSelectedOptions: [size("chc_s"), "chc_m", null, [], { dimensionId: "dim_shirt" }] },
  { ...shirt, matchSelectedOptions: [{ ...size("chc_s"), more: 1, "2": 1, "10": 1 }] },
  { ...shirt, matchSelectedOptions: [size("dim_shirt", "chc_s")] },
  {
    ...shirt,
    matchFieldValues: [
      { fieldId: "fld_shirt", value: 7 },
      { value: "wool", more: { a: 1 } },
    ],
  },
  { ...shirt, precedence: 1.5 },
  { ...shirt, precedence: "1" },
  { ...shirt, precedence: 1e16 },
  { ...shirt, precedence: -1e16 },
  { ...shirt, precedence: null },
  { ...shirt, unitLengthInches: "12", unitWidthInches: null, unitHeightInches: true, unitWeightOunces: [] },
  { ...shirt, physicalFlags: ["bendable", "soft", 7] },
  { ...shirt, physicalFlags: "bendable" },
  { ...shirt, stackBehavior: "tall", confidence: "estimated" },
  { ...shirt, stackBehavior: 7, confidence: null },
  { ...shirt, name: 7, key: null, "10": 1, "9": 1, more: 1, action: "create" },
  { ...shirt, 'a "quoted" name': 1 },
];

/** What a profile cannot be. */
const refused: readonly Body[] = [
  { key: "Shirt" },
  { key: "a--b" },
  { key: "-a" },
  { key: "" },
  { key: "a".repeat(81) },
  { name: " \u00a0" },
  { precedence: 1_000_001 },
  { precedence: -1_000_001 },
  { unitLengthInches: 0 },
  { unitWidthInches: -1 },
  { unitHeightInches: -0.0 },
  { unitWeightOunces: 0, unitLengthInches: 0 },
  { physicalFlags: ["metal", "rigid", "metal"] },
  { matchBlueprintId: null },
  { matchBlueprintId: null, matchCategoryIds: [], matchSelectedOptions: [], matchFieldValues: [] },
  { matchFieldValues: [fabric("")] },
  { matchCategoryIds: ["ctg_tops", " ctg_tops"] },
  { matchSelectedOptions: [size("chc_s"), size("chc_m")] },
  { matchFieldValues: [fabric("wool"), fabric("cotton")] },
  { matchBlueprintId: "bpr_none" },
  {
    matchBlueprintId: blueprint.archived,
    matchCategoryIds: ["ctg_tops", "ctg_past", "ctg_none"],
    matchFieldValues: [fabric("wool", field.archived), fabric("wool", "fld_none"), fabric("wool")],
    matchSelectedOptions: [size("chc_none"), size("chc_slim", "dim_fit"), size("chc_s", "dim_none")],
  },
  { key: "parity" },
  { precedence: 50, acceptedProfileIds: undefined },
  { precedence: 50, acceptedProfileIds: ["pmp_shirt"] },
];

/** Sizes that operators give, look at first, correct and take away. */
export async function sizes(bench: Bench) {
  await everywhere(bench, made);
  const change = changing(bench);
  const one = `${all}/pmp_shirt`;
  const create = (name: string, status: number, body: unknown, more = {}) =>
    change(`created: ${name}`, status, ["POST", all], body, more);
  const preview = (name: string, status: number, body: unknown, more = {}) =>
    change(`preview: ${name}`, status, ["POST", `${all}/preview`], body, more);
  const revise = (name: string, status: number, body: unknown, more = {}) =>
    change(`revised: ${name}`, status, ["PUT", one], body, more);
  const archive = (name: string, status: number, body?: unknown, id = "pmp_shirt") =>
    change(`archived: ${name}`, status, ["POST", `${all}/${id}/archive`], body);

  await kept(bench, "at first");
  await everyCaller(bench, "catalog.view", [["GET", all, 200]]);
  await everyCaller(bench, "catalog.manage", [
    ["POST", all, 400],
    ["POST", `${all}/preview`, 400],
    ["PUT", one, 400],
    ["POST", `${one}/archive`, 400],
  ]);
  for (const [n, body] of wrong.entries()) {
    await create(`wrong ${n}`, 400, body);
    const action = typeof body === "object" ? { ...body, action: "create" } : body;
    await preview(`wrong ${n}`, 400, action);
    await revise(`wrong ${n}, before it is there`, 400, body);
    await archive(`wrong ${n}, before it is there`, 400, body);
  }
  for (const action of [undefined, null, 7, "remove", "Create"]) await preview(`${action}`, 400, { ...shirt, action });
  for (const id of ["bpr_shirt", "pmp", "%20pmp_shirt", "a%2Fb"])
    await change(`revised by the id ${id}`, 400, ["PUT", `${all}/${id}`], { name: 7 });
  const unread = { method: "PUT", body: { name: 7 } } as const;
  await bench.compare.same("revised by an id that is no text", 400, bench.at(`${all}/pmp_%E5`, admin, unread), {
    relayed: true,
  });
  for (const [n, own] of refused.entries()) {
    await create(`refused ${n}`, 400, { ...shirt, ...own });
    await preview(`refused ${n}`, own.acceptedProfileIds || "acceptedProfileIds" in own ? 200 : 400, {
      ...shirt,
      ...own,
      action: "create",
    });
  }
  await revise("one that has no history", 400, { name: "Other" });
  await archive("one that nobody made by a command", 400, {}, "pmp_parity");

  // What each way to match would do, of which nothing is stored.
  for (const [name, own] of [
    ["all shirts", {}],
    ["with blanks", { profileId: " pmp_shirt\n", key: " shirt ", name: " Shirt ", matchBlueprintId: " bpr_shirt " }],
    ["one size", { matchSelectedOptions: [size("chc_m")] }],
    ["one fit, which only one size has", { matchSelectedOptions: [size("chc_wide", "dim_fit"), size("chc_m")] }],
    [
      "one fit with a size that does not have it",
      { matchSelectedOptions: [size("chc_wide", "dim_fit"), size("chc_s")] },
    ],
    ["wool", { matchFieldValues: [fabric("wool")] }],
    ["wool of anything", { matchBlueprintId: null, matchFieldValues: [fabric("wool")] }],
    ["a value with a blank", { matchFieldValues: [fabric(" wool")] }],
    ["a category", { matchBlueprintId: null, matchCategoryIds: ["ctg_tops"] }],
    ["a draft", { matchBlueprintId: "bpr_scarf" }],
    ["before every other", { precedence: -1_000_000 }],
    ["after every other", { precedence: 1_000_000 }],
  ] as const satisfies readonly (readonly [string, Body])[])
    await preview(name, 200, { ...shirt, precedence: 50, ...own, action: "create" });
  await preview("of one that is not there", 400, { action: "revise", profileId: "pmp_shirt", name: "Other" });
  await kept(bench, "after looking only");

  await create("a size", 201, { ...shirt, name: ` ${words} `, precedence: 50.0 });
  await create("the same id with other values", 400, { ...shirt, name: "Other" });
  await create("another id with its key", 400, { ...shirt, profileId: "pmp_other", acceptedProfileIds: ["pmp_shirt"] });
  await create("numbers as JavaScript writes them", 201, {
    ...shirt,
    profileId: "pmp_odd",
    key: "odd-1",
    matchBlueprintId: null,
    matchCategoryIds: ["ctg_none_yet"],
    matchFieldValues: [fabric("silk")],
    precedence: -7,
    unitLengthInches: 1e21,
    unitWidthInches: 1e-7,
    unitHeightInches: 0.1,
    unitWeightOunces: 123456789012345680000,
    physicalFlags: [],
    stackBehavior: "non-stackable",
    confidence: "provider",
  });
  await kept(bench, "once there are some");
  await revise("a name", 200, { name: "T-shirt" });
  await revise("a size without how it is known", 400, { unitWeightOunces: 7 });
  await revise("flags without how they are known", 400, { physicalFlags: [] });
  await revise("a size", 200, { unitWeightOunces: 7, confidence: "measured" }, { door: "back" });
  await revise("how it is known", 200, { confidence: "provider" });
  await revise("its key", 400, { key: "other" });
  await revise("an id of its own", 200, { profileId: "bpr_other", name: "Shirt", acceptedProfileIds: [] });
  await revise("nothing it can match", 400, { matchBlueprintId: null });
  await preview("of a size", 200, {
    action: "revise",
    profileId: "pmp_shirt",
    unitWidthInches: 9,
    confidence: "measured",
  });
  await preview("of an end", 200, { action: "archive", profileId: "pmp_shirt" });
  await preview("of an end with more", 400, { action: "archive", profileId: "pmp_shirt", name: "Shirt" });

  // Another one takes some of its products, if whoever asks says so.
  const medium = {
    ...shirt,
    profileId: "pmp_medium",
    key: "shirt-medium",
    name: "Medium shirt",
    precedence: 10,
    matchSelectedOptions: [size("chc_m")],
    unitWeightOunces: 8,
  };
  await create("products of another without its name", 400, medium);
  await preview("products of another", 200, { ...medium, action: "create" });
  await create("products of another", 201, { ...medium, acceptedProfileIds: ["pmp_other", "pmp_shirt"] });
  await revise("in front of the other", 400, { precedence: 5 });
  await revise("in front of the other, which is named", 200, { precedence: 5, acceptedProfileIds: ["pmp_medium"] });
  await revise("fewer products", 400, { matchCategoryIds: ["ctg_tops"] });
  await revise("fewer products, for those that get them", 200, {
    matchCategoryIds: ["ctg_tops"],
    matchFieldValues: [fabric("wool")],
    acceptedProfileIds: ["pmp_medium", "pmp_parity"],
  });
  await kept(bench, "once they share products");
  await everywhere(bench, ["UPDATE catalog_categories SET status = 'archived' WHERE category_id = 'ctg_tops'"]);
  await revise("while its category is archived", 200, { name: "Shirt of wool" });
  await revise("another category that is archived", 400, { matchCategoryIds: ["ctg_tops", "ctg_past"] });

  // One at a time, whichever host is asked.
  const lock = ["SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", "catalog.product-measure-profiles"] as const;
  const racing = (profileId: string) => ({ ...shirt, profileId, key: "raced", precedence: 1000 });
  await inTurn(bench, "one key for two at once", lock, [
    ["back", 201, bench.at(all, admin, { method: "POST", body: racing("pmp_race_1") })],
    ["front", 400, bench.at(all, admin, { method: "POST", body: racing("pmp_race_2") })],
  ]);
  await inTurn(bench, "two revisions at once", lock, [
    ["front", 200, bench.at(one, admin, { method: "PUT", body: { name: "First" } })],
    ["back", 200, bench.at(one, admin, { method: "PUT", body: { precedence: 6, acceptedProfileIds: ["pmp_medium"] } })],
  ]);

  await archive("products that another gets", 400, {});
  await archive("with more", 400, { acceptedProfileIds: ["pmp_medium"], name: "Shirt" });
  await archive("a size", 200, { acceptedProfileIds: ["pmp_medium", "pmp_parity"] });
  await archive("again", 200, "{");
  await revise("when all is over", 400, { name: "Shirt" });
  await create("when all is over", 400, shirt);
  await create("its key, which it keeps", 400, { ...shirt, profileId: "pmp_other" });
  await kept(bench, "at last");
  await everywhere(bench, gone);
}

/** A profile is compared by its values: what is given again stores nothing. Only the native host is asked. */
export async function again(bench: Bench) {
  await everywhere(bench, made);
  const { compare, at, databases } = bench;
  const plain = {
    ...shirt,
    profileId: "pmp_again",
    key: "again",
    precedence: 2000,
    matchSelectedOptions: [size("chc_m")],
  };
  const ask = async (name: string, version: number, method: "POST" | "PUT", path: string, body: Body) => {
    const { text } = await compare.alone(
      name,
      "native",
      at(path, admin, { method, body }),
      "front",
      method === "POST" ? 201 : 200,
    );
    const found = (JSON.parse(text) as Readonly<{ version?: number }>).version;
    compare.note(name, found === version ? null : `version ${found}, not ${version}`);
  };
  await ask("a size", 1, "POST", all, plain);
  await ask("the same size again", 1, "POST", all, plain);
  await ask("nothing new", 1, "PUT", `${all}/pmp_again`, { name: "Shirt" });
  await everywhere(bench, ["UPDATE catalog_dimensions SET status = 'archived' WHERE dimension_id = 'dim_shirt'"]);
  await ask("a name, once what it matches is archived", 2, "PUT", `${all}/pmp_again`, { name: "Later" });
  const { rows } = await databases.on("native", "catalog").query<{ kinds: string }>(
    `SELECT string_agg(event_type, ' ' ORDER BY stream_version) AS kinds FROM event_store_events
      WHERE stream_id = 'catalog.product-measure-profile-pmp_again'`,
  );
  const kinds = "catalog.product-measure-profile.created catalog.product-measure-profile.revised";
  compare.note("what is stored", rows[0]!.kinds === kinds ? null : rows[0]!.kinds);
  await everywhere(bench, gone);
}
