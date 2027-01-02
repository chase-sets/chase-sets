import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  catalogScopeUnqualifiedLanguageCode,
  type CatalogScopeLanguageEditionFilter,
  type CatalogScopeProductDomain,
  type CatalogScopeRecordKind,
} from "../../scope-registry/domain/contract";

export type CanonicalScopeRecordProposalReviewStatus = "proposed" | "accepted" | "rejected";

export type CanonicalScopeRecordProposalInput = Readonly<{
  productDomain: CatalogScopeProductDomain;
  scopeKind: CatalogScopeRecordKind;
  name: string;
  officialSetCode: string | null;
  releaseDate: string | null;
  languageEditions: readonly string[];
  parentExternalIds: readonly string[];
  evidence: JsonObject;
}>;

export type CanonicalScopeRecordProposalRecord = CanonicalScopeRecordProposalInput &
  Readonly<{
    proposalId: string;
    scopeRecordId: string;
    normalizedName: string;
    reviewStatus: CanonicalScopeRecordProposalReviewStatus;
    /** The Scope Record an accepted proposal resolved to; null until acceptance. */
    acceptedScopeRecordId: string | null;
    firstProposedAt: string;
    updatedAt: string;
  }>;

type ProposalRow = Readonly<{
  proposal_id: string;
  scope_record_id: string;
  product_domain: CatalogScopeProductDomain;
  scope_kind: CatalogScopeRecordKind;
  name: string;
  normalized_name: string;
  official_set_code: string | null;
  release_date: string | Date | null;
  language_editions: readonly string[];
  parent_external_ids: readonly string[];
  review_status: CanonicalScopeRecordProposalReviewStatus;
  accepted_scope_record_id: string | null;
  evidence: JsonObject;
  first_proposed_at: string | Date;
  updated_at: string | Date;
}>;

export async function proposeCanonicalScopeRecord(
  db: PgQueryable,
  input: CanonicalScopeRecordProposalInput,
): Promise<CanonicalScopeRecordProposalRecord> {
  const normalized = normalizeProposal(input);
  const proposalId = computeCanonicalScopeRecordProposalId(normalized);
  const scopeRecordId = `proposed-scope-${proposalId}`;
  const result = await db.query<ProposalRow>(
    `INSERT INTO catalog_scope_record_proposals (
       proposal_id, scope_record_id, product_domain, scope_kind, name, normalized_name,
       official_set_code, release_date, language_editions, parent_external_ids,
       review_status, evidence, first_proposed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::jsonb, $10::jsonb, 'proposed', $11::jsonb, now(), now())
     ON CONFLICT (proposal_id) DO UPDATE SET
       evidence = CASE
         WHEN catalog_scope_record_proposals.review_status = 'proposed'
           THEN catalog_scope_record_proposals.evidence || EXCLUDED.evidence
         ELSE catalog_scope_record_proposals.evidence
       END,
       updated_at = CASE
         WHEN catalog_scope_record_proposals.review_status = 'proposed' THEN now()
         ELSE catalog_scope_record_proposals.updated_at
       END
     RETURNING *`,
    [
      proposalId,
      scopeRecordId,
      normalized.productDomain,
      normalized.scopeKind,
      normalized.name,
      normalizeScopeMatchKey(normalized.name),
      normalized.officialSetCode,
      normalized.releaseDate,
      JSON.stringify(normalized.languageEditions),
      JSON.stringify(normalized.parentExternalIds),
      JSON.stringify(normalized.evidence),
    ],
  );
  return toProposalRecord(result.rows[0]!);
}

export async function listCanonicalScopeRecordProposals(
  db: PgQueryable,
  input: Readonly<{
    reviewStatus?: CanonicalScopeRecordProposalReviewStatus | null;
    productDomain?: CatalogScopeProductDomain | null;
    languageEdition?: CatalogScopeLanguageEditionFilter | null;
    limit?: number;
  }> = {},
): Promise<readonly CanonicalScopeRecordProposalRecord[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (input.reviewStatus) {
    params.push(input.reviewStatus);
    conditions.push(`review_status = $${params.length}`);
  }
  if (input.productDomain) {
    params.push(input.productDomain);
    conditions.push(`product_domain = $${params.length}`);
  }
  if (input.languageEdition) {
    conditions.push(languageEditionCondition("language_editions", input.languageEdition, params));
  }
  params.push(Math.min(Math.max(input.limit ?? 500, 1), 2_000));

  const result = await db.query<ProposalRow>(
    `SELECT *
     FROM catalog_scope_record_proposals
     ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
     ORDER BY first_proposed_at DESC, proposal_id ASC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(toProposalRecord);
}

export async function getCanonicalScopeRecordProposal(
  db: PgQueryable,
  proposalId: string,
): Promise<CanonicalScopeRecordProposalRecord | null> {
  const result = await db.query<ProposalRow>("SELECT * FROM catalog_scope_record_proposals WHERE proposal_id = $1", [
    proposalId,
  ]);
  return result.rows[0] ? toProposalRecord(result.rows[0]) : null;
}

/**
 * Moves a still-proposed proposal to accepted onto one Scope Record. The
 * transition is conditional on the proposed status, so a concurrent accept or a
 * retry that lost the race changes nothing and returns null; the caller rereads.
 */
export async function markCanonicalScopeRecordProposalAccepted(
  db: PgQueryable,
  input: Readonly<{ proposalId: string; acceptedScopeRecordId: string; tcgdexCreation?: JsonObject | undefined }>,
): Promise<CanonicalScopeRecordProposalRecord | null> {
  const result = await db.query<ProposalRow>(
    `UPDATE catalog_scope_record_proposals
     SET review_status = 'accepted',
         accepted_scope_record_id = $2,
         evidence = evidence || $3::jsonb,
         updated_at = now()
     WHERE proposal_id = $1
       AND review_status = 'proposed'
     RETURNING *`,
    [input.proposalId, input.acceptedScopeRecordId, JSON.stringify({ tcgdexCreation: input.tcgdexCreation })],
  );
  return result.rows[0] ? toProposalRecord(result.rows[0]) : null;
}

/**
 * A proposal in a language edition other than the unqualified one is its own
 * proposal, so it never merges into the unqualified proposal of the same code
 * or name. Unqualified proposals keep the identity they always had.
 */
export function computeCanonicalScopeRecordProposalId(
  input: Pick<
    CanonicalScopeRecordProposalInput,
    "productDomain" | "scopeKind" | "name" | "officialSetCode" | "languageEditions"
  >,
): string {
  const languageEditions = normalizedLanguageEditions(input.languageEditions);
  const unqualified =
    languageEditions.length === 0 ||
    (languageEditions.length === 1 && languageEditions[0] === catalogScopeUnqualifiedLanguageCode);
  const identity = {
    productDomain: input.productDomain,
    scopeKind: input.scopeKind,
    identityKey: input.officialSetCode
      ? `code:${normalizeScopeIdentifierKey(input.officialSetCode)}`
      : `name:${normalizeScopeMatchKey(input.name)}`,
    ...(unqualified ? {} : { languageEditions }),
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/** SQL for "the `column` language editions hold the filter's edition"; appends its parameter. */
export function languageEditionCondition(
  column: string,
  filter: CatalogScopeLanguageEditionFilter,
  params: unknown[],
): string {
  params.push(filter.languageCode);
  const held = `${column} ? $${params.length}`;
  return filter.includesUnrecorded ? `(${held} OR ${column} = '[]'::jsonb)` : held;
}

export function normalizeScopeIdentifierKey(value: string): string {
  return normalizeScopeMatchKey(value).replace(/[^a-z0-9]/g, "");
}

export function normalizeScopeMatchKey(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeProposal(input: CanonicalScopeRecordProposalInput): CanonicalScopeRecordProposalInput {
  return {
    ...input,
    name: input.name.trim(),
    officialSetCode: input.officialSetCode?.trim() || null,
    releaseDate: validIsoDate(input.releaseDate),
    languageEditions: normalizedLanguageEditions(input.languageEditions),
    parentExternalIds: normalizedList(input.parentExternalIds),
  };
}

function normalizedLanguageEditions(values: readonly string[]): readonly string[] {
  return normalizedList(values.map((language) => language.toLowerCase()));
}

function normalizedList(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((left, right) =>
    left.localeCompare(right),
  );
}

function validIsoDate(value: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return normalized && !Number.isNaN(Date.parse(normalized)) ? normalized.slice(0, 10) : null;
}

function toProposalRecord(row: ProposalRow): CanonicalScopeRecordProposalRecord {
  return {
    proposalId: row.proposal_id,
    scopeRecordId: row.scope_record_id,
    productDomain: row.product_domain,
    scopeKind: row.scope_kind,
    name: row.name,
    normalizedName: row.normalized_name,
    officialSetCode: row.official_set_code,
    releaseDate: row.release_date === null ? null : toIsoDate(row.release_date).slice(0, 10),
    languageEditions: row.language_editions,
    parentExternalIds: row.parent_external_ids,
    reviewStatus: row.review_status,
    acceptedScopeRecordId: row.accepted_scope_record_id ?? null,
    evidence: row.evidence,
    firstProposedAt: toIsoDate(row.first_proposed_at),
    updatedAt: toIsoDate(row.updated_at),
  };
}

function toIsoDate(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
