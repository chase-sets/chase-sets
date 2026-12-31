import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { UserId } from "@chase-sets/primitives/typed-ids";
import { IDENTITY_BOOTSTRAP_USER_ID, type AuthMethodKey } from "../../../support/runtime-support/common";
import type { UserState } from "../domain/domain";
import type { UserServices } from "./runtime";

const MAX_ATTEMPTS = 5;

/**
 * The Authentication Methods that somebody switched off for a User, with who
 * did. `passkey` is not switched off when the person's last passkey was removed,
 * which Identity records as the system: there is nothing left to switch off.
 */
export function switchedOffAuthMethods(history: readonly StoredEvent[]) {
  const switchedOff = new Map<AuthMethodKey, UserId>();
  for (const event of history) {
    const method = event.payload.authMethod as AuthMethodKey;
    if (event.eventType === "identity.user.auth-method-enabled") switchedOff.delete(method);
    if (event.eventType !== "identity.user.auth-method-disabled") continue;
    if (isLastPasskeyRemoval(event)) continue;
    switchedOff.set(method, event.performedByUserId);
  }
  return switchedOff;
}

const readUser = (eventStore: Pick<EventStore, "readStream">, userId: string) =>
  readCompleteStream(eventStore, { streamId: `identity.user-${userId}` });

/** From the User's own stream, so it is never behind. */
export async function readSwitchedOffAuthMethods(eventStore: Pick<EventStore, "readStream">, userId: string) {
  return switchedOffAuthMethods(await readUser(eventStore, userId));
}

/**
 * Enables a method unless somebody switched it off and `mayUndo` does not let
 * this caller undo that. The decision and the write are for the same version of
 * the User. Returns null when the method stays off.
 */
export async function enableAuthMethodUnlessSwitchedOff(
  eventStore: Pick<EventStore, "readStream">,
  users: Pick<UserServices, "commandHandler">,
  params: Readonly<{
    userId: string;
    authMethod: AuthMethodKey;
    mayUndo: (switchedOffBy: UserId) => boolean;
    context: EventStoreContext;
  }>,
) {
  for (let attempt = 1; ; attempt += 1) {
    const history = await readUser(eventStore, params.userId);
    const switchedOffBy = switchedOffAuthMethods(history).get(params.authMethod);
    if (switchedOffBy && !params.mayUndo(switchedOffBy)) return null;
    try {
      return await users.commandHandler({
        streamId: `identity.user-${params.userId}`,
        expectedVersion: history.length || "no_stream",
        command: { type: "EnableAuthMethod", authMethod: params.authMethod },
        context: params.context,
      });
    } catch (error) {
      if (!isOvertaken(error) || attempt === MAX_ATTEMPTS) throw error;
    }
  }
}

const isOvertaken = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "concurrency_conflict";

/** No passkey is left: the system records that, whoever removed the last one. */
const isLastPasskeyRemoval = (event: StoredEvent) =>
  event.eventType === "identity.user.auth-method-disabled" &&
  event.payload.authMethod === "passkey" &&
  event.performedByUserId === IDENTITY_BOOTSTRAP_USER_ID;

/** The User keeps the ids of removed passkeys, so only one registered since the last removal counts. */
const hasPasskey = (history: readonly StoredEvent[]) =>
  history
    .slice(history.map(isLastPasskeyRemoval).lastIndexOf(true) + 1)
    .some((event) => event.eventType === "identity.user.passkey-registered");

/** The ways a User can sign in as far as Identity knows, which is not whether a host offers them. */
function workingAuthMethods(
  user: UserState,
  history: readonly StoredEvent[],
  switchedOff: ReadonlyMap<AuthMethodKey, UserId>,
) {
  const recorded = (method: AuthMethodKey) => user.authMethods.includes(method);
  const proven = (type: "email" | "phone") =>
    user.contactMethods.some((contact) => contact.type === type && contact.verifiedAt !== null);
  const works: Record<AuthMethodKey, boolean> = {
    password: recorded("password") && user.passwordCredentialId !== null,
    passkey: recorded("passkey") && hasPasskey(history),
    "social-login": user.socialLoginLinks.length > 0,
    "sms-code": recorded("sms-code") && proven("phone"),
    // Works for everybody who confirmed an address, without being recorded as enabled.
    "magic-link": proven("email"),
  };
  return (Object.keys(works) as AuthMethodKey[]).filter((method) => works[method] && !switchedOff.has(method));
}

/**
 * Switches a method off for a User, also one that was never recorded as
 * enabled. With `keepLast`, answers "last-method" instead when that leaves the
 * User no way to sign in. The decision and the write are for the same version
 * of the User.
 */
export async function switchOffAuthMethod(
  eventStore: Pick<EventStore, "readStream">,
  users: Pick<UserServices, "commandHandler"> & Readonly<{ load: (userId: string) => Promise<UserState> }>,
  params: Readonly<{
    userId: string;
    authMethod: AuthMethodKey;
    keepLast: boolean;
    context: EventStoreContext;
  }>,
) {
  const by = params.context.audit.performedByUserId;
  for (let attempt = 1; ; attempt += 1) {
    const history = await readUser(eventStore, params.userId);
    const switchedOff = switchedOffAuthMethods(history);
    const switchedOffBy = switchedOff.get(params.authMethod);
    // What the person switched off themselves they can undo, so somebody else's switch-off is recorded on top.
    const recorded = switchedOffBy !== undefined && (switchedOffBy !== params.userId || by === params.userId);
    if (params.keepLast && !recorded) {
      const working = workingAuthMethods(await users.load(params.userId), history, switchedOff);
      if (history.length > 0 && working.every((method) => method === params.authMethod)) return "last-method" as const;
    }
    try {
      return await users.commandHandler({
        streamId: `identity.user-${params.userId}`,
        expectedVersion: history.length || "no_stream",
        // Disabling what is off already records nothing.
        command: { type: recorded ? "DisableAuthMethod" : "SwitchOffAuthMethod", authMethod: params.authMethod },
        context: params.context,
      });
    } catch (error) {
      if (!isOvertaken(error) || attempt === MAX_ATTEMPTS) throw error;
    }
  }
}
