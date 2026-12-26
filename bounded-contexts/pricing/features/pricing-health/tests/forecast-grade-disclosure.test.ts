import { describe, expect, it } from "vitest";
import { discloseForecastGrade } from "../api/grades";

const stored = {
  closedOn: "2026-10-18",
  forecastKind: "curve",
  horizonDays: 21,
  model: "synthetic-model",
  grade: { count: 29, soldShare: 0.6, expectedShare: 0.7, brier: 0.2, baseRateBrier: 0.24, deciles: [] },
};

describe("Forecast Grade disclosure", () => {
  it("does not send counts, shares, scores or deciles for a cohort of 29", () => {
    expect(discloseForecastGrade(stored, 30)).toEqual({
      closedOn: stored.closedOn,
      forecastKind: "curve",
      horizonDays: 21,
      model: stored.model,
      status: "undisclosed",
    });
  });

  it("does not disguise a corrupt JSON-null grade as an undisclosed cohort (F5)", () => {
    expect(() => discloseForecastGrade({ ...stored, grade: null as never }, 30)).toThrow();
  });

  it("sends exactly the four disclosed values at 30", () => {
    expect(discloseForecastGrade({ ...stored, grade: { ...stored.grade, count: 30 } }, 30)).toEqual({
      closedOn: stored.closedOn,
      forecastKind: "curve",
      horizonDays: 21,
      model: stored.model,
      status: "disclosed",
      values: { soldShare: 0.6, expectedShare: 0.7, brier: 0.2, baseRateBrier: 0.24 },
    });
  });
});
