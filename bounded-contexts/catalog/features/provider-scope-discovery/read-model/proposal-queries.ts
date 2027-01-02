import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogScopeProductDomain, CatalogScopeRecordKind } from "../../scope-registry/domain/contract";
import type {
  CanonicalScopeRecordProposalRecord,
  CanonicalScopeRecordProposalReviewStatus,
} from "../api/scope-record-proposal-store";

export type UnprojectedAcceptedScopeRow = Readonly<{
  accepted_scope_record_id: string;
  product_domain: CatalogScopeProductDomain;
  scope_kind: CatalogScopeRecordKind;
}>;

type ProposalRow = Omit<CanonicalScopeRecordProposalRecord, "firstProposedAt" | "updatedAt"> &
  Readonly<{ firstProposedAt: Date | string; updatedAt: Date | string }>;

const proposalColumns = `proposal_id AS "proposalId",
            scope_record_id AS "scopeRecordId",
            product_domain AS "productDomain",
            scope_kind AS "scopeKind",
            name,
            normalized_name AS "normalizedName",
            official_set_code AS "officialSetCode",
            to_char(release_date, 'YYYY-MM-DD') AS "releaseDate",
            language_editions AS "languageEditions",
            parent_external_ids AS "parentExternalIds",
            review_status AS "reviewStatus",
            accepted_scope_record_id AS "acceptedScopeRecordId",
            evidence,
            first_proposed_at AS "firstProposedAt",
            updated_at AS "updatedAt"`;

export type CreationProposal = CanonicalScopeRecordProposalRecord &
  Readonly<{
    renamedSet?: Readonly<{
      unitKey: string;
      languageCode: string;
      previousId: string;
      setId: string;
      observationHash: string;
      parents: string[];
    }> | null;
  }>;

// A later scan matched by name writes a mapping but not another proposal. Only one strictly newer
// coordinate can replace the original; two candidates are not evidence of which one took its place.
export async function listScopeRecordProposalsById(
  db: PgQueryable,
  proposalIds: readonly string[],
): Promise<readonly CreationProposal[]> {
  const result = await db.query<ProposalRow & Pick<CreationProposal, "renamedSet">>(
    `SELECT ${proposalColumns},
      (SELECT jsonb_agg(DISTINCT jsonb_build_object(
               'unitKey', newer.unit_key, 'languageCode', newer.language_code,
               'previousId', prior.external_id, 'setId', newer.external_id,
               'observationHash', newer.observation_hash, 'parents', newer.parents)) -> 0
        FROM jsonb_each(p.evidence) AS seen(key, data)
        JOIN catalog_provider_scope_observations prior
          ON prior.provider_key = 'tcgdex' AND prior.unit_key = seen.data->>'unitKey'
         AND prior.scope_kind = p.scope_kind AND prior.external_id = seen.data->>'externalId'
         AND prior.language_code = coalesce(nullif(seen.data->>'languageCode', ''), 'en')
        JOIN catalog_provider_scope_observations newer
          ON newer.provider_key = prior.provider_key AND newer.unit_key = prior.unit_key
         AND newer.scope_kind = prior.scope_kind AND newer.language_code = prior.language_code
         AND newer.label = prior.label AND newer.external_id <> prior.external_id
         AND newer.scanned_at > prior.scanned_at
       WHERE p.review_status = 'proposed' AND p.product_domain = 'pokemon' AND p.scope_kind = 'expansion'
         AND seen.data->>'providerKey' = 'tcgdex' AND seen.data->>'label' = p.name AND prior.label = p.name
      HAVING count(DISTINCT (prior.unit_key, prior.language_code, prior.external_id, newer.external_id)) = 1) AS "renamedSet"
     FROM catalog_scope_record_proposals p
     WHERE proposal_id = ANY($1::text[])`,
    [proposalIds],
  );
  return result.rows.map(toRecord);
}

export type ScopeRecordProposalPageInput = Readonly<{
  reviewStatus?: CanonicalScopeRecordProposalReviewStatus | null;
  productDomain?: CatalogScopeProductDomain | null;
  scopeKind?: CatalogScopeRecordKind | null;
  /** Every word must be in the name or the set code. */
  search?: string | null;
  limit?: number | null;
  offset?: number | null;
}>;

/** One page of proposals by name, with how many match in all. */
export async function listScopeRecordProposalPage(
  db: PgQueryable,
  input: ScopeRecordProposalPageInput,
): Promise<Readonly<{ items: readonly CanonicalScopeRecordProposalRecord[]; total: number }>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const where = (sql: (parameter: string) => string, value: unknown) => {
    params.push(value);
    conditions.push(sql(`$${params.length}`));
  };
  if (input.reviewStatus) where((value) => `review_status = ${value}`, input.reviewStatus);
  if (input.productDomain) where((value) => `product_domain = ${value}`, input.productDomain);
  if (input.scopeKind) where((value) => `scope_kind = ${value}`, input.scopeKind);
  for (const word of (input.search ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    where(
      (value) => `(name ILIKE ${value} OR official_set_code ILIKE ${value})`,
      `%${word.replace(/[\\%_]/g, (character) => `\\${character}`)}%`,
    );
  }
  const matching = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const total = await db.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM catalog_scope_record_proposals ${matching}`,
    params,
  );
  const page = await db.query<ProposalRow>(
    `SELECT ${proposalColumns}
     FROM catalog_scope_record_proposals
     ${matching}
     ORDER BY lower(name) ASC, proposal_id ASC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, Math.min(Math.max(input.limit ?? 500, 1), 2_000), Math.max(input.offset ?? 0, 0)],
  );
  return { items: page.rows.map(toRecord), total: total.rows[0]?.total ?? 0 };
}

function toRecord(row: ProposalRow): CanonicalScopeRecordProposalRecord {
  return {
    ...row,
    firstProposedAt: new Date(row.firstProposedAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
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
