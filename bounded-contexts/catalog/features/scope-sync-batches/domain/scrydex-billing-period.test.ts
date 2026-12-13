import { expect, test } from "vitest";
import fixtures from "../read-model/count-quote-backend/tests/count-period-cases.json";
import { evaluateScrydexBillingPeriod } from "./scrydex-billing-period";

test.each(fixtures.cases)("the shared native billing-period case: $name", (fixture) => {
  const { base } = fixtures;
  const snapshot = { ...base.snapshot, ...("snapshot" in fixture ? fixture.snapshot : {}) };
  const input = { ...base, ...("input" in fixture ? fixture.input : {}) };
  const decision = evaluateScrydexBillingPeriod({
    ...input,
    snapshot,
    reserve: { ...base.reserve, ...("reserve" in fixture ? fixture.reserve : {}) },
  });
  const [admitted, consumedCredits, unreflectedCredits] = fixture.expected;
  expect(decision).toEqual({
    admitted,
    reason: admitted ? null : "usage-period-cap",
    runId: base.runId,
    observedAt: "invalidObservation" in fixture ? null : snapshot.observedAt,
    period: snapshot.period,
    consumedCredits,
    unreflectedCredits,
    plannedCredits: input.plannedCredits,
  });
});
