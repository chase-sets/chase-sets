import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  listAcceptedProviderScopeMappingsForProviders,
  type ProviderScopeMappingRow,
} from "../../../../provider-scope-mapping/read-model/queries";
import { catalogSyncAcceptedScopeMappingFromRow } from "../catalog-sync-scope-planner";
import { listNamedSets, namesSealedSet, sealedCoordinates } from "./sealed-request-coordinates";

/**
 * The accepted mappings that place Source Observations in a scope. A sealed product names its set in full
 * ("Magic 2011 (M11)") while its mapping holds TCGplayer's clean option name ("Magic 2011 M11"), so each
 * mapping that resolves to one listed set is also returned by that set's id, which the product carries.
 */
export async function listPlacingProviderScopeMappings(
  db: PgQueryable,
  providerKeys: readonly string[],
): Promise<readonly ProviderScopeMappingRow[]> {
  const rows = await listAcceptedProviderScopeMappingsForProviders(db, providerKeys);
  const sealed = rows
    .map((row) => ({ row, mapping: catalogSyncAcceptedScopeMappingFromRow(row) }))
    .filter(({ mapping }) => namesSealedSet(mapping));
  if (sealed.length === 0) return rows;
  const sets = await listNamedSets(
    db,
    sealed.map(({ mapping }) => mapping),
    { lock: false },
  );
  return [
    ...rows,
    ...sealed.flatMap(({ row, mapping }) => {
      const coordinates = sealedCoordinates(mapping, sets);
      return coordinates ? [{ ...row, set_id: String(coordinates.setNameId), set_name: null }] : [];
    }),
  ];
}
