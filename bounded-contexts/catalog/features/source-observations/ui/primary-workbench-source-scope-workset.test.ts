import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCatalogPrimaryWorkbenchRouteContext } from "./primary-workbench-route-context";
import { providerScopeMatchesSelectedScope, sourceScopeWorksetFor } from "./primary-workbench-source-scope-workset";
import { scopeContextFromFields } from "./primary-workbench-scope-context";
import { profileReview, sourceObservationScope } from "./primary-workbench-test-fixtures";

// Synthetic Japanese-language coordinates. The names are written in Japanese so that
// comparison cannot rely on Latin letters, as with real Japanese TCGdex sets.
const unitKey = "tcgdex:pokemon:single-card:source-observation-import";
const series = { series_id: "SV", series_name: "スカーレット&バイオレット", product_line_id: "" };
const selectedSet = sourceObservationScope({
  language_code: "ja",
  ...series,
  expansion_id: "SV9",
  expansion_name: "バトルパートナーズ",
  total_observations: 132,
  observed_observations: 132,
  changed_observations: 0,
  promoted_observations: 0,
  rejected_observations: 0,
});
const siblingSet = sourceObservationScope({
  language_code: "ja",
  ...series,
  expansion_id: "SV8",
  expansion_name: "超電ブレイカー",
  total_observations: 138,
  observed_observations: 138,
  changed_observations: 0,
  promoted_observations: 0,
  rejected_observations: 0,
});

function routeFor(expansionId: string, expansionName: string) {
  const query = new URLSearchParams({
    providerKey: "tcgdex",
    unitKey,
    languageCode: "ja",
    productLineName: "Pokemon",
    seriesId: series.series_id,
    seriesName: series.series_name,
    expansionId,
    expansionName,
  });
  return parseCatalogPrimaryWorkbenchRouteContext(`https://admin.example/catalog/integrations?${query.toString()}`);
}

describe("A provider row the workbench cannot use", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is left out and logged while the other rows stay", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const profile = { ingestionUnitKey: unitKey, active: true, lifecycle: "active", languageOptions: ["ja"] } as const;
    const workset = sourceScopeWorksetFor({
      canManage: true,
      controlPlaneOverview: null,
      generatedAt: "2026-12-31T00:00:00Z",
      importJobs: { jobs: [] },
      profiles: [
        profileReview({ ...profile, providerKey: "tcgdex" }),
        profileReview({ ...profile, providerKey: "", displayName: "Unnamed provider" }),
      ],
      readinessBlockers: [],
      routeContext: routeFor("SV9", "バトルパートナーズ"),
      scopes: [selectedSet, { ...selectedSet, provider_key: "" }],
      sourceOptions: { pages: [], selectedProviderKey: "tcgdex", status: "ready" },
    } as unknown as Parameters<typeof sourceScopeWorksetFor>[0]);

    expect(workset.units.map((unit) => unit.providerKey)).toEqual(["tcgdex"]);
    expect(workset.summary.unitCount).toBe(1);
    expect(workset.status).toBe("degraded");
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("A Japanese set selected on the daily workbench", () => {
  it("does not match a sibling set whose name is also written in Japanese", () => {
    const selected = scopeContextFromFields({
      providerKey: "tcgdex",
      languageCode: "ja",
      seriesId: series.series_id,
      seriesName: series.series_name,
      expansionId: "SV9",
      expansionName: "バトルパートナーズ",
    });

    expect(providerScopeMatchesSelectedScope(selected, selectedSet)).toBe(true);
    expect(providerScopeMatchesSelectedScope(selected, siblingSet)).toBe(false);
  });

  it("imports the selected set, not the first Japanese sibling, and counts only its observations", () => {
    const workset = sourceScopeWorksetFor({
      canManage: true,
      controlPlaneOverview: null,
      generatedAt: "2026-12-19T00:00:00Z",
      importJobs: { jobs: [] },
      profiles: [
        profileReview({
          providerKey: "tcgdex",
          ingestionUnitKey: unitKey,
          active: true,
          lifecycle: "active",
          languageOptions: ["ja"],
        }),
      ],
      readinessBlockers: [],
      routeContext: routeFor("SV9", "バトルパートナーズ"),
      scopes: [siblingSet, selectedSet],
      sourceOptions: { pages: [], selectedProviderKey: "tcgdex", status: "ready" },
    } as unknown as Parameters<typeof sourceScopeWorksetFor>[0]);
    const row = workset.units.find((unit) => unit.unitKey === unitKey);

    expect(row?.commandScopes?.import).toMatchObject({ setId: "SV9" });
    expect(row?.importScope).toBe("ja:SV:SV9");
    expect(row?.counts.observed).toBe(132);
  });
});
