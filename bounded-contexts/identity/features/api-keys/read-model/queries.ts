import {
  buildPaginationClause,
  escapeLikePattern,
  executeListQuery,
  type ListParams,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";

export type ApiKeyRow = Readonly<{
  api_key_id: string;
  user_id: string;
  user_display_name: string | null;
  user_primary_email: string | null;
  name: string;
  key_prefix: string;
  status: string;
  last_used_at: string | null;
  updated_at: string;
}>;

/**
 * `userId` lists exactly that user's keys; `accountId` the keys of the account's members; `search` is a staff
 * search across the key and its owner.
 */
export type ApiKeyListParams = ListParams & Readonly<{ userId?: string; accountId?: string }>;

export async function listApiKeys(db: PgQueryable, params: ApiKeyListParams = {}) {
  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.userId !== undefined) {
    conditions.push(`api_keys.user_id = $${paramIndex}`);
    values.push(params.userId);
    paramIndex += 1;
  }

  if (params.accountId !== undefined) {
    conditions.push(`EXISTS (
      SELECT 1
      FROM identity_memberships AS memberships
      WHERE memberships.account_id = $${paramIndex}
        AND memberships.user_id = api_keys.user_id
    )`);
    values.push(params.accountId);
    paramIndex += 1;
  }

  if (params.status) {
    conditions.push(`api_keys.status = $${paramIndex}`);
    values.push(params.status);
    paramIndex += 1;
  }

  if (params.search) {
    conditions.push(`(
      api_keys.name ILIKE $${paramIndex} ESCAPE '\\'
      OR api_keys.user_id ILIKE $${paramIndex} ESCAPE '\\'
      OR api_keys.key_prefix ILIKE $${paramIndex} ESCAPE '\\'
      OR users.display_name ILIKE $${paramIndex} ESCAPE '\\'
      OR users.primary_email ILIKE $${paramIndex} ESCAPE '\\'
    )`);
    values.push(`%${escapeLikePattern(params.search)}%`);
    paramIndex += 1;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const from = `FROM identity_api_keys AS api_keys
     LEFT JOIN identity_users AS users ON users.user_id = api_keys.user_id`;
  const pagination = buildPaginationClause(params, paramIndex);

  return executeListQuery<ApiKeyRow>(
    db,
    `SELECT COUNT(*) AS count ${from} ${where}`,
    `SELECT api_keys.api_key_id,
            api_keys.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            api_keys.name,
            api_keys.key_prefix,
            api_keys.status,
            api_keys.last_used_at,
            api_keys.updated_at
     ${from}
     ${where}
     ORDER BY api_keys.updated_at DESC
     ${pagination.sql}`,
    values,
    [...values, ...pagination.values],
  );
}

export async function getApiKey(db: PgQueryable, apiKeyId: string) {
  const result = await db.query<ApiKeyRow>(
    `SELECT api_keys.api_key_id,
            api_keys.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            api_keys.name,
            api_keys.key_prefix,
            api_keys.status,
            api_keys.last_used_at,
            api_keys.updated_at
     FROM identity_api_keys AS api_keys
     LEFT JOIN identity_users AS users ON users.user_id = api_keys.user_id
     WHERE api_keys.api_key_id = $1`,
    [apiKeyId],
  );
  return result.rows[0] ?? null;
}
