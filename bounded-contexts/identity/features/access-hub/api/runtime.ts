import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { hasPermission, type ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  getAccessHome,
  getAccountAccessHub,
  getUserAccountLink,
  type AccountAccessHubFocus,
  type AccountAccessHubReader,
} from "../read-model/queries";

/** The longest record ID a workspace read is focused on; anything longer names no record. */
const MAX_FOCUS_ID_LENGTH = 128;

function focusIds(...values: readonly (string | null | undefined)[]) {
  const ids = values
    .map((value) => value?.trim() ?? "")
    .filter((id) => id.length > 0 && id.length <= MAX_FOCUS_ID_LENGTH);
  return [...new Set(ids)];
}

/**
 * The records an account workspace read includes wherever they fall: the user, membership, invitation and API key
 * it was opened for, and the reader's own user (with their membership) when they belong to the account.
 */
export function accountAccessHubFocus(
  requested: Readonly<{
    userId?: string | null;
    membershipId?: string | null;
    invitationId?: string | null;
    apiKeyId?: string | null;
  }>,
  readerUserId?: string | null,
): AccountAccessHubFocus {
  return {
    userIds: focusIds(requested.userId, readerUserId),
    membershipIds: focusIds(requested.membershipId),
    invitationIds: focusIds(requested.invitationId),
    apiKeyIds: focusIds(requested.apiKeyId),
  };
}

/** What an actor may see of the people in an account's workspace. */
export function accountAccessHubReader(actor: ResolvedActor): AccountAccessHubReader {
  return {
    userId: actor.userId,
    people: hasPermission(actor, "memberships.manage"),
    apiKeys: hasPermission(actor, "security.manage"),
    formerMembers: actsAsPlatformAdmin(actor),
  };
}

export function createAccessHubRuntime(deps: Readonly<{ db: PgQueryable }>) {
  return {
    getHome: (params?: Parameters<typeof getAccessHome>[1]) => getAccessHome(deps.db, params),
    getAccount: (accountId: string, reader: AccountAccessHubReader, focus?: AccountAccessHubFocus) =>
      getAccountAccessHub(deps.db, accountId, reader, focus),
    getUserAccountLink: (userId: string) => getUserAccountLink(deps.db, userId),
  };
}

export type AccessHubServices = ReturnType<typeof createAccessHubRuntime>;
