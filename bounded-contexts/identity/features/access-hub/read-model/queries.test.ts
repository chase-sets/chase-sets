import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_ACCESS_HUB_AUDIT_LIMIT,
  ACCOUNT_ACCESS_HUB_PAGE_SIZE,
  getAccessHome,
  getAccountAccessHub,
} from "./queries";

const everything = { userId: "usr_operator", people: true, apiKeys: true, formerMembers: true };

const account = {
  account_id: "acc_card_vault",
  name: "Card Vault LLC",
  display_name: "Card Vault",
  account_type: "business",
  status: "active",
  badges: [],
  founder_number: null,
  founders_window_started_at: null,
  founders_window_ends_at: null,
  updated_at: "2026-07-14T12:00:00.000Z",
};

const membership = (id: string, userId = `usr_${id}`) => ({
  membership_id: `mbr_${id}`,
  user_id: userId,
  user_display_name: `Member ${id}`,
  user_primary_email: `${id}@example.com`,
  account_id: account.account_id,
  account_display_name: account.display_name,
  account_name: account.name,
  role_key: "viewer",
  role_permissions: [],
  status: "active",
  updated_at: "2026-07-14T12:00:00.000Z",
});
const user = (id: string) => ({
  user_id: `usr_${id}`,
  display_name: `Member ${id}`,
  given_name: "Member",
  family_name: id,
  primary_email: `${id}@example.com`,
  status: "active",
  contact_methods: [],
  auth_methods: ["password"],
  updated_at: "2026-07-14T12:00:00.000Z",
});
const invitation = (id: string) => ({
  invitation_id: `ivt_${id}`,
  account_id: account.account_id,
  email: `${id}@example.com`,
  role_key: "viewer",
  status: "pending",
  expires_at: "2026-07-21T12:00:00.000Z",
  accepted_by_user_id: null,
  updated_at: "2026-07-14T12:00:00.000Z",
});
const apiKey = (id: string) => ({
  api_key_id: `key_${id}`,
  user_id: "usr_alex",
  name: `Key ${id}`,
  key_prefix: `key_${id}_`,
  status: "active",
  last_used_at: null,
  updated_at: "2026-07-14T12:00:00.000Z",
});
const many = <T>(count: number, make: (id: string) => T) =>
  Array.from({ length: count }, (_, index) => make(`p${index}`));

type Lists = Readonly<{
  memberships?: readonly unknown[];
  users?: readonly unknown[];
  invitations?: readonly unknown[];
  apiKeys?: readonly unknown[];
  focused?: Readonly<{
    memberships?: readonly unknown[];
    users?: readonly unknown[];
    invitations?: readonly unknown[];
    apiKeys?: readonly unknown[];
  }>;
  totals?: Readonly<{
    memberships?: number;
    users?: number;
    invitations?: number;
    pendingInvitations?: number;
    apiKeys?: number;
    activeApiKeys?: number;
  }>;
  events?: readonly unknown[];
}>;

type Read = Readonly<{ list: string; focused: boolean; sql: string; values: readonly unknown[] }>;

/** A fake Identity database answering the workspace's reads by what each reads, recording them. */
function hubDb(lists: Lists) {
  const reads: Read[] = [];
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    const focused = sql.includes("ANY($2::text[])");
    const record = (list: string) => reads.push({ list, focused, sql, values });
    if (sql.includes("FROM identity_accounts") && sql.includes("WHERE account_id = $1")) {
      record("account");
      return { rows: [account] };
    }
    if (sql.startsWith("SELECT COUNT(*)")) {
      if (sql.includes("FROM identity_api_keys")) {
        record("api-key-count");
        return {
          rows: [{ count: String(lists.totals?.apiKeys ?? 0), active: String(lists.totals?.activeApiKeys ?? 0) }],
        };
      }
      if (sql.includes("FROM identity_users")) {
        record("user-count");
        return { rows: [{ count: String(lists.totals?.users ?? 0) }] };
      }
      if (sql.includes("FROM identity_invitations")) {
        record("invitation-count");
        return {
          rows: [
            { count: String(lists.totals?.invitations ?? 0), pending: String(lists.totals?.pendingInvitations ?? 0) },
          ],
        };
      }
      record("membership-count");
      return { rows: [{ count: String(lists.totals?.memberships ?? 0) }] };
    }
    if (sql.includes("FROM identity_api_keys AS api_keys")) {
      record("api-keys");
      return { rows: focused ? (lists.focused?.apiKeys ?? []) : (lists.apiKeys ?? []) };
    }
    if (sql.includes("FROM identity_users AS users")) {
      record("users");
      return { rows: focused ? (lists.focused?.users ?? []) : (lists.users ?? []) };
    }
    if (sql.includes("FROM identity_memberships AS memberships")) {
      record("memberships");
      return { rows: focused ? (lists.focused?.memberships ?? []) : (lists.memberships ?? []) };
    }
    if (sql.includes("FROM identity_invitations AS invitations")) {
      record("invitations");
      return { rows: focused ? (lists.focused?.invitations ?? []) : (lists.invitations ?? []) };
    }
    if (sql.includes("FROM event_store_events")) {
      record("audit");
      return { rows: lists.events ?? [] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  return { db: { query } as unknown as PgQueryable, reads };
}

describe("Access hub read model", () => {
  it("composes one account workspace with team, API access, totals, and real Identity audit events", async () => {
    const { db, reads } = hubDb({
      memberships: [{ ...membership("alex", "usr_alex"), role_key: "manager" }],
      users: [
        {
          ...user("alex"),
          user_id: "usr_alex",
          display_name: "Alex Clerk",
          password_credential_id: "secret-credential",
          passkey_credential_ids: ["passkey-secret"],
          social_login_links: [{ provider_subject: "secret-subject" }],
        },
      ],
      invitations: [invitation("jordan")],
      apiKeys: [apiKey("storefront")],
      totals: { memberships: 1, users: 1, invitations: 1, pendingInvitations: 1, apiKeys: 1, activeApiKeys: 1 },
      events: [
        {
          event_id: "evt_membership",
          stream_id: "identity.membership-mbr_alex",
          event_type: "identity.membership.granted",
          performed_by_user_id: "usr_operator",
          recorded_at: "2026-07-14T12:00:00.000Z",
        },
      ],
    });

    const hub = await getAccountAccessHub(db, account.account_id, everything);

    expect(hub).toMatchObject({
      account,
      users: [{ user_id: "usr_alex" }],
      memberships: [{ membership_id: "mbr_alex" }],
      invitations: [{ invitation_id: "ivt_jordan" }],
      api_keys: [{ api_key_id: "key_storefront" }],
      audit_events: [{ event_id: "evt_membership" }],
      user_total: 1,
      membership_total: 1,
      invitation_total: 1,
      pending_invitation_total: 1,
      api_key_total: 1,
      active_api_key_total: 1,
    });
    // The user columns are named, so a credential column added to the table never reaches the workspace.
    const usersRead = reads.find((read) => read.list === "users")!;
    expect(usersRead.sql).not.toContain("users.*");
    expect(usersRead.sql).not.toContain("password_credential_id");
    expect(reads.filter((read) => read.focused)).toEqual([]);
    expect(reads.find((read) => read.list === "audit")?.values[0]).toEqual([
      `identity.account-${account.account_id}`,
      "identity.membership-mbr_alex",
      "identity.user-usr_alex",
      "identity.invitation-ivt_jordan",
      "identity.api-key-key_storefront",
    ]);
  });

  it("reads at most a page of each list, most relevant first, with each list's exact total and a bounded history", async () => {
    const { db, reads } = hubDb({
      memberships: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, membership),
      users: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, user),
      invitations: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, invitation),
      apiKeys: many(3, apiKey),
      totals: {
        memberships: 7619,
        users: 7619,
        invitations: 6200,
        pendingInvitations: 6100,
        apiKeys: 3,
        activeApiKeys: 2,
      },
    });

    const hub = await getAccountAccessHub(db, account.account_id, everything);

    expect(hub).toMatchObject({
      membership_total: 7619,
      user_total: 7619,
      invitation_total: 6200,
      pending_invitation_total: 6100,
      api_key_total: 3,
      active_api_key_total: 2,
    });
    expect(hub?.memberships).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    expect(hub?.users).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    expect(hub?.invitations).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    for (const list of ["memberships", "users", "invitations", "api-keys"]) {
      const page = reads.find((read) => read.list === list && !read.focused)!;
      expect(page.sql, list).toMatch(/LIMIT \$2$/);
      expect(page.values, list).toEqual([account.account_id, ACCOUNT_ACCESS_HUB_PAGE_SIZE]);
    }
    expect(reads.find((read) => read.list === "memberships")?.sql).toContain(
      "ORDER BY memberships.status ASC, memberships.updated_at DESC",
    );
    expect(reads.find((read) => read.list === "invitations")?.sql).toContain(
      "ORDER BY CASE WHEN invitations.status = 'pending' THEN 0 ELSE 1 END",
    );
    expect(reads.find((read) => read.list === "api-keys")?.sql).toContain(
      "ORDER BY CASE WHEN api_keys.status = 'active' THEN 0 ELSE 1 END",
    );
    const audit = reads.find((read) => read.list === "audit")!;
    expect(audit.values[0]).toHaveLength(1 + ACCOUNT_ACCESS_HUB_PAGE_SIZE * 3 + 3);
    expect(audit.values[1]).toBe(ACCOUNT_ACCESS_HUB_AUDIT_LIMIT);
  });

  it("includes the focused user, membership, invitation and API key even beyond the first page, once each", async () => {
    const focusedMembership = membership("focus", "usr_focus");
    const { db, reads } = hubDb({
      memberships: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, membership),
      users: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, user),
      invitations: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, invitation),
      apiKeys: many(ACCOUNT_ACCESS_HUB_PAGE_SIZE, apiKey),
      focused: {
        memberships: [focusedMembership, membership("p1")],
        users: [user("focus")],
        invitations: [invitation("focus")],
        apiKeys: [apiKey("focus")],
      },
      totals: { memberships: 900, users: 900, invitations: 900, pendingInvitations: 900, apiKeys: 900 },
    });

    const hub = await getAccountAccessHub(db, account.account_id, everything, {
      userIds: ["usr_focus"],
      membershipIds: ["mbr_p1"],
      invitationIds: ["ivt_focus"],
      apiKeyIds: ["key_focus"],
    });

    expect(hub?.memberships[0]).toEqual(focusedMembership);
    expect(hub?.memberships.filter((row) => row.membership_id === "mbr_p1")).toHaveLength(1);
    expect(hub?.memberships).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE + 1);
    expect(hub?.users[0]?.user_id).toBe("usr_focus");
    expect(hub?.invitations[0]?.invitation_id).toBe("ivt_focus");
    expect(hub?.api_keys[0]?.api_key_id).toBe("key_focus");
    expect(hub?.membership_total).toBe(900);

    const focused = Object.fromEntries(reads.filter((read) => read.focused).map((read) => [read.list, read.values]));
    expect(focused).toEqual({
      memberships: [account.account_id, ["mbr_p1"], ["usr_focus"], ACCOUNT_ACCESS_HUB_PAGE_SIZE],
      users: [account.account_id, ["usr_focus"], ["mbr_p1"], ACCOUNT_ACCESS_HUB_PAGE_SIZE],
      invitations: [account.account_id, ["ivt_focus"], ACCOUNT_ACCESS_HUB_PAGE_SIZE],
      "api-keys": [account.account_id, ["key_focus"], ACCOUNT_ACCESS_HUB_PAGE_SIZE],
    });
    for (const read of reads.filter((candidate) => candidate.focused)) {
      expect(read.sql, read.list).toContain("account_id = $1");
    }
    expect(reads.find((read) => read.list === "audit")?.values[0]).toEqual(
      expect.arrayContaining([
        "identity.membership-mbr_focus",
        "identity.user-usr_focus",
        "identity.invitation-ivt_focus",
        "identity.api-key-key_focus",
      ]),
    );
  });

  it("answers nothing for an account that does not exist, reading no team", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    expect(await getAccountAccessHub({ query } as unknown as PgQueryable, "acc_missing", everything)).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("builds the four-lane attention queue alongside account search", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("SELECT COUNT(*) as count") && sql.includes("identity_account_public_rows")) {
        return { rows: [{ count: "1" }] };
      }
      if (sql.includes("identity_account_public_rows") && sql.includes("ORDER BY display_name")) {
        return { rows: [account] };
      }
      if (sql.includes("invitations.status = 'pending'")) {
        return { rows: [{ invitation_id: "ivt_pending", account_id: account.account_id }] };
      }
      if (sql.includes("status = 'suspended'")) {
        return { rows: [{ ...account, status: "suspended" }] };
      }
      if (sql.includes("memberships.status = 'pending-review'")) {
        return { rows: [{ membership_id: "mbr_review", account_id: account.account_id }] };
      }
      if (sql.includes("WITH last_rotations")) {
        return { rows: [{ api_key_id: "key_rotate", account_id: account.account_id }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const db = { query } as unknown as PgQueryable;

    const home = await getAccessHome(db, { search: "Card", now: new Date("2026-07-14T12:00:00.000Z") });

    expect(home.accounts).toEqual([account]);
    expect(home.account_total).toBe(1);
    expect(home.attention.pending_invitations).toHaveLength(1);
    expect(home.attention.api_keys_needing_rotation).toHaveLength(1);
    expect(home.attention.suspended_accounts).toHaveLength(1);
    expect(home.attention.memberships_awaiting_review).toHaveLength(1);
  });
});
