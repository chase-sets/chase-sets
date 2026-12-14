import type { PgQueryable } from "@chase-sets/event-core-postgres";

type PostageSubjectAuthorityInput = Readonly<{
  subjectKind: "shipment" | "channel-fulfillment-record";
  subjectId: string;
  tenantId: string;
  sellerAccountId: string;
  resolvedAt: string;
}>;

export async function upsertPostageSubjectAuthority(db: PgQueryable, input: PostageSubjectAuthorityInput) {
  const authority =
    input.subjectKind === "shipment"
      ? {
          tableName: "fulfillment_shipment_tenant_resolutions",
          idColumn: "shipment_id",
        }
      : {
          tableName: "fulfillment_channel_fulfillment_record_tenant_resolutions",
          idColumn: "channel_fulfillment_record_id",
        };
  const identityMatches = `${authority.tableName}.tenant_id = EXCLUDED.tenant_id
                AND ${authority.tableName}.seller_account_id = EXCLUDED.seller_account_id`;
  const remainsAuthoritative = `${authority.tableName}.status = 'resolved'
                AND ${identityMatches}`;

  await db.query(
    `INSERT INTO ${authority.tableName} (
       ${authority.idColumn}, tenant_id, seller_account_id, status, reason_code, resolved_at
     ) VALUES ($1, $2, $3, 'resolved', 'authoritative-history', $4)
     ON CONFLICT (${authority.idColumn}) DO UPDATE
     SET status = CASE
           WHEN ${remainsAuthoritative}
           THEN 'resolved' ELSE 'quarantined' END,
         reason_code = CASE
           WHEN ${remainsAuthoritative}
           THEN 'authoritative-history' ELSE 'projection-identity-mismatch' END,
         resolved_at = CASE
           WHEN ${remainsAuthoritative}
           THEN EXCLUDED.resolved_at ELSE ${authority.tableName}.resolved_at END`,
    [input.subjectId, input.tenantId, input.sellerAccountId, input.resolvedAt],
  );
}
