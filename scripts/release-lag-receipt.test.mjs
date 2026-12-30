import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { buildReleaseLag, RELEASE_LAG_SLO_SECONDS, RELEASE_LAG_VERSION } from "./release-lag-receipt.mjs";

const sha = (char) => char.repeat(40);

describe("release-lag/v1", () => {
  it("reports a current production marker", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T00:01:40Z",
      mainSha: sha("a"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 100,
      driftCommits: 0,
      isAncestor: true,
    });
    expect(record).toMatchObject({
      schemaVersion: RELEASE_LAG_VERSION,
      status: "current",
      driftCommits: 0,
      driftSeconds: 0,
      deliveryAgeSeconds: 0,
      breach: false,
    });
  });

  it("reports an ancestor production marker with measured lag", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T00:01:40Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 220,
      productionEpoch: 100,
      driftCommits: 3,
      isAncestor: true,
    });
    expect(record).toMatchObject({
      status: "lagging",
      driftCommits: 3,
      driftSeconds: 120,
      deliveryAgeSeconds: 0,
      isAncestor: true,
      breach: false,
    });
  });

  it("marks a lag SLO breach without changing the measured receipt", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T00:31:41Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 100,
      driftCommits: 4,
      isAncestor: true,
    });
    expect(record).toMatchObject({
      status: "lagging",
      driftSeconds: 0,
      deliveryAgeSeconds: RELEASE_LAG_SLO_SECONDS + 1,
      breach: true,
    });
  });

  it("allows delivery age exactly at the 30-minute boundary", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T00:31:40Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 100,
      driftCommits: 1,
      isAncestor: true,
    });
    expect(record).toMatchObject({ deliveryAgeSeconds: RELEASE_LAG_SLO_SECONDS, breach: false });
  });

  it("does not breach on an old non-deployable main tip", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T01:31:40Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 100,
      driftCommits: 2,
      isAncestor: true,
      deploymentRequired: false,
    });
    expect(record).toMatchObject({
      status: "lagging",
      deploymentRequired: false,
      deliveryAgeSeconds: 5400,
      breach: false,
    });
  });

  it("does not breach while the matching deploy is active", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T01:31:40Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 100,
      driftCommits: 2,
      isAncestor: true,
      releaseActive: true,
    });
    expect(record).toMatchObject({
      status: "lagging",
      releaseActive: true,
      deliveryAgeSeconds: 5400,
      breach: false,
    });
  });

  it("fails closed on a divergent marker", () => {
    const record = buildReleaseLag({
      checkedAt: "1970-01-01T00:01:40Z",
      mainSha: sha("b"),
      productionSha: sha("a"),
      mainEpoch: 100,
      productionEpoch: 220,
      driftCommits: 0,
      isAncestor: false,
    });
    expect(record).toMatchObject({
      status: "diverged",
      driftCommits: 0,
      driftSeconds: 0,
      isAncestor: false,
      breach: true,
    });
  });

  it("rejects malformed identity and counts", () => {
    expect(() =>
      buildReleaseLag({
        mainSha: "bad",
        productionSha: sha("a"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: 0,
        isAncestor: true,
      }),
    ).toThrow("release-lag-sha-invalid");
    expect(() =>
      buildReleaseLag({
        mainSha: sha("a"),
        productionSha: sha("b"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: -1,
        isAncestor: true,
      }),
    ).toThrow("release-lag-commit-count-invalid");
    expect(() =>
      buildReleaseLag({
        mainSha: sha("a"),
        productionSha: sha("b"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: 0,
        isAncestor: null,
      }),
    ).toThrow("release-lag-ancestry-invalid");
    expect(() =>
      buildReleaseLag({
        checkedAt: "not-a-time",
        mainSha: sha("a"),
        productionSha: sha("a"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: 0,
        isAncestor: true,
      }),
    ).toThrow("release-lag-check-time-invalid");
    expect(() =>
      buildReleaseLag({
        checkedAt: "1970-01-01T00:00:01Z",
        mainSha: sha("a"),
        productionSha: sha("a"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: 0,
        isAncestor: true,
        deploymentRequired: "false",
      }),
    ).toThrow("release-lag-deployment-scope-invalid");
    expect(() =>
      buildReleaseLag({
        checkedAt: "1970-01-01T00:00:01Z",
        mainSha: sha("a"),
        productionSha: sha("a"),
        mainEpoch: 1,
        productionEpoch: 1,
        driftCommits: 0,
        isAncestor: true,
        releaseActive: "true",
      }),
    ).toThrow("release-lag-active-release-invalid");
  });

  it("is wired into the canonical delivery-health artifact", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("git fetch --no-tags --prune origin refs/heads/main refs/heads/production");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain('workflows: ["Platform Deploy"]');
    expect(workflow).toContain("types: [completed]");
    expect(workflow).toContain("node scripts/release-lag-receipt.mjs");
    expect(workflow).toContain("RELEASE_ACTIVE");
    expect(workflow).toContain("node scripts/release-deployment-scope.mjs");
    expect(workflow).toContain("--out artifacts/release-health/delivery-health/delivery-health.json");
    expect(workflow).toContain(
      '"repos/${GITHUB_REPOSITORY}/actions/workflows/platform-production.yml/runs?per_page=100" |',
    );
    expect(workflow).toContain('jq --arg sha "$main_sha"');
    expect(workflow).toContain(
      '(.status as $status | (["queued", "in_progress", "waiting", "requested", "pending"] | index($status) != null))',
    );
    expect(workflow).not.toContain('--jq --arg sha "$main_sha"');
    expect(workflow).toContain("Enforce main-to-production lag SLO");
    expect(workflow).toContain(
      'type == "object" and (.releaseLag | type == "object") and (.releaseLag.breach | type == "boolean") and (.releaseLag.breach == false)',
    );
    expect(workflow).toContain("missing, invalid, or exceeded");
  });
});
