import { extractIdFromStreamId } from "@chase-sets/event-core";
import {
  createProjectionHandlerSet,
  defineProjectorHandlers,
  type ProjectionHandlerSet,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { coerceLocalizedTextMap, resolveLocalizedTextMap } from "@chase-sets/localization";

const REFERENCE_RECORD_STREAM_PREFIX = "catalog.reference-record-";
/** Catalog keeps a set of cards under either type, by product line. */
const SET_TYPE_KEYS: ReadonlySet<unknown> = new Set(["expansion", "set"]);

type ReferenceRecordPayloads = Pick<
  ChaseSetsEventPayloads,
  | "catalog.reference-record.created"
  | "catalog.reference-record.revised"
  | "catalog.reference-record.published"
  | "catalog.reference-record.deprecated"
  | "catalog.reference-record.archived"
>;
type RecordEvent<TData = unknown> = Readonly<{
  streamId: string;
  streamVersion: number;
  data: TData;
  timing: Readonly<{ recordedAt: string }>;
}>;

/**
 * Mirrors Catalog's card sets: the name a card's subtitle starts with, the set's official code and its
 * languages. Any other reference record is kept without a code, so nothing finds it, but with its status: Catalog can
 * make a published record a set, or a set something else, without publishing it again. Each write leaves a later
 * version alone.
 */
export function buildInventoryCatalogCardSetProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const write = async (event: RecordEvent<ReferenceRecordPayloads["catalog.reference-record.revised"]>) => {
    const { typeKey, name, attributes } = event.data;
    const facts = SET_TYPE_KEYS.has(typeKey) ? attributes : null;
    const code = facts?.["official-set-code"];
    const languages = facts?.["language-editions"];
    await db.query(
      `INSERT INTO inventory_catalog_card_sets
         (reference_record_id, name, set_code, language_codes, status, last_stream_version, updated_at)
       VALUES ($1, $2, NULLIF(upper(btrim($3::text)), ''), $4::text[], 'draft', $5, $6)
       ON CONFLICT (reference_record_id) DO UPDATE SET
         name = EXCLUDED.name, set_code = EXCLUDED.set_code, language_codes = EXCLUDED.language_codes,
         last_stream_version = EXCLUDED.last_stream_version, updated_at = EXCLUDED.updated_at
       WHERE inventory_catalog_card_sets.last_stream_version < EXCLUDED.last_stream_version`,
      [
        extractIdFromStreamId(event.streamId, REFERENCE_RECORD_STREAM_PREFIX),
        resolveLocalizedTextMap(coerceLocalizedTextMap(name)),
        typeof code === "string" ? code : null,
        Array.isArray(languages) ? languages.filter((language) => typeof language === "string") : [],
        event.streamVersion,
        event.timing.recordedAt,
      ],
    );
  };
  const settle = (status: "active" | "deprecated" | "archived") => async (event: RecordEvent) => {
    await db.query(
      `UPDATE inventory_catalog_card_sets SET status = $2, last_stream_version = $3, updated_at = $4
       WHERE reference_record_id = $1 AND last_stream_version < $3`,
      [
        extractIdFromStreamId(event.streamId, REFERENCE_RECORD_STREAM_PREFIX),
        status,
        event.streamVersion,
        event.timing.recordedAt,
      ],
    );
  };
  return defineProjectorHandlers<ReferenceRecordPayloads>({
    "catalog.reference-record.created": write,
    "catalog.reference-record.revised": write,
    "catalog.reference-record.published": settle("active"),
    "catalog.reference-record.deprecated": settle("deprecated"),
    "catalog.reference-record.archived": settle("archived"),
  });
}

export function createInventoryCatalogCardSetProjector(db: PgQueryable): ProjectionHandlerSet {
  return createProjectionHandlerSet({
    projectionName: "inventory-catalog-card-set-projection",
    handlers: buildInventoryCatalogCardSetProjectionHandlers(db),
  });
}
