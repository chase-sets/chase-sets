import { fileURLToPath } from "node:url";
import {
  CatalogSourceOptionQueryRefusedError,
  readCatalogPrimaryWorkbenchDeferredSourceOptions,
  readCatalogPrimaryWorkbenchSurface,
  type CatalogPrimaryWorkbenchLifecycleImpacts,
  type CatalogPrimaryWorkbenchSurfaceKey,
  type CatalogPrimaryWorkbenchSurfaceSources,
} from "../api/admin/primary-workbench-surface-read";
import type {
  CatalogIntegrationControlPlaneOverview,
  CatalogMergeCandidateListItem,
  CatalogProviderProfileAuthoringModel,
  CatalogProviderProfileVersionReview,
  CatalogSyncProviderParticipationPreview,
  SourceObservationIntegrationOptionResponse,
  SourceObservationIntegrationScope,
  SourceObservationListItem,
  SourceObservationPromotionPreview,
} from "./contracts";

/** Where the native host's tests read what these tests write (`read-model/workbench-native/src/tests.rs`). */
export const nativeWorkbenchFile = (name: string) =>
  fileURLToPath(new URL(`../read-model/workbench-native/src/${name}`, import.meta.url));

/** What a page's sources answer; null for one that cannot be read. */
export type NativeWorkbenchSources = Readonly<{
  scopes: readonly SourceObservationIntegrationScope[] | null;
  profiles: readonly CatalogProviderProfileVersionReview[] | null;
  overview: CatalogIntegrationControlPlaneOverview | null;
  canManage: boolean;
  model: CatalogProviderProfileAuthoringModel | null;
  impacts: CatalogPrimaryWorkbenchLifecycleImpacts;
  /** What only the daily page reads; nothing is stored where it is left out. */
  daily?: Partial<NativeDailySources>;
  /** The kept lists of a provider's options, by their kind. */
  lists?: Readonly<Record<string, NativeOptionList>>;
}>;

type Option = SourceObservationIntegrationOptionResponse["items"][number];
/** A number stands for that many options, and null for a list that cannot be read. None is kept where it is left out. */
export type NativeOptionList = Readonly<{ items: readonly Option[] | number; isOld?: boolean }> | null;

export type NativeDailySources = Readonly<{
  observations: Readonly<{ items: readonly SourceObservationListItem[]; total: number }> | null;
  candidates: readonly CatalogMergeCandidateListItem[] | null;
  outcome: Awaited<ReturnType<CatalogPrimaryWorkbenchSurfaceSources["getPromotionOutcome"]>>;
  promotion: SourceObservationPromotionPreview | null;
  aliases: unknown;
  sync: CatalogSyncProviderParticipationPreview | null;
  limitedUnits: readonly string[] | null;
}>;

/** What a surface tells at an address, with what it asked its sources. Null where it cannot be told. */
export async function readNativeWorkbenchCase(
  surface: CatalogPrimaryWorkbenchSurfaceKey,
  location: string,
  known: NativeWorkbenchSources,
) {
  const asks: unknown[] = [];
  const read = <T>(items: readonly T[] | null) =>
    items ? Promise.resolve({ items, total: items.length, count: items.length }) : Promise.reject(new Error("Unread"));
  const sources = {
    canManageCatalog: known.canManage,
    listIntegrationScopes: (filter: unknown) => {
      asks.push(filter);
      return read(known.scopes);
    },
    listProviderProfiles: () => read(known.profiles),
    getControlPlaneOverview: () =>
      known.overview ? Promise.resolve(known.overview) : Promise.reject(new Error("Unread")),
    getProviderProfileAuthoringModel: (...of: readonly unknown[]) => {
      asks.push(of);
      return Promise.resolve(known.model);
    },
    getProviderProfileLifecycleImpact: (
      _provider: string,
      _version: string,
      _selector: unknown,
      operation: keyof CatalogPrimaryWorkbenchLifecycleImpacts,
    ) => {
      const impact = known.impacts[operation];
      return impact ? Promise.resolve(impact) : Promise.reject(new Error("Unread"));
    },
    ...dailySources(asks, known.daily ?? {}),
  } as unknown as CatalogPrimaryWorkbenchSurfaceSources;
  try {
    const { readModel, readModelFailures, catalogSyncScope, aliasReview } = await readCatalogPrimaryWorkbenchSurface(
      surface,
      new URL(location, "https://admin.example"),
      sources,
    );
    return { asks, readModel, readModelFailures, catalogSyncScope, aliasReview };
  } catch {
    return { asks, readModel: null, readModelFailures: null, catalogSyncScope: null, aliasReview: undefined };
  }
}

function dailySources(asks: unknown[], daily: Partial<NativeDailySources>) {
  const { observations = { items: [], total: 0 }, candidates = [], aliases = null, limitedUnits = [] } = daily;
  const told = <T>(name: string, asked: unknown, value: T | null | undefined) => {
    asks.push([name, asked]);
    return value === null || value === undefined ? Promise.reject(new Error("Unread")) : Promise.resolve(value);
  };
  return {
    listSourceObservations: (query: string) =>
      told("observations", query, observations && { ...observations, count: observations.items.length }),
    listMergeCandidates: (query: string) =>
      told(
        "candidates",
        query,
        candidates && { items: candidates, total: candidates.length, count: candidates.length },
      ),
    getPromotionOutcome: (jobId: string) => told("outcome", jobId, daily.outcome),
    previewPromotion: (input: unknown) => told("promotion", input, daily.promotion),
    getAliasReview: (input: unknown) => told("aliases", input, aliases),
    previewCatalogSyncScope: (scope: unknown) => told("sync", scope, daily.sync),
    listCatalogSyncUnitsNeedingCreditLimit: () => told("limits", null, limitedUnits),
  };
}

/** Longer values than this are told once, and by their number after that. */
const longest = 60;
export function once(value: unknown, known: Map<string, number>): unknown {
  const text = JSON.stringify(value) as string | undefined;
  if (text === undefined || text.length <= longest) return value;
  const number = known.get(text);
  if (number !== undefined) return `^${number}`;
  known.set(text, known.size);
  if (Array.isArray(value)) return value.map((item) => once(item, known));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, once(item, known)]));
}

const optionsOf = ({ items }: NonNullable<NativeOptionList>, queryKind: string): readonly Option[] =>
  typeof items === "number"
    ? Array.from({ length: items }, (_, index) => ({
        providerKey: "tcgdex",
        queryKind,
        value: `v${index}`,
        label: `Option ${index}`,
        description: null,
        parentValue: null,
        imageUrl: null,
        aliases: [],
        metadata: { index },
      }))
    : items;

/** The page of a kept list that a query asks for. */
function keptPage(query: string, lists: Readonly<Record<string, NativeOptionList>>) {
  const params = new URLSearchParams(query);
  const queryKind = params.get("queryKind")!;
  const list = lists[queryKind];
  if (list === null) throw new Error("Unread");
  if (list === undefined) {
    throw new CatalogSourceOptionQueryRefusedError(503, {
      error: {
        code: "catalog_provider_option_query_unavailable",
        message: "Provider option query cache is empty for cache-only mode.",
      },
    });
  }
  const { isOld = false } = list;
  const options = optionsOf(list, queryKind);
  const cursor = params.get("cursor");
  const limit = Number(params.get("limit"));
  const from = Number(cursor?.slice("offset:".length) ?? 0);
  const items = options.slice(from, from + limit);
  const next = from + items.length;
  const hasMore = next < options.length;
  return {
    items,
    total: options.length,
    count: items.length,
    page: { cursor, nextCursor: hasMore ? `offset:${next}` : null, limit, hasMore },
    cache: {
      status: isOld ? "stale" : "fresh",
      source: "cache",
      cacheKey: `sha256:${queryKind}`,
      fetchedAt: "2027-01-05T10:00:00.000Z",
      expiresAt: "2027-01-05T11:00:00.000Z",
      staleUntil: "2027-01-12T10:00:00.000Z",
      cacheOnly: true,
      forceRefresh: false,
      degraded: isOld,
      diagnostics: isOld
        ? [
            {
              code: "provider-option-query-stale-cache-used",
              severity: "warning",
              message: "cache-only",
              retryAfterSeconds: null,
            },
          ]
        : [],
    },
  };
}

/** What the lists of the daily page tell at an address, with how the first page of each was asked for. */
export async function readNativeWorkbenchOptionsCase(location: string, known: NativeWorkbenchSources) {
  const asks: string[] = [];
  const read = <T>(items: readonly T[] | null) =>
    items ? Promise.resolve({ items, total: items.length, count: items.length }) : Promise.reject(new Error("Unread"));
  const sources = {
    canManageCatalog: known.canManage,
    listIntegrationScopes: () => read(known.scopes),
    listProviderProfiles: () => read(known.profiles),
    getControlPlaneOverview: () =>
      known.overview ? Promise.resolve(known.overview) : Promise.reject(new Error("Unread")),
    queryIntegrationOptions: async (query: string) => {
      if (!new URLSearchParams(query).has("cursor")) asks.push(query);
      return Promise.resolve(keptPage(query, known.lists ?? {}));
    },
  } as unknown as CatalogPrimaryWorkbenchSurfaceSources;
  const url = new URL(location, "https://admin.example");
  try {
    return { asks, told: await readCatalogPrimaryWorkbenchDeferredSourceOptions(url, sources) };
  } catch {
    return { asks, told: null };
  }
}
