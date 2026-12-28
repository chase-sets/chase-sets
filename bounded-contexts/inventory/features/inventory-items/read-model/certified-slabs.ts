import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type CertifiedSlab = Readonly<{ gradingCompany: string; certificationNumber: string }>;

/** A certification number as it is compared: without spaces, a leading # or a difference of case. */
const certificationKeySql = (value: string) =>
  `regexp_replace(regexp_replace(upper(normalize(${value}, NFKC)), '\\s', '', 'g'), '^#', '')`;

/**
 * The slabs among the account's items with one of these certification numbers, also those sold out: a slab that was
 * sold and shows up again needs a look by the seller, not a second item.
 */
export async function findCertifiedSlabs(
  db: PgQueryable,
  params: Readonly<{ accountId: string; certificationNumbers: readonly string[] }>,
): Promise<readonly CertifiedSlab[]> {
  if (!params.certificationNumbers.length) return [];
  const { rows } = await db.query<CertifiedSlab>(
    `SELECT DISTINCT item.graded_card->>'gradingCompany' AS "gradingCompany",wanted.number AS "certificationNumber"
     FROM unnest($2::text[]) AS wanted(number)
     JOIN inventory_items AS item ON item.account_id = $1
       AND ${certificationKeySql("item.graded_card->>'certificationNumber'")} = ${certificationKeySql("wanted.number")}
     WHERE item.graded_card->>'gradingCompany' IS NOT NULL`,
    [params.accountId, [...new Set(params.certificationNumbers)]],
  );
  return rows;
}
