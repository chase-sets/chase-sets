import { describe, expect, it, vi } from "vitest";
import {
  CatalogSyncCreditLimitRequiredError,
  createCatalogScopeSyncStateRuntime,
  createCatalogSyncRunFanoutRuntime,
} from "./source-observation-catalog-sync-run-runtime";
import { catalogSyncUnitScopeKeys } from "./source-observation-settled-sync-units";
import {
  catalogScopeSyncStateDescriptor,
  catalogSyncRunIdempotencyKey,
  selectedCatalogSyncRunUnits,
} from "./source-observation-job-serialization";
import { computeCatalogSyncScopeKey } from "../../scope-sync-state/domain/state";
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

function runtime(storedChildExecutionScope: Record<string, string> | null) {
  const upserts: unknown[][] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO catalog_scope_sync_state")) {
        upserts.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM catalog_scope_sync_state")) {
        return {
          rows: storedChildExecutionScope
            ? [{ state: "settled", last_job_id: "job_prior", child_execution_scope: storedChildExecutionScope }]
            : [],
          rowCount: storedChildExecutionScope ? 1 : 0,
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

  describe("a sync of one set, which has no credit limit", () => {
    type Case = {
      /** The selected providers, and whether each one's unit is settled. */
      units: Readonly<Record<string, boolean>>;
      choice?: { importAgainSince?: string; creditLimitBatchId?: string };
      activeRun?: { syncRunId: string };
    };
    const start = async ({ units, choice, activeRun }: Case) => {
      const reached = new Error("reached the run");
      const enqueueRun = vi.fn().mockRejectedValue(reached);
      const enqueueIntegrationJob = vi.fn();
      const { services } = createCatalogSyncRunFanoutRuntime({
        catalogSyncRunStore: { enqueue: enqueueRun } as never,
        enqueueIntegrationJob,
        scopeSyncState: {
          previewCatalogSyncScope: async () => ({
            scope,
            startAllowed: true,
            blockers: [],
            units: Object.keys(units).map((providerKey) => ({
              ...unit({ providerKey }),
              eligibility: "eligible",
              selected: true,
            })),
          }),
          scopeHoldsConflicts: async () => false,
          resolveCatalogScopeSyncFastForwardJobId: async (
            _scopeKeys: readonly string[],
            selected: CatalogSyncRunSelectedUnitSnapshot,
          ) => (units[selected.providerKey] ? "job_prior" : null),
          findReusableCatalogSyncRun: async () => activeRun ?? null,
        } as never,
      });
      const outcome = await services
        .enqueueCatalogSyncRun({ scope, context: { tenantId: "tenant" } as never, ...choice })
        .catch((caught: unknown) => caught);
      expect(enqueueIntegrationJob).not.toHaveBeenCalled();
      expect(enqueueRun).toHaveBeenCalledTimes(outcome === reached ? 1 : 0);
      return outcome === reached ? "started" : outcome;
    };
    const importAgainSince = "2026-12-28T10:00:00.000Z";

    it.each<[string, Case]>([
      ["a first import", { units: { scrydex: false } }],
      ["a first import beside a free provider that is settled", { units: { tcgdex: true, scrydex: false } }],
      ["importing again", { units: { scrydex: false }, choice: { importAgainSince } }],
    ])("refuses %s that would spend credits, before a run or job exists", async (_case, input) => {
      await expect(start(input)).resolves.toBeInstanceOf(CatalogSyncCreditLimitRequiredError);
    });

    it.each<[string, Case]>([
      ["a sync that skips the settled unit that spends credits", { units: { scrydex: true, tcgdex: false } }],
      ["a free provider", { units: { tcgdex: false } }],
      ["a batch, which has a limit", { units: { scrydex: false }, choice: { creditLimitBatchId: "batch" } }],
      [
        "a batch that imports again under its limit",
        { units: { scrydex: false }, choice: { importAgainSince, creditLimitBatchId: "batch" } },
      ],
    ])("starts for %s", async (_case, input) => {
      await expect(start(input)).resolves.toBe("started");
    });

    it("answers a repeated start with the run already under way", async () => {
      const activeRun = { syncRunId: "job_active" };
      await expect(start({ units: { scrydex: false }, activeRun })).resolves.toBe(activeRun);
    });
  });

  it.each<[string, string, Record<string, string> | null, boolean, boolean]>([
    ["a unit that was never imported", "scrydex", null, true, true],
    ["a unit whose request changed since", "scrydex", { setId: "SV8" }, true, true],
    ["a settled unit", "scrydex", {}, true, false],
    ["a unit the page left out", "scrydex", null, false, false],
    ["a free provider that was never imported", "tcgdex", null, true, false],
  ])("says before a sync starts whether %s needs a credit limit", async (_case, provider, stored, selected, needs) => {
    const execution = { ...childExecutionScope, provider };
    const { scopeSyncState } = runtime(stored && { ...execution, profileContentDigest: "corrected", ...stored });
    const preview = {
      scope,
      units: [
        { ...unit({ providerKey: provider, childExecutionScope: execution }), eligibility: "eligible", selected },
      ],
    } as unknown as CatalogSyncProviderParticipationPreview;

    await expect(scopeSyncState.services.listCatalogSyncUnitsNeedingCreditLimit(preview)).resolves.toEqual(
      needs ? ["tcgdex-pokemon-card"] : [],
    );
  });

  it("finds what a batch settled from a set's own page, and the other way round", () => {
    const card = unit({
      providerKey: "scrydex",
      unitKey: "scrydex:one-piece:single-card:source-observation-import",
      childExecutionScope: { ...childExecutionScope, provider: "scrydex", language: "en" },
    });
    // The page names one form and a language. A batch names no form, and a language only when it was chosen.
    const page = { ...scope, productForm: "single-card", languageCode: "en" };
    const batch = { ...scope, productForm: null, languageCode: null };
    const written = (named: typeof page | typeof batch) =>
      computeCatalogSyncScopeKey(catalogScopeSyncStateDescriptor(named));

    for (const reader of [page, batch, { ...batch, languageCode: "en" }]) {
      const keys = catalogSyncUnitScopeKeys(reader, card);
      expect(keys).toContain(written(page));
      expect(keys).toContain(written(batch));
      expect(keys).not.toContain(written({ ...page, languageCode: "ja" }));
      expect(keys).not.toContain(written({ ...page, productForm: "sealed-product" }));
      expect(new Set(keys).size).toBe(keys.length);
    }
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
