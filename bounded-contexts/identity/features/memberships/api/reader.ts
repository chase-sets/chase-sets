import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { hasPermission, type ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  seesFormerMembers,
  withholdMemberContacts,
  type MembershipReader,
  type MembershipRow,
  type MembershipWithheld,
} from "../read-model/queries";

/** What an actor may see of the people on a team. */
export function membershipReader(actor: ResolvedActor): MembershipReader {
  return {
    userId: actor.userId,
    people: hasPermission(actor, "memberships.manage"),
    formerMembers: actsAsPlatformAdmin(actor),
  };
}

/** One membership as `reader` may see it, with what is left out of it; null when they may not see it at all. */
export function membershipForReader(reader: MembershipReader, membership: MembershipRow) {
  if (membership.status === "revoked" && !seesFormerMembers(reader)) return null;
  const seen = withholdMemberContacts(reader, membership);
  const withheld: MembershipWithheld[] = seen === membership ? [] : ["member_contacts"];
  return { ...seen, withheld };
}
