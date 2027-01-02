import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { id, insert } from "./callers";
import { sides } from "./databases";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { words, type Row } from "./marketplace-words";
import { expected, unread } from "./payments-reads";
import { ago, day, hour } from "./times";

export const gate = "/listing-gate-policy";
export const gateOne = (n: number) => `${gate}/${id("pol", n)}`;
export const gateKey = "marketplace.listing-gate";

/** What a policy says, each number as text, as a number and as true, which the runtime takes alike. */
const limits = (change: Row = {}): Row => ({
  maxActiveAnonymousListingDrafts: "0x10",
  anonymousListingDraftTtlDays: 365,
  maxListingEvidenceUploadBytes: true,
  maxListingEvidenceCount: null,
  note: "is left out",
  ...change,
});

/** The document `inForce` stores. */
const inForceNow = 7;

/** As many changes of one time as make the order of their numbers another than that of their texts. */
async function changed(bench: Bench) {
  for (const side of sides)
    for (const n of Array.from({ length: 10 }, (_, index) => index))
      await insert(bench.databases.on(side, "marketplace"), "platform_policy_document_history", {
        event_id: id("evt", 920 + n),
        document_id: id("pol", inForceNow),
        policy_key: gateKey,
        event_type: n === 0 ? "platform.policy-document.created" : "platform.policy-document.revised",
        actor_user_id: id("usr", 9),
        status: "active",
        value: limits({ note: n }),
        effective_from: ago(day),
        effective_until: n % 2 ? ago(-day) : null,
        recorded_at: n === 3 ? ago(hour) : ago(2 * hour),
      });
}

type InForce = Readonly<{
  source: string;
  document_id: string | null;
  effective_until: string | null;
  value: Readonly<Record<string, number>>;
  history: readonly Readonly<{ event_id: string }>[];
}>;

/** How many drafts and photos a listing may have, and every document that said so. */
export async function gatePolicy(bench: Bench) {
  const { compare, at } = bench;
  const now = async (when: string, right: readonly unknown[]) => {
    const { native } = await compare.same(`the limits ${when}`, 200, at(gate, "platform admin"));
    const told = () => {
      const { source, document_id, value, history } = native.json<InForce>();
      return [source, document_id, Object.values(value), history.length];
    };
    expected(bench, `the limits ${when}`, native, told, right);
  };
  const usual = [20, 30, 10_485_760, 24, 62_914_560, 168];
  await now("compiled in", ["fallback", null, usual, 0]);
  for (const n of [1, inForceNow])
    await compare.same(`document ${n} of another policy`, 404, at(gateOne(n), "platform admin"));

  await inForce(bench, gateKey, limits());
  await now("in force", ["policy", id("pol", inForceNow), [16, 365, 1, 24, 62_914_560, 168], 0]);
  await changed(bench);
  await now("with what became of them", ["policy", id("pol", inForceNow), [16, 365, 1, 24, 62_914_560, 168], 10]);
  for (const [change, status] of [
    [`effective_until = '${ago(-day)}'`, "policy"],
    ["status = 'inactive'", "fallback"],
  ] as const) {
    await everywhere(bench, `UPDATE platform_policy_documents SET ${change} WHERE document_id = $1`, [
      id("pol", inForceNow),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const { native } = await compare.same(`the limits where ${change}`, 200, at(gate, "platform admin"));
    expected(bench, `the limits where ${change}`, native, () => native.json<InForce>().source, status);
    const one = await compare.same(`the document where ${change}`, 200, at(gateOne(inForceNow), "platform admin"));
    const order = () => one.native.json<InForce>().history.map(({ event_id }) => event_id);
    // The latest first, and then by a number that has one digit or two.
    const right = [3, 9, 8, 7, 6, 5, 4, 2, 1, 0].map((n) => id("evt", 920 + n));
    expected(bench, `the document where ${change}`, one.native, order, right);
  }

  for (const [name, value] of [
    ["that is empty", {}],
    ["that is no object", []],
    ["with none", limits({ maxActiveAnonymousListingDrafts: 0 })],
    ["with too many", limits({ anonymousListingDraftTtlDays: 366 })],
    ["with a part of one", limits({ maxListingEvidenceCount: 1.5 })],
    ["with a word", limits({ evidenceGarbageCollectionSafeDelayHours: "ten" })],
  ] as const) {
    await inForce(bench, gateKey, value);
    await unread(bench, `the limits of a policy ${name}`, at(gate, "platform admin"), 500);
    await compare.same(`a policy ${name}`, 200, at(gateOne(inForceNow), "platform admin"));
  }
  await inForce(bench, gateKey, null);
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE document_id = $1", [
    id("pol", inForceNow),
  ]);
  await everyCaller(bench, "platform-policy.view", [
    ["GET", gate, 200],
    ["GET", gateOne(inForceNow), 404],
  ]);
}

/** What a rule can name, besides the cards and products there are. */
export async function seedSelectors(db: PgTransactionalPool) {
  for (const [table, row] of [
    ["marketplace_catalog_blueprints", { blueprint_id: id("bpr", 1), name: "Card" }],
    ["marketplace_catalog_blueprints", { blueprint_id: id("bpr", 3), name: "" }],
    ["marketplace_catalog_blueprints", { blueprint_id: id("bpr", 2), name: "Card" }],
    ["marketplace_catalog_categories", { category_id: id("ctg", 2), name: words }],
    ["marketplace_catalog_categories", { category_id: id("ctg", 1), name: "Singles" }],
    ["marketplace_catalog_dimensions", { dimension_id: "dim_2", name: "Condition" }],
    ["marketplace_catalog_dimensions", { dimension_id: "dim_1", name: "Finish" }],
    // One is told by its code where it has no label, and every one after those of the dimension before it.
    [
      "marketplace_catalog_dimension_options",
      { option_id: "opt_1", dimension_id: "dim_2", code: "mint", label: "Mint" },
    ],
    ["marketplace_catalog_dimension_options", { option_id: "opt_2", dimension_id: "dim_2", code: "good" }],
    ["marketplace_catalog_dimension_options", { option_id: "opt_3", dimension_id: "dim_1", code: "", label: "" }],
  ] as const)
    await insert(db, table, row);
}

export const evidencePolicy = "/listing-evidence-policy";
export const selectors = `${evidencePolicy}/selectors`;
const operator = "platform admin";

type Overview = Readonly<{
  current: Readonly<{ policyId: string | null; version: number | null; lifecycle: string }>;
  documents: readonly Readonly<{ policyId: string; version: number; status: string; lifecycle: string }>[];
}>;
type Selectors = Readonly<Record<string, readonly Readonly<{ id: string; label: string }>[]>>;
type Choices = Pick<Selectors, "catalogItems" | "products"> &
  Readonly<{ hasMoreCatalogItems: boolean; hasMoreProducts: boolean }>;

/** The cards and products a rule can name: the first of those a search finds, and those named by their ids. */
async function choices(bench: Bench) {
  const quarry = (n: number) => id("cat", 7_000 + n);
  const ids = Array.from({ length: 60 }, (_, index) => quarry(index + 1));
  const odd = quarry(61);
  await everywhere(
    bench,
    `INSERT INTO marketplace_catalog_items (catalog_item_id, title, subtitle, status)
     SELECT card, 'Quarry ' || lpad(n::text, 2, '0'),
       CASE WHEN n <= 50 THEN 'Seam #' WHEN n < 60 THEN 'Pit #' ELSE '' END || CASE WHEN n < 60 THEN n::text ELSE '' END,
       'active'
     FROM unnest($1::text[]) WITH ORDINALITY AS cards(card, n)
     UNION ALL SELECT $2, 'Quarry 5% of_a\\b', NULL, 'draft'`,
    [ids, odd],
  );
  // Each is in two accounts' stock, the first with options and one of a card nobody knows.
  await everywhere(
    bench,
    `INSERT INTO marketplace_supply_items
       (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id, total_quantity)
     SELECT 'quarry_' || n || '_' || place, 'acc_' || place, card, card || '::',
       CASE WHEN n = 1 THEN '[{"optionId":"opt_1"},{"optionId":"opt_2"},{"optionId":"opt_gone"}]'::jsonb ELSE '[]' END,
       'loc_' || place, 0
     FROM unnest($1::text[]) WITH ORDINALITY AS cards(card, n), generate_series(1, 2) AS place
     WHERE n <= 55 OR n = 60`,
    [[...ids.slice(0, 59), "cat_gone"]],
  );
  const found = async (
    query: string,
    right: readonly [readonly string[] | number, boolean, readonly string[] | number, boolean],
  ) => {
    const what = `what a rule can name by ${query}`;
    const { native } = await bench.compare.same(what, 200, bench.at(`${selectors}?${query}`, operator));
    const told = () => {
      const { catalogItems, hasMoreCatalogItems, products, hasMoreProducts } = native.json<Choices>();
      const as = (list: Choices["products"], wanted: readonly string[] | number) =>
        typeof wanted === "number" ? list!.length : list!.map(({ label }) => label);
      return [as(catalogItems, right[0]), hasMoreCatalogItems, as(products, right[2]), hasMoreProducts];
    };
    expected(bench, what, native, told, right);
  };
  const first = "Quarry 01, Seam #1";
  const firstProduct = `${first}, Mint, good, opt_gone`;
  await found("search=quarry", [50, true, 50, true]);
  await found("search=", [50, true, 50, true]);
  await found("search=%20%09", [50, true, 50, true]);
  await found("search=seam%20QUARRY", [50, false, 50, false]);
  await found("search=%2353&search=seam", [["Quarry 53, Pit #53"], false, ["Quarry 53, Pit #53"], false]);
  await found("search=%2357+pit", [["Quarry 57, Pit #57"], false, [], false]);
  await found("search=quarry+01", [[first], false, [firstProduct], false]);
  for (const sign of ["5%25", "f_a", "a%5Cb"])
    await found(`search=quarry+${sign}`, [["Quarry 5% of_a\\b"], false, [], false]);
  await found("search=nobody%27s", [[], false, [], false]);
  const named = [odd, quarry(1), quarry(60), "nobody", ""].map((card) => `&catalogItemId=${card}`).join("");
  const products = ["cat_gone::", `${quarry(55)}::`, `${quarry(1)}::`].map(
    (one) => `&productId=${encodeURIComponent(one)}`,
  );
  await found(`search=quarry+01${named}${products.join("")}`, [
    [first, "Quarry 5% of_a\\b", "Quarry 60"],
    false,
    [firstProduct, "Quarry 55, Pit #55", "cat_gone::"],
    false,
  ]);
  await everywhere(bench, "DELETE FROM marketplace_supply_items WHERE item_id LIKE 'quarry%'", []);
  await everywhere(bench, "DELETE FROM marketplace_catalog_items WHERE catalog_item_id = ANY($1)", [[...ids, odd]]);
}

/** What a listing must show before it is published, as an operator sees it. */
export async function evidencePolicies(bench: Bench) {
  const { compare, at } = bench;
  const seen = async (when: string, right: readonly unknown[]) => {
    const { native } = await compare.same(`the policy of evidence ${when}`, 200, at(evidencePolicy, operator));
    const told = () => {
      const { current, documents } = native.json<Overview>();
      const each = documents.map(({ policyId, version, status, lifecycle }) => [policyId, version, status, lifecycle]);
      return [current.policyId, current.version, current.lifecycle, each];
    };
    expected(bench, `the policy of evidence ${when}`, native, told, right);
  };
  const document = (n: number, version: number, status: string, lifecycle: string) => [
    id("pol", n),
    version,
    status,
    lifecycle,
  ];
  await seen("with a document of each kind", [
    id("pol", 1),
    3,
    "active",
    [
      document(5, 0, "active", "scheduled"),
      document(4, 0, "draft", "active"),
      document(3, 0, "active", "superseded"),
      document(1, 3, "active", "active"),
      document(2, 1, "active", "active"),
    ],
  ]);

  const checked = {
    ...policy(rules),
    lifecycle: "validated",
    sourcePolicyDocumentId: id("pol", 1),
    validation: { validatedAt: ago(day), policyHash: "sha256:1", impactPreviewHash: "sha256:2" },
  };
  await inForce(bench, policyKey, checked);
  await seen("that was checked", [id("pol", inForceNow), 0, "validated", [document(7, 0, "active", "validated")]]);

  for (const [name, change, typescript] of [
    ["in no state", { lifecycle: "scheduled" }, 500],
    ["without a name", { policyName: " " }, 500],
    ["checked by halves", { validation: { validatedAt: ago(day) } }, 500],
    ["with a rule that is none", { rules: [{ ruleId: "alone" }] }, 500],
    // Every command stores one in one form, and the native host reads no other.
    ["with its rules out of order", { rules: [...rules].reverse() }, 200],
    ["with a space before its name", { policyName: " Evidence" }, 200],
    ["with an empty source", { sourcePolicyDocumentId: "" }, 200],
  ] as const) {
    await inForce(bench, policyKey, { ...checked, ...change });
    await unread(bench, `the policy of evidence ${name}`, at(evidencePolicy, operator), typescript);
    // The list of documents is refused with one that is not in force too.
    await everywhere(bench, "UPDATE platform_policy_documents SET status = 'draft' WHERE document_id = $1", [
      id("pol", inForceNow),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await unread(bench, `a draft of a policy ${name}`, at(evidencePolicy, operator), typescript);
  }
  await inForce(bench, policyKey, null);
  await seen("compiled in", [null, null, "active", []]);

  const { native } = await compare.same("what a rule can name", 200, at(selectors, operator));
  const named = () => {
    const { blueprints, categories, dimensions, options } = native.json<Selectors>();
    return [blueprints, categories, dimensions, options].map((list) => list!.map(({ id, label }) => [id, label]));
  };
  expected(bench, "what a rule can name", native, named, [
    [
      [id("bpr", 3), ""],
      [id("bpr", 1), "Card"],
      [id("bpr", 2), "Card"],
    ],
    [
      [id("ctg", 2), words],
      [id("ctg", 1), "Singles"],
    ],
    [
      ["dim_2", "Condition"],
      ["dim_1", "Finish"],
    ],
    [
      ["opt_3", ""],
      ["opt_2", "good"],
      ["opt_1", "Mint"],
    ],
  ]);
  await choices(bench);
  await everyCaller(bench, "listing-evidence-policy.view", [
    ["GET", evidencePolicy, 200],
    ["GET", selectors, 200],
  ]);
}
