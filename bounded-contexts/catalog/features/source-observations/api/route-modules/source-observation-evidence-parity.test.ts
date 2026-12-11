import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it, vi } from "vitest";
import {
  listProductContentInclusionPolicies,
  listProductContentTypes,
} from "../../../product-contents/read-model/queries";
import type { SourceObservationProductContentsPromotionLine } from "../../domain/domain";
import { getSourceObservationDetail, type SourceObservationDetailRow } from "../../read-model/queries";
import type { SourceObservationListItem } from "../../ui/contracts";
import { sourceObservationListItem } from "../../ui/primary-workbench-test-fixtures";
import type { ProductContentsEvidenceLabelRows } from "../admin/source-observation-evidence-read";
import type { CatalogPrimaryWorkbenchSourceObservationEvidenceDetail } from "../admin/primary-workbench-promotion-review-contracts";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, manageActor, viewOnlyActor } from "./route-test-harness";
import { observeEvidenceProbe } from "./source-observation-evidence-parity.test-support";
import { listParityBinary } from "./source-observation-list-parity.test-support";

const binary = listParityBinary(process.env.CATALOG_SOURCE_OBSERVATION_EVIDENCE_PARITY_BINARY);
const id = "obs'/synthetic";
const path = `/source-observations/${encodeURIComponent(id)}/evidence`;
const labels = {
  contentTypes: [
    { content_type_id: "pct_pack", key: "pack", display_name: localizedTextMapFromEnglish("Booster pack") },
  ],
  inclusionPolicies: [
    { inclusion_policy_id: "pip_known", key: "guaranteed", display_name: localizedTextMapFromEnglish("") },
  ],
} satisfies ProductContentsEvidenceLabelRows;
const resolved = {
  contentTypeId: " pct_pack ",
  candidateContentTypeIds: ["ignored-a", "ignored-b"],
  inclusionPolicyId: "pip_known",
  quantity: 2,
  containedCatalogItemId: " cat_pinned ",
  candidateCatalogItemIds: ["ignored-a", "ignored-b"],
  containedSelectedOptions: [
    { dimensionId: "dim_language", optionId: "opt_en" },
    { dimensionId: "dim_finish", optionId: "opt_foil" },
  ],
  provenance: {
    " ": "synthetic-hidden-value",
    ProviderRAWKey: "synthetic-hidden-value",
    privateUrl: "synthetic-hidden-value",
    "z-source": "synthetic-hidden-value",
    "\uE000": "synthetic-hidden-value",
    "\u{10000}": "synthetic-hidden-value",
  },
} satisfies SourceObservationProductContentsPromotionLine;
const ambiguous = {
  contentTypeId: null,
  candidateContentTypeIds: ["\uFEFFpct_unlabelled", " pct_unlabelled ", ""],
  inclusionPolicyId: "",
  containedCatalogItemId: null,
  candidateCatalogItemIds: ["cat_one", " cat_one ", "cat_two"],
} satisfies SourceObservationProductContentsPromotionLine;
const missing = { contentTypeId: null } satisfies SourceObservationProductContentsPromotionLine;

function observation(
  status: SourceObservationListItem["status"],
  lines: readonly SourceObservationProductContentsPromotionLine[],
  retained = false,
): SourceObservationDetailRow {
  return {
    ...sourceObservationListItem({
      observation_id: id,
      status,
      normalized: {
        ...sourceObservationListItem().normalized,
        productContentsPromotion: { lines },
        ...(retained ? { productContentsEvidence: {} } : {}),
      },
    }),
    sync_run_id: null,
    source_payload: { accessToken: "synthetic-provider-raw-content" },
  };
}

const linked = {
  ...observation("changed", [resolved, ambiguous, missing]),
  status_reason: "Synthetic changed source",
  promoted_catalog_item_id: "cat_previous",
  promotion_plan_fingerprint: "sha256:retained-plan",
  promotion_profile_version: "v7",
};
const promoted = {
  ...observation("promoted", [ambiguous]),
  promoted_catalog_item_id: "cat_promoted",
  promoted_at: "2026-06-09T02:01:00.000007Z",
  promotion_profile_key: "",
  promotion_profile_version: "v8",
};
const providerProduct: SourceObservationDetailRow = {
  ...observation("observed", []),
  source_updated_at: null,
  normalized: {
    kind: "provider-product",
    languageCode: "en",
    name: "Fixture",
    setName: " Base Set ",
    expansionName: null,
    cardNumber: "Base Set",
    imageUrls: ["https://fixture.example/synthetic.png"],
    providerProductId: "Base Set",
    providerProductName: "Fixture",
    productLineName: "Line",
    productCategoryName: "Group",
    mergeIdentity: {
      tcg: "test",
      productLineName: null,
      setName: "Set",
      printedProductName: "Fixture",
      collectorNumber: null,
      languageCode: "en",
      productForm: "box",
      barcode: "090",
    },
    externalCatalogItemReferences: [
      { providerKey: "a:b", externalKey: "c" },
      { providerKey: "a", externalKey: "b:c" },
    ],
    externalProductReferences: [
      { providerKey: "a", externalKey: "d" },
      { providerKey: "a", externalKey: "e" },
      { providerKey: "a", externalKey: "f" },
    ],
    skuReferences: [{ providerKey: "a", externalKey: "sku" }],
  },
};

function mounted(
  rows: readonly SourceObservationDetailRow[],
  labelRows: ProductContentsEvidenceLabelRows | null,
  actor = viewOnlyActor,
) {
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      const selected = sql.includes("FROM catalog_source_observations")
        ? rows
        : sql.includes("FROM catalog_product_content_types")
          ? labelRows?.contentTypes
          : sql.includes("FROM catalog_product_content_inclusion_policies")
            ? labelRows?.inclusionPolicies
            : undefined;
      if (!selected) throw new Error("Expected a synthetic row set for the mounted Catalog read.");
      return { rows: [...selected], rowCount: selected.length };
    }),
  };
  const listProductContentsEvidenceLabels = vi.fn(async () => {
    if (!labelRows) throw new Error("Synthetic label read failure");
    const [contentTypes, inclusionPolicies] = await Promise.all([
      listProductContentTypes(db),
      listProductContentInclusionPolicies(db),
    ]);
    return { contentTypes, inclusionPolicies };
  });
  const services = {
    getSourceObservationDetail: (observationId) => getSourceObservationDetail(db, observationId),
    listProductContentsEvidenceLabels,
  } satisfies Pick<SourceObservationRouteServices, "getSourceObservationDetail" | "listProductContentsEvidenceLabels">;
  return {
    request: () => buildApp(services as unknown as SourceObservationRouteServices, undefined, actor).request(path),
    statements,
    listProductContentsEvidenceLabels,
  };
}

async function readEvidence(app: ReturnType<typeof mounted>) {
  const response = await app.request();
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    observationId: string;
    detail: CatalogPrimaryWorkbenchSourceObservationEvidenceDetail;
  };
  expect(body.observationId).toBe(id);
  expect(JSON.stringify(body)).not.toContain("synthetic-provider-raw-content");
  return body;
}

it("shows Catalog labels and safe provenance keys, not provenance values, on the mounted evidence route", async () => {
  const { detail } = await readEvidence(mounted([linked], labels));
  const block = detail.productContentsEvidence;
  expect(block).toMatchObject({
    state: "unresolved",
    lineCount: 3,
    rows: [
      {
        lineNumber: 1,
        state: "reviewable",
        contentTypeLabel: "Booster pack",
        inclusionPolicyLabel: "guaranteed",
        quantity: 2,
        containedCatalogItemId: "cat_pinned",
        containedSelectedOptionLabels: ["dim_language:opt_en", "dim_finish:opt_foil"],
        provenanceSummary: ["Provenance key: z-source", "Provenance key: \u{10000}", "Provenance key: \uE000"],
      },
      {
        lineNumber: 2,
        state: "unresolved",
        contentTypeId: "pct_unlabelled",
        contentTypeLabel: "pct_unlabelled",
        inclusionPolicyId: "",
        inclusionPolicyLabel: null,
        containedCatalogItemId: null,
        quantity: null,
      },
      { lineNumber: 3, state: "unresolved", contentTypeId: null, containedCatalogItemId: null },
    ],
  });
  expect(JSON.stringify(block)).not.toMatch(/synthetic-hidden-value|ProviderRAWKey|privateUrl/u);
  expect(detail.promotionReadiness).toEqual({ state: "blocked", blockers: ["promotion-conflict"] });
  expect(detail.commandPreview).toEqual({
    promotionPlanHash: "sha256:retained-plan",
    disposition: "blocked",
    confirmationRequired: false,
  });
});

it("deduplicates rendered references before the four-entry cap and counts SKU references", async () => {
  const { detail } = await readEvidence(mounted([providerProduct], labels, manageActor));
  expect(detail.normalizedFactSummaries).toEqual(["provider-product", "Fixture", " Base Set ", "Base Set", "Line"]);
  expect(detail.duplicateEvidence).toEqual([
    "test / Set / Fixture / en / box / 090",
    "Catalog reference a:b:c",
    "Product reference a:d",
    "Product reference a:e",
  ]);
  expect(detail.payloadSummary).toBe("provider-product; 1 image URL(s); 6 external reference(s) summarized.");
  expect(detail.commandPreview).toMatchObject({ disposition: "eligible", confirmationRequired: true });
});

it("refuses an unauthorized read and does not look up labels for a missing row", async () => {
  const denied = mounted([linked], labels, { permissions: [] });
  expect((await denied.request()).status).toBe(403);
  expect(denied.statements).toHaveLength(0);
  expect(denied.listProductContentsEvidenceLabels).not.toHaveBeenCalled();

  const absent = mounted([], labels);
  expect((await absent.request()).status).toBe(404);
  expect(absent.statements).toHaveLength(1);
  expect(absent.listProductContentsEvidenceLabels).not.toHaveBeenCalled();
});

it.skipIf(!binary).each([
  ["none, viewer", observation("observed", []), labels, false],
  ["retained without lines", observation("changed", [], true), labels, false],
  ["reviewable, manager", observation("changed", [resolved]), labels, true],
  ["mixed, linked and manager blocked", linked, labels, true],
  ["promoted, viewer", promoted, labels, false],
  ["rejected, manager", observation("rejected", [ambiguous]), labels, true],
  ["label read failed", observation("changed", [resolved]), null, false],
  ["provider product with duplicate clues", providerProduct, labels, true],
] as const)(
  "matches the native query and complete mounted evidence body with %s",
  async (_name, row, labelRows, canManage) => {
    if (!binary) throw new Error("Expected the scoped Catalog evidence probe.");
    const app = mounted([row], labelRows, canManage ? manageActor : viewOnlyActor);
    const body = await readEvidence(app);
    expect(app.statements).toHaveLength(labelRows ? 3 : 1);
    const native = observeEvidenceProbe(binary, id, [row], canManage, labelRows);
    expect(native).toStrictEqual({
      statement: app.statements[0],
      labelStatements: labelRows ? app.statements.slice(1) : [expect.anything(), expect.anything()],
      body,
    });
  },
);
