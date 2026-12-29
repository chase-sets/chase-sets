import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { accountPublicColumns, getAccount, listAccounts } from "../../accounts/read-model/queries";
import type { AccountRow } from "../../accounts/read-model/queries";
import type { ApiKeyRow } from "../../api-keys/read-model/queries";
import type { InvitationRow } from "../../invitations/read-model/queries";
import type { MembershipRow } from "../../memberships/read-model/queries";
import type { User } from "../../users/ui/contracts";
import type {
  AccessHome,
  AccountAccessHub,
  AccountAccessHubWithheld,
  AccountAuditEvent,
  ApiKeyRotationAttention,
  UserAccountLink,
} from "../api/contracts";

const attentionLimit = 25;
const apiKeyRotationIntervalDays = 90;
const apiKeyRotationWarningDays = 14;

export type AccessHomeQuery = Readonly<{
  search?: string;
  scopeAccountId?: string | null;
  includeMemberships?: boolean;
  includeInvitations?: boolean;
  includeApiKeys?: boolean;
  now?: Date;
}>;

function scopedAccountCondition(scopeAccountId: string | null | undefined, column: string, values: unknown[]) {
  if (!scopeAccountId) {
    return "";
  }

  values.push(scopeAccountId);
  return ` AND ${column} = $${values.length}`;
}

async function listScopedAccounts(db: PgQueryable, params: Pick<AccessHomeQuery, "search" | "scopeAccountId">) {
  if (!params.scopeAccountId) {
    return listAccounts(db, { search: params.search, limit: 25, offset: 0 });
  }

  const account = await getAccount(db, params.scopeAccountId);
  const search = params.search?.trim().toLocaleLowerCase("en-US") ?? "";
  const matches =
    account &&
    (!search ||
      account.name.toLocaleLowerCase("en-US").includes(search) ||
      account.display_name.toLocaleLowerCase("en-US").includes(search));
  const items = matches && account ? [account] : [];
  return { items, total: items.length };
}

async function listPendingInvitations(db: PgQueryable, scopeAccountId?: string | null) {
  const values: unknown[] = [];
  const scope = scopedAccountCondition(scopeAccountId, "invitations.account_id", values);
  values.push(attentionLimit);
  const result = await db.query<InvitationRow>(
    `SELECT invitations.invitation_id,
            invitations.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            invitations.email,
            invitations.role_key,
            invitations.status,
            invitations.expires_at,
            invitations.accepted_by_user_id,
            accepted_users.display_name AS accepted_by_user_display_name,
            accepted_users.primary_email AS accepted_by_user_primary_email,
            invitations.updated_at
     FROM identity_invitations AS invitations
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = invitations.account_id
     LEFT JOIN identity_users AS accepted_users ON accepted_users.user_id = invitations.accepted_by_user_id
     WHERE invitations.status = 'pending'${scope}
     ORDER BY invitations.expires_at ASC
     LIMIT $${values.length}`,
    values,
  );
  return result.rows;
}

async function listSuspendedAccounts(db: PgQueryable, scopeAccountId?: string | null) {
  const values: unknown[] = [];
  const scope = scopedAccountCondition(scopeAccountId, "account_id", values);
  values.push(attentionLimit);
  const result = await db.query<AccountRow>(
    `SELECT ${accountPublicColumns}
     FROM identity_accounts
     WHERE status = 'suspended'${scope}
     ORDER BY updated_at DESC
     LIMIT $${values.length}`,
    values,
  );
  return result.rows;
}

async function listMembershipsAwaitingReview(db: PgQueryable, scopeAccountId?: string | null) {
  const values: unknown[] = [];
  const scope = scopedAccountCondition(scopeAccountId, "memberships.account_id", values);
  values.push(attentionLimit);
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
     WHERE memberships.status = 'pending-review'${scope}
     ORDER BY memberships.updated_at ASC
     LIMIT $${values.length}`,
    values,
  );
  return result.rows;
}

async function listApiKeysNeedingRotation(db: PgQueryable, scopeAccountId: string | null | undefined, now: Date) {
  const rotationThreshold = new Date(
    now.getTime() - (apiKeyRotationIntervalDays - apiKeyRotationWarningDays) * 24 * 60 * 60 * 1000,
  ).toISOString();
  const values: unknown[] = [rotationThreshold];
  const scope = scopedAccountCondition(scopeAccountId, "memberships.account_id", values);
  values.push(attentionLimit);
  const result = await db.query<ApiKeyRotationAttention>(
    `WITH last_rotations AS (
       SELECT stream_id,
              MAX(recorded_at) AS last_rotated_at
       FROM event_store_events
       WHERE stream_context_name = 'identity'
         AND event_type IN ('identity.api-key.created', 'identity.api-key.rotated')
       GROUP BY stream_id
     )
     SELECT DISTINCT ON (api_keys.api_key_id, memberships.account_id)
            api_keys.api_key_id,
            api_keys.user_id,
            users.display_name AS user_display_name,
            users.primary_email AS user_primary_email,
            api_keys.name,
            api_keys.key_prefix,
            api_keys.status,
            api_keys.last_used_at,
            api_keys.updated_at,
            memberships.account_id,
            accounts.display_name AS account_display_name,
            COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) AS last_rotated_at,
            COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) + INTERVAL '${apiKeyRotationIntervalDays} days' AS rotation_due_at
     FROM identity_api_keys AS api_keys
     INNER JOIN identity_memberships AS memberships
       ON memberships.user_id = api_keys.user_id
      AND memberships.status = 'active'
     INNER JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id
     LEFT JOIN identity_users AS users ON users.user_id = api_keys.user_id
     LEFT JOIN last_rotations ON last_rotations.stream_id = 'identity.api-key-' || api_keys.api_key_id
     WHERE api_keys.status = 'active'
       AND COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) <= $1${scope}
     ORDER BY api_keys.api_key_id, memberships.account_id, rotation_due_at ASC
     LIMIT $${values.length}`,
    values,
  );
  return result.rows;
}

export async function getAccessHome(db: PgQueryable, params: AccessHomeQuery = {}): Promise<AccessHome> {
  const [accounts, pendingInvitations, suspendedAccounts, membershipsAwaitingReview, apiKeysNeedingRotation] =
    await Promise.all([
      listScopedAccounts(db, params),
      params.includeInvitations === false ? [] : listPendingInvitations(db, params.scopeAccountId),
      listSuspendedAccounts(db, params.scopeAccountId),
      params.includeMemberships === false ? [] : listMembershipsAwaitingReview(db, params.scopeAccountId),
      params.includeApiKeys === false
        ? []
        : listApiKeysNeedingRotation(db, params.scopeAccountId, params.now ?? new Date()),
    ]);

  return {
    accounts: accounts.items,
    account_total: accounts.total,
    attention: {
      pending_invitations: pendingInvitations,
      api_keys_needing_rotation: apiKeysNeedingRotation,
      suspended_accounts: suspendedAccounts,
      memberships_awaiting_review: membershipsAwaitingReview,
    },
  };
}

/** The most rows of each list an account's workspace reads; its totals say how many there are in all. */
export const ACCOUNT_ACCESS_HUB_PAGE_SIZE = 50;
/** The most Identity events the workspace's history reads. */
export const ACCOUNT_ACCESS_HUB_AUDIT_LIMIT = 100;

/**
 * The records an account's workspace was opened for, which it reads even beyond its first page: users
 * (with their memberships in the account), memberships (with their users), invitations and API keys.
 */
export type AccountAccessHubFocus = Readonly<{
  userIds?: readonly string[];
  membershipIds?: readonly string[];
  invitationIds?: readonly string[];
  apiKeyIds?: readonly string[];
}>;

/** What the reader of an account's workspace may see of the people in it. */
export type AccountAccessHubReader = Readonly<{
  userId: string;
  /** Members' emails and phones, and the invitations. */
  people: boolean;
  apiKeys: boolean;
  /** People whose membership is revoked, and their API keys. */
  formerMembers: boolean;
}>;

/** Leaves out the memberships of former members, and with them their people and API keys. */
function currentOnly(include: boolean) {
  return include ? "" : " AND memberships.status <> 'revoked'";
}

type CountRow = Readonly<{ count: string | number }>;

function countOf(value: string | number | null | undefined) {
  return Number(value ?? 0);
}

/** The focused rows the page does not hold, first (the workspace was opened for them), then the page. */
function withFocused<Row>(page: readonly Row[], focused: readonly Row[], key: (row: Row) => string): Row[] {
  const seen = new Set(page.map(key));
  const extra: Row[] = [];
  for (const row of focused) {
    if (!seen.has(key(row))) {
      seen.add(key(row));
      extra.push(row);
    }
  }
  return [...extra, ...page];
}

const accountMembershipSelect = `SELECT memberships.membership_id,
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
     WHERE memberships.account_id = $1`;
// Active before revoked, newest first.
const accountMembershipOrder = `ORDER BY memberships.status ASC, memberships.updated_at DESC, memberships.membership_id ASC`;

async function listAccountMemberships(
  db: PgQueryable,
  accountId: string,
  reader: AccountAccessHubReader,
  focus: AccountAccessHubFocus,
) {
  // Whoever manages the team also finds the revoked memberships, to reinstate one.
  const current = currentOnly(reader.people || reader.formerMembers);
  const membershipIds = [...(focus.membershipIds ?? [])];
  const userIds = [...(focus.userIds ?? [])];
  const [page, focused, count] = await Promise.all([
    db.query<MembershipRow>(
      `${accountMembershipSelect}${current}
     ${accountMembershipOrder}
     LIMIT $2`,
      [accountId, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
    ),
    membershipIds.length + userIds.length === 0
      ? { rows: [] as MembershipRow[] }
      : db.query<MembershipRow>(
          `${accountMembershipSelect}${current}
       AND (memberships.membership_id = ANY($2::text[]) OR memberships.user_id = ANY($3::text[]))
     ${accountMembershipOrder}
     LIMIT $4`,
          [accountId, membershipIds, userIds, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
        ),
    db.query<CountRow>(
      `SELECT COUNT(*) AS count FROM identity_memberships AS memberships WHERE account_id = $1${current}`,
      [accountId],
    ),
  ]);
  return {
    rows: withFocused(page.rows, focused.rows, (row) => row.membership_id),
    total: countOf(count.rows[0]?.count),
  };
}

const accountUserSelect = `SELECT users.user_id,
            users.display_name,
            users.given_name,
            users.family_name,
            users.primary_email,
            users.status,
            users.contact_methods,
            users.auth_methods,
            users.updated_at
     FROM identity_users AS users`;
const accountUserOrder = `ORDER BY users.display_name ASC, users.user_id ASC`;

async function listAccountUsers(
  db: PgQueryable,
  accountId: string,
  reader: AccountAccessHubReader,
  focus: AccountAccessHubFocus,
) {
  const current = currentOnly(reader.formerMembers);
  const userIds = [...(focus.userIds ?? [])];
  const membershipIds = [...(focus.membershipIds ?? [])];
  const [page, focused, count] = await Promise.all([
    db.query<User>(
      `${accountUserSelect}
     WHERE EXISTS (
       SELECT 1
       FROM identity_memberships AS memberships
       WHERE memberships.account_id = $1
         AND memberships.user_id = users.user_id${current}
     )
     ${accountUserOrder}
     LIMIT $2`,
      [accountId, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
    ),
    userIds.length + membershipIds.length === 0
      ? { rows: [] as User[] }
      : db.query<User>(
          `${accountUserSelect}
     WHERE EXISTS (
       SELECT 1
       FROM identity_memberships AS memberships
       WHERE memberships.account_id = $1
         AND memberships.user_id = users.user_id${current}
         AND (memberships.user_id = ANY($2::text[]) OR memberships.membership_id = ANY($3::text[]))
     )
     ${accountUserOrder}
     LIMIT $4`,
          [accountId, userIds, membershipIds, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
        ),
    db.query<CountRow>(
      `SELECT COUNT(*) AS count
     FROM identity_users AS users
     WHERE EXISTS (
       SELECT 1
       FROM identity_memberships AS memberships
       WHERE memberships.account_id = $1
         AND memberships.user_id = users.user_id${current}
     )`,
      [accountId],
    ),
  ]);
  return {
    rows: withFocused(page.rows, focused.rows, (row) => row.user_id),
    total: countOf(count.rows[0]?.count),
  };
}

const accountInvitationSelect = `SELECT invitations.invitation_id,
            invitations.account_id,
            accounts.display_name AS account_display_name,
            accounts.name AS account_name,
            invitations.email,
            invitations.role_key,
            invitations.status,
            invitations.expires_at,
            invitations.accepted_by_user_id,
            accepted_users.display_name AS accepted_by_user_display_name,
            accepted_users.primary_email AS accepted_by_user_primary_email,
            invitations.updated_at
     FROM identity_invitations AS invitations
     LEFT JOIN identity_accounts AS accounts ON accounts.account_id = invitations.account_id
     LEFT JOIN identity_users AS accepted_users ON accepted_users.user_id = invitations.accepted_by_user_id
     WHERE invitations.account_id = $1`;
// Pending before the rest, newest first.
const accountInvitationOrder = `ORDER BY CASE WHEN invitations.status = 'pending' THEN 0 ELSE 1 END,
              invitations.updated_at DESC,
              invitations.invitation_id ASC`;

async function listAccountInvitations(db: PgQueryable, accountId: string, focus: AccountAccessHubFocus) {
  const invitationIds = [...(focus.invitationIds ?? [])];
  const [page, focused, count] = await Promise.all([
    db.query<InvitationRow>(
      `${accountInvitationSelect}
     ${accountInvitationOrder}
     LIMIT $2`,
      [accountId, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
    ),
    invitationIds.length === 0
      ? { rows: [] as InvitationRow[] }
      : db.query<InvitationRow>(
          `${accountInvitationSelect}
       AND invitations.invitation_id = ANY($2::text[])
     ${accountInvitationOrder}
     LIMIT $3`,
          [accountId, invitationIds, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
        ),
    db.query<CountRow & Readonly<{ pending: string | number }>>(
      `SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE status = 'pending') AS pending
     FROM identity_invitations
     WHERE account_id = $1`,
      [accountId],
    ),
  ]);
  return {
    rows: withFocused(page.rows, focused.rows, (row) => row.invitation_id),
    total: countOf(count.rows[0]?.count),
    pending: countOf(count.rows[0]?.pending),
  };
}

const accountApiKeySelect = (current: string) => `SELECT api_keys.api_key_id,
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
     WHERE EXISTS (
       SELECT 1
       FROM identity_memberships AS memberships
       WHERE memberships.account_id = $1
         AND memberships.user_id = api_keys.user_id${current}
     )`;
// Active before revoked, newest first.
const accountApiKeyOrder = `ORDER BY CASE WHEN api_keys.status = 'active' THEN 0 ELSE 1 END,
              api_keys.updated_at DESC,
              api_keys.api_key_id ASC`;

async function listAccountApiKeys(
  db: PgQueryable,
  accountId: string,
  reader: AccountAccessHubReader,
  focus: AccountAccessHubFocus,
) {
  const current = currentOnly(reader.formerMembers);
  const apiKeyIds = [...(focus.apiKeyIds ?? [])];
  const [page, focused, count] = await Promise.all([
    db.query<ApiKeyRow>(
      `${accountApiKeySelect(current)}
     ${accountApiKeyOrder}
     LIMIT $2`,
      [accountId, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
    ),
    apiKeyIds.length === 0
      ? { rows: [] as ApiKeyRow[] }
      : db.query<ApiKeyRow>(
          `${accountApiKeySelect(current)}
       AND api_keys.api_key_id = ANY($2::text[])
     ${accountApiKeyOrder}
     LIMIT $3`,
          [accountId, apiKeyIds, ACCOUNT_ACCESS_HUB_PAGE_SIZE],
        ),
    db.query<CountRow & Readonly<{ active: string | number }>>(
      `SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE api_keys.status = 'active') AS active
     FROM identity_api_keys AS api_keys
     WHERE EXISTS (
       SELECT 1
       FROM identity_memberships AS memberships
       WHERE memberships.account_id = $1
         AND memberships.user_id = api_keys.user_id${current}
     )`,
      [accountId],
    ),
  ]);
  return {
    rows: withFocused(page.rows, focused.rows, (row) => row.api_key_id),
    total: countOf(count.rows[0]?.count),
    active: countOf(count.rows[0]?.active),
  };
}

/** The latest Identity events of the account and of the records the workspace read, never every record's. */
async function listAccountAuditEvents(db: PgQueryable, streamIds: readonly string[]) {
  if (streamIds.length === 0) {
    return [];
  }

  const result = await db.query<AccountAuditEvent>(
    `SELECT event_id, stream_id, event_type, performed_by_user_id, recorded_at
     FROM event_store_events
     WHERE stream_context_name = 'identity'
       AND stream_id = ANY($1::text[])
     ORDER BY global_position DESC
     LIMIT $2`,
    [[...streamIds], ACCOUNT_ACCESS_HUB_AUDIT_LIMIT],
  );
  return result.rows;
}

/**
 * An account's workspace: at most `ACCOUNT_ACCESS_HUB_PAGE_SIZE` of its users, memberships, invitations and API
 * keys, most relevant first, with how many there are in all; the records `focus` names wherever they fall; and the
 * latest Identity events of the account and of the records it read. What `reader` may not see is left out and named in
 * `withheld`; their own contact details are always there.
 */
export async function getAccountAccessHub(
  db: PgQueryable,
  accountId: string,
  reader: AccountAccessHubReader,
  focus: AccountAccessHubFocus = {},
): Promise<AccountAccessHub | null> {
  const account = await getAccount(db, accountId);
  if (!account) {
    return null;
  }

  const [memberships, users, invitations, apiKeys] = await Promise.all([
    listAccountMemberships(db, accountId, reader, focus),
    listAccountUsers(db, accountId, reader, focus),
    reader.people ? listAccountInvitations(db, accountId, focus) : { rows: [], total: null, pending: null },
    reader.apiKeys ? listAccountApiKeys(db, accountId, reader, focus) : { rows: [], total: null, active: null },
  ]);
  const showsContactsOf = (userId: string) => reader.people || userId === reader.userId;
  const withheld: AccountAccessHubWithheld[] = [];
  if (!reader.people) withheld.push("member_contacts", "invitations");
  if (!reader.apiKeys) withheld.push("api_keys");
  if (!reader.formerMembers) withheld.push("former_members");
  const streamIds = [
    `identity.account-${accountId}`,
    ...memberships.rows.map((membership) => `identity.membership-${membership.membership_id}`),
    ...users.rows.map((user) => `identity.user-${user.user_id}`),
    ...invitations.rows.map((invitation) => `identity.invitation-${invitation.invitation_id}`),
    ...apiKeys.rows.map((apiKey) => `identity.api-key-${apiKey.api_key_id}`),
  ];
  const auditEvents = await listAccountAuditEvents(db, streamIds);

  return {
    account,
    users: users.rows.map((user) =>
      showsContactsOf(user.user_id) ? user : { ...user, primary_email: null, contact_methods: [] },
    ),
    memberships: memberships.rows.map((membership) =>
      showsContactsOf(membership.user_id) && (reader.formerMembers || membership.status !== "revoked")
        ? membership
        : { ...membership, user_primary_email: null },
    ),
    invitations: invitations.rows,
    api_keys: apiKeys.rows.map((apiKey) =>
      showsContactsOf(apiKey.user_id) ? apiKey : { ...apiKey, user_primary_email: null },
    ),
    audit_events: auditEvents,
    user_total: users.total,
    membership_total: memberships.total,
    invitation_total: invitations.total,
    pending_invitation_total: invitations.pending,
    api_key_total: apiKeys.total,
    active_api_key_total: apiKeys.active,
    withheld,
  };
}

export async function getUserAccountLink(db: PgQueryable, userId: string): Promise<UserAccountLink> {
  const result = await db.query<{ account_id: string }>(
    `SELECT account_id
     FROM identity_memberships
     WHERE user_id = $1
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, account_id ASC
     LIMIT 1`,
    [userId],
  );
  return { account_id: result.rows[0]?.account_id ?? null };
}
