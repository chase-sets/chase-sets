import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { UserId } from "@chase-sets/primitives/typed-ids";
import { IDENTITY_BOOTSTRAP_USER_ID, type AuthMethodKey } from "../../../support/runtime-support/common";
import type { UserServices } from "./runtime";

const MAX_ENABLE_ATTEMPTS = 5;

/**
 * The Authentication Methods that somebody switched off for a User, with who
 * did. A method that was never recorded as enabled is not switched off. Nor is
 * `passkey` after the person's own last passkey was removed, which Auth
 * records as the system or as that person: there is nothing left to switch off.
 */
export function switchedOffAuthMethods(history: readonly StoredEvent[], userId: string) {
  const switchedOff = new Map<AuthMethodKey, UserId>();
  for (const event of history) {
    const method = event.payload.authMethod as AuthMethodKey;
    if (event.eventType === "identity.user.auth-method-enabled") switchedOff.delete(method);
    if (event.eventType !== "identity.user.auth-method-disabled") continue;
    const by = event.performedByUserId;
    if (method === "passkey" && (by === IDENTITY_BOOTSTRAP_USER_ID || by === userId)) continue;
    switchedOff.set(method, by);
  }
  return switchedOff;
}

const readUser = (eventStore: Pick<EventStore, "readStream">, userId: string) =>
  readCompleteStream(eventStore, { streamId: `identity.user-${userId}` });

/** From the User's own stream, so it is never behind. */
export async function readSwitchedOffAuthMethods(eventStore: Pick<EventStore, "readStream">, userId: string) {
  return switchedOffAuthMethods(await readUser(eventStore, userId), userId);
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
    const switchedOffBy = switchedOffAuthMethods(history, params.userId).get(params.authMethod);
    if (switchedOffBy && !params.mayUndo(switchedOffBy)) return null;
    try {
      return await users.commandHandler({
        streamId: `identity.user-${params.userId}`,
        expectedVersion: history.length || "no_stream",
        command: { type: "EnableAuthMethod", authMethod: params.authMethod },
        context: params.context,
      });
    } catch (error) {
      const overtaken = error instanceof Error && "code" in error && error.code === "concurrency_conflict";
      if (!overtaken || attempt === MAX_ENABLE_ATTEMPTS) throw error;
    }
  }
}
