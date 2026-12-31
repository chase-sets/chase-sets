import { vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type {
  CatalogSyncProviderParticipationPreview,
  CatalogSyncProviderParticipationUnit,
} from "../../source-observations/api/catalog-sync-scope-planner";
import {
  cacheKeyForProviderOptionQuery,
  type CatalogProviderOptionQueryCacheRecord,
  type CatalogProviderOptionQueryCacheStore,
  type CatalogProviderOptionQueryRequest,
} from "../../source-observations/api/providers/provider-option-query-cache";
import { readScrydexCountSource, scrydexCountQuery } from "../../source-observations/api/providers/scrydex/adapter";
import type { ScrydexCountEvidence, ScrydexCountQuery, ScrydexCountSource } from "../domain/count-acquisition";
import { createScopeSyncBatchPlanner } from "../api/planner";

type CountKind = ScrydexCountQuery["kind"];
export const countUnitKeys = [
  "scrydex:one-piece:set:reference-data",
  "scrydex:one-piece:single-card:source-observation-import",
  "scrydex:one-piece:sealed-product:source-observation-import",
] as const;
const countKindUnitKeys = { cards: countUnitKeys[1], sealed: countUnitKeys[2] } as const satisfies Record<
  CountKind,
  (typeof countUnitKeys)[number]
>;

// Synthetic fixture: one One Piece OP01 English scope and its three
// Scrydex units, read through the real count reader at one fixed instant.
export const countNow = "2026-10-13T08:04:10.000Z";
export const countScopeRecordId = "scope-synthetic-op01";
export const countContext: EventStoreContext = {
  tenantId: "tnt_synthetic_9584",
  audit: { performedByUserId: "usr_synthetic_9584", forAccountId: "acc_synthetic_9584" },
};
const profileKeys = {
  cards: "one-piece-card-print-source-observation",
  sealed: "one-piece-sealed-product-source-observation",
} as const satisfies Record<CountKind, string>;
const totals = { cards: 121, sealed: 7 } as const satisfies Record<CountKind, number>;

export function syntheticCountQuery(kind: CountKind): ScrydexCountQuery {
  return scrydexCountQuery({
    environment: "staging",
    accountRevision: "synthetic-revision",
    productDomain: "one-piece",
    profileKey: profileKeys[kind],
    profileVersion: "2026.06.22",
    unitKey: countKindUnitKeys[kind],
    kind,
    languageCode: "en",
    parentValue: "OP01",
  });
}

export function pageOneEvidence(kind: CountKind, overrides: Partial<ScrydexCountEvidence> = {}) {
  return {
    query: syntheticCountQuery(kind),
    validationKind: "page-1-count",
    sourceId: `synthetic-${kind}-debit`,
    totalCount: totals[kind],
    pageSize: 100,
    returnedPage: 1,
    returnedItemCount: Math.min(totals[kind], 100),
    observedAt: "2026-10-13T08:03:01.500Z",
    expiresAt: "2026-10-13T08:18:01.500Z",
    ...overrides,
  } satisfies ScrydexCountEvidence;
}

// An option-query cache record the reader accepts as complete for `kind`.
export function completeCacheRecord(kind: CountKind, fetchedAt: string): CatalogProviderOptionQueryCacheRecord {
  const query = syntheticCountQuery(kind);
  const request: CatalogProviderOptionQueryRequest = {
    providerKey: "scrydex",
    profileKey: query.profileKey,
    profileVersion: query.profileVersion,
    ingestionUnitKey: query.unitKey,
    queryKind: kind === "sealed" ? "sealed-products" : "cards",
    languageCode: "en",
    parentValue: "OP01",
  };
  const expiresAt = new Date(Date.parse(fetchedAt) + 900_000).toISOString();
  return {
    cacheKey: cacheKeyForProviderOptionQuery(request),
    providerKey: "scrydex",
    profileKey: query.profileKey,
    profileVersion: query.profileVersion,
    ingestionUnitKey: query.unitKey,
    queryKind: request.queryKind,
    languageCode: "en",
    parentValue: "OP01",
    items: Array.from({ length: totals[kind] }, (_, index) => ({
      providerKey: "scrydex",
      queryKind: request.queryKind,
      value: `synthetic-${index}`,
      label: "synthetic",
      description: null,
      parentValue: "OP01",
      imageUrl: null,
      aliases: [],
      metadata: {},
    })),
    fetchedAt,
    expiresAt,
    staleUntil: expiresAt,
    diagnosticCode: null,
    diagnosticText: null,
    itemCount: totals[kind],
    totalCount: totals[kind],
    pageSize: 100,
  };
}

// The real reader over synthetic count evidence and cache records. `read` lets a
// hostile case replace one unit's read; by default every unit reads once.
export function createCountReaderFixture(
  input: {
    counts?: Partial<Record<CountKind, unknown>>;
    caches?: Partial<Record<CountKind, CatalogProviderOptionQueryCacheRecord>>;
  } = {},
) {
  const counts = input.counts ?? { cards: pageOneEvidence("cards"), sealed: pageOneEvidence("sealed") };
  const now = vi.fn(() => new Date(countNow));
  const countReader = { read: vi.fn(async (query: ScrydexCountQuery) => (counts[query.kind] ?? null) as never) };
  const cacheStore: CatalogProviderOptionQueryCacheStore = {
    read: vi.fn(async (request) => input.caches?.[request.queryKind === "cards" ? "cards" : "sealed"] ?? null),
    write: vi.fn(async () => {
      throw new Error("The count reader fixture never writes.");
    }),
  };
  const options = { now, countReader, cacheStore };
  return { now, countReader, cacheStore, read: (query: ScrydexCountQuery) => readScrydexCountSource(query, options) };
}

type UnitRead = (kind: CountKind) => Promise<ScrydexCountSource | null>;

// The real batch planner over that scope. Its scope preview stands in for
// adapter planning and estimates each count unit from `readUnit`.
export function createCountPlannerFixture(readUnit: UnitRead, mappingVersion?: { value: string }) {
  // node-postgres returns timestamptz columns as Date, whatever the row type says.
  const record = {
    scope_record_id: countScopeRecordId,
    product_domain: "one-piece",
    scope_kind: "set",
    lifecycle_status: "active",
    updated_at: new Date("2026-10-13T07:00:00.000Z"),
  };
  const mappings = countUnitKeys.map((unitKey, index) => ({
    mapping_id: `mapping-synthetic-${index}`,
    scope_record_id: countScopeRecordId,
    provider_key: "scrydex",
    unit_key: unitKey,
    product_line_id: null,
    series_id: null,
    set_id: "OP01",
    set_name: "Synthetic Romance Dawn",
    review_status: "accepted",
    updated_at: new Date("2026-10-13T07:00:00.000Z"),
  }));
  const db: PgQueryable = {
    async query<Row>(sql: string) {
      // Keep the legacy Date controls; boundary tests supply a stored SQL version.
      const projected = sql.includes(
        `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`,
      );
      return {
        rows: (sql.includes("catalog_scope_records")
          ? [record]
          : mappings.map((mapping) => ({
              ...mapping,
              updated_at: mappingVersion
                ? projected
                  ? mappingVersion.value
                  : new Date(mappingVersion.value)
                : mapping.updated_at,
            }))) as Row[],
      };
    },
  };
  const previewCatalogSyncScope = vi.fn<Parameters<typeof createScopeSyncBatchPlanner>[0]["previewCatalogSyncScope"]>(
    async ({ scope, acceptedScopeMappings }) => {
      const units: CatalogSyncProviderParticipationUnit[] = [];
      for (const unitKey of countUnitKeys) {
        const kind = (Object.keys(countKindUnitKeys) as CountKind[]).find(
          (candidate) => countKindUnitKeys[candidate] === unitKey,
        );
        const source = kind && acceptedScopeMappings?.length ? await readUnit(kind) : null;
        const estimatedRequestCount = kind
          ? source
            ? Math.max(1, Math.ceil(source.totalCount / source.pageSize))
            : null
          : 1;
        units.push({
          providerKey: "scrydex",
          unitKey,
          profileKey: kind ? profileKeys[kind] : "one-piece-set-reference-data",
          profileVersion: "2026.06.22",
          displayName: "Synthetic unit",
          role: kind ? "primary-source-observation" : "reference-data",
          requirement: "required",
          eligibility: "eligible",
          defaultSelected: true,
          selected: true,
          childExecutionScope: null,
          estimate: {
            ...(source ? { countSource: source } : {}),
            targetCount: source?.totalCount ?? null,
            requestStrategy: "bulk-first",
            estimatedRequestCount,
            estimateState: estimatedRequestCount === null ? "estimate-unavailable" : "estimated",
            estimateReason: null,
            usageCheckState: "checked",
            transportSteps: [],
          },
          blockers: [],
          explanation: "synthetic-explanation-marker",
        });
      }
      return {
        previewVersion: "catalog-sync-provider-participation-preview-v1",
        scope,
        status: "ready",
        startAllowed: true,
        units,
        estimate: {
          totalEstimatedRequestCount: units.reduce(
            (total, unit) => total + (unit.estimate.estimatedRequestCount ?? 0),
            0,
          ),
          estimateState: "estimated",
          estimateReason: null,
          creditConsumingProviders: [],
        },
        blockers: [],
        explanation: "synthetic-explanation-marker",
      } satisfies CatalogSyncProviderParticipationPreview;
    },
  );
  const planner = createScopeSyncBatchPlanner({ db, previewCatalogSyncScope, now: () => countNow });
  const input = {
    selection: { mode: "ids" as const, scopeRecordIds: [countScopeRecordId] },
    budget: { creditedProviderRequestLimits: { scrydex: 10 } },
    context: countContext,
  };
  return { planner, input, previewCatalogSyncScope, db };
}
