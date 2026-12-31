import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { IdentityRuntimeDeps } from "../../../support/runtime-support";
import type { AuthMethodKey } from "../../../support/runtime-support/common";
import {
  decideUser,
  evolveUser,
  initialUserState,
  type UserCommand,
  type UserEvent,
  type UserState,
} from "../domain/domain";
import { getUser, getUserByEmail, getUserByPhone, listUsers } from "../read-model/queries";
import { buildUserProjectionHandlers } from "../read-model/projection";
import { isOnlyPlatformAdmin } from "../../memberships/read-model/queries";
import { enableAuthMethodUnlessSwitchedOff, switchOffAuthMethod } from "./switched-off-methods";

export type UserServices = Readonly<{
  commandHandler: CommandHandler<UserCommand, UserState, UserEvent>;
  listUsers: (params?: Parameters<typeof listUsers>[1]) => ReturnType<typeof listUsers>;
  getUser: (userId: string) => ReturnType<typeof getUser>;
  getUserState: (userId: string) => Promise<UserState | null>;
  /** Null when somebody else switched the method off, which only a platform admin undoes. */
  enableOwnAuthMethod: (
    params: Readonly<{ userId: string; authMethod: AuthMethodKey; context: EventStoreContext }>,
  ) => Promise<Awaited<ReturnType<CommandHandler<UserCommand, UserState, UserEvent>>> | null>;
  /**
   * "last-method", and nothing changed, when no other way to sign in is left for
   * somebody who switches off their own, or for the only platform admin.
   */
  switchOffAuthMethod: (
    params: Readonly<{ userId: string; authMethod: AuthMethodKey; context: EventStoreContext }>,
  ) => Promise<Awaited<ReturnType<CommandHandler<UserCommand, UserState, UserEvent>>> | "last-method">;
  getUserByEmail: (email: string) => ReturnType<typeof getUserByEmail>;
  getUserByPhone: (phone: string) => ReturnType<typeof getUserByPhone>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createUserRuntime(deps: IdentityRuntimeDeps): UserServices {
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<UserEvent>(),
    initialState: () => initialUserState,
    evolve: evolveUser,
    decide: decideUser,
  });

  return {
    commandHandler,
    listUsers: (params) => listUsers(deps.db, params),
    getUser: (userId) => getUser(deps.db, userId),
    getUserState: async (userId) => {
      const aggregate = await repository.load(`identity.user-${userId}`);
      return aggregate.state.id ? aggregate.state : null;
    },
    enableOwnAuthMethod: (params) =>
      enableAuthMethodUnlessSwitchedOff(
        deps.eventStore,
        { commandHandler },
        { ...params, mayUndo: (switchedOffBy) => switchedOffBy === params.userId },
      ),
    switchOffAuthMethod: async (params) =>
      switchOffAuthMethod(
        deps.eventStore,
        { commandHandler, load: async (userId) => (await repository.load(`identity.user-${userId}`)).state },
        {
          ...params,
          keepLast:
            params.context.audit.performedByUserId === params.userId ||
            (await isOnlyPlatformAdmin(deps.db, params.userId)),
        },
      ),
    getUserByEmail: (email) => getUserByEmail(deps.db, email),
    getUserByPhone: (phone) => getUserByPhone(deps.db, phone),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "identity-user-projection",
        handlers: buildUserProjectionHandlers(deps.db),
      }),
    ],
  };
}
