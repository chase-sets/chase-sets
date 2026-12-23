import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { liquidityEstimatedEventType } from "../read-model/demand-curve-writes";

describe("LiquidityEstimated producer guard", () => {
  it("has a production caller in its own scheduled job", () => {
    const worker = readFileSync(new URL("../../../support/runtime-support/worker-jobs.ts", import.meta.url), "utf8");
    expect(worker).toContain("pricing.demandCurves.runDemandCurveCloser(");
    expect(worker).toContain('"pricing.demand-curve-closer"');
  });

  it("no Marketplace or Inventory-writing context subscribes to the summary", () => {
    for (const context of ["marketplace", "inventory"]) {
      const manifest = JSON.parse(
        readFileSync(new URL(`../../../../${context}/context.json`, import.meta.url), "utf8"),
      ) as {
        eventSubscriptions: readonly { eventTypes: readonly string[] }[];
        eventReactions?: readonly { eventTypes: readonly string[] }[];
      };
      expect(
        manifest.eventSubscriptions.some((subscription) =>
          subscription.eventTypes.includes(liquidityEstimatedEventType),
        ),
      ).toBe(false);
      expect(
        (manifest.eventReactions ?? []).some((reaction) => reaction.eventTypes.includes(liquidityEstimatedEventType)),
      ).toBe(false);
    }
  });
});
