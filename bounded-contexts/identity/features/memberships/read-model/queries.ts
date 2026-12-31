import {
  buildPaginationClause,
  escapeLikePattern,
  executeListQuery,
  type ListParams,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";

export type MembershipRow = Readonly<{
  membership_id: string;
  user_id: string;
  user_display_name: string | null;
  user_primary_email: string | null;
  account_id: string;
  account_display_name: string | null;
  account_name: string | null;
  role_key: string;
  /** Display snapshot; not a source of grants. */
  role_permissions: readonly string[];
  status: string;
  updated_at: string;
}>;

/** What somebody reading an account's team may see of the people on it. */
export type MembershipReader = Readonly<{
  userId: string;
  /** Members' emails and phones, and who was removed from the team, to reinstate them. */
  people: boolean;
  /** The contact details of people whose membership is revoked. */
  formerMembers: boolean;
}>;

/**
 * What a membership read leaves out for its reader. `member_contacts`: the emails of everybody but the reader;
 * `former_members`: the emails of people whose membership is revoked, or, along with `member_contacts`, those people
 * altogether.
 */
export type MembershipWithheld = "member_contacts" | "former_members";

/** The membership without its email, unless it is the reader's own or they may see it. */
export function withholdMemberContacts<Row extends Readonly<{ user_id: string; status: string }>>(
  reader: MembershipReader,
  membership: Row,
) {
  const shown =
    (reader.people || membership.user_id === reader.userId) &&
    (reader.formerMembers || membership.status !== "revoked");
  return shown ? membership : { ...membership, user_primary_email: null };
}

/** Whether the reader finds revoked memberships at all. */
export function seesFormerMembers(reader: MembershipReader) {
  return reader.people || reader.formerMembers;
}

/**
 * `accountId` lists exactly that account's memberships; `search` is a staff search across them. What `reader` may not
 * see is left out and named in `withheld`.
 */
export type MembershipListParams = ListParams & Readonly<{ accountId?: string; reader?: MembershipReader }>;

export async function listMemberships(db: PgQueryable, params: MembershipListParams = {}) {
  const { reader } = params;
  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.accountId !== undefined) {
    conditions.push(`memberships.account_id = $${paramIndex}`);
    values.push(params.accountId);
    paramIndex += 1;
  }

  if (params.status) {
    conditions.push(`memberships.status = $${paramIndex}`);
    values.push(params.status);
    paramIndex += 1;
  }

  if (reader && !seesFormerMembers(reader)) {
    conditions.push("memberships.status <> 'revoked'");
  }

  if (params.search) {
    conditions.push(`(
      memberships.membership_id ILIKE $${paramIndex} ESCAPE '\\'
      OR memberships.user_id ILIKE $${paramIndex} ESCAPE '\\'
      OR users.display_name ILIKE $${paramIndex} ESCAPE '\\'
      OR users.primary_email ILIKE $${paramIndex} ESCAPE '\\'
      OR memberships.account_id ILIKE $${paramIndex} ESCAPE '\\'
      OR accounts.display_name ILIKE $${paramIndex} ESCAPE '\\'
      OR accounts.name ILIKE $${paramIndex} ESCAPE '\\'
      OR memberships.role_key ILIKE $${paramIndex} ESCAPE '\\'
    )`);
    values.push(`%${escapeLikePattern(params.search)}%`);
    paramIndex += 1;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const from = `FROM identity_memberships AS memberships
     LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id`;
  const pagination = buildPaginationClause(params, paramIndex);

  const result = await executeListQuery<MembershipRow>(
    db,
    `SELECT COUNT(*) AS count ${from} ${where}`,
    `SELECT memberships.membership_id,
            memberships.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            memberships.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            memberships.role_key,
            memberships.role_permissions,
            memberships.status,
            memberships.updated_at
     ${from}
     ${where}
     ORDER BY memberships.updated_at DESC
     ${pagination.sql}`,
    values,
    [...values, ...pagination.values],
  );
  const withheld: MembershipWithheld[] = [];
  if (reader && !reader.people) withheld.push("member_contacts");
  if (reader && !reader.formerMembers) withheld.push("former_members");
  return {
    items: reader ? result.items.map((row) => withholdMemberContacts(reader, row)) : result.items,
    total: result.total,
    withheld,
  };
}

export async function getMembership(db: PgQueryable, membershipId: string) {
  const result = await db.query<MembershipRow>(
    `SELECT memberships.membership_id,
            memberships.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            memberships.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            memberships.role_key,
            memberships.role_permissions,
            memberships.status,
            memberships.updated_at
     FROM identity_memberships AS memberships
     LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id
     WHERE memberships.membership_id = $1`,
    [membershipId],
  );
  return result.rows[0] ?? null;
}

export async function listMembershipsForUser(db: PgQueryable, userId: string) {
  const result = await db.query<MembershipRow>(
    `SELECT memberships.membership_id,
            memberships.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            memberships.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            memberships.role_key,
            '[]'::jsonb AS role_permissions,
            memberships.status,
            memberships.updated_at
     FROM identity_user_memberships AS memberships
     LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id
     WHERE memberships.user_id = $1
     ORDER BY memberships.updated_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function getActiveMembershipForUserAccount(db: PgQueryable, userId: string, accountId: string) {
  const result = await db.query<MembershipRow>(
    `SELECT memberships.membership_id,
            memberships.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            memberships.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            memberships.role_key,
            memberships.role_permissions,
            memberships.status,
            memberships.updated_at
     FROM identity_memberships AS memberships
     LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id
     WHERE memberships.user_id = $1
       AND memberships.account_id = $2
       AND memberships.status = 'active'
     ORDER BY memberships.updated_at DESC
     LIMIT 1`,
    [userId, accountId],
  );
  return result.rows[0] ?? null;
}

/** Whether nobody but this User can still act as a platform admin. */
export async function isOnlyPlatformAdmin(db: PgQueryable, userId: string) {
  const result = await db.query<{ user_id: string }>(
    `SELECT DISTINCT memberships.user_id
     FROM identity_memberships AS memberships
     JOIN identity_users AS users ON users.user_id = memberships.user_id
     WHERE memberships.role_key = 'platform-admin'
       AND memberships.status = 'active'
       AND users.status = 'active'`,
  );
  return result.rows.length === 1 && result.rows[0]?.user_id === userId;
}

export async function countActiveOwnersForAccount(db: PgQueryable, accountId: string) {
  const result = await db.query<{ count: string | number }>(
    `SELECT COUNT(*) AS count
     FROM identity_memberships
     WHERE account_id = $1
       AND role_key = 'owner'
       AND status = 'active'`,
    [accountId],
  );
  return Number(result.rows[0]?.count ?? 0);
}
