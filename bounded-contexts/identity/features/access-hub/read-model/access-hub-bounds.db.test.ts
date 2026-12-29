import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres/schema";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import { module as identityModule } from "../../../index";
import { listApiKeys } from "../../api-keys/read-model/queries";
import { listMemberships } from "../../memberships/read-model/queries";
import { ACCOUNT_ACCESS_HUB_PAGE_SIZE, getAccessHome, getAccountAccessHub } from "./queries";

const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");

const accountId = "acc_hubbig";
const admin = { userId: "usr_hubop", people: true, apiKeys: true, formerMembers: true };
const context: EventStoreContext = {
  tenantId: parseTypedId("tnt_hubbig", "tnt"),
  audit: { performedByUserId: parseTypedId("usr_hubop", "usr"), forAccountId: parseTypedId(accountId, "acc") },
};

// An account with more of everything than the workspace reads at once: 60 active members, and
// one revoked member, "Zz Far", whose membership, user and an accepted invitation sort last.
(base ? describe : describe.skip)("account access hub bounded read", () => {
  let pools: Readonly<Record<"identity", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["identity"], "identity_access_hub_bounds");
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.identity;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ identity: pool });
    await pool.query(eventCorePostgresSchemaSql);
    await bootstrapContextDatabase(identityModule, pool);
    await pool.query(
      `INSERT INTO identity_accounts (account_id, name, display_name, account_type, status)
       VALUES ($1, 'Hub Big LLC', 'Hub Big', 'business', 'active'), ('acc_hubother', 'Other LLC', 'Other', 'business', 'active')`,
      [accountId],
    );
    await pool.query(
      `INSERT INTO identity_users (user_id, display_name, given_name, family_name, primary_email, status)
       SELECT 'usr_hub' || lpad(n::text, 2, '0'), 'Member ' || lpad(n::text, 2, '0'), 'Member', n::text,
              'member' || n || '@example.test', 'active'
       FROM generate_series(0, 59) AS n
       UNION ALL SELECT 'usr_hubzz', 'Zz Far', 'Zz', 'Far', 'far@example.test', 'active'
       UNION ALL SELECT 'usr_hubother', 'Aa Other', 'Aa', 'Other', 'other@example.test', 'active'`,
    );
    await pool.query(
      `INSERT INTO identity_memberships (membership_id, user_id, account_id, role_key, status, updated_at)
       SELECT 'mbr_hub' || lpad(n::text, 2, '0'), 'usr_hub' || lpad(n::text, 2, '0'), $1, 'viewer', 'active',
              timestamptz '2026-12-01T00:00:00Z' + n * interval '1 minute'
       FROM generate_series(0, 59) AS n
       UNION ALL SELECT 'mbr_hubzz', 'usr_hubzz', $1, 'viewer', 'revoked', timestamptz '2026-01-01T00:00:00Z'
       UNION ALL SELECT 'mbr_hubother', 'usr_hubother', 'acc_hubother', 'owner', 'active', timestamptz '2026-12-20T00:00:00Z'`,
      [accountId],
    );
    await pool.query(
      `INSERT INTO identity_invitations (invitation_id, account_id, email, role_key, status, expires_at, updated_at)
       SELECT 'ivt_hub' || lpad(n::text, 2, '0'), $1, 'invitee' || n || '@example.test', 'viewer', 'pending',
              timestamptz '2027-01-01T00:00:00Z', timestamptz '2026-12-01T00:00:00Z' + n * interval '1 minute'
       FROM generate_series(0, 54) AS n
       UNION ALL SELECT 'ivt_hubold', $1, 'far@example.test', 'viewer', 'accepted',
              timestamptz '2026-02-01T00:00:00Z', timestamptz '2026-12-31T00:00:00Z'`,
      [accountId],
    );
    await pool.query(
      `INSERT INTO identity_api_keys (api_key_id, user_id, name, key_prefix, status, updated_at)
       VALUES ('key_hubold', 'usr_hub00', 'Old', 'csk_old', 'revoked', timestamptz '2026-12-30T00:00:00Z'),
              ('key_hubnew', 'usr_hub00', 'New', 'csk_new', 'active', timestamptz '2026-12-01T00:00:00Z'),
              ('key_hubother', 'usr_hubother', 'Other', 'csk_oth', 'active', timestamptz '2026-12-01T00:00:00Z')`,
    );
    const events = createPostgresEventStore({ pool });
    for (const [streamId, eventType] of [
      [`identity.account-${accountId}`, "identity.account.created"],
      ["identity.membership-mbr_hubzz", "identity.membership.revoked"],
    ] as const) {
      await events.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        context,
        events: [{ eventType, payload: {} as never }],
      });
    }
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("reads a page of each list, most relevant first, with exact totals and the page's history only", async () => {
    const hub = await getAccountAccessHub(pool, accountId, admin);

    expect(hub).toMatchObject({
      membership_total: 61,
      user_total: 61,
      invitation_total: 56,
      pending_invitation_total: 55,
      api_key_total: 2,
      active_api_key_total: 1,
    });
    expect(hub?.memberships).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    expect(hub?.memberships[0]?.membership_id).toBe("mbr_hub59");
    expect(hub?.memberships.every((membership) => membership.status === "active")).toBe(true);
    expect(hub?.users).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    expect(hub?.users[0]?.user_id).toBe("usr_hub00");
    expect(hub?.users.map((user) => user.user_id)).not.toContain("usr_hubzz");
    expect(hub?.invitations).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE);
    expect(hub?.invitations.every((invitation) => invitation.status === "pending")).toBe(true);
    expect(hub?.api_keys.map((key) => key.api_key_id)).toEqual(["key_hubnew", "key_hubold"]);
    expect(hub?.audit_events.map((event) => event.stream_id)).toEqual([`identity.account-${accountId}`]);
  });

  it("includes a focused user, membership and invitation beyond the first page, never another account's", async () => {
    const byUser = await getAccountAccessHub(pool, accountId, admin, { userIds: ["usr_hubzz", "usr_hubother"] });
    expect(byUser?.memberships[0]?.membership_id).toBe("mbr_hubzz");
    expect(byUser?.memberships).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE + 1);
    expect(byUser?.users[0]?.user_id).toBe("usr_hubzz");
    expect(byUser?.users.map((user) => user.user_id)).not.toContain("usr_hubother");
    expect(byUser?.audit_events.map((event) => event.stream_id)).toContain("identity.membership-mbr_hubzz");
    expect(byUser?.membership_total).toBe(61);

    const byMembership = await getAccountAccessHub(pool, accountId, admin, {
      membershipIds: ["mbr_hubzz", "mbr_hubother"],
      invitationIds: ["ivt_hubold"],
    });
    expect(byMembership?.memberships.map((membership) => membership.membership_id)).toContain("mbr_hubzz");
    expect(byMembership?.memberships.map((membership) => membership.membership_id)).not.toContain("mbr_hubother");
    expect(byMembership?.users[0]?.user_id).toBe("usr_hubzz");
    expect(byMembership?.invitations[0]?.invitation_id).toBe("ivt_hubold");
    expect(byMembership?.invitations).toHaveLength(ACCOUNT_ACCESS_HUB_PAGE_SIZE + 1);
  });

  it("leaves out what the reader may not see, says so, and keeps their own contact details", async () => {
    await pool.query(
      `INSERT INTO identity_api_keys (api_key_id, user_id, name, key_prefix, status, updated_at)
       VALUES ('key_hubzz', 'usr_hubzz', 'Far', 'csk_far', 'active', timestamptz '2026-12-01T00:00:00Z')`,
    );
    const member = { userId: "usr_hub07", people: false, apiKeys: false, formerMembers: false };
    const everybody = { userIds: ["usr_hub07", "usr_hubzz"], invitationIds: ["ivt_hub01"], apiKeyIds: ["key_hubnew"] };

    const seen = await getAccountAccessHub(pool, accountId, member, everybody);
    expect(seen).toMatchObject({
      invitations: [],
      api_keys: [],
      user_total: 60,
      membership_total: 60,
      invitation_total: null,
      pending_invitation_total: null,
      api_key_total: null,
      active_api_key_total: null,
      withheld: ["member_contacts", "invitations", "api_keys", "former_members"],
    });
    expect(JSON.stringify(seen).match(/[a-z0-9]+@example\.test/g)).toEqual([
      "member7@example.test",
      "member7@example.test",
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/hubzz|csk_|ivt_/);

    // Whoever manages the team finds a revoked membership to reinstate, not the person behind it.
    const manager = await getAccountAccessHub(pool, accountId, { ...member, people: true, apiKeys: true }, everybody);
    expect(manager).toMatchObject({ user_total: 60, membership_total: 61, invitation_total: 56, api_key_total: 2 });
    expect(manager?.memberships.find((row) => row.membership_id === "mbr_hubzz")).toMatchObject({
      status: "revoked",
      user_primary_email: null,
    });
    expect(manager?.users.map((user) => user.user_id)).not.toContain("usr_hubzz");
    expect(manager?.api_keys.map((key) => key.api_key_id)).toEqual(["key_hubnew", "key_hubold"]);
    expect(manager?.withheld).toEqual(["former_members"]);

    const all = await getAccountAccessHub(pool, accountId, admin, everybody);
    expect(all).toMatchObject({ user_total: 61, membership_total: 61, api_key_total: 3, withheld: [] });
    expect(all?.users.find((user) => user.user_id === "usr_hub07")).toMatchObject({
      primary_email: "member7@example.test",
    });
    expect(all?.users.map((user) => user.user_id)).toContain("usr_hubzz");
  });

  it("lists memberships as far as the reader may see them", async () => {
    const viewer = { userId: "usr_hub07", people: false, formerMembers: false };
    const list = (reader: typeof viewer, status?: string) =>
      listMemberships(pool, { accountId, reader, status, limit: 100 });
    const emails = (read: unknown) => JSON.stringify(read).match(/[a-z0-9]+@example\.test/g) ?? [];

    const seen = await list(viewer);
    expect(seen).toMatchObject({ total: 60, withheld: ["member_contacts", "former_members"] });
    expect(seen.items).toHaveLength(60);
    expect(emails(seen)).toEqual(["member7@example.test"]);
    expect(seen.items.every((row) => row.user_display_name)).toBe(true);
    await expect(list(viewer, "revoked")).resolves.toMatchObject({ items: [], total: 0 });

    const manager = await list({ ...viewer, people: true });
    expect(manager).toMatchObject({ total: 61, withheld: ["former_members"] });
    expect(emails(manager)).toHaveLength(60);
    expect(manager.items.find((row) => row.membership_id === "mbr_hubzz")).toMatchObject({
      user_display_name: "Zz Far",
      user_primary_email: null,
      status: "revoked",
    });

    const all = await list({ ...viewer, people: true, formerMembers: true });
    expect(all).toMatchObject({ total: 61, withheld: [] });
    expect(emails(all)).toContain("far@example.test");
  });

  it("names who awaits review on Access's home, with contact details for whoever manages the team", async () => {
    await pool.query(
      `UPDATE identity_memberships SET status = 'pending-review' WHERE membership_id IN ('mbr_hub07', 'mbr_hub08')`,
    );
    const awaiting = async (people: boolean) => {
      const reader = { userId: "usr_hub07", people, formerMembers: false };
      const home = await getAccessHome(pool, { scopeAccountId: accountId, reader });
      return home.attention.memberships_awaiting_review.map((row) => [row.user_display_name, row.user_primary_email]);
    };
    expect(await awaiting(false)).toEqual([
      ["Member 07", "member7@example.test"],
      ["Member 08", null],
    ]);
    expect(await awaiting(true)).toEqual([
      ["Member 07", "member7@example.test"],
      ["Member 08", "member8@example.test"],
    ]);
  });

  it("lists the API keys of one account's members", async () => {
    const keys = await listApiKeys(pool, { accountId, limit: 50 });
    expect(keys.total).toBe(2);
    expect(keys.items.map((key) => key.api_key_id).sort()).toEqual(["key_hubnew", "key_hubold"]);
  });
});
