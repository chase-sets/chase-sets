import { expect, it, vi } from "vitest";
import fixtureJson from "../read-model/sync-run-status-native/tests/fixtures/run-status.json";
import {
  catalogSyncRunChildStatus,
  catalogSyncRunOperatorStatus,
  toSourceObservationIntegrationJob,
} from "./source-observation-job-serialization";
import type {
  CatalogSyncRunChildJob,
  CatalogSyncRunChildJobLink,
  CatalogSyncRunOperatorStatus,
  SourceObservationIntegrationDurableJobRecord as Job,
} from "./source-observation-runtime-contracts";

type FixtureChild = Readonly<{
  link: CatalogSyncRunChildJobLink["syncRunLinkState"];
  expected: CatalogSyncRunChildJob["status"];
  job?: Readonly<{
    status: Job["status"];
    phase: Job["progress"]["phase"];
    extensionScope?: boolean;
    failedOutcomes?: number;
    errorMessage?: string;
    claimedUntil?: string;
  }>;
}>;
const fixture = fixtureJson as Readonly<{
  children: Readonly<Record<string, FixtureChild>>;
  runs: readonly {
    children: readonly string[];
    selected: number;
    fanout: Job["status"];
    expected: CatalogSyncRunOperatorStatus;
  }[];
}>;
const clock = "2026-12-01T00:00:00.000Z";

function incumbentChild(key: string, { link, job: facts }: FixtureChild): CatalogSyncRunChildJob {
  const scope = facts?.extensionScope ? ({ execution: "extension-set-names" } as const) : {};
  const raw: Job | null = facts
    ? {
        jobId: key,
        jobKind: "source-observation-integration",
        status: facts.status,
        payload: { action: "import", scope },
        progress: { phase: facts.phase, completed: 0, total: 1, currentName: null, status: null },
        result: facts.failedOutcomes
          ? {
              failed: facts.failedOutcomes,
              outcomes: [],
              requested: 1,
              imported: 0,
              observed: 0,
              reapplied: 0,
              skipped: 0,
            }
          : null,
        errorMessage: facts.errorMessage ?? null,
        eventContext: null,
        claimOwnerId: null,
        claimedUntil: facts.claimedUntil ?? null,
        attemptCount: 1,
        nextEligibleAt: clock,
        createdAt: clock,
        startedAt: null,
        completedAt: null,
        updatedAt: clock,
      }
    : null;
  const childLink: CatalogSyncRunChildJobLink = {
    providerKey: "fixture-provider",
    unitKey: key,
    profileKey: "fixture-profile",
    profileVersion: "v1",
    displayName: "Fixture",
    childExecutionScope: scope,
    childJobId: raw?.jobId ?? null,
    syncRunLinkState: link,
    errorMessage: null,
  };
  const job = raw && toSourceObservationIntegrationJob(raw);
  return { ...childLink, job, status: catalogSyncRunChildStatus(childLink, job) };
}

it("pins the linked-child and aggregate statuses consumed by native Catalog reconciliation", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(clock));
  try {
    const children = new Map<string, CatalogSyncRunChildJob>();
    for (const [key, facts] of Object.entries(fixture.children)) {
      const child = incumbentChild(key, facts);
      expect(child.status, key).toBe(facts.expected);
      children.set(key, child);
    }
    for (const entry of fixture.runs) {
      const linked = entry.children.map((key) => {
        const child = children.get(key);
        if (!child) throw new Error("Run fixture references an unknown child.");
        return child;
      });
      expect(catalogSyncRunOperatorStatus(linked, entry.selected, entry.fanout), entry.children.join(",")).toBe(
        entry.expected,
      );
    }
  } finally {
    now.mockRestore();
  }
});
