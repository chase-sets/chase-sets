import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { id, insert } from "./callers";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { words, type Row } from "./marketplace-words";
import { expected, unread } from "./payments-reads";
import { ago, day } from "./times";

/** The document `inForce` stores. */
const inForceNow = 7;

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
  await everyCaller(bench, "listing-evidence-policy.view", [
    ["GET", evidencePolicy, 200],
    ["GET", selectors, 200],
  ]);
}
