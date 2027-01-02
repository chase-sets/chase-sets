import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { cardProductUnits } from "../../../../operator-session/domain/extension/card-products/contract";
import { isCatalogObservationRequest } from "../../../../operator-session/domain/extension/protocol";
import { tcgplayerSetNameUnits } from "../../../../operator-session/domain/extension/set-names/contract";
import type { CatalogSyncAcceptedScopeMapping } from "../catalog-sync-scope-planner";
import { tcgplayerExtensionSealedProductUnitKeys } from "./adapter";

export function sealedRequestProductLine(unitKey: string): number | null {
  if (!tcgplayerExtensionSealedProductUnitKeys.some((key) => key === unitKey)) return null;
  return (
    tcgplayerSetNameUnits.find(({ unitKey: key }) => key === unitKey.replace(":sealed-product:", ":single-card:"))
      ?.productLineId ?? null
  );
}

/** The game of a unit whose cards the extension names, because their own source has no TCGplayer product id. */
export function cardRequestProductLine(unitKey: string): number | null {
  return cardProductUnits.find((unit) => unit.unitKey === unitKey)?.productLineId ?? null;
}

/** The game of a unit that asks the extension for one set's products, sealed or cards. */
export function setProductsRequestLine(unitKey: string): number | null {
  return sealedRequestProductLine(unitKey) ?? cardRequestProductLine(unitKey);
}

export type SealedRequestCoordinates = Readonly<{ productLineId: number; setNameId: number; searchName: string }>;

type SetNameRow = Readonly<{
  unit_key: string;
  external_id: string;
  label: string;
  product_line_id: string;
  set_name_id: string;
}>;

/** The sets TCGplayer lists now that any of these mappings may name, by clean name, full name or id. */
export async function listNamedSets(
  db: PgQueryable,
  mappings: readonly CatalogSyncAcceptedScopeMapping[],
  options: Readonly<{ lock: boolean }>,
): Promise<readonly SetNameRow[]> {
  const { rows } = await db.query<SetNameRow>(
    `SELECT unit_key, external_id, label, metadata->>'productLineId' AS product_line_id,
            metadata->>'setNameId' AS set_name_id
      FROM catalog_provider_scope_observations
     WHERE provider_key = 'tcgplayer' AND unit_key = ANY($1::text[]) AND scope_kind IN ('set', 'expansion')
       AND source_query_kind = 'set-names' AND language_code = 'en'
       AND parents = jsonb_build_array(metadata->>'productLineId')
       AND metadata->>'active' = 'true' AND metadata->>'grantId' IS NOT NULL
       AND metadata->>'cleanSetName' = external_id
       AND (external_id = ANY($2::text[]) OR label = ANY($2::text[]) OR metadata->>'setNameId' = ANY($3::text[]))${
         options.lock ? " FOR SHARE" : ""
       }`,
    [
      [...new Set(mappings.map((mapping) => mapping.unitKey))],
      [...new Set(mappings.flatMap((mapping) => mapping.setName || []))],
      [...new Set(mappings.flatMap((mapping) => mapping.setId || []))],
    ],
  );
  return rows;
}

export function namesSealedSet(mapping: CatalogSyncAcceptedScopeMapping): boolean {
  return namesSetOf(sealedRequestProductLine(mapping.unitKey), mapping);
}

// A mapping an operator typed names the set alone: its unit already says which game it is.
function namesSetOf(line: number | null, mapping: CatalogSyncAcceptedScopeMapping): boolean {
  return (
    line !== null &&
    (!mapping.productLineId || mapping.productLineId === String(line)) &&
    (!mapping.languageCode || mapping.languageCode === "en") &&
    ["accepted", "auto-accepted"].includes(mapping.reviewStatus) &&
    Boolean(mapping.setName || mapping.setId)
  );
}

export function sealedCoordinates(
  mapping: CatalogSyncAcceptedScopeMapping,
  sets: readonly SetNameRow[],
): SealedRequestCoordinates | null {
  const line = setProductsRequestLine(mapping.unitKey);
  const named = sets.filter(
    (set) =>
      set.unit_key === mapping.unitKey &&
      set.product_line_id === String(line) &&
      (!mapping.setName || set.external_id === mapping.setName || set.label === mapping.setName) &&
      (!mapping.setId || set.set_name_id === mapping.setId),
  );
  if (line === null || named.length !== 1 || !/^[1-9]\d{0,9}$/.test(named[0]!.set_name_id)) return null;
  const coordinates = {
    productLineId: line,
    setNameId: Number(named[0]!.set_name_id),
    searchName: named[0]!.label,
  };
  return isCatalogObservationRequest({
    kind: "sealed-products",
    requestId: "coordinate-check",
    expiresAt: "2000-01-01T00:00:00.000Z",
    ...coordinates,
  })
    ? coordinates
    : null;
}

export async function resolveSealedRequestCoordinates(
  db: PgQueryable,
  mapping: CatalogSyncAcceptedScopeMapping,
): Promise<SealedRequestCoordinates | null> {
  return namesSetOf(setProductsRequestLine(mapping.unitKey), mapping)
    ? sealedCoordinates(mapping, await listNamedSets(db, [mapping], { lock: true }))
    : null;
}
