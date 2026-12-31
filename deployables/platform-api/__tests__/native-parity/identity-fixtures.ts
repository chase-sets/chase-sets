import { createHash, randomBytes } from "node:crypto";
import { resolveAgentOAuthScopedPermissions, resolveRolePermissions } from "@chase-sets/auth-context";
import {
  createPostgresEventStore,
  initializeConfigurationConsumer,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers, type Caller } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;
export type Told = readonly (readonly [type: string, payload: JsonObject])[];

/** The event of each source that a read asks for. Each has one more. */
export const noted = 3;
export const sources = ["identity", "marketplace", "platform-operations"] as const;

/** Nobody is called this, nothing is reached at it, and nobody lives there. None of it may be logged. */
export const invented = {
  juniper: "Juniper Quill",
  before: "Juniper Before",
  email: "juniper.quill@example.test",
  cards: "Quill's Paper Cards",
  legal: "Quill and Nobody Trading",
  odo: "Odo Farrowby",
  odoEmail: "odo.farrowby@example.test",
  odoCards: "Farrowby Curios",
  street: "14 Nowhere Lane",
  phone: "+1 555 010 0199",
  note: "a reason only operators see",
  wren: "Wren Hollis",
  wrenEmail: "wren.hollis@example.test",
  ines: "Ines Tallow",
  inesEmail: "ines.tallow@example.test",
  inesPhone: "+1 555 010 0133",
  asked: "somebody.asked@example.test",
  proof: "what-proves-an-invitation",
  verifier: "5e".repeat(32),
} as const;

/** Accounts beside those of the callers. All but the last kind have a stream alone. */
export const account = {
  removed: id("acc", 20),
  closed: id("acc", 21),
  nameless: id("acc", 22),
  repeated: id("acc", 23),
  "without a type": id("acc", 24),
  "never begun": id("acc", 25),
  unreadable: id("acc", 26),
  "suspended while it was": id("acc", 27),
  nobody: id("acc", 99),
} as const;
/** Users with a row beside those of the callers. */
export const user = {
  wren: id("usr", 30),
  plain: id("usr", 31),
  odd: id("usr", 32),
  former: id("usr", 33),
  nobody: id("usr", 99),
} as const;
/** How many users have a row. */
export const people = 8 + 55;

/** Those of the owner's account, but for `stranger` and the platform's two, and `gone`, whose user has no row. */
export const member = {
  first: id("mbr", 1),
  wren: id("mbr", 60),
  gone: id("mbr", 61),
  former: id("mbr", 64),
  "the platform's former": id("mbr", 65),
  "the platform's, revoked before another": id("mbr", 66),
  stranger: id("mbr", 53),
  platform: id("mbr", 9),
  nobody: id("mbr", 99),
} as const;

/**
 * An account with more of everything than a page of it shows: users, memberships, invitations and keys. Its users
 * are of the platform's account too, where the last of them has a membership that was revoked beside theirs.
 */
export const herd = {
  account: id("acc", 107),
  size: 55,
  user: (n: number) => id("usr", 200 + n),
  member: (n: number) => id("mbr", 200 + n),
  invitation: (n: number) => id("ivt", 200 + n),
  key: (n: number) => id("key", 200 + n),
} as const;

/** Keys by why they are here. The owner has the first four. */
export const key = {
  "old, without a stream": id("key", 1),
  "made anew since": id("key", 2),
  "old, by its stream": id("key", 3),
  revoked: id("key", 4),
  "a viewer's, not yet due": id("key", 5),
  "Wren's": id("key", 6),
  "of a user without a row": id("key", 7),
  "the administrator's": id("key", 8),
  "a stranger's": id("key", 9),
  "a former member's": id("key", 10),
  nobody: id("key", 99),
} as const;

export const invitation = {
  waiting: id("ivt", 1),
  "ahead of its row": id("ivt", 2),
  accepted: id("ivt", 3),
  "a stream alone": id("ivt", 4),
  "a row alone": id("ivt", 5),
  "a stranger's": id("ivt", 6),
  "a stranger's stream alone": id("ivt", 7),
  unreadable: id("ivt", 8),
  "without an address": id("ivt", 9),
  "never begun": id("ivt", 10),
  "a row beside a stream that says less": id("ivt", 11),
  nobody: id("ivt", 99),
} as const;

/** Callers of this context alone, among those every route is asked by. */
export const managingAgent = "agent that manages the account only";
export const platformAgent = "platform admin's agent";

/** How many accounts have a row beside those of the callers. */
export const listed = 57;

/** What a store is called where grants are closed. Each host would make up its own. */
export const storeIdentity = (storeId: "identity" | "marketplace") => ({ storeId, incarnation: "parity" });

const enforcement = (n: number, reason: string) => ({
  enforcement: { version: 1, enforcementActionId: id("enf", n), reason, reference: null },
});

/** Stores a stream of its own, as recorded by one user. */
export const tell = (pool: PgTransactionalPool, kind: string, one: string, events: Told, by = id("usr", 1)) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId: `identity.${kind}-${one}`,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: by, forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: events.map(([type, payload]) => ({ eventType: `identity.${kind}.${type}`, payload })),
  });

async function seedAccounts(db: PgTransactionalPool) {
  const row = (account_id: string, change: Row) =>
    insert(db, "identity_accounts", {
      account_id,
      name: "Paper Cards",
      display_name: "Paper Cards",
      account_type: "personal",
      status: "active",
      updated_at: ago(day),
      ...change,
    });
  await row(accounts.owner, {
    name: invented.legal,
    display_name: invented.cards,
    account_type: "business",
    // The order they are kept in, which is not the one a stream gives them.
    badges: ["trusted-seller", "founding-account"],
    founder_number: 7,
    founders_window_started_at: ago(30 * day),
    founders_window_ends_at: ago(-60 * day),
    last_enforcement_action_id: id("enf", 1),
    last_enforcement_reason: invented.note,
    last_enforcement_reference: { kind: "support-request", supportRequestId: id("sup", 1) },
    last_enforcement_at: ago(40 * day),
    last_global_position: 5,
  });
  await row(accounts.platform, {
    display_name: "",
    badges: ["house-favourite", "manual-payout-review", 7, null, "manual-payout-review"],
  });
  for (let n = 0; n < listed; n += 1) {
    const name = `Shelf ${String(n).padStart(2, "0")}`;
    await row(id("acc", 100 + n), {
      name,
      display_name: ["50% paper", "under_score", "back\\slash", "\u00c9clair cards", "50 paper"][n] ?? name,
      status: n % 10 === 4 ? "suspended" : n % 10 === 5 ? "closed" : "active",
      badges:
        n === 6 ? { "trusted-seller": true } : n === 14 ? ["house-favourite"] : n % 7 === 0 ? ["trusted-seller"] : [],
      founder_number: n === 9 ? 500 : null,
      updated_at: ago(n * hour),
    });
  }

  const created = (accountId: string, change: JsonObject = {}): Told[number] => [
    "created",
    { accountId, name: "Paper Cards", accountType: "personal", displayName: "Paper Cards", ...change },
  ];
  const named = (displayName: string): Told[number] => ["profile-updated", { name: `${displayName} Ltd`, displayName }];
  const founder: Told[number] = ["badge-assigned", { badgeKey: "founding-account", founderNumber: 12 }];
  const trusted: Told[number] = ["badge-assigned", { badgeKey: "trusted-seller" }];
  const window: Told[number] = [
    "founders-window-opened",
    {
      betaAccessStartedAt: "2026-10-01T00:00:00.000Z",
      foundersWindowEndsAt: "2026-12-30T00:00:00.000Z",
      recipientEmail: invented.odoEmail,
    },
  ];
  await tell(db, "account", accounts.owner, [created(accounts.owner), named(invented.before)]);
  await tell(db, "account", accounts.stranger, [
    created(accounts.stranger),
    trusted,
    window,
    founder,
    named(invented.odoCards),
    ["suspended", {}],
    ["reactivated", {}],
    ["suspended", enforcement(2, "payment-risk")],
  ]);
  await tell(db, "account", account.removed, [
    created(account.removed),
    trusted,
    founder,
    ["badge-removed", { badgeKey: "founding-account" }],
    ["badge-removed", { badgeKey: "trusted-seller" }],
    ["display-name-redacted", { actionId: id("rca", 1), operatorUserId: id("usr", 9) }],
  ]);
  await tell(db, "account", account.closed, [created(account.closed), ["closed", {}]]);
  await tell(db, "account", account.nameless, [created(account.nameless, { name: null, displayName: "Only Shown" })]);
  await tell(db, "account", account.repeated, [created(account.repeated), trusted, trusted, founder, founder]);
  await tell(db, "account", account["without a type"], [created(account["without a type"], { accountType: "" })]);
  await tell(db, "account", account["never begun"], [named("Too Early")]);
  await tell(db, "account", account.unreadable, [created(account.unreadable), ["renamed", {}]]);
  const twice = account["suspended while it was"];
  await tell(db, "account", twice, [created(twice), ["suspended", {}], ["suspended", enforcement(3, "payment-risk")]]);
}

async function seedPeople(db: PgTransactionalPool) {
  const user = (n: number, change: Row) =>
    insert(db, "identity_users", {
      user_id: id("usr", n),
      display_name: `Row ${n}`,
      given_name: "Row",
      family_name: String(n),
      primary_email: `row-${n}@example.test`,
      status: "active",
      updated_at: ago(day),
      ...change,
    });
  const created = (n: number, change: JsonObject = {}): Told[number] => [
    "created",
    {
      userId: id("usr", n),
      displayName: `Stream ${n}`,
      givenName: "Stream",
      familyName: String(n),
      primaryEmail: `stream-${n}@example.test`,
      ...change,
    },
  ];
  const renamed = (displayName: string): Told[number] => [
    "profile-updated",
    { displayName, givenName: "Stream", familyName: "Two" },
  ];
  // The stream is ahead of the row and does not say where they are written to.
  await user(1, { display_name: invented.before, primary_email: invented.email });
  await tell(db, "user", id("usr", 1), [
    created(1, { displayName: invented.before, primaryEmail: null }),
    ["passkey-registered", { credentialId: "credential-1" }],
    renamed(invented.juniper),
  ]);
  await user(2, { display_name: "" });
  await tell(db, "user", id("usr", 3), [
    created(3, { displayName: invented.odo, primaryEmail: invented.odoEmail }),
    ["auth-method-enabled", { authMethod: "email_code" }],
    ["suspended", {}],
    ["reactivated", {}],
  ]);
  await tell(db, "user", id("usr", 7), [created(7, { displayName: "", primaryEmail: "" })]);
  await user(8, { primary_email: null });
  await user(9, {});
  await user(30, {
    display_name: invented.wren,
    given_name: "Wren",
    family_name: "50% Hollis",
    primary_email: invented.wrenEmail,
    status: "suspended",
    contact_methods: `[{ "contactMethodId": "${id("ctm", 1)}", "type": "email", "value": "${invented.wrenEmail}",
      "verifiedAt": null }, { "type": "phone", "value": "${invented.phone}", "tries": 1.0 }]`,
    auth_methods: ["password", "passkey", "sms-code"],
    password_credential_id: id("pwd", 1),
    passkey_credential_ids: ["credential-2", "credential-3"],
    social_login_links: [{ provider: "google", subject: "subject-1", linkedAt: "2026-12-01T00:00:00.000Z" }],
    updated_at: ago(minute),
  });
  await user(31, { display_name: "Under_score", given_name: "", family_name: "", primary_email: null });
  await user(32, { display_name: "\u00c9clair \\ Row", updated_at: "2026-02-28T23:59:59.999999Z" });
  await tell(db, "user", id("usr", 9), [renamed("Too Early")]);
  await user(33, {
    display_name: invented.ines,
    given_name: "Ines",
    family_name: "Tallow",
    primary_email: invented.inesEmail,
    contact_methods: [{ type: "phone", value: invented.inesPhone, verifiedAt: null }],
  });
  await tell(db, "user", id("usr", 33), [
    created(33, { displayName: invented.ines, primaryEmail: invented.inesEmail }),
  ]);

  const membership = (n: number, who: number, account_id: string, role_key: string, change: Row = {}) =>
    insert(db, "identity_memberships", {
      membership_id: id("mbr", n),
      user_id: id("usr", who),
      account_id,
      role_key,
      status: "active",
      // No two at once, so that a list has one order.
      updated_at: ago(day + n * minute),
      ...change,
    });
  await membership(1, 1, accounts.owner, "owner");
  await membership(51, 1, accounts.owner, "manager", { updated_at: ago(hour) });
  await membership(52, 1, accounts.owner, "viewer", { updated_at: ago(minute), status: "revoked" });
  await membership(53, 1, accounts.stranger, "viewer", { updated_at: ago(2 * minute) });
  await membership(2, 2, accounts.owner, "viewer");
  const permissions = ["orders.view", "accounts.view", "no_such.thing"];
  await membership(60, 30, accounts.owner, "fulfillment", { role_permissions: permissions, updated_at: ago(hour + 1) });
  await membership(61, 98, accounts.owner, "viewer", { status: "revoked", updated_at: ago(3 * hour) });
  await membership(62, 32, accounts.owner, "viewer", { status: "pending-review" });
  await membership(63, 31, accounts.stranger, "viewer", { status: "pending-review" });
  await membership(9, 9, accounts.platform, "platform-admin");
  await membership(64, 33, accounts.owner, "viewer", { status: "revoked" });
  await membership(65, 33, accounts.platform, "viewer", { status: "revoked" });
  const granted = (n: number, accountId: string, roleKey: string): Told[number] => [
    "granted",
    { membershipId: id("mbr", n), userId: id("usr", n), accountId, roleKey },
  ];
  await tell(db, "membership", member.wren, [
    [
      "granted",
      {
        membershipId: member.wren,
        userId: id("usr", 30),
        accountId: accounts.owner,
        roleKey: "viewer",
      },
    ],
  ]);
  for (const [membershipId, accountId] of [
    [member.former, accounts.owner],
    [member["the platform's former"], accounts.platform],
  ] as const)
    await tell(db, "membership", membershipId, [
      ["granted", { membershipId, userId: id("usr", 33), accountId, roleKey: "viewer" }],
      ["revoked", {}],
    ]);
  await tell(db, "membership", id("mbr", 3), [
    granted(3, accounts.stranger, "viewer"),
    ["role-changed", { roleKey: "manager" }],
    ["revoked", {}],
    ["reinstated", {}],
  ]);
  // Of another account, and one that ended: what the session says is told.
  await tell(db, "membership", id("mbr", 7), [granted(7, accounts.stranger, "owner")]);
  await tell(db, "membership", id("mbr", 8), [granted(8, accounts.owner, "owner"), ["revoked", {}]]);
}

async function seedKeys(db: PgTransactionalPool) {
  const row = (n: number, who: number, name: string, days: number, change: Row = {}) =>
    insert(db, "identity_api_keys", {
      api_key_id: id("key", n),
      user_id: id("usr", who),
      name,
      key_prefix: `key_parity${String(n).padStart(2, "0")}`,
      status: "active",
      updated_at: ago(days * day),
      ...change,
    });
  await row(1, 1, "Old key", 80, { last_used_at: "2026-12-20T01:02:03.456789Z" });
  await row(2, 1, "New key", 100);
  await row(3, 1, "Quiet key", 1);
  await row(4, 1, "Gone key", 200, { status: "revoked" });
  await row(5, 2, "Another key", 75);
  await row(6, 30, "50% \u00c9lan", 2);
  await row(7, 98, "Left key", 90);
  await row(8, 9, "Staff key", 85);
  await row(9, 3, "Curio key", 3);
  await row(10, 33, "Former key", 4);
  /** A stream whose events are so many days old. */
  const stream = async (n: number, who: number, events: readonly (readonly [string, number])[]) => {
    const [one, keyPrefix] = [id("key", n), `key_parity${String(n).padStart(2, "0")}`];
    const payloads: Readonly<Record<string, JsonObject>> = {
      created: { apiKeyId: one, userId: id("usr", who), name: "Key", keyPrefix },
      rotated: { keyPrefix },
      "verifier-recorded": { keyPrefix, secretHash: invented.verifier },
    };
    await tell(
      db,
      "api-key",
      one,
      events.map(([type]) => [type, payloads[type]!]),
    );
    for (const [index, [, days]] of events.entries())
      await db.query("UPDATE event_store_events SET recorded_at = $1 WHERE stream_id = $2 AND stream_version = $3", [
        ago(days * day),
        `identity.api-key-${one}`,
        index + 1,
      ]);
  };
  await stream(2, 1, [
    ["created", 100],
    ["verifier-recorded", 100],
    ["rotated", 5],
    ["verifier-recorded", 5],
  ]);
  // What proves a key is stored later than the key is made, and does not make it new.
  await stream(3, 1, [
    ["created", 77],
    ["verifier-recorded", 1],
  ]);
  await stream(6, 30, [["created", 76.001]]);
  await stream(10, 33, [["created", 4]]);
  await insert(db, "identity_api_key_secrets", {
    api_key_id: key["made anew since"],
    user_id: id("usr", 1),
    key_prefix: "key_parity02",
    secret_hash: invented.verifier,
  });
}

async function seedHerd(db: PgTransactionalPool) {
  await insert(db, "identity_memberships", {
    membership_id: member["the platform's, revoked before another"],
    user_id: herd.user(herd.size - 1),
    account_id: accounts.platform,
    role_key: "viewer",
    status: "revoked",
    updated_at: ago(30 * day),
  });
  for (let n = 0; n < herd.size; n += 1) {
    const name = `Herd ${String(n).padStart(2, "0")}`;
    const updated_at = ago(10 * day + n * hour);
    await insert(db, "identity_users", {
      user_id: herd.user(n),
      display_name: name,
      given_name: "Herd",
      family_name: String(n),
      primary_email: `herd-${n}@example.test`,
      status: "active",
      updated_at,
    });
    await insert(db, "identity_memberships", {
      membership_id: herd.member(n),
      user_id: herd.user(n),
      account_id: herd.account,
      role_key: "viewer",
      status: "active",
      updated_at,
    });
    await insert(db, "identity_memberships", {
      membership_id: id("mbr", 300 + n),
      user_id: herd.user(n),
      account_id: accounts.platform,
      role_key: "viewer",
      status: "active",
      updated_at: ago(20 * day + n * hour),
    });
    await insert(db, "identity_invitations", {
      invitation_id: herd.invitation(n),
      account_id: herd.account,
      email: `herd-asked-${n}@example.test`,
      role_key: "viewer",
      status: n % 2 === 0 ? "pending" : "cancelled",
      expires_at: ago(-5 * day - n * hour),
      updated_at,
    });
    await insert(db, "identity_api_keys", {
      api_key_id: herd.key(n),
      user_id: herd.user(n),
      name,
      key_prefix: `key_herd00${String(n).padStart(2, "0")}`,
      status: n % 3 === 0 ? "revoked" : "active",
      updated_at,
    });
  }
}

async function seedInvitations(db: PgTransactionalPool) {
  const until = "2027-01-31T12:00:00.000Z";
  const row = (invitation_id: string, minutes: number, change: Row = {}) =>
    insert(db, "identity_invitations", {
      invitation_id,
      account_id: accounts.owner,
      email: `asked-${minutes}@example.test`,
      role_key: "viewer",
      status: "pending",
      // No two at once either.
      expires_at: new Date(Date.parse(until) - minutes * minute).toISOString(),
      updated_at: ago(minutes * minute),
      ...change,
    });
  const created = (invitationId: string, minutes: number, change: JsonObject = {}): Told[number] => [
    "created",
    {
      invitationId,
      accountId: accounts.owner,
      email: `asked-${minutes}@example.test`,
      roleKey: "viewer",
      expiresAt: until,
      ...change,
    },
  ];
  const proved: Told[number] = ["acceptance-token-issued", { tokenHash: invented.proof, expiresAt: until }];
  const later: Told[number] = ["resent", { expiresAt: "2027-02-28T12:00:00Z" }];
  const by = (userId: string): Told[number] => ["accepted", { userId, acceptedAt: "2026-12-20T00:00:00.000Z" }];

  await row(invitation.waiting, 1, { email: invented.asked });
  await tell(db, "invitation", invitation.waiting, [created(invitation.waiting, 1, { email: invented.asked }), proved]);
  await row(invitation["ahead of its row"], 2);
  await tell(db, "invitation", invitation["ahead of its row"], [
    created(invitation["ahead of its row"], 2),
    later,
    proved,
    by(user.wren),
  ]);
  await row(invitation.accepted, 3, { status: "accepted", accepted_by_user_id: user.wren, role_key: "manager" });
  await tell(db, "invitation", invitation.accepted, [
    created(invitation.accepted, 3, { roleKey: "manager" }),
    proved,
    by(user.wren),
  ]);
  await tell(db, "invitation", invitation["a stream alone"], [
    created(invitation["a stream alone"], 4),
    later,
    ["expired", {}],
  ]);
  await row(invitation["a row alone"], 5, { status: "declined", expires_at: "2026-12-01T00:00:00.123456Z" });
  await row(invitation["a stranger's"], 6, { account_id: accounts.stranger });
  await tell(db, "invitation", invitation["a stranger's"], [
    created(invitation["a stranger's"], 6, { accountId: accounts.stranger }),
    ["cancelled", {}],
  ]);
  await tell(db, "invitation", invitation["a stranger's stream alone"], [
    created(invitation["a stranger's stream alone"], 7, { accountId: accounts.stranger }),
    ["declined", {}],
  ]);
  await row(invitation.unreadable, 8);
  await tell(db, "invitation", invitation.unreadable, [created(invitation.unreadable, 8), ["renamed", {}]]);
  await tell(db, "invitation", invitation["without an address"], [
    created(invitation["without an address"], 9, { email: "" }),
  ]);
  await tell(db, "invitation", invitation["never begun"], [later]);
  await row(invitation["a row beside a stream that says less"], 11, { account_id: id("acc", 100) });
  await tell(db, "invitation", invitation["a row beside a stream that says less"], [later, ["cancelled", {}]]);
}

/** Numbers and texts as a database may hold them. */
const odd = `{ "status": "verified", "score": 1.0, "exact": 0.10, "tiny": 1e-7, "note": "\\u00e9 \\"${invented.street}\\"",
  "messages": [null, { "code": "", "deep": [[], {}] }] }`;

async function seedAddresses(db: PgQueryable) {
  let made = 0;
  const address = (label: string, change: Row = {}) =>
    insert(db, "identity_shipping_addresses", {
      shipping_address_id: id("adr", (made += 1)),
      account_id: accounts.owner,
      label,
      recipient_name: invented.juniper,
      line1: invented.street,
      city: "Nowhere",
      state: "ZZ",
      postal_code: "00000",
      country: "US",
      created_at: ago(90 * day),
      updated_at: ago(day),
      ...change,
    });
  await address("b");
  await address("a");
  await address("C");
  await address("newest", { updated_at: ago(minute), verification: odd });
  await address("the usual one", {
    is_default: true,
    updated_at: ago(60 * day),
    company: invented.legal,
    line2: "",
    phone: invented.phone,
    email: invented.email,
    verification: { status: "unverified" },
  });
  await address("not used any more", { is_archived: true, updated_at: ago(hour), verification: "null" });
  await address("not used, once the usual one", { is_archived: true, is_default: true });
  await address("a stranger's", { account_id: accounts.stranger, recipient_name: invented.odo });
}

async function seedConsents(db: PgQueryable) {
  let made = 0;
  const consent = async (days: number, change: Row = {}, current = true) => {
    const row: Row = {
      consent_id: id("cns", (made += 1)),
      subject_type: "user",
      user_id: id("usr", 1),
      account_id: accounts.owner,
      policy_key: "privacy-notice",
      policy_version: "v1",
      status: "recorded",
      recorded_at: ago(days * day),
      withdrawn_at: null,
      updated_at: ago(days * day),
      ...change,
    };
    await insert(db, "identity_consents", row);
    if (current)
      await insert(db, "identity_consent_current_states", {
        ...row,
        subject_id: row.subject_type === "user" ? row.user_id : row.account_id,
        last_event_global_position: made,
      });
  };
  await consent(30, {}, false);
  await consent(10, { policy_version: "v2" });
  await consent(20, { subject_type: "account", policy_key: "seller_terms" });
  await consent(40, { subject_type: "account", policy_key: "seller_terms", policy_version: "v0" }, false);
  await consent(5, { policy_key: "100% paper", account_id: accounts.stranger });
  await consent(6, { policy_key: "letters", account_id: null, status: "withdrawn", withdrawn_at: ago(minute) });
  // Not the caller's to see: their account of another, and what a colleague agreed to.
  await consent(4, { subject_type: "account", policy_key: "seller_terms", account_id: accounts.stranger });
  await consent(3, { user_id: id("usr", 7) });
  await consent(2, { subject_type: "account", policy_key: "buyer_terms", user_id: id("usr", 7) });
}

/** An agent that acts for a member of an account, and may do no more than its scopes and their role. */
async function seedAgent(
  db: PgQueryable,
  n: number,
  scopes: readonly string[],
  [user, account_id, role]: readonly [number, string, "owner" | "platform-admin"],
) {
  const token = `ucp_at_${randomBytes(24).toString("base64url")}`;
  await insert(db, "identity_linked_platform_authorizations", {
    authorization_id: id("upa", n),
    platform_profile_url: "https://agent.example.test/profile",
    client_id: "parity-agent",
    user_id: id("usr", user),
    account_id,
    scopes,
    status: "active",
    access_token_hash: createHash("sha256").update(token).digest("hex"),
    access_token_expires_at: ago(-hour),
    granted_at: ago(day),
  });
  const may = resolveAgentOAuthScopedPermissions(scopes, resolveRolePermissions(role));
  const agent: Caller = { headers: { authorization: `Bearer ${token}` }, may };
  return { agent, token };
}

export async function seedIdentity(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const db = api.pools.identity;
    for (const source of sources) await noteEvents(api.pools[source], source, noted + 1);
    for (const store of ["identity", "marketplace"] as const)
      await initializeConfigurationConsumer(api.pools[store], storeIdentity(store));
    const { callers, tokens } = await seedCallers(api.pools.auth, db);
    // It may change the account and not look at it.
    const managing = await seedAgent(db, 90, ["account:manage"], [1, accounts.owner, "owner"]);
    const administrator = [9, accounts.platform, "platform-admin"] as const;
    const platform = await seedAgent(db, 91, ["account:read", "account:manage"], administrator);
    await seedAccounts(db);
    await seedPeople(db);
    await seedInvitations(db);
    await seedKeys(db);
    await seedHerd(db);
    await seedAddresses(db);
    await seedConsents(db);
    const wanted = { color_mode: "dark", density: "compact", reduced_motion: "always", locale: "en" };
    await insert(db, "identity_user_preferences", {
      user_id: id("usr", 1),
      ...wanted,
      time_zone: "America/Chicago",
      updated_at: ago(day),
    });
    await insert(db, "identity_user_preferences", {
      user_id: id("usr", 3),
      ...wanted,
      color_mode: "",
      time_zone: "Nowhere/\u00c9",
      updated_at: ago(day),
    });
    for (const [n, act] of [
      [7, "listing-created"],
      [12, "offer-submitted"],
    ] as const)
      await insert(db, "identity_founder_claims", {
        account_id: id("acc", 700 + n),
        founder_number: n,
        qualifying_act_type: act,
        qualifying_act_id: id("lst", n),
        claimed_at: ago(day),
        last_stream_version: 1,
      });
    // Callers of this context alone, so `CallerName` does not name them.
    const everyone = { ...callers, [managingAgent]: managing.agent, [platformAgent]: platform.agent };
    return {
      callers: everyone,
      secrets: [...tokens, managing.token, platform.token, ...Object.values(invented)],
    };
  } finally {
    await api.close();
  }
}
