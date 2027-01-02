import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRolePermissions } from "../contracts/auth-context/index.ts";
import {
  ADMIN_PARTIAL_ACTORS,
  ADMIN_PARTIAL_ACTOR_EVIDENCE_ROWS,
  ADMIN_DEPLOYED_API_SMOKE_PROBES,
  ADMIN_DEPLOYED_PAGE_SMOKE_ROWS,
  ADMIN_DEPLOYED_SIGNED_IN_READS,
  ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID,
  ADMIN_SHELL_SECTIONS,
  ADMIN_SHELL_SMOKE_MATRIX,
  ADMIN_TOPOLOGY_MODES,
  ADMIN_WEB_API_DEPENDENCIES,
  selectAdminDeployedApiSmokeProbes,
  selectAdminDeployedPageSmokeRows,
} from "./admin-shell-smoke-matrix.mjs";
import { nativeApiPreviewContexts } from "./render-platform-helm-values.mjs";

const runbook = readFileSync(resolve("docs/runbooks/admin-shell-smoke-matrix.md"), "utf8");
const docsIndex = readFileSync(resolve("docs/README.md"), "utf8");
const platformSmoke = readFileSync(resolve("scripts/platform-smoke.mjs"), "utf8");
const cortenAdminTests = readFileSync(resolve("deployables/corten-pilot/admin/src/tests.rs"), "utf8");

function duplicates(values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) {
      repeated.add(value);
    }
    seen.add(value);
  }
  return [...repeated].sort();
}

describe("admin shell smoke matrix", () => {
  it("keeps stable coverage ids unique and documented", () => {
    const coverageIds = ADMIN_SHELL_SMOKE_MATRIX.map((row) => row.id);
    expect(duplicates(coverageIds)).toEqual([]);

    const undocumentedIds = coverageIds.filter((id) => !runbook.includes(id));
    expect(undocumentedIds).toEqual([]);

    expect(docsIndex).toContain("[Admin Shell Smoke Matrix](./runbooks/admin-shell-smoke-matrix.md)");
    expect(runbook).toContain("#1023");
    expect(runbook).toContain("#1025");
    expect(runbook).toContain("PR #1028");
  });

  it("covers every admin section and partial actor required by milestone 13", () => {
    const sectionRows = ADMIN_SHELL_SMOKE_MATRIX.filter((row) => row.kind === "section-shell");
    expect(sectionRows.map((row) => row.section).sort()).toEqual([...ADMIN_SHELL_SECTIONS].sort());

    const actorRows = ADMIN_SHELL_SMOKE_MATRIX.filter((row) => row.kind === "partial-actor");
    expect(actorRows.map((row) => row.id).sort()).toEqual(ADMIN_PARTIAL_ACTORS.map((actor) => actor.id).sort());

    for (const actor of ADMIN_PARTIAL_ACTORS) {
      expect(runbook).toContain(actor.id);
      expect(runbook).toContain(actor.permission);
      for (const path of actor.expectedEntryPaths) {
        expect(runbook).toContain(path);
      }
    }
  });

  it("maps partial actor rows to stable local regression evidence", () => {
    expect(ADMIN_PARTIAL_ACTOR_EVIDENCE_ROWS.map((row) => row.actorId).sort()).toEqual(
      ADMIN_PARTIAL_ACTORS.map((actor) => actor.id).sort(),
    );

    for (const row of ADMIN_PARTIAL_ACTOR_EVIDENCE_ROWS) {
      expect(runbook).toContain(row.id);
      expect(runbook).toContain(row.actorId);
      expect(runbook).toContain(row.command);

      for (const evidenceFile of row.evidenceFiles) {
        expect(runbook).toContain(evidenceFile);
      }

      expect(cortenAdminTests).toContain(row.permission);

      for (const path of row.expectedEntryPaths) {
        expect(cortenAdminTests).toContain(`"${path}`);
      }
    }
  });

  it("ties every API dependency to topology modes and a smoke coverage row", () => {
    const smokeCoverageIds = new Set(ADMIN_SHELL_SMOKE_MATRIX.map((row) => row.id));

    const missingSmokeRows = ADMIN_WEB_API_DEPENDENCIES.filter(
      (dependency) => !smokeCoverageIds.has(dependency.smokeCoverageId),
    ).map((dependency) => dependency.id);
    expect(missingSmokeRows).toEqual([]);

    const undocumentedApiIds = ADMIN_WEB_API_DEPENDENCIES.flatMap((dependency) =>
      [dependency.id, dependency.smokeCoverageId, dependency.apiPath].filter((value) => !runbook.includes(value)),
    );
    expect(undocumentedApiIds).toEqual([]);

    const missingTopologyModes = ADMIN_WEB_API_DEPENDENCIES.filter((dependency) =>
      ADMIN_TOPOLOGY_MODES.some((mode) => !dependency.topologyExpectations?.[mode]),
    ).map((dependency) => dependency.id);
    expect(missingTopologyModes).toEqual([]);
  });

  it("documents deployed admin page smoke rows and their linked coverage ids", () => {
    const matrixCoverageIds = new Set(ADMIN_SHELL_SMOKE_MATRIX.map((row) => row.id));
    const apiCoverageIds = new Set(ADMIN_WEB_API_DEPENDENCIES.map((dependency) => dependency.smokeCoverageId));

    const undocumentedPageRows = ADMIN_DEPLOYED_PAGE_SMOKE_ROWS.flatMap((row) =>
      [row.id, row.path].filter((value) => !runbook.includes(value)),
    );
    expect(undocumentedPageRows).toEqual([]);

    const missingLinkedCoverage = ADMIN_DEPLOYED_PAGE_SMOKE_ROWS.flatMap((row) =>
      row.coverageIds.filter((coverageId) => !matrixCoverageIds.has(coverageId) && !apiCoverageIds.has(coverageId)),
    );
    expect(missingLinkedCoverage).toEqual([]);

    const missingSections = ADMIN_SHELL_SECTIONS.filter(
      (section) => !ADMIN_DEPLOYED_PAGE_SMOKE_ROWS.some((row) => row.section === section),
    );
    expect(missingSections).toEqual([]);

    for (const row of ADMIN_DEPLOYED_PAGE_SMOKE_ROWS) {
      for (const coverageId of row.coverageIds) {
        expect(runbook).toContain(coverageId);
      }
    }
  });

  it("wires the deployed page matrix into platform smoke", () => {
    expect(platformSmoke).toContain("selectAdminDeployedPageSmokeRows");
    expect(platformSmoke).toContain("expectAdminDeployedPageMatrix");
  });

  it("keeps fulfillment postage smoke rows gated by launch approval", () => {
    expect(selectAdminDeployedPageSmokeRows()).toEqual(ADMIN_DEPLOYED_PAGE_SMOKE_ROWS);
    expect(selectAdminDeployedApiSmokeProbes()).toEqual(ADMIN_DEPLOYED_API_SMOKE_PROBES);

    const deferredPageRows = selectAdminDeployedPageSmokeRows({ requireFulfillmentPostage: false });
    const deferredApiProbes = selectAdminDeployedApiSmokeProbes({ requireFulfillmentPostage: false });

    expect(deferredPageRows).not.toContainEqual(
      expect.objectContaining({ id: "SMOKE-PAGE-COMMERCE-POSTAGE-POLICIES" }),
    );
    expect(deferredApiProbes).not.toContainEqual(
      expect.objectContaining({ id: "SMOKE-PROBE-MARKETPLACE-POSTAGE-POLICIES" }),
    );
    expect(
      deferredPageRows.every((row) => !row.coverageIds.includes(ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID)),
    ).toBe(true);
    expect(
      deferredApiProbes.every((probe) => !probe.coverageIds.includes(ADMIN_FULFILLMENT_POSTAGE_SMOKE_COVERAGE_ID)),
    ).toBe(true);
  });

  it("keeps production-platform-disabled API probes on deployed ingress routes", () => {
    const productionDisabledProbeIds = selectAdminDeployedApiSmokeProbes({
      topologyMode: "production-platform-disabled",
    }).map((probe) => probe.id);

    expect(productionDisabledProbeIds).toEqual([
      "SMOKE-PROBE-AUTH-SESSION",
      "SMOKE-PROBE-IDENTITY-CURRENT-ACTOR",
      "SMOKE-PROBE-PUBLIC-PRESENCE-WAITLIST",
      "SMOKE-PROBE-EXPERIENCE-PLATFORM-FEEDBACK",
      "SMOKE-PROBE-PLATFORM-PROJECTIONS",
      "SMOKE-PROBE-WAITLIST-EXPORT",
    ]);
    expect(productionDisabledProbeIds).not.toContain("SMOKE-PROBE-COMMERCIAL-TERMS-SCHEDULES");
    expect(productionDisabledProbeIds).not.toContain("SMOKE-PROBE-CATALOG-REALTIME");
    expect(productionDisabledProbeIds).toContain("SMOKE-PROBE-PLATFORM-PROJECTIONS");
  });

  it("documents deployed API probes and their linked coverage ids", () => {
    const matrixCoverageIds = new Set(ADMIN_SHELL_SMOKE_MATRIX.map((row) => row.id));
    const apiCoverageIds = new Set(ADMIN_WEB_API_DEPENDENCIES.map((dependency) => dependency.smokeCoverageId));
    const deployedProbeCoverageIds = new Set(ADMIN_DEPLOYED_API_SMOKE_PROBES.flatMap((probe) => probe.coverageIds));

    const undocumentedProbeRows = ADMIN_DEPLOYED_API_SMOKE_PROBES.flatMap((probe) =>
      [probe.id, probe.path].filter((value) => !runbook.includes(value)),
    );
    expect(undocumentedProbeRows).toEqual([]);

    const missingLinkedCoverage = ADMIN_DEPLOYED_API_SMOKE_PROBES.flatMap((probe) =>
      probe.coverageIds.filter((coverageId) => !matrixCoverageIds.has(coverageId) && !apiCoverageIds.has(coverageId)),
    );
    expect(missingLinkedCoverage).toEqual([]);

    const missingDeployedProbeCoverage = ADMIN_WEB_API_DEPENDENCIES.map(
      (dependency) => dependency.smokeCoverageId,
    ).filter((coverageId) => !deployedProbeCoverageIds.has(coverageId));
    expect(missingDeployedProbeCoverage).toEqual([]);

    for (const probe of ADMIN_DEPLOYED_API_SMOKE_PROBES) {
      expect(probe.expectedStatuses.length).toBeGreaterThan(0);
      expect(probe.expectedContentTypes.length).toBeGreaterThan(0);
      for (const coverageId of probe.coverageIds) {
        expect(runbook).toContain(coverageId);
      }
    }
  });

  it("reads as a signed-in caller from every context the native API host answers, and documents each read", () => {
    const read = new Set(ADMIN_DEPLOYED_SIGNED_IN_READS.map(({ context }) => context));
    // Agents ask at one address by POST: the smoke signs in there too, lists the tools and calls one. A seller's
    // extension has a token of its own, which no smoke has. An answer of `realtime` never ends, so the smoke takes the
    // first event of one and leaves. What tells agents of this shop is read without signing in.
    const apart = ["realtime", "agent-documents", "agent-tools", "channel-connector"];
    expect(Object.keys(nativeApiPreviewContexts).filter((context) => !read.has(context))).toEqual(apart);
    expect(platformSmoke).toContain("await expectNativeMcpInventoryRead({");
    expect(platformSmoke).toContain("await expectUcpEndpoints(");
    expect(platformSmoke).toContain("await expectRealtimeEvents(");
    const previews = readFileSync(resolve(".github/workflows/platform-pr.yml"), "utf8");
    expect(previews).toContain('SMOKE_REQUIRE_REALTIME: "true"');
    // Contexts share a prefix, so a read is held to the routes of the crate that answers it.
    const host = "deployables/platform-api/native/Cargo.toml";
    const crates = readFileSync(resolve(host), "utf8").matchAll(/^chase-sets-([a-z-]+)-api = \{ path = "([^"]+)"/gmu);
    const routes = new Map([...crates].map(([, context, crate]) => [context, resolve(dirname(host), crate, "src")]));
    // A mount of its own in the crate of Platform Operations.
    routes.set("policy-console", routes.get("platform-operations"));
    // One of the host itself.
    routes.set("authenticity", resolve(dirname(host), "src"));
    const elsewhere = ADMIN_DEPLOYED_SIGNED_IN_READS.filter(({ context, path, needs }) => {
      const files = readdirSync(routes.get(context)).filter((file) => file.endsWith(".rs") && !file.includes("tests"));
      const crate = files
        .map((file) => readFileSync(join(routes.get(context), file), "utf8"))
        .join("\n")
        .replace(/\s+/gu, " ");
      // Marketplace's rules name the permission of a read in `permitted`, and Commercial Terms' in a constant. A
      // route of an operator's session asks for its own.
      const access =
        needs === null
          ? ["Access::SignedIn"]
          : [
              `Access::Permission("${needs}")`,
              `permitted(path, "${needs}"`,
              `: &str = "${needs}";`,
              `Method::GET, path, "${needs}"`,
              `Method::GET, EVIDENCE, "${needs}"`,
              `if is_read { "${needs}" }`,
              `Method::GET => "${needs}"`,
            ];
      const address = `"${path.split("?")[0]}"`;
      const isRule = [`: &str = ${address};`, `rule(Method::GET, ${address})`].some((rule) => crate.includes(rule));
      return !isRule || !access.some((rule) => crate.includes(rule));
    });
    expect(elsewhere).toEqual([]);
    const undocumented = ADMIN_DEPLOYED_SIGNED_IN_READS.flatMap((read) =>
      [read.id, read.path].filter((value) => !runbook.includes(value)),
    );
    expect(undocumented).toEqual([]);
  });

  it("expects a signed-in read to be refused exactly when a platform admin lacks its permission", () => {
    const admin = resolveRolePermissions("platform-admin");
    expect(ADMIN_DEPLOYED_SIGNED_IN_READS.map(({ id, status }) => [id, status])).toEqual(
      ADMIN_DEPLOYED_SIGNED_IN_READS.map(({ id, needs }) => [id, needs === null || admin.includes(needs) ? 200 : 403]),
    );
  });

  it("wires deployed API probes into platform smoke", () => {
    expect(platformSmoke).toContain("selectAdminDeployedApiSmokeProbes");
    expect(platformSmoke).toContain("expectAdminDeployedApiProbes");
    expect(platformSmoke).toContain("SMOKE_ADMIN_TOPOLOGY");
  });

  it("carries waitlist write freshness into production smoke admin reads", () => {
    expect(platformSmoke).toContain("waitlistSignupResponse.headers.get(commitReceiptHeader)");
    expect(platformSmoke).toContain("createReadAfterWriteReceiptFromCommitReceipt(waitlistCommitReceipt)");
    expect(platformSmoke).toContain("[readAfterWriteHeader]: waitlistReadAfterWriteReceipt");
    expect(platformSmoke).toContain('[readTargetContextHeader]: "public-presence"');
    expect(platformSmoke.indexOf("const waitlistReadAfterWriteReceipt")).toBeGreaterThan(
      platformSmoke.indexOf("await expectEventually("),
    );
  });

  it("keeps the matrix explicit about link, download, SSE, and durable-job evidence", () => {
    expect(ADMIN_SHELL_SMOKE_MATRIX.map((row) => row.kind)).toEqual(
      expect.arrayContaining(["content-managed-link", "cross-section-link", "api-topology"]),
    );
    expect(ADMIN_WEB_API_DEPENDENCIES.map((dependency) => dependency.callerType)).toEqual(
      expect.arrayContaining(["direct-download", "event-source", "durable-job-event-source"]),
    );

    for (const requiredTerm of [
      "direct-download",
      "EventSource",
      "durable-job",
      "controlled-unavailable",
      "explicit deferral",
    ]) {
      expect(runbook).toContain(requiredTerm);
    }
  });
});
