// DTO shapes returned by the UCP OAuth agent-grant routes
// (bounded-contexts/auth/support/ucp-support/oauth.ts), matching the API JSON exactly.

import type { AgentActivityReason } from "@chase-sets/platform-runtime/mcp-audit-log";

export type AgentGrantSpendingMandate = Readonly<{
  max_per_order_cents: number | null;
  daily_cap_cents: number | null;
  monthly_cap_cents: number | null;
  human_present_required: boolean;
  allowed_rails: readonly string[];
}>;

export type AgentGrantSpend = Readonly<{
  daily_cents: number;
  monthly_cents: number;
}>;

export type AgentGrant = Readonly<{
  id: string;
  account_id?: string;
  platform_profile_url: string;
  client_id: string;
  client_name: string | null;
  client_uri: string | null;
  scopes: readonly string[];
  status: string;
  access_token_expires_at: string;
  refresh_token_expires_at: string | null;
  granted_at: string;
  last_refreshed_at: string | null;
  revoked_at: string | null;
  revocation_reason: string | null;
  updated_at: string;
  spending_mandate?: AgentGrantSpendingMandate;
  spend?: AgentGrantSpend;
}>;

export type AgentGrantRevocationState =
  | "editing"
  | "submitting"
  | "confirming"
  | "succeeded"
  | "already-revoked-cleanup-complete"
  | "failed-safe"
  | "conflict"
  | "ambiguous"
  | "reauth-required"
  | "route-denied";
export type AgentGrantRevocationReceipt = Readonly<{
  attempt_id: string;
  operation_id?: string;
  phase?: "admitted" | "identity-terminal" | "payments-terminal" | "webhook-excluded" | "completed";
  state: AgentGrantRevocationState;
}>;

export type AgentGrantActivityRecord = Readonly<{
  id: string;
  occurred_at: string;
  outcome: "allowed" | "denied" | "failed";
  method: string;
  tool_name: string | null;
  resource_uri: string | null;
  audit_event_name: string | null;
  target_type: string | null;
  reason_code: AgentActivityReason | null;
  limit_kind: string | null;
}>;

export type AgentGrantActivityPage = Readonly<{
  activity: readonly AgentGrantActivityRecord[];
  total: number;
}>;

export type AgentGrantWebhook = Readonly<{
  callback_url: string;
  /** Present on reads. False when deliveries are not sent to the stored callback. */
  callback_url_accepted?: boolean;
  /** Present on reads. Why the last delivery to this callback failed; null when it arrived or none was made. */
  delivery_problem?: Readonly<{
    reason: "redirected" | "destination-refused" | "no-answer" | "error-status";
    response_status: number | null;
    at: string;
  }> | null;
  signing_secret_preview: string | null;
  signing_secret_created_at: string | null;
  signing_secret?: string;
}>;

// The payment rails a mandate can allow (mirrors AGENT_GRANT_RAILS in
// infrastructure/platform-runtime/agent-guardrails.ts).
export const AGENT_GRANT_PAYMENT_RAILS = ["handoff-only", "stored-pm"] as const;
export type AgentGrantPaymentRail = (typeof AGENT_GRANT_PAYMENT_RAILS)[number];
