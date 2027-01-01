import { createHash, randomBytes } from "node:crypto";
import { initializeConfigurationConsumer } from "@chase-sets/event-core-postgres";
import { platformAgentGuardrailsSchemaSql } from "@chase-sets/platform-runtime/agent-guardrails";
import { platformMcpAuditLogSchemaSql } from "@chase-sets/platform-runtime/mcp-audit-log";
import type { Subject } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";
import { storeIdentity } from "./identity-fixtures";

const hour = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * hour).toISOString();
const hashed = (text: string) => createHash("sha256").update(text).digest("hex");

/** The grants, by what is told of each. */
export const grant = {
  whole: id("upa", 50),
  second: id("upa", 51),
  ended: id("upa", 52),
  foreign: id("upa", 53),
  odd: id("upa", 54),
  leaving: id("upa", 55),
  adopted: id("upa", 56),
} as const;
export const client = { plain: "parity-plain", calling: "parity-calling", local: "parity-local" } as const;

/** Clients that ask to be let in, by how they are registered, and where the first sends people back to. */
export const asking = {
  plain: "parity-asking",
  nameless: "parity-nameless",
  renewing: "parity-renewing",
  secretive: "parity-secretive",
} as const;
export const callback = "https://agent.example.test/callback";

/** Grants whose tokens are renewed. */
export const renewed = {
  plain: id("upa", 60),
  limited: id("upa", 61),
  relied: id("upa", 62),
  scopeless: id("upa", 63),
  raced: id("upa", 64),
  struck: id("upa", 65),
  late: id("upa", 66),
  ended: id("upa", 67),
} as const;
export type Renewed = keyof typeof renewed;
/** What each is renewed with. */
export const renewing = Object.fromEntries(
  Object.keys(renewed).map((name) => [name, `ucp_rt_${randomBytes(18).toString("hex")}`]),
) as Readonly<Record<Renewed, string>>;

/** At what a host dies while it ends a grant, in the order they come. */
export const steps = ["admitted", "terminal", "cleaned", "paid", "untold", "excluded", "completed"] as const;
const endings = [
  "early",
  "earlyPerson",
  "access",
  "refresh",
  "form",
  "keyed",
  "person",
  "personKeyed",
  "relied",
  "reliedPerson",
  "unpaid",
  "unpaidPerson",
  "unsent",
  "unsentPerson",
  "raced",
  "racedPerson",
  ...steps.flatMap((step) => [`${step}Lost`, `${step}Kept`] as const),
] as const;
type Ending = (typeof endings)[number];
const minted = (prefix: string) => `${prefix}_${randomBytes(18).toString("hex")}`;
/** Grants that are ended, each with its tokens, a way to pay and an order update that waits. */
export const ending = Object.fromEntries(
  endings.map((name, n) => [name, { id: id("upa", 70 + n), access: minted("ucp_at"), refresh: minted("ucp_rt") }]),
) as Readonly<Record<Ending, Readonly<{ id: string; access: string; refresh: string }>>>;

/** Tokens nobody signs in with. */
export const token = Object.fromEntries(
  ["access", "refresh", "late", "lateRefresh", "ended", "endless"].map((name) => [
    name,
    `ucp_at_${randomBytes(24).toString("base64url")}`,
  ]),
) as Readonly<Record<"access" | "refresh" | "late" | "lateRefresh" | "ended" | "endless", string>>;
export const secret = `whsec_${randomBytes(32).toString("base64url")}`;
export const address = "https://agent.example.test/orders?from=chase-sets";

/** Why calls ended, of each outcome there is and one there is not. */
const reasons: readonly (readonly [outcome: string, reason: string | null])[] = [
  ["allowed", null],
  ["allowed", "idempotency-replay"],
  ["allowed", "something else"],
  ["failed", "a message of the handler"],
  ["failed", null],
  ["unknown", "Invalid MCP tool arguments."],
  ...[
    "operator-authority-no-membership",
    "operator-authority-inactive",
    "operator-authority-not-platform-admin",
    "operator-authority-membership-mismatch",
    "operator-authority-authority-unavailable",
    "operator-authority-",
    "operator-grant-scope-missing",
    "operator-role-permission-missing",
    "MCP tool accountId must match the authenticated actor account.",
    "MCP resource accountId must match the authenticated actor account.",
    "Invalid MCP tool arguments.",
    "Invalid MCP tool arguments",
    "Owner-authoritative tools require a canonical UUIDv4 idempotency key.",
    "An idempotency key is required for this MCP tool.",
    "Idempotency key was already used with different MCP tool arguments.",
    "Too many MCP tool calls are already running for this principal.",
    "Too many MCP tool calls are already running. Retry shortly.",
    "This agent grant is sending writes too quickly. Retry after the rate-limit window.",
    "MCP tool call limiter is unavailable.",
    "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.",
    "This idempotency key was used before and its answer is no longer kept. Look up what that call did. The key will not run it again.",
    "Missing required OAuth scope: listings:write",
    "Missing required permission: listings.manage",
    "Confirmation is required for this tool.",
    "Confirmation text does not match.",
    "Confirmation input field confirm is missing.",
    "dryRun is not supported here.",
    "The idempotency key is too long.",
    "No runtime handler is registered for this tool.",
    "idempotency-replay",
    "",
  ].map((reason) => ["denied", reason] as const),
];

type Pools = ReturnType<typeof composeTypeScriptApi>["pools"];

async function seedGrants(auth: NonNullable<Pools["auth"]>, identity: NonNullable<Pools["identity"]>) {
  for (const row of [
    { client_id: client.plain, client_name: "Plain Agent", client_uri: "https://plain.example.test" },
    {
      client_id: client.calling,
      client_name: null,
      client_uri: null,
      webhook_callback_url: address,
      webhook_signing_secret: secret,
      webhook_signing_secret_created_at: ago(48),
    },
    {
      client_id: client.local,
      client_name: "",
      client_uri: "",
      webhook_callback_url: "https://10.0.0.8/orders",
      webhook_signing_secret: "short",
      webhook_signing_secret_created_at: null,
    },
  ])
    await insert(auth, "identity_ucp_oauth_clients", {
      platform_profile_url: "https://agent.example.test/profile",
      ...row,
    });
  const granted = (own: Readonly<Record<string, unknown>>) =>
    insert(identity, "identity_linked_platform_authorizations", {
      platform_profile_url: "https://agent.example.test/profile",
      client_id: client.plain,
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes: ["dev.ucp.shopping.order:read"],
      status: "active",
      access_token_hash: hashed(randomBytes(24).toString("hex")),
      access_token_expires_at: ago(-24),
      granted_at: "2026-12-05T00:00:00.000Z",
      updated_at: "2026-12-06T07:08:09.123456Z",
      ...own,
    });
  await granted({
    authorization_id: grant.whole,
    scopes: ["orders:unknown", "support:write", "operations:write", "catalog:read", "catalog:read", 7, "account:read"],
    access_token_hash: hashed(token.access),
    refresh_token_hash: hashed(token.refresh),
    access_token_expires_at: "2099-01-02T03:04:05.678901Z",
    refresh_token_expires_at: "2099-02-02T03:04:05Z",
    absolute_expires_at: "2099-03-02T03:04:05Z",
    last_refreshed_at: "2026-12-06T07:08:09Z",
    refresh_token_rotated_at: "2026-12-06T07:08:09Z",
  });
  await granted({
    authorization_id: grant.second,
    client_id: client.calling,
    access_token_hash: hashed(token.late),
    refresh_token_hash: hashed(token.lateRefresh),
    access_token_expires_at: "2026-12-01T00:00:00Z",
    refresh_token_expires_at: "2026-12-02T00:00:00Z",
  });
  await granted({
    authorization_id: grant.ended,
    client_id: "https://documents.example.test/agent.json",
    access_token_hash: hashed(token.ended),
    status: "revoked",
    revoked_at: "2026-12-07T00:00:00Z",
    revocation_reason: "token_revocation",
  });
  await granted({
    authorization_id: grant.foreign,
    client_id: client.calling,
    user_id: id("usr", 3),
    account_id: accounts.stranger,
  });
  await granted({
    authorization_id: grant.odd,
    client_id: client.local,
    scopes: { "catalog:read": true },
    access_token_expires_at: "2026-12-01T00:00:00Z",
    refresh_token_hash: hashed(token.endless),
    refresh_token_expires_at: ago(-24),
    granted_at: "2026-12-04T00:00:00Z",
  });
  await granted({ authorization_id: grant.leaving, granted_at: "2026-12-03T00:00:00Z" });
  await granted({
    authorization_id: grant.adopted,
    granted_at: "2026-12-02T00:00:00Z",
    status: "revoked",
    revoked_at: "2026-12-08T00:00:00Z",
    revocation_reason: null,
  });
}

async function seedAsking(auth: NonNullable<Pools["auth"]>, identity: NonNullable<Pools["identity"]>) {
  const asked = {
    platform_profile_url: "https://agent.example.test/profile",
    redirect_uris: [callback],
    scopes: ["catalog:read", "offers:read", "dev.ucp.shopping.order:read"],
  };
  for (const row of [
    {
      client_id: asking.plain,
      client_name: "Asking Agent",
      redirect_uris: [callback, `${callback}?state=1&code=2&a=%20b`, "http://localhost:3000/back"],
    },
    { client_id: asking.nameless },
    { client_id: asking.renewing, grant_types: ["refresh_token"] },
    { client_id: asking.secretive, token_endpoint_auth_method: "client_secret_basic" },
  ])
    await insert(auth, "identity_ucp_oauth_clients", { ...asked, ...row });
  const own: Readonly<Partial<Record<Renewed, Readonly<Record<string, unknown>>>>> = {
    limited: { absolute_expires_at: ago(-0.5) },
    scopeless: { scopes: ["orders:unknown"] },
    late: { refresh_token_expires_at: ago(1) },
    ended: { status: "revoked", revoked_at: ago(1) },
  };
  for (const [name, authorization_id] of Object.entries(renewed) as [Renewed, string][])
    await insert(identity, "identity_linked_platform_authorizations", {
      authorization_id,
      platform_profile_url: asked.platform_profile_url,
      client_id: asking.plain,
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes: ["offers:read", "catalog:read"],
      status: "active",
      access_token_hash: hashed(randomBytes(24).toString("hex")),
      access_token_expires_at: ago(1),
      refresh_token_hash: hashed(renewing[name]),
      refresh_token_expires_at: ago(-24),
      granted_at: "2026-11-30T00:00:00Z",
      ...own[name],
    });
}

async function seedEndings({ auth, identity, payments }: Pools) {
  const other = ending.racedPerson.id;
  for (const [n, [name, one]] of Object.entries(ending).entries()) {
    await insert(identity!, "identity_linked_platform_authorizations", {
      authorization_id: one.id,
      platform_profile_url: "https://agent.example.test/profile",
      client_id: asking.plain,
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes: ["dev.ucp.shopping.order:read", "checkout:write"],
      status: "active",
      access_token_hash: hashed(one.access),
      access_token_expires_at: ago(name === "refresh" ? 1 : -24),
      refresh_token_hash: hashed(one.refresh),
      refresh_token_expires_at: ago(name === "refresh" ? 1 : -48),
      granted_at: "2026-11-29T00:00:00Z",
      updated_at: "2026-11-29T00:00:00Z",
    });
    for (const [kind, readiness] of [
      ["card", "ready"],
      ["bank-account", "setup-required"],
      ["platform-credit", "removed"],
    ] as const)
      await insert(payments!, "payments_saved_checkout_instruments", {
        instrument_id: `method-${kind}-${n}`,
        account_id: accounts.owner,
        agent_grant_id: one.id,
        payment_method_category: kind,
        provider: "stripe",
        provider_customer_reference: "cus_parity",
        provider_reference: `pm_parity_${kind}_${n}`,
        display_label: `Method ${n}`,
        confirmation_experience: "off-session-token",
        readiness,
        removed_at: readiness === "removed" ? ago(30) : null,
        created_at: ago(40),
        updated_at: ago(40),
      });
    // One for this grant alone, and one another of the client's may still be told.
    for (const [which, grant_ids] of [
      ["own", [one.id]],
      ["both", [one.id, other]],
    ] as const)
      await insert(auth!, "identity_agent_webhook_deliveries", {
        delivery_id: `ending-${which}-${n}`,
        idempotency_key: `ending-${which}-${n}`,
        client_id: asking.plain,
        account_id: accounts.owner,
        callback_url: address,
        source_event_id: id("evt", 1_000 + n),
        event_type: "order.updated",
        order_id: id("ord", 1_000 + n),
        order_status: "shipped",
        payload_json: "{}",
        status: "pending",
        attempt_count: 0,
        next_attempt_at: ago(1),
        created_at: ago(n + 1),
        updated_at: ago(n + 1),
        grant_ids,
      });
  }
}

/** What came of deliveries, the newest first: to which address, how it is, and what its last try said. */
const sent: readonly (readonly [to: string, status: string, error: string | null, response: number | null])[] = [
  ["https://elsewhere.example.test/", "failed", "callback_destination_refused", null],
  [address, "failed", "agent_grant_revoked", null],
  [address, "sending", "delivery_http_error", 500],
  [address, "pending", null, null],
  [address, "pending", "delivery_http_error", 503],
  [address, "sent", null, 204],
  [address, "failed", "delivery_outcome_unknown", null],
];

async function seedDeliveries(auth: NonNullable<Pools["auth"]>) {
  const delivery = (n: number, own: Readonly<Record<string, unknown>>) =>
    insert(auth, "identity_agent_webhook_deliveries", {
      delivery_id: `delivery-${n}`,
      idempotency_key: `delivery-${n}`,
      client_id: client.calling,
      account_id: accounts.owner,
      callback_url: address,
      source_event_id: id("evt", n),
      event_type: "order.updated",
      order_id: id("ord", n),
      order_status: "shipped",
      payload_json: "{}",
      status: "sent",
      attempt_count: 1,
      next_attempt_at: ago(1),
      created_at: ago(n),
      updated_at: ago(n),
      ...own,
    });
  for (const [index, [to, status, error, response]] of sent.entries())
    await delivery(index + 1, {
      callback_url: to,
      status,
      last_error: error,
      last_response_status: response,
      attempt_count: index,
      delivered_at: status === "sent" ? ago(index + 1) : null,
    });
  // As many as one answer may hold, and more, all before the address was saved.
  for (let n = 100; n < 220; n += 1) await delivery(n, { status: n % 3 ? "sent" : "failed" });
  // Of the same moment, the one that was stored last comes first.
  for (let n = 220; n < 224; n += 1) await delivery(n, { created_at: "2026-12-01T00:00:00Z" });
  await delivery(300, { account_id: accounts.stranger, created_at: ago(0) });
}

async function seedControl(control: NonNullable<Pools["platform-operations"]>) {
  await control.query(platformAgentGuardrailsSchemaSql);
  await control.query(platformMcpAuditLogSchemaSql);
  const mandate = (grant_id: string, own: Readonly<Record<string, unknown>>) =>
    insert(control, "platform_agent_grant_spending_mandates", { grant_id, account_id: accounts.owner, ...own });
  await mandate(grant.whole, {
    max_per_order_cents: 12_500,
    daily_cap_cents: null,
    monthly_cap_cents: 0,
    human_present_required: false,
    allowed_rails: ["stored-pm", "handoff-only", "stored-pm"],
  });
  await mandate(grant.second, { max_per_order_cents: -5, allowed_rails: ["wire", 4] });
  await mandate(grant.ended, { daily_cap_cents: 2_147_483_647, allowed_rails: {} });
  const spent = (n: number, grant_id: string, amount_cents: number, hours: number) =>
    insert(control, "platform_agent_grant_spend_authorizations", {
      operation_id: `operation-${n}`,
      grant_id,
      account_id: accounts.owner,
      operation: "checkout.complete",
      amount_cents,
      authorized_at: ago(hours),
      window_started_at: ago(hours),
    });
  await spent(1, grant.whole, 1_250, 12);
  await spent(2, grant.whole, 300, 240);
  await spent(3, grant.whole, 9_999, 960);
  for (let n = 4; n < 8; n += 1) await spent(n, grant.second, 2_147_483_647, 100);
  await spent(8, grant.odd, 5, 960);
  const call = (n: number, own: Readonly<Record<string, unknown>>) =>
    insert(control, "platform_mcp_audit_log", {
      id: id("mal", n),
      occurred_at: new Date(Date.parse("2026-12-10T00:00:00Z") + Math.floor(n / 2) * 1_000).toISOString(),
      outcome: "allowed",
      method: "tools/call",
      account_id: accounts.owner,
      agent_grant_id: grant.whole,
      ...own,
    });
  for (const [n, [outcome, reason]] of reasons.entries())
    await call(n, {
      outcome,
      reason,
      ...(n % 2
        ? { tool_name: "chase_sets_search_catalog", audit_event_name: "catalog.searched", target_type: "catalog-item" }
        : { method: "resources/read", resource_uri: "chase-sets://listings", limit_kind: "grant" }),
    });
  for (let n = 100; n < 330; n += 1) await call(n, { tool_name: `tool-${n}` });
  await call(400, { account_id: accounts.stranger });
  await call(401, { agent_grant_id: grant.second });
}

/** What it takes to stop, at its source and where it is relied on, what rests on a grant. */
const closing = [
  "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
  "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
];

/** The grants are Identity's, the webhooks Auth's, and the control tables are the platform's own. */
export const agentAuthorizations: Subject = {
  context: "platform-operations",
  control: "agent-authorizations",
  // Marketplace is asked to stop before a grant's tokens change or it ends. Payments has what was saved under it.
  others: ["marketplace", "payments"],
  grants: {
    auth: [
      `SELECT ON auth_first_contact_proofs, identity_agent_webhook_deliveries, identity_ucp_oauth_clients,
        identity_ucp_oauth_consent_requests`,
      `INSERT ON identity_ucp_oauth_authorization_codes, identity_ucp_oauth_clients,
        identity_ucp_oauth_consent_requests`,
      "SELECT ON identity_ucp_oauth_authorization_codes",
      "UPDATE (consumed_at) ON identity_ucp_oauth_authorization_codes, identity_ucp_oauth_consent_requests",
      "SELECT, INSERT, UPDATE, DELETE ON auth_attempt_counts",
      `UPDATE (webhook_callback_url, webhook_signing_secret, webhook_signing_secret_created_at)
        ON identity_ucp_oauth_clients`,
      "UPDATE (status, last_error, updated_at) ON identity_agent_webhook_deliveries",
    ],
    identity: [
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq, identity_agent_grant_revocation_work_position_seq",
      "SELECT, INSERT, UPDATE (completed) ON identity_agent_grant_revocation_work",
      "INSERT ON identity_linked_platform_authorizations",
      // To hold a grant as it is, to renew its tokens and to end it.
      `UPDATE (access_token_expires_at, access_token_hash, last_refreshed_at, refresh_token_expires_at,
        refresh_token_hash, refresh_token_rotated_at, revocation_reason, revoked_at, status, updated_at)
        ON identity_linked_platform_authorizations`,
      ...closing,
    ],
    marketplace: closing,
    payments: [
      "SELECT, INSERT ON event_store_events, payments_saved_checkout_instrument_audit",
      "SELECT, INSERT, UPDATE ON event_store_streams, payments_revoked_agent_grants",
      "SELECT, UPDATE ON payments_saved_checkout_instruments",
      "SELECT ON payments_saved_checkout_setup_sessions",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    "platform-operations": [
      "SELECT ON platform_agent_grant_spend_authorizations, platform_mcp_audit_log",
      "SELECT, INSERT, UPDATE ON platform_agent_grant_spending_mandates",
    ],
  },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      for (const store of ["identity", "marketplace"] as const)
        await initializeConfigurationConsumer(pools[store]!, storeIdentity(store));
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      await seedGrants(pools.auth!, pools.identity!);
      await seedAsking(pools.auth!, pools.identity!);
      await seedDeliveries(pools.auth!);
      await seedEndings(pools);
      await seedControl(pools["platform-operations"]!);
      const ended = Object.values(ending).flatMap(({ access, refresh }) => [access, refresh]);
      const secrets = [...tokens, ...Object.values(token), ...Object.values(renewing), ...ended, secret];
      return { callers, secrets };
    } finally {
      await close();
    }
  },
};
