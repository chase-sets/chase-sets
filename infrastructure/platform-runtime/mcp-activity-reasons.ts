import type { OperatorAuthorityDenialReason } from "@chase-sets/auth-context";
import type { McpAuditRecord } from "./mcp";
import { IDEMPOTENCY_KEY_TOO_OLD, IDEMPOTENCY_OUTCOME_UNKNOWN } from "./idempotency";
import { MCP_PRINCIPAL_BUSY_REASON, MCP_TOOL_CALLS_BUSY_REASON } from "./mcp-tool-call-limiter";

/**
 * Why a connected agent's call ended as it did, in the closed set a page can word.
 *
 * - `access-removed`: the membership the call relied on is no longer active.
 * - `permission-not-granted`: a scope, permission or role was missing.
 * - `account-mismatch`: the call named an account other than the connected one.
 * - `confirmation-missing`: the action was not confirmed, or the confirmation did not match.
 * - `invalid-request`: the arguments or the idempotency key were missing or wrong.
 * - `too-many-requests`: a rate or concurrency limit refused the call.
 * - `unavailable`: the platform could not serve the capability.
 * - `repeated-request`: the call repeated an earlier one, so it did not run again.
 * - `request-failed`: the call ran and ended with an error.
 * - `other`: the stored text matches none of these.
 */
export const AGENT_ACTIVITY_REASONS = [
  "access-removed",
  "permission-not-granted",
  "account-mismatch",
  "confirmation-missing",
  "invalid-request",
  "too-many-requests",
  "unavailable",
  "repeated-request",
  "request-failed",
  "other",
] as const;

export type AgentActivityReason = (typeof AGENT_ACTIVITY_REASONS)[number];

const operatorAuthorityReasons = {
  "no-membership": "permission-not-granted",
  inactive: "access-removed",
  "not-platform-admin": "permission-not-granted",
  "membership-mismatch": "permission-not-granted",
  "authority-unavailable": "unavailable",
} as const satisfies Record<OperatorAuthorityDenialReason, AgentActivityReason>;

// Refusals for a call without an actor or account are left out: the activity read finds calls by both.
const deniedReasons: ReadonlyMap<string, AgentActivityReason> = new Map<string, AgentActivityReason>([
  ...Object.entries(operatorAuthorityReasons).map(([reason, code]): [string, AgentActivityReason] => [
    `operator-authority-${reason}`,
    code,
  ]),
  ["operator-grant-scope-missing", "permission-not-granted"],
  ["operator-role-permission-missing", "permission-not-granted"],
  ["MCP tool accountId must match the authenticated actor account.", "account-mismatch"],
  ["MCP resource accountId must match the authenticated actor account.", "account-mismatch"],
  ["Invalid MCP tool arguments.", "invalid-request"],
  ["Owner-authoritative tools require a canonical UUIDv4 idempotency key.", "invalid-request"],
  ["An idempotency key is required for this MCP tool.", "invalid-request"],
  ["Idempotency key was already used with different MCP tool arguments.", "invalid-request"],
  [IDEMPOTENCY_OUTCOME_UNKNOWN, "repeated-request"],
  [IDEMPOTENCY_KEY_TOO_OLD, "repeated-request"],
  [MCP_PRINCIPAL_BUSY_REASON, "too-many-requests"],
  [MCP_TOOL_CALLS_BUSY_REASON, "too-many-requests"],
  ["This agent grant is sending writes too quickly. Retry after the rate-limit window.", "too-many-requests"],
  ["MCP tool call limiter is unavailable.", "unavailable"],
]);

// Refusals whose stored text names the scope, permission, field or capability.
const deniedReasonPrefixes: readonly (readonly [string, AgentActivityReason])[] = [
  ["Missing required OAuth scope: ", "permission-not-granted"],
  ["Missing required permission: ", "permission-not-granted"],
  ["Confirmation is required ", "confirmation-missing"],
  ["Confirmation text ", "confirmation-missing"],
  ["Confirmation input field ", "confirmation-missing"],
  // A handler that refuses a dry run at admission, before its write is reserved.
  ["dryRun is not supported ", "invalid-request"],
  // A key over the length limit, or with characters that cannot be stored.
  ["The idempotency key ", "invalid-request"],
  ["No runtime handler is registered ", "unavailable"],
];

/**
 * Reads the audit log's diagnostic text as a closed reason. Derived on read, so rows written before
 * the set existed get one too. Text from a failed handler is never interpreted: any message can be there.
 */
export function agentActivityReason(
  outcome: McpAuditRecord["outcome"],
  storedReason: string | null,
): AgentActivityReason | null {
  if (storedReason === null) {
    return null;
  }
  switch (outcome) {
    case "failed":
      return "request-failed";
    case "allowed":
      return storedReason === "idempotency-replay" ? "repeated-request" : "other";
    case "denied":
      return (
        deniedReasons.get(storedReason) ??
        deniedReasonPrefixes.find(([prefix]) => storedReason.startsWith(prefix))?.[1] ??
        "other"
      );
  }
}
