import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import type { CatalogScopeRecordRow } from "../../scope-registry/read-model/queries";
import {
  previewCatalogSyncProviderParticipation,
  type CatalogSyncProviderParticipationPreview,
} from "../../source-observations/api/catalog-sync-scope-planner";
import { unitKeyForCatalogProviderProfileVersion } from "../../source-observations/api/governance/catalog-integration-impact-analysis";
import { ProviderAdapterRegistry } from "../../source-observations/api/provider-adapters/registry";
import { catalogProviderIntegrationProfileVersions } from "../../source-observations/api/provider-integration-profiles";
import { createLorcanajsonProviderAdapter } from "../../source-observations/api/providers/lorcanajson/adapter";
import { createMtgjsonProviderAdapter } from "../../source-observations/api/providers/mtgjson/adapter";
import { createScryfallProviderAdapter } from "../../source-observations/api/providers/scryfall/adapter";
import { createScrydexOnePieceProviderAdapter } from "../../source-observations/api/providers/scrydex/adapter";
import { createTcgdexProviderAdapter } from "../../source-observations/api/providers/tcgdex/adapter";
import { createTcgplayerProviderAdapter } from "../../source-observations/api/providers/tcgplayer/adapter";
import type { CatalogProviderIntegrationProfileVersionReader } from "../../source-observations/api/source-observation-runtime-contracts";
import { createScopeSyncBatchPlanner } from "./planner";
import { parsePreviewRequest } from "./route";

// The native host previews a batch from the plans of its scopes. Its tests hold it to these cases: what was sent, the
// plans, and what the planner makes of them.
const now = "2027-01-06T07:08:09.010Z";
const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const file = fileURLToPath(
  new URL("../../../support/authoring-support/catalog-providers-api/src/batch/cases.ndjson", import.meta.url),
);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
  vi.stubGlobal("fetch", () => {
    throw new Error("a plan asks nobody");
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const units = {
  tcgdex: "tcgdex:pokemon:single-card:source-observation-import",
  names: "tcgplayer:pokemon:single-card:source-observation-import",
  sealed: "tcgplayer:pokemon:sealed-product:source-observation-import",
  scrydex: "scrydex:one-piece:single-card:source-observation-import",
  boxes: "scrydex:one-piece:sealed-product:source-observation-import",
  lorcana: "lorcanajson:lorcana:single-card:source-observation-import",
};
const profiles = catalogProviderIntegrationProfileVersions.filter((version) =>
  Object.values(units).includes(unitKeyForCatalogProviderProfileVersion(version)),
);

const changed = new Date("2026-12-30T10:11:12.345Z");
/** The driver tells a time of a record as a Date, whatever the row type says. */
const record = (id: string, own: object = {}) =>
  ({
    ...{ scope_record_id: id, scope_kind: "set", product_domain: "pokemon", lifecycle_status: "active" },
    ...{ updated_at: changed, ...own },
  }) as unknown as CatalogScopeRecordRow;
const mapping = (scope: string, unit: string, own: object = {}) =>
  ({
    ...{ scope_record_id: scope, provider_key: unit.trim().split(":")[0], unit_key: unit },
    ...{ product_line_id: null, series_id: null, set_id: "base1", set_name: "Base Set", language_coordinates: [] },
    ...{ mapping_id: `mapping-${scope}-${unit.trim()}`, review_status: "accepted" },
    ...{ updated_at: "2026-12-30T10:11:12.345678Z", disposition: null, disposition_reason: null, ...own },
  }) as unknown as ProviderScopeMappingRow;
const nothing = { disposition: "no-equivalent", disposition_reason: "Not sold there.", set_id: null, set_name: null };

type Case = Readonly<{
  sent: unknown;
  records?: readonly CatalogScopeRecordRow[];
  mappings?: readonly ProviderScopeMappingRow[];
  /** What Scrydex says of the credits, and how many cards it counts of a set. */
  usage?: "checked" | "unknown";
  counted?: number | null;
}>;
const ids = (...scopeRecordIds: string[]) => ({ mode: "ids", scopeRecordIds });
const matching = (query: unknown) => ({ mode: "matching-scope", query });
const onePiece = { product_domain: "one-piece" };
const paid = {
  records: [record("op_1", onePiece), record("op_2", onePiece)],
  mappings: ["op_1", "op_2"].flatMap((id) => [
    mapping(id, units.scrydex, { set_id: "OP01", set_name: "Romance Dawn" }),
    mapping(id, units.boxes, { set_id: "OP01", set_name: "Romance Dawn" }),
  ]),
};
const base = { records: [record("base")], mappings: [mapping("base", units.tcgdex)] };

const cases: Readonly<Record<string, Case>> = {
  "nothing chosen": { sent: { selection: ids() } },
  "ids with blanks, twice and out of order": {
    sent: { selection: ids(" scope_b ", "scope_a", "scope_B", "scope-10", "scope_a"), budget: null },
    records: ["scope-10", "scope_B", "scope_a", "scope_b"].map((id) => record(id)),
    mappings: ["scope-10", "scope_B", "scope_a", "scope_b"].map((id) => mapping(id, units.tcgdex)),
  },
  "one set that is ready": { ...base, sent: { selection: ids("base") } },
  "the same again": { ...base, sent: { selection: ids("base"), importAgain: true } },
  "a whole game in a language": {
    ...base,
    sent: { selection: matching({ productDomain: " Pokemon ", scopeKind: "set", languageCode: "EN" }) },
  },
  everything: {
    records: [
      ...base.records,
      record("line", { scope_kind: "product-line" }),
      record("mtg-line", { scope_kind: "product-line", product_domain: "magic" }),
      record("chess", { product_domain: "chess" }),
      record("old", { lifecycle_status: "retired" }),
      record("unmapped"),
      record("lorcana", { product_domain: "lorcana", scope_kind: "expansion" }),
    ],
    mappings: [
      ...base.mappings,
      mapping("base", units.names, { product_line_id: "3", review_status: "auto-accepted" }),
      mapping("base", ` ${units.sealed} `, { product_line_id: "3" }),
      mapping("line", units.sealed, { product_line_id: "3", set_id: null, set_name: null }),
      mapping("lorcana", units.lorcana, { set_id: "7", set_name: "Archazia's Island" }),
      mapping("old", units.tcgdex),
    ],
    sent: { selection: matching({ productDomain: "", scopeKind: null, languageCode: 7 }) },
  },
  "sets that no provider has": {
    records: [record("none"), record("some"), record("odd"), record("retired", { lifecycle_status: "retired" })],
    mappings: [
      mapping("none", units.tcgdex, nothing),
      mapping("none", ` ${units.names}`, nothing),
      mapping("some", units.tcgdex),
      mapping("some", units.names, nothing),
      mapping("odd", units.names, nothing),
      mapping("retired", units.tcgdex, nothing),
    ],
    sent: { selection: matching(null) },
  },
  "only a set that no provider has": {
    records: [record("none")],
    mappings: [mapping("none", units.tcgdex, nothing)],
    sent: { selection: ids("none", "gone") },
  },
  "paid sets without a limit": { ...paid, usage: "checked", counted: 251, sent: { selection: matching({}) } },
  "paid sets within the limit": {
    ...paid,
    ...{ usage: "checked", counted: 251 },
    sent: { selection: matching({}), budget: { creditedProviderRequestLimits: { scrydex: 10 } } },
  },
  "paid sets over the limit": {
    ...paid,
    ...{ usage: "checked", counted: 251 },
    sent: { selection: matching([]), budget: { creditedProviderRequestLimits: { " Scrydex": 8, 10: 0, 9: 4 } } },
  },
  "paid sets that nobody counted": {
    ...paid,
    ...{ usage: "checked", counted: null },
    sent: { selection: matching({}), budget: { creditedProviderRequestLimits: { scrydex: 1000000 } } },
  },
  "paid sets without word of the credits": {
    ...paid,
    ...{ usage: "unknown", counted: 3 },
    sent: { selection: matching({}), budget: { creditedProviderRequestLimits: {}, maxScopesPerTurn: 25 } },
  },
  "more requests than a provider may get": {
    ...paid,
    ...{ usage: "checked", counted: 501 },
    sent: {
      selection: matching({}),
      budget: {
        ...{ defaultProviderConcurrency: 20, providerFailureThreshold: 100, unknown: "x" },
        providerConcurrency: { scrydex: 2, Tcgdex: 1, zeta: 20, ötö: 3, 2: 1 },
        providerRequestLimits: { scrydex: 1, tcgdex: 0 },
        creditedProviderRequestLimits: { tcgdex: 0 },
      },
    },
  },
  "no selection": { sent: {} },
  "a list as selection": { sent: { selection: [] } },
  "another mode": { sent: { selection: { mode: "all" } } },
  "ids that are none": { sent: { selection: { mode: "ids", scopeRecordIds: "base" } } },
  "an id that is blank": { sent: { selection: ids("base", " ") } },
  "another kind": { sent: { selection: matching({ scopeKind: "catalog-item" }) } },
  "importing again by a word": { sent: { selection: ids("base"), importAgain: "true" } },
  "no turn": { ...base, sent: { selection: ids("base"), budget: { maxScopesPerTurn: 0 } } },
  "half a request": { ...base, sent: { selection: ids("base"), budget: { providerFailureThreshold: 1.5 } } },
  "a threshold of null": { ...base, sent: { selection: ids("base"), budget: { providerFailureThreshold: null } } },
  "a limit that is text": {
    ...base,
    sent: { selection: ids("base"), budget: { providerRequestLimits: { tcgdex: "3" } } },
  },
  "limits as a word": { ...base, sent: { selection: ids("base"), budget: { providerRequestLimits: "3" } } },
  "limits as a list": { ...base, sent: { selection: ids("base"), budget: { providerRequestLimits: [3, 0] } } },
  "a body that is a list": { sent: [] },
};

async function told({ sent, records = [], mappings = [], usage = "unknown", counted = null }: Case) {
  const unused = async () => {
    throw new Error("not read for a plan");
  };
  const registry = new ProviderAdapterRegistry([
    createTcgdexProviderAdapter({ loadActiveProfileVersion: unused }),
    createTcgplayerProviderAdapter({ loadProfileVersions: unused }),
    createMtgjsonProviderAdapter(),
    createLorcanajsonProviderAdapter(),
    createScryfallProviderAdapter(),
    createScrydexOnePieceProviderAdapter({
      now: () => new Date(now),
      profileVersions: {
        listProfileVersions: async () => profiles.filter((one) => one.providerKey === "scrydex"),
      } as unknown as CatalogProviderIntegrationProfileVersionReader,
      countReader: {
        read: async (query) => {
          const pageSize = query.kind === "sealed" ? 100 : 250;
          return counted === null
            ? null
            : {
                ...{ query, validationKind: "page-1-count", sourceId: query.unitKey, totalCount: counted, pageSize },
                ...{ returnedPage: 1, returnedItemCount: Math.min(counted, pageSize) },
                ...{ observedAt: "2027-01-06T07:00:00.000Z", expiresAt: "2027-01-06T07:15:00.000Z" },
              };
        },
      },
    }),
  ]);
  const needed: Record<string, readonly string[]> = {};
  const planned: Record<string, { scope: unknown; plan: CatalogSyncProviderParticipationPreview }> = {};
  const planner = createScopeSyncBatchPlanner({
    db: {
      query: async (sql: string) => ({
        rows: sql.includes("FROM catalog_scope_records") ? records : mappings,
      }),
    } as unknown as PgQueryable,
    now: () => now,
    previewCatalogSyncScope: async (input) => {
      const plan = await previewCatalogSyncProviderParticipation({
        scope: input.scope,
        acceptedScopeMappings: input.acceptedScopeMappings ?? [],
        providerProfileVersions: profiles,
        providerAdapterRegistry: registry,
      });
      const id = input.scope.reference.scopeRecordId;
      if (!input.includeOperationalGates) {
        needed[id] = plan.units.filter((unit) => unit.requirement === "required").map((unit) => unit.unitKey);
        return plan;
      }
      const of = plan.units.map((unit) =>
        unit.estimate.usageCheckState ? { ...unit, estimate: { ...unit.estimate, usageCheckState: usage } } : unit,
      ) as typeof plan.units;
      planned[id] = { scope: input.scope, plan: { ...plan, units: of } };
      return planned[id].plan;
    },
  });
  try {
    const { preview, plans } = await planner.resolve({ ...parsePreviewRequest(sent), context });
    // The plan of each scope is told once.
    return { needed, planned, preview, plans: plans.map(({ participationPreview: _, ...plan }) => plan) };
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

it("gives the native host what the planner makes of a batch, one case a line", async () => {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const [name, one] of Object.entries(cases)) {
    const says = await told(one);
    if (says.preview) for (const blocker of says.preview.blockers) seen.add(blocker.code);
    const { sent, records = [], mappings = [] } = one;
    lines.push(JSON.stringify({ name, sent, records, mappings, ...says }));
  }
  expect([...seen].sort()).toEqual([
    "credited-provider-budget-exceeded",
    "credited-provider-estimate-unavailable",
    "empty-selection",
    "mapping-missing",
    "provider-request-budget-exceeded",
    "scope-inactive",
    "scope-planning-blocked",
  ]);
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(path.normalize(file));
});
