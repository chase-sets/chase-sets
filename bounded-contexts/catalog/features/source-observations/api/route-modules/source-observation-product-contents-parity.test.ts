import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import { expect, it } from "vitest";
import type { SourceObservationProductContentsPromotionLine } from "../../domain/domain";
import type { SourceObservationListItem } from "../../ui/contracts";
import { t } from "../../ui/localization/translator";
import { sourceObservationListItem } from "../../ui/primary-workbench-test-fixtures";
import {
  productContentsEvidenceConfigFor,
  type ProductContentsEvidenceLabelRows,
} from "../admin/source-observation-evidence-read";
import type { CatalogPrimaryWorkbenchProductContentsEvidenceReview } from "../admin/primary-workbench-promotion-review-contracts";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, viewOnlyActor } from "./route-test-harness";
import { listParityBinary, observeListProbe } from "./source-observation-list-parity.test-support";

const binary = listParityBinary(process.env.CATALOG_SOURCE_OBSERVATION_PRODUCT_CONTENTS_PARITY_BINARY);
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
) {
  return sourceObservationListItem({
    status,
    normalized: {
      ...sourceObservationListItem().normalized,
      productContentsPromotion: { lines },
      ...(retained ? { productContentsEvidence: {} } : {}),
    },
  });
}

async function mountedBlock(row: SourceObservationListItem, labelRows: ProductContentsEvidenceLabelRows | null) {
  const services = {
    getSourceObservationDetail: async (id: string) => (id === row.observation_id ? row : null),
    listProductContentsEvidenceLabels: async () => {
      if (!labelRows) throw new Error("Synthetic label read failure");
      return labelRows;
    },
  } satisfies Pick<SourceObservationRouteServices, "getSourceObservationDetail" | "listProductContentsEvidenceLabels">;
  const response = await buildApp(services as SourceObservationRouteServices, undefined, viewOnlyActor).request(
    `/source-observations/${row.observation_id}/evidence`,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    observationId: string;
    detail: { productContentsEvidence: CatalogPrimaryWorkbenchProductContentsEvidenceReview };
  };
  expect(body.observationId).toBe(row.observation_id);
  return body.detail.productContentsEvidence;
}

type Message = { key: string; params: NonNullable<Parameters<typeof t>[1]> };
type ProbeRow = Omit<
  CatalogPrimaryWorkbenchProductContentsEvidenceReview["rows"][number],
  "contentTypeLabel" | "containedSelectedOptionLabels" | "targetSummary" | "provenanceSummary"
> & {
  contentTypeLabel: Message | string;
  containedSelectedOptionLabels: Message[];
  targetSummary: Message;
  provenanceSummary: Message[];
};
type ProbeBlock = Omit<CatalogPrimaryWorkbenchProductContentsEvidenceReview, "summary" | "rows"> & {
  summary: Message;
  rows: ProbeRow[];
};

function localize({ summary, rows, ...block }: ProbeBlock): CatalogPrimaryWorkbenchProductContentsEvidenceReview {
  const render = (message: Message) => t(message.key, message.params);
  return {
    ...block,
    summary: render(summary),
    rows: rows.map((row) => ({
      ...row,
      contentTypeLabel: typeof row.contentTypeLabel === "string" ? row.contentTypeLabel : render(row.contentTypeLabel),
      containedSelectedOptionLabels: row.containedSelectedOptionLabels.map(render),
      targetSummary: render(row.targetSummary),
      provenanceSummary: row.provenanceSummary.map(render),
    })),
  };
}

it("shows Catalog labels and safe provenance keys, not provenance values, on the mounted evidence route", async () => {
  const block = await mountedBlock(observation("changed", [resolved, ambiguous, missing]), labels);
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
});

it.skipIf(!binary).each([
  ["none", observation("changed", []), labels],
  ["retained", observation("changed", [], true), labels],
  ["reviewable", observation("changed", [resolved]), labels],
  ["mixed", observation("changed", [resolved, ambiguous, missing]), labels],
  ["promoted", observation("promoted", [ambiguous]), labels],
  ["rejected", observation("rejected", [ambiguous]), labels],
  ["label read failed", observation("changed", [resolved]), null],
] as const)("matches native Product Contents to mounted evidence with %s", async (_name, row, labelRows) => {
  if (!binary) throw new Error("Expected the scoped Product Contents probe.");
  const config = labelRows ? productContentsEvidenceConfigFor(labelRows) : {};
  const native = observeListProbe(binary, {
    observation: { status: row.status, normalized: row.normalized },
    contentTypes: Object.fromEntries(config.contentTypeLabelsById ?? []),
    inclusionPolicies: Object.fromEntries(config.inclusionPolicyLabelsById ?? []),
  }) as ProbeBlock;
  expect(localize(native)).toStrictEqual(await mountedBlock(row, labelRows));
});
