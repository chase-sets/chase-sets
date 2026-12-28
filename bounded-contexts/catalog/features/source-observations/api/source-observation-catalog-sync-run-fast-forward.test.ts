import { describe, expect, it, vi } from "vitest";
import {
  CatalogSyncCreditLimitRequiredError,
  createCatalogScopeSyncStateRuntime,
  createCatalogSyncRunFanoutRuntime,
} from "./source-observation-catalog-sync-run-runtime";
import { catalogSyncUnitScopeKeys } from "./source-observation-settled-sync-units";
import { catalogSyncRunIdempotencyKey, selectedCatalogSyncRunUnits } from "./source-observation-job-serialization";
import type { CatalogSyncProviderParticipationPreview } from "./providers/catalog-sync-scope-planner";
import type {
  CatalogSyncRunSelectedUnitSnapshot,
  SourceObservationIntegrationJob,
} from "./source-observation-runtime-contracts";

const childExecutionScope = {
  provider: "tcgdex",
  profileKey: "pokemon-tcg",
  ingestionUnitKey: "tcgdex-pokemon-card",
  language: "ja",
  setId: "SV9",
  planningFingerprint: "profile:2026.06.03|mapping:map_sv9:2026-12-16T00:00:00.000Z",
};

function unit(overrides: Partial<CatalogSyncRunSelectedUnitSnapshot> = {}): CatalogSyncRunSelectedUnitSnapshot {
  return {
    providerKey: "tcgdex",
    unitKey: "tcgdex-pokemon-card",
    profileKey: "pokemon-tcg",
    profileVersion: "2026.06.03",
    displayName: "TCGdex",
    role: "primary-source-observation",
    requirement: "required",
    childExecutionScope,
    profileContentDigest: "corrected",
    ...overrides,
  };
}

const scope = {
  scopeVersion: "catalog-sync-scope-v2" as const,
  productDomain: "pokemon",
  productForm: "single-card",
  languageCode: "ja",
  reference: { kind: "expansion" as const, scopeRecordId: "ref_tcgdex_expansion_sv9" },
  providerParticipation: null,
};

function runtime(storedChildExecutionScope: Record<string, string>) {
  const upserts: unknown[][] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO catalog_scope_sync_state")) {
        upserts.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM catalog_scope_sync_state")) {
        return {
          rows: [{ state: "settled", last_job_id: "job_prior", child_execution_scope: storedChildExecutionScope }],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const scopeSyncState = createCatalogScopeSyncStateRuntime({
    deps: { db } as never,
    profileVersions: {} as never,
    rolloutControlPolicy: {} as never,
    providerAdapterRegistry: {} as never,
    integrationJobStore: {
      get: async (jobId: string) => ({ jobId, status: "completed", createdAt: "2026-12-20T00:00:00.000Z" }),
    } as never,
    catalogSyncRunStore: {
      get: async (jobId: string) => ({
        jobId,
        jobKind: "catalog-sync-scope",
        payload: { scope, selectedUnits: [unit()] },
      }),
    } as never,
  });
  return { scopeSyncState, upserts };
}

describe("Catalog scope sync fast-forward across profile content corrections", () => {
  it("fast-forwards a settled unit planned with the same profile content", async () => {
    const { scopeSyncState } = runtime({ ...childExecutionScope, profileContentDigest: "corrected" });

    await expect(scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], unit(), false)).resolves.toBe(
      "job_prior",
    );
  });

  it("re-imports a settled unit whose profile was corrected in place under the same version", async () => {
    const { scopeSyncState } = runtime({ ...childExecutionScope, profileContentDigest: "original" });

    await expect(scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], unit(), false)).resolves.toBeNull();
  });

  it("re-imports a free provider's row settled before the digest was recorded", async () => {
    const { scopeSyncState } = runtime(childExecutionScope);

    await expect(scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], unit(), false)).resolves.toBeNull();
  });

  it("keeps fast-forwarding a credit-consuming provider's row settled before the digest was recorded", async () => {
    const scrydexScope = { ...childExecutionScope, provider: "scrydex" };
    const { scopeSyncState } = runtime(scrydexScope);

    await expect(
      scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(
        ["scope"],
        unit({ providerKey: "scrydex", childExecutionScope: scrydexScope }),
        false,
      ),
    ).resolves.toBe("job_prior");
  });

  it("asks for a set's TCGplayer cards again, because more Items may exist to link", async () => {
    const cardScope = { ...childExecutionScope, provider: "tcgplayer", profileContentDigest: "corrected" };
    const { scopeSyncState } = runtime(cardScope);

    await expect(
      scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(
        ["scope"],
        unit({
          providerKey: "tcgplayer",
          unitKey: "tcgplayer:one-piece:single-card:source-observation-import",
          childExecutionScope: cardScope,
        }),
        false,
      ),
    ).resolves.toBeNull();
  });

  it("asks a free provider again while the scope holds blocked candidates", async () => {
    const { scopeSyncState } = runtime({ ...childExecutionScope, profileContentDigest: "corrected" });

    await expect(scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], unit(), true)).resolves.toBeNull();
  });

  it.each([
    ["spends provider credits", { providerKey: "scrydex" }, { provider: "scrydex" }],
    [
      "is answered by the browser extension",
      { providerKey: "tcgplayer", unitKey: "tcgplayer:pokemon:sealed-product:source-observation-import" },
      { provider: "tcgplayer", execution: "extension-sealed-products" as const },
    ],
  ])("keeps a settled unit that %s while the scope holds blocked candidates", async (_reason, keys, execution) => {
    const settledScope = { ...childExecutionScope, ...execution };
    const { scopeSyncState } = runtime({ ...settledScope, profileContentDigest: "corrected" });

    await expect(
      scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(
        ["scope"],
        unit({ ...keys, childExecutionScope: settledScope }),
        true,
      ),
    ).resolves.toBe("job_prior");
  });

  it.each([
    ["a free provider", {}, childExecutionScope],
    ["a provider that spends credits", { providerKey: "scrydex" }, { ...childExecutionScope, provider: "scrydex" }],
  ])("asks %s again when the operator chose to import a settled set again", async (_provider, keys, execution) => {
    const { scopeSyncState } = runtime({ ...execution, profileContentDigest: "corrected" });
    const settled = unit({ ...keys, childExecutionScope: execution });

    await expect(
      scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], settled, false, "2026-12-20T00:00:01.000Z"),
    ).resolves.toBeNull();
  });

  it("does not ask twice for one choice to import again", async () => {
    const { scopeSyncState } = runtime({ ...childExecutionScope, profileContentDigest: "corrected" });

    // The prior job started after the operator's choice, so it already answers it.
    await expect(
      scopeSyncState.resolveCatalogScopeSyncFastForwardJobId(["scope"], unit(), false, "2026-12-19T23:59:59.000Z"),
    ).resolves.toBe("job_prior");
  });

  describe("importing again without a batch's credit limit", () => {
    const start = async (providerKey: string, choice: { importAgainSince?: string; creditLimitApplied?: true }) => {
      const reached = new Error("reached the run");
      const enqueueIntegrationJob = vi.fn();
      const { services } = createCatalogSyncRunFanoutRuntime({
        catalogSyncRunStore: {} as never,
        enqueueIntegrationJob,
        scopeSyncState: {
          previewCatalogSyncScope: async () => ({
            scope,
            startAllowed: true,
            blockers: [],
            units: [{ ...unit({ providerKey }), eligibility: "eligible", selected: true }],
          }),
          findReusableCatalogSyncRun: async () => {
            throw reached;
          },
        } as never,
      });
      const error = await services
        .enqueueCatalogSyncRun({ scope, context: { tenantId: "tenant" } as never, ...choice })
        .catch((caught: unknown) => caught);
      expect(enqueueIntegrationJob).not.toHaveBeenCalled();
      return error === reached ? "started" : error;
    };
    const importAgainSince = "2026-12-28T10:00:00.000Z";

    it("refuses a provider that spends credits", async () => {
      await expect(start("scrydex", { importAgainSince })).resolves.toBeInstanceOf(CatalogSyncCreditLimitRequiredError);
    });

    it.each([
      ["a batch that applied its limit", "scrydex", { importAgainSince, creditLimitApplied: true as const }],
      ["a free provider", "tcgdex", { importAgainSince }],
      ["an ordinary sync, which skips what is imported", "scrydex", {}],
    ])("starts for %s", async (_case, providerKey, choice) => {
      await expect(start(providerKey, choice)).resolves.toBe("started");
    });
  });

  it("finds what was settled under a unit's own product form when the scope names none", () => {
    const unitKey = "scrydex:lorcana:set:reference-data";
    const [exact] = catalogSyncUnitScopeKeys({ ...scope, productForm: null }, unitKey);
    const settledAsSet = catalogSyncUnitScopeKeys({ ...scope, productForm: "set" }, unitKey);

    expect(settledAsSet).toHaveLength(1);
    expect(catalogSyncUnitScopeKeys({ ...scope, productForm: null }, unitKey)).toEqual([exact, ...settledAsSet]);
  });

  it("records the planned profile content digest when a child job settles", async () => {
    const { scopeSyncState, upserts } = runtime(childExecutionScope);
    const job = {
      jobId: "job_new",
      action: "import",
      syncRunId: "job_run",
      scope: childExecutionScope,
      result: null,
      startedAt: null,
      completedAt: null,
    } as unknown as SourceObservationIntegrationJob;

    await scopeSyncState.recordCatalogScopeSyncStateForChildJob({
      job,
      status: "completed",
      errorMessage: null,
      recordedAt: "2026-12-19T00:00:00.000Z",
    });

    expect(upserts).toHaveLength(1);
    expect(JSON.parse(String(upserts[0]?.[11]))).toEqual({ ...childExecutionScope, profileContentDigest: "corrected" });
  });

  it("carries the digest into the run snapshot so a content change starts a new run", () => {
    const preview = (digest: string) =>
      ({
        scope,
        units: [
          {
            ...unit(),
            eligibility: "eligible",
            selected: true,
            profileContentDigest: digest,
          },
        ],
      }) as unknown as CatalogSyncProviderParticipationPreview;
    const context = { tenantId: "tenant" } as never;
    const original = selectedCatalogSyncRunUnits(preview("original"));
    const corrected = selectedCatalogSyncRunUnits(preview("corrected"));

    expect(corrected[0]?.profileContentDigest).toBe("corrected");
    expect(catalogSyncRunIdempotencyKey(context, scope, corrected)).not.toBe(
      catalogSyncRunIdempotencyKey(context, scope, original),
    );
  });
});
