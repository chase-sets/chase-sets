import {
  buildFilteredQuery,
  executeListQuery,
  type ListParams,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";

export type ConsentRow = Readonly<{
  consent_id: string;
  subject_type: string;
  user_id: string | null;
  account_id: string | null;
  policy_key: string;
  policy_version: string;
  status: "recorded" | "withdrawn";
  recorded_at: string;
  withdrawn_at: string | null;
  updated_at: string;
  is_current: boolean;
}>;

export type CurrentConsentRow = Readonly<{
  subject_type: string;
  subject_id: string;
  user_id: string | null;
  account_id: string | null;
  policy_key: string;
  consent_id: string;
  policy_version: string;
  status: "recorded" | "withdrawn";
  recorded_at: string;
  withdrawn_at: string | null;
  updated_at: string;
}>;

export type ConsentListParams = ListParams &
  Readonly<{
    /**
     * The actor whose consents are listed. The list keeps the subject rule withdraw applies: a user
     * consent the actor's user gave, from any account, or an account consent the actor's user gave
     * for the actor's account. Nothing a caller names widens it.
     */
    subject: Readonly<{ userId: string; accountId: string }>;
  }>;

export type PolicySubject =
  | Readonly<{ policyKey: "terms-of-service" | "privacy-policy"; subject: { userId: string; accountId: string } }>
  | Readonly<{ policyKey: "seller-agreement" | "payments-terms"; subject: { accountId: string } }>;

// The current-state projection has only one slot per person and policy. It
// cannot answer for both accounts when a person belongs to more than one.
export async function findCurrentConsent(db: PgQueryable, params: PolicySubject): Promise<CurrentConsentRow | null> {
  if (!params.subject.accountId) return null;
  if (params.policyKey === "terms-of-service" || params.policyKey === "privacy-policy") {
    if (!params.subject.userId) return null;
    const result = await db.query<CurrentConsentRow>(
      `SELECT c.*, c.user_id AS subject_id FROM identity_consents c
       WHERE c.subject_type = 'user' AND c.user_id = $2 AND c.account_id = $3 AND c.policy_key = $1
       ORDER BY c.recorded_at DESC, c.consent_id DESC LIMIT 1`,
      [params.policyKey, params.subject.userId, params.subject.accountId],
    );
    return result.rows[0] ?? null;
  }
  const result = await db.query<CurrentConsentRow>(
    `SELECT subject_type, subject_id, user_id, account_id, policy_key, consent_id, policy_version,
            status, recorded_at, withdrawn_at, updated_at
     FROM identity_consent_current_states
     WHERE subject_type = 'account' AND subject_id = $2 AND policy_key = $1`,
    [params.policyKey, params.subject.accountId],
  );
  return result.rows[0] ?? null;
}

export type SubjectExactConsentRow = CurrentConsentRow &
  Readonly<{
    /** 1-based position of this row's policy key in the requested key order. */
    member_ordinal: number;
  }>;

export async function listSubjectExactCurrentConsents(
  db: PgQueryable,
  params: Readonly<{
    subjectType: "user" | "account";
    accountId: string;
    subjectId: string;
    policyKeys: readonly string[];
  }>,
): Promise<readonly SubjectExactConsentRow[]> {
  if (params.subjectType === "user") {
    const result = await db.query<SubjectExactConsentRow>(
      `SELECT c.*, c.user_id AS subject_id, m.member_ordinal::int AS member_ordinal
       FROM unnest($3::text[]) WITH ORDINALITY AS m(policy_key, member_ordinal)
       JOIN LATERAL (
         SELECT h.* FROM identity_consents h
         WHERE h.subject_type = $1 AND h.user_id = $2 AND h.account_id = $4 AND h.policy_key = m.policy_key
         ORDER BY h.recorded_at DESC, h.consent_id DESC LIMIT 1
       ) c ON true
       ORDER BY m.member_ordinal`,
      [params.subjectType, params.subjectId, [...params.policyKeys], params.accountId],
    );
    return result.rows;
  }
  const result = await db.query<SubjectExactConsentRow>(
    `SELECT c.subject_type, c.subject_id, c.user_id, c.account_id, c.policy_key, c.consent_id,
            c.policy_version, c.status, c.recorded_at, c.withdrawn_at, c.updated_at,
            m.member_ordinal::int AS member_ordinal
       FROM identity_consent_current_states AS c
       JOIN unnest($3::text[]) WITH ORDINALITY AS m(policy_key, member_ordinal)
         ON m.policy_key = c.policy_key
      WHERE c.subject_type = $1
        AND c.subject_id = $2
      ORDER BY m.member_ordinal`,
    [params.subjectType, params.subjectId, [...params.policyKeys]],
  );
  return result.rows;
}

// The cross-account projection is useful only as a hint, never as proof.
export async function agreementsElsewhere(db: PgQueryable, userId: string, accountId: string) {
  const result = await db.query<{ policy_key: string; policy_version: string }>(
    `SELECT policy_key, policy_version FROM identity_consent_current_states
     WHERE subject_type = 'user' AND subject_id = $1 AND account_id <> $2 AND status = 'recorded'`,
    [userId, accountId],
  );
  return result.rows;
}

const isCurrent = `CASE WHEN h.subject_type = 'user' THEN COALESCE(h.consent_id = (
    SELECT c.consent_id FROM identity_consents c
    WHERE c.subject_type = 'user' AND c.user_id = h.user_id AND c.account_id = h.account_id
      AND c.policy_key = h.policy_key
    ORDER BY c.recorded_at DESC, c.consent_id DESC LIMIT 1
  ), false) ELSE EXISTS (
    SELECT 1 FROM identity_consent_current_states c
    WHERE c.subject_type = 'account' AND c.subject_id = h.account_id AND c.policy_key = h.policy_key
      AND c.consent_id = h.consent_id
  ) END`;

export async function getConsent(db: PgQueryable, consentId: string): Promise<ConsentRow | null> {
  const result = await db.query<ConsentRow>(
    `SELECT h.*,
            ${isCurrent} AS is_current
     FROM identity_consents h
     WHERE h.consent_id = $1`,
    [consentId],
  );
  return result.rows[0] ?? null;
}

export async function listConsents(db: PgQueryable, params: ConsentListParams) {
  const extraConditions = [
    "((subject_type = 'user' AND user_id = $1) OR (subject_type = 'account' AND user_id = $1 AND account_id = $2))",
  ];
  const extraValues: unknown[] = [params.subject.userId, params.subject.accountId];

  const query = buildFilteredQuery(
    `(SELECT h.*,
             ${isCurrent} AS is_current
      FROM identity_consents h) AS consent_history`,
    params,
    ["policy_key", "policy_version", "subject_type"],
    "recorded_at DESC",
    extraConditions,
    extraValues,
  );
  return executeListQuery<ConsentRow>(db, query.countSql, query.listSql, query.countValues, query.listValues);
}
