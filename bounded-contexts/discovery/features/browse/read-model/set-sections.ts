import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { SET_LIKE_REFERENCE_TYPE_KEYS, type ReferenceRecordRef } from "../../../support/item-support/reference-records";

/** A gallery or the like that was printed as part of a release, with numbers and rarities of its own. */
export type DiscoverySetSection = Readonly<{ slug: string; name: string; item_count: number }>;

/** The release a section is part of. */
export type DiscoverySetRelease = Readonly<{ slug: string; name: string }>;

export type DiscoverySetSections = Readonly<{
  /** Null on the page of the release itself. */
  release: DiscoverySetRelease | null;
  sections: readonly DiscoverySetSection[];
}>;

/** How Catalog says that a set is a section of another. The items of both are found under the release. */
const SECTION_OF = "section-of";

const RELEASE_AND_SECTIONS = `SELECT record.reference_record_id, record.slug, record.name,
       CASE WHEN record.reference_record_id = $1 THEN 0 ELSE (
         SELECT count(*)::int
         FROM discovery_search_items
         WHERE status = 'active'
           AND discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId')
               && ARRAY[length(record.type_key) || ':' || record.type_key || lower(record.reference_record_id)]
       ) END AS items
     FROM discovery_search_catalog_reference_records AS record
     WHERE record.status = 'active' AND record.slug <> '' AND record.type_key = ANY($2::text[])
       AND (
         record.reference_record_id = $1
         OR record.relationships @> jsonb_build_array(
           jsonb_build_object('relationshipType', '${SECTION_OF}', 'referenceId', $1::text))
       )
     ORDER BY record.name, record.reference_record_id`;

type SectionRow = Readonly<{ reference_record_id: string; slug: string; name: string; items: number }>;

/** The sections of a release, asked of the release or of one of them. */
export async function readSetSections(
  db: PgQueryable,
  referenceId: string,
  reference: ReferenceRecordRef | null,
): Promise<DiscoverySetSections> {
  const releaseId =
    reference?.relationships.find(({ relationshipType }) => relationshipType === SECTION_OF)?.referenceId ??
    referenceId;
  const { rows } = await db.query<SectionRow>(RELEASE_AND_SECTIONS, [releaseId, [...SET_LIKE_REFERENCE_TYPE_KEYS]]);
  const release = rows.find((row) => row.reference_record_id === releaseId);
  if (!release) return { release: null, sections: [] };
  return {
    release: releaseId === referenceId ? null : { slug: release.slug, name: release.name },
    sections: rows
      .filter((row) => row !== release)
      .map((row) => ({ slug: row.slug, name: sectionName(row.name, release.name), item_count: row.items })),
  };
}

/** "Galarian Gallery" of "Crown Zenith Galarian Gallery", beside its release's name. */
function sectionName(name: string, release: string): string {
  const own = name.startsWith(release) ? name.slice(release.length) : "";
  return /^(?:: | - | )(\S.*)$/s.exec(own)?.[1] ?? name;
}
