import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import { AUTH_SESSION_COOKIE_NAME, resolveRolePermissions } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  initializeConfigurationConsumer,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { ofGuests, seedGuests } from "./auth-guests";
import { ofPasskeys, seedPasskeys } from "./auth-passkey-holders";
import { ofRequests, seedRequests } from "./auth-requests";
import { kepts, seedWhoSignIn } from "./auth-who-signs-in";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** The event of each source that a read asks for. Each has one more. */
export const noted = 3;
export const sources = ["auth", "identity", "ordering", "fulfillment", "payments"] as const;

/** Nobody is called this and nothing is reached at it. None of it may be logged, nor searched for aloud. */
export const invented = {
  juniper: "Juniper Quill",
  email: "juniper.quill@example.test",
  cards: "Quill's Paper Cards",
  legal: "Quill and Nobody Trading",
} as const;

/** An agent of the owner's whose grant lets it manage the account. */
export const manages = { authorization: `Bearer ucp_at_${randomBytes(24).toString("base64url")}` } as const;

/** What Auth keeps of a credential and tells nobody. */
export const credential = {
  external: `external_${randomBytes(24).toString("base64url")}`,
  key: `key_${randomBytes(24).toString("base64url")}`,
  password: `hash_${randomBytes(24).toString("base64url")}`,
} as const;

/** One of the platform admin's, with the same grant. */
export const administers = { authorization: `Bearer ucp_at_${randomBytes(24).toString("base64url")}` } as const;

/** Agents of the owner's whose grants hold more than Auth writes, and something else than a list. */
const bearer = () => ({ authorization: `Bearer ucp_at_${randomBytes(24).toString("base64url")}` }) as const;
export const oddly = bearer();
export const unscoped = bearer();
const oddScopes = ["offers:write", "operations:read", 7, "made:up", "account:read", "offers:write", null];

/** Sign-ins by name. Those of the callers themselves are in their streams alone. */
export const session = {
  current: id("ses", 101),
  "past its end": id("ses", 102),
  "past its end and revoked": id("ses", 103),
  "recorded as over": id("ses", 104),
  "for another account": id("ses", 105),
  "for an account without a row": id("ses", 106),
  "of a stranger": id("ses", 111),
  "of a user without a row": id("ses", 112),
  "of an odd name": id("ses", 113),
  "of the platform admin": id("ses", 114),
  nobodys: id("ses", 999),
} as const;
/** Who has sign-ins to end and to move: an owner here, and a viewer in the two others. */
export const mover = 21;
const spares = [
  "witness",
  "ended by an administrator",
  "left",
  "left behind",
  "moved",
  "moves away",
  "strands",
  "over",
  "relied on",
  "relied on and moved",
  "relied on to the end",
  "crash after the end",
  "left everywhere",
  "held",
  "held at its events",
  "crash journal",
  "crash event",
  "crash commit",
  "crash move",
  "race of ends",
  "race of moves",
  "race of both",
  "by Google",
  "by Google for staff",
  "by Facebook",
  "changing",
] as const;
export type Spare = (typeof spares)[number];

/** Sign-ins with a history, unlike those that are read. */
export const spare = Object.fromEntries(
  spares.map((name, n) => {
    const secret = `session_${randomBytes(24).toString("base64url")}`;
    const headers = { cookie: `${AUTH_SESSION_COOKIE_NAME}=${secret}` };
    return [name, { sessionId: id("ses", 300 + n), secret, headers }];
  }),
) as Readonly<Record<Spare, Readonly<{ sessionId: string; secret: string; headers: Readonly<{ cookie: string }> }>>>;

/** What the stores are called where grants are closed. Identity alone wants its own to have its name. */
export const store = (name: "auth" | "identity" | "marketplace") => ({
  storeId: name === "identity" ? name : `parity-${name}`,
  incarnation: "parity",
});

/** How many of them are user 1's, how many are others', and how many more a colleague has. */
export const owned = 6;
export const others = 4;
export const more = 60;

async function seedPeople(db: PgQueryable) {
  const verified = [{ type: "email", value: invented.email, verifiedAt: "2026-12-01T00:00:00.000Z" }];
  await db.query(
    "UPDATE auth_identity_users SET display_name = $1, primary_email = $2, contact_methods = $3 WHERE user_id = $4",
    [invented.juniper, invented.email, JSON.stringify(verified), id("usr", 1)],
  );
  await db.query("UPDATE auth_identity_accounts SET display_name = $1, name = $2 WHERE account_id = $3", [
    invented.cards,
    invented.legal,
    accounts.owner,
  ]);
  await insert(db, "auth_identity_users", {
    user_id: id("usr", 20),
    display_name: "50% under_score \\ \u00c9clair",
    given_name: "",
    family_name: "",
    primary_email: null,
    status: "suspended",
  });
}

async function seedSessions(db: PgQueryable) {
  const row = (session_id: string, user: number, minutes: number, change: Row = {}) =>
    insert(db, "identity_sessions", {
      session_id,
      user_id: id("usr", user),
      account_id: accounts.owner,
      available_account_ids: [accounts.owner],
      authentication_method: "passkey",
      status: "active",
      expires_at: ago(-day),
      started_at: ago(minutes * minute + hour),
      session_generation: 7,
      updated_at: ago(minutes * minute),
      ...change,
    });
  await row(session.current, 1, 1, { available_account_ids: [accounts.owner, accounts.stranger] });
  await row(session["past its end"], 1, 2, { expires_at: ago(minute), authentication_method: "password" });
  await row(session["past its end and revoked"], 1, 3, { expires_at: ago(minute), status: "revoked" });
  await row(session["recorded as over"], 1, 4, { status: "expired", available_account_ids: [] });
  await row(session["for another account"], 1, 5, {
    account_id: accounts.stranger,
    authentication_method: "magic_link",
    updated_at: "2026-12-01T01:02:03.456789Z",
  });
  await row(session["for an account without a row"], 1, 6, {
    account_id: id("acc", 99),
    available_account_ids: { odd: [1.0, null, "\u00e9"] },
    status: "",
    updated_at: "2026-11-01T00:00:00Z",
  });
  await row(session["of a stranger"], 3, 7, { account_id: accounts.stranger });
  await row(session["of a user without a row"], 99, 8);
  await row(session["of an odd name"], 20, 9, { account_id: accounts.platform });
  await row(session["of the platform admin"], 9, 10);
  for (let n = 0; n < more; n += 1)
    await row(id("ses", 200 + n), 7, 100 + n, {
      status: n % 10 === 4 ? "revoked" : "active",
      expires_at: ago(n % 10 === 5 ? hour : -day),
      authentication_method: n % 2 === 0 ? "phone_code" : "social:google",
    });
}

/** How those sign-ins were made that were not by passkey. */
const made: Partial<
  Record<Spare, Readonly<{ authenticationMethod: "google" | "facebook"; adminWorkspaceSso?: true }>>
> = {
  "by Google": { authenticationMethod: "google" },
  "by Google for staff": { authenticationMethod: "google", adminWorkspaceSso: true },
  "by Facebook": { authenticationMethod: "facebook" },
};

/** What accounts were granted beside their roles. The names are nobody's: whichever stands there is told. */
export const capabilities = { first: "parity.first", second: "parity.second" } as const;
async function seedCapabilities(db: PgQueryable) {
  for (const [n, account_id, capability_key, change] of [
    [1, accounts.owner, capabilities.second, {}],
    [2, accounts.owner, capabilities.first, { version: 7 }],
    [3, accounts.owner, "parity.revoked", { status: "revoked" }],
    [4, accounts.owner, "parity.elsewhere", { tenant_id: "tnt_other" }],
    [5, accounts.recovery, capabilities.first, {}],
    [6, accounts.platform, capabilities.first, {}],
  ] as const)
    await insert(db, "auth_identity_account_capabilities", {
      tenant_id: "tnt_identity",
      account_id,
      capability_key,
      assignment_id: id("cap", n),
      version: 1,
      status: "granted",
      ...change,
    });
}

async function seedSpares(db: PgTransactionalPool) {
  await insert(db, "auth_identity_users", {
    user_id: id("usr", mover),
    display_name: "Member Mover",
    given_name: "Member",
    family_name: "Mover",
    primary_email: "member-mover@example.test",
    status: "active",
    contact_methods: [{ type: "email", value: "member-mover@example.test", verifiedAt: "2026-12-01T00:00:00.000Z" }],
    social_login_links: [],
  });
  for (const [n, account_id, role_key] of [
    [121, accounts.owner, "owner"],
    [122, accounts.stranger, "viewer"],
    [123, accounts.recovery, "viewer"],
  ] as const)
    await insert(db, "auth_identity_user_memberships", {
      membership_id: id("mbr", n),
      user_id: id("usr", mover),
      account_id,
      role_key,
      role_permissions: resolveRolePermissions(role_key),
      status: "active",
    });
  const services = authModule.createServices(db, {});
  for (const [name, { sessionId, secret }] of Object.entries(spare)) {
    await services.sessions.commandHandler({
      streamId: `auth.session-${sessionId}`,
      command: {
        type: "StartSession",
        sessionId: sessionId as ReturnType<typeof id<"ses">>,
        userId: id("usr", mover),
        accountId: accounts.owner,
        availableAccountIds: [accounts.owner, accounts.stranger, accounts.recovery],
        authenticationMethod: "passkey",
        expiresAt: ago(-day),
        ...made[name as Spare],
      },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", mover), forAccountId: accounts.owner },
      } as unknown as EventStoreContext,
    });
    await insert(db, "identity_session_tokens", {
      session_id: sessionId,
      token_hash: createHash("sha256").update(secret).digest("hex"),
      expires_at: ago(-day),
    });
  }
}

export async function seedAuth(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const db = api.pools.auth;
    for (const source of sources) await noteEvents(api.pools[source], source, noted + 1);
    for (const name of ["auth", "identity", "marketplace"] as const)
      await initializeConfigurationConsumer(api.pools[name], store(name));
    const { callers, tokens } = await seedCallers(db, api.pools.identity);
    const agent = async (
      n: number,
      { authorization }: typeof manages,
      user: number,
      account_id: string,
      scopes: unknown = ["account:manage"],
    ) => {
      const secret = authorization.slice("Bearer ".length);
      await insert(api.pools.identity, "identity_linked_platform_authorizations", {
        authorization_id: id("upa", n),
        platform_profile_url: "https://agent.example.test/profile",
        client_id: "parity-agent",
        user_id: id("usr", user),
        account_id,
        scopes,
        status: "active",
        access_token_hash: createHash("sha256").update(secret).digest("hex"),
        access_token_expires_at: ago(-hour),
        granted_at: "2026-12-01T00:00:00.000Z",
      });
      return secret;
    };
    const agents = [
      await agent(90, manages, 1, accounts.owner),
      await agent(91, administers, 9, accounts.platform),
      await agent(92, oddly, 1, accounts.owner, oddScopes),
      await agent(93, unscoped, 1, accounts.owner, { 0: "account:read" }),
    ];
    await seedPeople(db);
    await seedSessions(db);
    await seedSpares(db);
    await seedCapabilities(db);
    await seedWhoSignIn(db);
    await seedPasskeys(db);
    await seedGuests(db);
    await seedRequests(db, api.pools["public-presence"]);
    const spared = Object.values(spare).map(({ secret }) => secret);
    const own = [...Object.values(invented), ...Object.values(credential)];
    const secrets = [...spared, ...tokens, ...agents, ...own, ...kepts, ...ofPasskeys, ...ofGuests, ...ofRequests];
    return { callers, secrets };
  } finally {
    await api.close();
  }
}
