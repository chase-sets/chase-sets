import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogScopeProductDomain, CatalogScopeRecordKind } from "../../scope-registry/domain/contract";

export type UnprojectedAcceptedScopeRow = Readonly<{
  accepted_scope_record_id: string;
  product_domain: CatalogScopeProductDomain;
  scope_kind: CatalogScopeRecordKind;
}>;

export async function listScopeRecordProposalNames(
  db: PgQueryable,
  proposalIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const result = await db.query<{ proposal_id: string; name: string }>(
    "SELECT proposal_id, name FROM catalog_scope_record_proposals WHERE proposal_id = ANY($1::text[])",
    [proposalIds],
  );
  return new Map(result.rows.map((row) => [row.proposal_id, row.name]));
}

/**
 * Scope Records that accepted proposals resolved to and that one of the two
 * read models does not show yet. Acceptance writes the proposal row itself, so
 * this list is complete the moment an acceptance returns.
 */
export async function listUnprojectedAcceptedScopes(db: PgQueryable): Promise<readonly UnprojectedAcceptedScopeRow[]> {
  const result = await db.query<UnprojectedAcceptedScopeRow>(
    `SELECT DISTINCT proposals.accepted_scope_record_id, proposals.product_domain, proposals.scope_kind
     FROM catalog_scope_record_proposals proposals
     WHERE proposals.review_status = 'accepted'
       AND proposals.accepted_scope_record_id IS NOT NULL
       AND (
         NOT EXISTS (
           SELECT 1 FROM catalog_scope_records scopes
           WHERE scopes.scope_record_id = proposals.accepted_scope_record_id
         )
         OR NOT EXISTS (
           SELECT 1 FROM catalog_reference_records records
           WHERE records.reference_record_id = proposals.accepted_scope_record_id
         )
       )
     ORDER BY proposals.accepted_scope_record_id ASC`,
  );
  return result.rows;
}
