import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

describe("the staging provider UAT workflow", () => {
  const source = readFileSync(".github/workflows/catalog-staging-provider-uat.yml", "utf8");
  it("gives every journey an arm of the matrix, but for those with a job of their own", () => {
    const document = parse(source);
    const arms = [
      ...document.jobs["resolve-provider-uat-plan"].steps[0].run.matchAll(
        /^\s*([a-z0-9|*-]+)\)\s*\n\s*journey_matrix=/gm,
      ),
    ];
    const named = arms.flatMap(([, patterns]) => patterns.split("|"));
    const unnamed = document.on.workflow_dispatch.inputs.journey_scope.options.filter(
      (scope) => !named.includes(scope),
    );
    expect(unnamed.sort()).toEqual([
      "scrydex-cache-capture",
      "scrydex-coordinate-preview",
      "scrydex-force-refresh-bounded",
    ]);
    for (const scope of unnamed) {
      expect(document.jobs[scope].if).toContain(`inputs.journey_scope == '${scope}'`);
      for (const job of ["resolve-provider-uat-plan", "staging-provider-uat"])
        expect(document.jobs[job].if).toContain(`inputs.journey_scope != '${scope}'`);
    }
  });
  it("gives the matrix's journeys the operator's sign-in once, for the whole job", () => {
    const assertSignIn = (document) => {
      const job = document.jobs["staging-provider-uat"];
      expect(job.env.CATALOG_ADMIN_E2E_EMAIL).toBe(
        "${{ vars.CATALOG_ADMIN_E2E_EMAIL || secrets.PLATFORM_ADMIN_EMAIL || '' }}",
      );
      expect(job.env.CATALOG_ADMIN_E2E_PASSWORD).toBe(
        "${{ secrets.CATALOG_ADMIN_E2E_PASSWORD || secrets.PLATFORM_ADMIN_PASSWORD || '' }}",
      );
      for (const step of job.steps)
        for (const name of ["CATALOG_ADMIN_E2E_EMAIL", "CATALOG_ADMIN_E2E_PASSWORD"])
          expect(step.env?.[name], `${step.name ?? step.uses} must not override ${name}`).toBeUndefined();
    };
    assertSignIn(parse(source));
    for (const name of ["CATALOG_ADMIN_E2E_EMAIL", "CATALOG_ADMIN_E2E_PASSWORD"]) {
      const withheld = parse(source);
      delete withheld.jobs["staging-provider-uat"].env[name];
      expect(() => assertSignIn(withheld)).toThrow();
      const overridden = parse(source);
      const step = overridden.jobs["staging-provider-uat"].steps.find((candidate) => candidate.id === "provider-uat");
      step.env = { ...step.env, [name]: "" };
      expect(() => assertSignIn(overridden)).toThrow();
    }
  });
});
