import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type CertifiedSlab = Readonly<{ gradingCompany: string; certificationNumber: string }>;

/** A certification number as it is compared: without spaces, a leading # or a difference of case. */
export const certificationKeySql = (value: string) =>
  `regexp_replace(regexp_replace(upper(normalize(${value}, NFKC)), '\\s', '', 'g'), '^#', '')`;

/** Text such as "N/A" or "000" names no card. */
export const namesOneCard = (certificationNumber: string) => /[1-9]/u.test(certificationNumber);

/** Which of these certification numbers are on an item the account has in stock. */
export async function findCertifiedSlabs(
  db: PgQueryable,
  params: Readonly<{ accountId: string; certificationNumbers: readonly string[] }>,
): Promise<readonly CertifiedSlab[]> {
  if (!params.certificationNumbers.length) return [];
  const { rows } = await db.query<CertifiedSlab>(
    `SELECT DISTINCT item.graded_card->>'gradingCompany' AS "gradingCompany",wanted.number AS "certificationNumber"
     FROM unnest($2::text[]) AS wanted(number)
     JOIN inventory_items AS item ON item.account_id = $1 AND item.total_quantity > 0
       AND ${certificationKeySql("item.graded_card->>'certificationNumber'")} = ${certificationKeySql("wanted.number")}
     WHERE item.graded_card->>'gradingCompany' IS NOT NULL`,
    [params.accountId, [...new Set(params.certificationNumbers)]],
  );
  return rows;
}

/** The slabs of each certificate together, in the order certificates are locked in and the job records them. */
export async function groupByCertificate<Slab extends CertifiedSlab & Readonly<{ accountId: string }>>(
  db: PgQueryable,
  slabs: readonly Slab[],
): Promise<readonly (readonly Slab[])[]> {
  if (slabs.length < 2) return [slabs];
  // Sorted by the database, so the order and the comparison are the table's own.
  const { rows } = await db.query<{ slots: number[] }>(
    `SELECT array_agg(slot::int ORDER BY slot) AS slots
     FROM unnest($1::text[],$2::text[],$3::text[]) WITH ORDINALITY AS slab(account_id,company,number,slot)
     GROUP BY account_id,upper(company),${certificationKeySql("number")}
     ORDER BY account_id,upper(company),${certificationKeySql("number")}`,
    [
      slabs.map(({ accountId }) => accountId),
      slabs.map(({ gradingCompany }) => gradingCompany),
      slabs.map(({ certificationNumber }) => certificationNumber),
    ],
  );
  return rows.map(({ slots }) => slots.map((slot) => slabs[slot - 1]!));
}

/**
 * Makes the item the certificate's holder and keeps the certificate locked until the transaction ends. Answers with
 * the other items that may have it: the holder before, and those the stock list shows in stock, which is how an item
 * stored without a record is found.
 */
export async function holdCertificateInTransaction(
  db: PgQueryable,
  slab: CertifiedSlab & Readonly<{ accountId: string; itemId: string }>,
): Promise<readonly string[]> {
  const key = [slab.accountId, slab.gradingCompany, slab.certificationNumber];
  // An update that changes nothing still locks the row, and answers with what is stored.
  const { rows: held } = await db.query<{ item_id: string }>(
    `INSERT INTO inventory_certificate_holders AS holder (account_id,grading_company,certificate,item_id)
     VALUES ($1,upper($2::text),${certificationKeySql("$3::text")},$4)
     ON CONFLICT (account_id,grading_company,certificate) DO UPDATE SET item_id = holder.item_id
     RETURNING item_id`,
    [...key, slab.itemId],
  );
  await db.query(
    `UPDATE inventory_certificate_holders SET item_id = $4
     WHERE account_id = $1 AND grading_company = upper($2::text)
       AND certificate = ${certificationKeySql("$3::text")} AND item_id <> $4`,
    [...key, slab.itemId],
  );
  const { rows: listed } = await db.query<{ item_id: string }>(
    `SELECT item.item_id FROM inventory_items AS item
     WHERE item.account_id = $1 AND item.total_quantity > 0
       AND upper(item.graded_card->>'gradingCompany') = upper($2::text)
       AND ${certificationKeySql("item.graded_card->>'certificationNumber'")} = ${certificationKeySql("$3::text")}`,
    key,
  );
  return [...new Set([...held, ...listed].map((row) => row.item_id))].filter((itemId) => itemId !== slab.itemId);
}

const inStockCertificatesSql = `SELECT item.account_id,upper(item.graded_card->>'gradingCompany') AS grading_company,
    ${certificationKeySql("item.graded_card->>'certificationNumber'")} AS certificate,item.item_id,item.created_at
  FROM inventory_items AS item
  WHERE item.total_quantity > 0 AND item.graded_card->>'gradingCompany' IS NOT NULL
    AND item.graded_card->>'certificationNumber' IS NOT NULL
    AND item.graded_card->>'certificationNumber' ~ '[1-9]'`;

/**
 * Records a holder for up to `limit` certificates that are in stock without one, the oldest item first, and counts
 * the certificates that more than one item in stock carries. It changes no stock and may run any number of times.
 */
export async function recordHeldCertificates(db: PgQueryable, limit = 500) {
  const recorded = await db.query(
    `INSERT INTO inventory_certificate_holders (account_id,grading_company,certificate,item_id)
     SELECT DISTINCT ON (account_id,grading_company,certificate) account_id,grading_company,certificate,item_id
     FROM (${inStockCertificatesSql}) AS slab
     WHERE NOT EXISTS (SELECT 1 FROM inventory_certificate_holders AS holder
       WHERE holder.account_id = slab.account_id AND holder.grading_company = slab.grading_company
         AND holder.certificate = slab.certificate)
     ORDER BY account_id,grading_company,certificate,created_at,item_id
     LIMIT $1
     ON CONFLICT DO NOTHING
     RETURNING item_id`,
    [limit],
  );
  const twice = await db.query<{ accountId: string; gradingCompany: string; itemIds: string[]; total: number }>(
    `SELECT account_id AS "accountId",grading_company AS "gradingCompany",
       array_agg(item_id ORDER BY item_id) AS "itemIds",count(*) OVER ()::int AS total
     FROM (${inStockCertificatesSql}) AS slab
     GROUP BY account_id,grading_company,certificate
     HAVING count(*) > 1
     ORDER BY account_id,grading_company,certificate
     LIMIT 10`,
  );
  return {
    recorded: recorded.rows.length,
    heldTwice: twice.rows[0]?.total ?? 0,
    examples: twice.rows.map(({ accountId, gradingCompany, itemIds }) => ({ accountId, gradingCompany, itemIds })),
  };
}
