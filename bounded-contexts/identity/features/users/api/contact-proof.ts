import type { StoredEvent } from "@chase-sets/event-core/storage";
import { IDENTITY_BOOTSTRAP_USER_ID } from "../../../support/runtime-support/common";
import { evolveUser, initialUserState, type UserEvent } from "../domain/domain";

/**
 * The contact methods of a User, from the User's own history, and whether the
 * person proved any of them.
 *
 * Auth records a proof as the system, whoever the browser is signed in as. A
 * confirmation that carries anybody else, also the User themselves, was made
 * by an operator: it verifies the contact method and proves nothing about who
 * the person is.
 */
export function contactProofOf(history: readonly StoredEvent[]) {
  let user = initialUserState;
  let provenByPerson = false;
  const confirmedAt = new Map<string, string>();
  for (const event of history) {
    const change = { type: event.eventType, data: event.payload } as UserEvent;
    user = evolveUser(user, change);
    const confirmed =
      change.type === "identity.user.contact-method-verified"
        ? change.data.contactMethodId
        : change.type === "identity.user.created" && user.contactMethods[0]?.verifiedAt
          ? user.contactMethods[0].contactMethodId
          : null;
    if (confirmed === null) continue;
    confirmedAt.set(confirmed, event.recordedAt);
    provenByPerson ||= event.performedByUserId === IDENTITY_BOOTSTRAP_USER_ID;
  }
  const contactMethods = user.contactMethods.map(({ contactMethodId, type, value, verifiedAt }) => ({
    contactMethodId,
    type,
    value,
    verified: verifiedAt !== null,
    confirmedAt: confirmedAt.get(contactMethodId) ?? null,
  }));
  return { proven: contactMethods.some((method) => method.verified), provenByPerson, contactMethods };
}
