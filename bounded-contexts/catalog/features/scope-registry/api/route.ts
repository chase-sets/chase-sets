import { authenticationRequiredResponse, forbiddenResponse } from "@chase-sets/http/responses";
import { Hono, type Context } from "hono";
import { t } from "../ui/localization/translator";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import type { CatalogScopeRegistryRuntimeDeps } from "./runtime";
import type { createCatalogScopeRegistryRuntime } from "./runtime";
import type {
  CatalogScopeRecordListParams,
  CatalogScopeRecordListFacets,
  CatalogScopeRecordRow,
} from "../read-model/queries";
import { catalogScopeProductDomains, catalogScopeRecordKinds } from "../domain/contract";
import type { CatalogLifecycleStatus } from "../../../support/runtime-support/common";
import {
  catalogScopePromotionReadiness,
  catalogScopeSyncFreshness,
  type CatalogScopePromotionReadiness,
  type CatalogScopeSyncFreshness,
} from "../domain/scope-row-status";
import type { CatalogAliasServices } from "../../alias-equivalence/api/runtime";
import type { CatalogScopeJourneyResponse } from "../ui/contracts";
import { readCatalogScopeJourney } from "./scope-journey";

const catalogLifecycleStatuses = [
  "draft",
  "active",
  "deprecated",
  "archived",
] as const satisfies readonly CatalogLifecycleStatus[];

const SCOPE_LIST_DEFAULT_LIMIT = 50;
const SCOPE_LIST_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// Catalog Scope Registry HTTP API
//
// The composition seam that makes canonical Scope Records reachable from the
// deployable. Read-only: the scope-first Catalog Home lists Scope Records, and
// Scope Detail reads one scope's language editions and journey. Every state
// change still flows through the owning feature's own aggregate (Catalog Alias
// for language-edition links); this route never accepts writes.
// ---------------------------------------------------------------------------

export type CatalogScopeRegistryRouteServices = Pick<
  ReturnType<typeof createCatalogScopeRegistryRuntime>,
  "getScopeRecord" | "listScopeRecords" | "countScopeCandidates"
>;

/** The Scope Record shape the browser receives: camelCase, JSON-safe. */
export type CatalogScopeRecordDetail = Readonly<{
  scopeRecordId: string;
  productDomain: string;
  scopeKind: string;
  referenceTypeKey: string;
  referenceRecordId: string;
  referenceRecordKey: string;
  name: string;
  parentScopeRecordId: string | null;
  productLineScopeRecordId: string | null;
  seriesScopeRecordId: string | null;
  releaseDate: string | null;
  officialSetCode: string | null;
  languageEditions: readonly string[];
  lifecycleStatus: string;
  updatedAt: string;
  /** API-owned promotion posture derived from `lifecycleStatus`. */
  promotionReadiness: CatalogScopePromotionReadiness;
  /** API-owned sync-freshness proxy: `updatedAt` within two weeks of the response's generation time. */
  syncFreshness: CatalogScopeSyncFreshness;
}>;

// `generatedAt` is the response's generation time; sync freshness is measured
// against it so every row in one response shares one clock.
export function scopeRecordDetailFromRow(row: CatalogScopeRecordRow, generatedAt: string): CatalogScopeRecordDetail {
  return {
    scopeRecordId: row.scope_record_id,
    productDomain: row.product_domain,
    scopeKind: row.scope_kind,
    referenceTypeKey: row.reference_type_key,
    referenceRecordId: row.reference_record_id,
    referenceRecordKey: row.reference_record_key,
    name: row.name,
    parentScopeRecordId: row.parent_scope_record_id,
    productLineScopeRecordId: row.product_line_scope_record_id,
    seriesScopeRecordId: row.series_scope_record_id,
    releaseDate: row.release_date,
    officialSetCode: row.official_set_code,
    languageEditions: normalizeLanguageEditions(row.language_editions),
    lifecycleStatus: row.lifecycle_status,
    updatedAt: row.updated_at,
    promotionReadiness: catalogScopePromotionReadiness(row.lifecycle_status),
    syncFreshness: catalogScopeSyncFreshness(row.updated_at, generatedAt),
  };
}

export function scopeRecordListParamsFromRecord(
  record: Readonly<Record<string, unknown>>,
): CatalogScopeRecordListParams {
  const text = (key: string) =>
    typeof record[key] === "string" && String(record[key]).trim() ? String(record[key]).trim() : undefined;
  return {
    limit: clampScopeListLimit(record.limit === undefined ? undefined : String(record.limit)),
    offset: clampScopeListOffset(record.offset === undefined ? undefined : String(record.offset)),
    search: text("search"),
    productDomain: matchEnum(text("productDomain"), catalogScopeProductDomains),
    scopeKind: matchEnum(text("scopeKind"), catalogScopeRecordKinds),
    lifecycleStatus: matchEnum(text("status"), catalogLifecycleStatuses),
    referenceRecordId: text("referenceRecordId"),
    languageEdition: text("languageEdition"),
  };
}

/** The canonical Scope Record list page the browser receives. */
export type CatalogScopeRecordListResponse = Readonly<{
  generatedAt: string;
  items: readonly CatalogScopeRecordDetail[];
  total: number;
  count: number;
  facets: CatalogScopeRecordListFacets;
}>;

export function catalogScopeRegistryRoutes(
  services: CatalogScopeRegistryRouteServices,
  getAliasReview?: CatalogAliasServices["getCatalogAliasReviewReadModel"],
) {
  const app = new Hono<CatalogAuthoringEnv>();

  // Scope-first landing (`GET /scope-records`): the canonical Scope Record list
  // that drives the scope-first Catalog Home. Read-only, filterable by product
  // domain / scope kind / lifecycle status / free-text, and paginated. Language
  // edition is a server-side filter over the canonical JSONB array, before
  // pagination and count. The response also carries a global observed facet.
  app.get("/", async (c) => {
    const permissionError = requireCatalogViewPermission(c);
    if (permissionError) {
      return permissionError;
    }

    const params = scopeRecordListParamsFromRecord(c.req.query());
    const { items, total, facets } = await services.listScopeRecords(params);
    const generatedAt = new Date().toISOString();
    const mapped = items.map((row) => scopeRecordDetailFromRow(row, generatedAt));

    return c.json<CatalogScopeRecordListResponse>({ generatedAt, items: mapped, total, count: mapped.length, facets });
  });

  app.get("/:id", async (c) => {
    const permissionError = requireCatalogViewPermission(c);
    if (permissionError) {
      return permissionError;
    }

    const scopeRecord = await services.getScopeRecord(c.req.param("id"));
    if (!scopeRecord) {
      return scopeRecordNotFound(c);
    }

    return c.json(scopeRecordDetailFromRow(scopeRecord, new Date().toISOString()));
  });

  // Scope Detail: the Scope Record with its language editions (each one's link
  // state and its pending and accepted alias candidates) and its journey, with
  // how many of its cards wait for review. A failed alias review read is
  // reported, not thrown.
  app.get("/:id/journey", async (c) => {
    const permissionError = requireCatalogViewPermission(c);
    if (permissionError) {
      return permissionError;
    }

    const scopeRecord = await services.getScopeRecord(c.req.param("id"));
    if (!scopeRecord) {
      return scopeRecordNotFound(c);
    }

    const generatedAt = new Date().toISOString();
    return c.json<CatalogScopeJourneyResponse>(
      await readCatalogScopeJourney({
        scope: scopeRecordDetailFromRow(scopeRecord, generatedAt),
        generatedAt,
        countCandidates: services.countScopeCandidates,
        getAliasReview,
      }),
    );
  });

  return app;
}

function scopeRecordNotFound(c: Context<CatalogAuthoringEnv>) {
  return c.json(
    {
      error: {
        code: "not_found",
        message: t("catalog.features.scopeRegistry.api.route.scope.record.not.found"),
      },
    },
    404,
  );
}

function matchEnum<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  const normalized = value?.trim();
  return normalized && (allowed as readonly string[]).includes(normalized) ? (normalized as T) : undefined;
}

function clampScopeListLimit(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) {
    return SCOPE_LIST_DEFAULT_LIMIT;
  }
  return Math.max(1, Math.min(parsed, SCOPE_LIST_MAX_LIMIT));
}

function clampScopeListOffset(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function requireCatalogViewPermission(c: Context<CatalogAuthoringEnv>) {
  const actor = c.get("actor");
  if (!actor) {
    return c.json(authenticationRequiredResponse(), 401);
  }
  if (!actor.permissions.includes("catalog.view")) {
    return c.json(forbiddenResponse(), 403);
  }
  return null;
}

function normalizeLanguageEditions(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

export type { CatalogScopeRegistryRuntimeDeps };
