import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { englishPrintWithRarity, englishSetIdsOf, type TcgdexPrint } from "../providers/tcgdex/english-print-rarity";

type StoredPrint = TcgdexPrint & Readonly<{ observationId: string; externalKey: string; sourceRecordHash: string }>;

export type EnglishPrintRarity = Readonly<{
  rarity: string;
  observationId: string;
  externalKey: string;
  sourceRecordHash: string;
}>;

const printColumns = `observation_id AS "observationId",
       external_key AS "externalKey",
       source_record_hash AS "sourceRecordHash",
       source_payload->>'id' AS "cardId",
       normalized->>'expansionId' AS "setId",
       source_payload->>'localId' AS "localId",
       source_payload#>'{set,cardCount,official}' AS "officialCount",
       source_payload#>'{set,cardCount,total}' AS "totalCount",
       source_payload->>'category' AS "category",
       source_payload->>'illustrator' AS "illustrator",
       normalized->>'rarity' AS "rarity",
       source_payload->'hp' AS "hp",
       source_payload->'retreat' AS "retreat",
       source_payload->'attacks' AS "attacks"`;

/**
 * The rarity of a Japanese TCGdex card that has none, from the stored English print of its artwork.
 * Null too when Catalog has not stored this very revision of the card yet; the next promotion asks again.
 */
export async function findEnglishPrintRarity(
  db: PgQueryable,
  card: Readonly<{ observationId: string; externalKey: string; sourceRecordHash: string }>,
): Promise<EnglishPrintRarity | null> {
  const setIds = englishSetIdsOf(card.externalKey);
  if (setIds.length === 0) return null;
  const own = await db.query<StoredPrint>(
    `SELECT ${printColumns}
     FROM catalog_source_observations
     WHERE observation_id = $1 AND source_record_hash = $2`,
    [card.observationId, card.sourceRecordHash],
  );
  if (!own.rows[0]) return null;
  // Every printing of a card is stored with the whole card; the one that keeps the card's own key speaks for it.
  const english = await db.query<StoredPrint>(
    `SELECT DISTINCT ON (source_payload->>'id') ${printColumns}
     FROM catalog_source_observations
     WHERE provider_key = 'tcgdex'
       AND language_code = 'en'
       AND status <> 'rejected'
       AND normalized->>'expansionId' = ANY($1::text[])
     ORDER BY source_payload->>'id', length(external_key), external_key`,
    [setIds],
  );
  const print = englishPrintWithRarity(own.rows[0], english.rows);
  if (!print?.rarity) return null;
  const { rarity, observationId, externalKey, sourceRecordHash } = print;
  return { rarity, observationId, externalKey, sourceRecordHash };
}
