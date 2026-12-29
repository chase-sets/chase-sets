import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import {
  AUTH_GUEST_CHECKOUT_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS,
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type PermissionKey,
} from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { TypedUlid } from "@chase-sets/primitives/typed-ids";

/** A fixed id. Its time is in 2023, so it is never taken for one minted during a run. */
export const id = <Prefix extends string>(prefix: Prefix, n: number) =>
  `${prefix}_01H0000000${String(n).padStart(16, "0")}` as TypedUlid<Prefix>;

export const accounts = {
  owner: id("acc", 1),
  stranger: id("acc", 2),
  recovery: id("acc", 3),
  suspended: id("acc", 4),
  platform: id("acc", 5),
} as const;

type Headers = Readonly<Record<string, string>>;
/** `may` holds the caller's permissions. It is null where the API sees nobody. */
export type Caller = Readonly<{ headers: Headers; may: readonly string[] | null }>;

/** What opens a route: a permission, any one of several, only being known, or nothing at all. */
export type Needs = PermissionKey | readonly PermissionKey[] | "a caller" | "nothing";

/** What a caller who may not use a route is answered, or null for one who may. */
export function refusal({ may }: Caller, needs: Needs): 401 | 403 | null {
  if (needs === "nothing") return null;
  if (may === null) return 401;
  if (needs === "a caller") return null;
  return [needs].flat().some((permission) => may.includes(permission)) ? null : 403;
}

const callerNames = [
  "owner",
  "owner by bearer",
  "owner beside cookies nobody can decode",
  "manager",
  "fulfillment member",
  "viewer",
  "stranger",
  "recovery",
  "platform admin",
  "member by Google",
  "member with a linked login",
  "member without an email",
  "member Auth's copy does not have",
  "agent",
  "agent of payouts only",
  "agent of the catalog only",
  "platform admin's agent of the catalog only",
  "agent that sells",
  "agent that sells for one whose email is not verified",
  "checkout guest",
  "nobody",
  "session behind an empty one",
  "unknown session",
  "expired session",
  "revoked session",
  "superseded session",
  "suspended account",
  "connector",
] as const;
export type CallerName = (typeof callerNames)[number];

export const insert = (db: PgQueryable, table: string, row: Readonly<Record<string, unknown>>) => {
  const names = Object.keys(row);
  return db.query(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(row).map((value) =>
      value !== null && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value,
    ),
  );
};

export async function seedCallers(auth: PgTransactionalPool, identity: PgTransactionalPool) {
  const services = authModule.createServices(auth, {});
  const tokens: string[] = [];
  const token = (prefix: string) => {
    const minted = `${prefix}${randomBytes(24).toString("base64url")}`;
    tokens.push(minted);
    return minted;
  };
  const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
  const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
  const context = (user: string, account: string) =>
    ({
      tenantId: "tnt_identity",
      audit: { performedByUserId: user, forAccountId: account },
    }) as unknown as EventStoreContext;

  for (const [name, account] of Object.entries(accounts))
    await insert(auth, "auth_identity_accounts", {
      account_id: account,
      name,
      display_name: name,
      account_type: "personal",
      status: name === "suspended" ? "suspended" : "active",
    });
  const members = [
    [1, accounts.owner, "owner"],
    [2, accounts.owner, "viewer"],
    [3, accounts.stranger, "owner"],
    [4, accounts.recovery, "owner"],
    [5, accounts.suspended, "owner"],
    [6, accounts.owner, "owner"],
    [7, accounts.owner, "manager"],
    [8, accounts.owner, "fulfillment"],
    [9, accounts.platform, "platform-admin"],
    [10, accounts.owner, "owner"],
    [11, accounts.owner, "owner"],
    [12, accounts.owner, "owner"],
    [13, accounts.owner, "owner"],
  ] as const;
  const [withLinkedLogin, withoutEmail, withoutUser] = [11, 12, 13];
  /** Those with no verified email, from whom Auth withholds some of what the role may do. */
  const unverified: ReadonlySet<number> = new Set([4, 10, withLinkedLogin, withoutUser]);
  const withheld: ReadonlySet<string> = new Set(EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS);
  const held = (user: number) =>
    resolveRolePermissions(members[user - 1]![2]).filter(
      (permission) => !unverified.has(user) || !withheld.has(permission),
    );
  for (const [n, account, role] of members) {
    await insert(auth, "auth_identity_user_memberships", {
      membership_id: id("mbr", n),
      user_id: id("usr", n),
      account_id: account,
      role_key: role,
      role_permissions: resolveRolePermissions(role),
      status: "active",
    });
    if (n === withoutUser) continue;
    const email = `member-${n}@example.test`;
    await insert(auth, "auth_identity_users", {
      user_id: id("usr", n),
      display_name: `Member ${n}`,
      given_name: "Member",
      family_name: String(n),
      primary_email: n === withoutEmail ? null : email,
      status: "active",
      contact_methods:
        n === withoutEmail
          ? []
          : [{ type: "email", value: email, verifiedAt: unverified.has(n) ? null : "2026-12-01T00:00:00.000Z" }],
      social_login_links:
        n === withLinkedLogin
          ? [{ providerName: "google", providerSubject: "parity", email, linkedAt: "2026-12-01T00:00:00.000Z" }]
          : [],
    });
  }

  let sessions = 0;
  const session = async (
    user: number,
    { expires = inAnHour, by = "passkey" }: Readonly<{ expires?: string; by?: "passkey" | "google" }> = {},
  ) => {
    const [, account] = members[user - 1]!;
    const sessionId = id("ses", ++sessions);
    const secret = token("session_");
    await services.sessions.commandHandler({
      streamId: `auth.session-${sessionId}`,
      command: {
        type: "StartSession",
        sessionId,
        userId: id("usr", user),
        accountId: account,
        availableAccountIds: [account],
        authenticationMethod: by,
        expiresAt: inAnHour,
      },
      context: context(id("usr", user), account),
    });
    await insert(auth, "identity_session_tokens", {
      session_id: sessionId,
      token_hash: hashed(secret),
      expires_at: expires,
    });
    return { sessionId, secret, headers: { cookie: `${AUTH_SESSION_COOKIE_NAME}=${secret}` } };
  };
  const member = async (user: number, headers?: Headers): Promise<Caller> => ({
    headers: headers ?? (await session(user)).headers,
    may: held(user),
  });

  const owner = await session(1);
  const revoked = await session(1);
  await services.sessions.commandHandler({
    streamId: `auth.session-${revoked.sessionId}`,
    command: { type: "RevokeSession" },
    context: context(id("usr", 1), accounts.owner),
  });
  const superseded = await session(6);
  await createPostgresEventStore({ pool: auth }).appendToStream({
    streamId: `auth.user-session-authority-${id("usr", 6)}`,
    expectedVersion: "no_stream",
    context: context(id("usr", 6), accounts.owner),
    events: [
      {
        eventType: "auth.user-session-authority.generation-advanced",
        payload: { userId: id("usr", 6), sessionGeneration: 1 },
      },
    ],
  });

  let grants = 0;
  /** An agent that acts for a member, and may do no more than its scopes and the member may. */
  const agent = async (scopes: readonly string[], user = 1): Promise<Caller> => {
    const [, account] = members[user - 1]!;
    const secret = token("ucp_at_");
    await insert(identity, "identity_linked_platform_authorizations", {
      authorization_id: id("upa", ++grants),
      platform_profile_url: "https://agent.example.test/profile",
      client_id: "parity-agent",
      user_id: id("usr", user),
      account_id: account,
      scopes,
      status: "active",
      access_token_hash: hashed(secret),
      access_token_expires_at: inAnHour,
      granted_at: "2026-12-01T00:00:00.000Z",
    });
    return {
      headers: { authorization: `Bearer ${secret}` },
      may: resolveAgentOAuthScopedPermissions(scopes, held(user)),
    };
  };
  const selling = ["listings:read", "listings:write", "dev.ucp.shopping.checkout:manage"];
  const guest = token("guest_");
  await insert(auth, "identity_guest_checkout_tokens", {
    token_id: id("gct", 1),
    account_id: id("acc", 90),
    token_hash: hashed(guest),
    expires_at: inAnHour,
  });

  const nobody = (headers: Headers = {}): Caller => ({ headers, may: null });
  const callers: Record<CallerName, Caller> = {
    owner: await member(1, owner.headers),
    "owner by bearer": await member(1, { authorization: `Bearer ${owner.secret}` }),
    "owner beside cookies nobody can decode": await member(1, {
      cookie: `theme=%zz; ${owner.headers.cookie}; ${AUTH_SESSION_COOKIE_NAME}=%E0%A4; theme`,
    }),
    manager: await member(7),
    "fulfillment member": await member(8),
    viewer: await member(2),
    stranger: await member(3),
    recovery: await member(4),
    "platform admin": await member(9),
    "member by Google": await member(10, (await session(10, { by: "google" })).headers),
    "member with a linked login": await member(withLinkedLogin),
    "member without an email": await member(withoutEmail),
    "member Auth's copy does not have": await member(withoutUser),
    agent: await agent(["account:read"]),
    "agent of payouts only": await agent(["payouts:read"]),
    "agent of the catalog only": await agent(["catalog:read"]),
    "platform admin's agent of the catalog only": await agent(["catalog:read"], 9),
    "agent that sells": await agent(selling),
    "agent that sells for one whose email is not verified": await agent(selling, 10),
    "checkout guest": {
      headers: { cookie: `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=${guest}` },
      may: ["guest-checkout.manage"],
    },
    nobody: nobody(),
    "session behind an empty one": nobody({ cookie: `${owner.headers.cookie}; ${AUTH_SESSION_COOKIE_NAME}` }),
    "unknown session": nobody({ cookie: `${AUTH_SESSION_COOKIE_NAME}=${token("session_")}` }),
    "expired session": nobody((await session(1, { expires: "2026-12-01T00:00:00.000Z" })).headers),
    "revoked session": nobody(revoked.headers),
    "superseded session": nobody(superseded.headers),
    "suspended account": nobody((await session(5)).headers),
    connector: nobody({ authorization: `Bearer ${token("cc_")}`, cookie: owner.headers.cookie }),
  };
  return { callers, tokens };
}
