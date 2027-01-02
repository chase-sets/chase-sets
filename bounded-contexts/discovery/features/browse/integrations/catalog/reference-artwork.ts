import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** A picture of Catalog's own, with its size, so that a page can keep its place while it loads. */
export type DiscoveryReferencePicture = Readonly<{ url: string; width: number; height: number }>;

/** The logos and symbols of sets and games. A Reference Record without either has no row. */
export const discoveryReferenceArtworkSchemaSql = `CREATE TABLE IF NOT EXISTS discovery_reference_artwork (
  reference_record_id text PRIMARY KEY,
  logo jsonb NULL,
  symbol jsonb NULL
);`;

type ReferenceArtworkSetData = Readonly<{
  referenceRecordId: string;
  logo: DiscoveryReferencePicture | null;
  symbol: DiscoveryReferencePicture | null;
}>;

/** Only what a page shows: where a picture came from stays in Catalog. */
function shown(picture: DiscoveryReferencePicture | null): string | null {
  if (!picture) return null;
  const { url, width, height } = picture;
  return JSON.stringify({ url, width, height });
}

export function buildDiscoveryReferenceArtworkProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "catalog.reference-artwork.set": async (event, context) => {
      const { referenceRecordId, logo, symbol } = event.data as ReferenceArtworkSetData;
      await resolveProjectionDb(context, db).query(
        `INSERT INTO discovery_reference_artwork (reference_record_id, logo, symbol)
         VALUES ($1, $2::jsonb, $3::jsonb)
         ON CONFLICT (reference_record_id) DO UPDATE SET logo = EXCLUDED.logo, symbol = EXCLUDED.symbol`,
        [referenceRecordId, shown(logo), shown(symbol)],
      );
    },
  };
}
