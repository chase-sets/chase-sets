import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { createActorEventStoreContext, type ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  readMcpStringArgument,
  readMcpTypedIdArgument,
  type McpResourceHandler,
  type McpToolHandler,
} from "@chase-sets/platform-runtime/mcp";
import { type AuthMethodKey, type ContactMethodType } from "../../../support/runtime-support/common";
import { createId } from "@chase-sets/primitives/typed-ids";
import { parseContactMethodId } from "./contact-method-id";
import { contactMethodInUseMessage, isHeldByAnotherUser } from "./contact-method-holder";
import type { UserServices } from "./runtime";

export type UserMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers: Readonly<Record<string, McpResourceHandler>>;
}>;

const AUTH_METHODS: readonly AuthMethodKey[] = ["password", "magic-link", "passkey", "sms-code", "social-login"];
const CONTACT_METHOD_TYPES: readonly ContactMethodType[] = ["email", "phone"];

function requireOperator(actor: ResolvedActor | null, permission: string): ResolvedActor {
  if (!actor) throw new Error("An authenticated operator is required.");
  if (!actor.permissions.includes(permission)) throw new Error(`Missing required permission: ${permission}.`);
  return actor;
}

function requirePlatformAdmin(actor: ResolvedActor): ResolvedActor {
  if (!actsAsPlatformAdmin(actor)) throw new Error("Platform-admin authority is required.");
  return actor;
}

function requiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = readMcpStringArgument(args, key);
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

function optionalString(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string.`);
  return value;
}

function enumString<T extends string>(args: Readonly<Record<string, unknown>>, key: string, values: readonly T[]): T {
  const value = requiredString(args, key);
  if (!values.includes(value as T)) throw new Error(`${key} must be one of: ${values.join(", ")}.`);
  return value as T;
}

function canManageUser(actor: ResolvedActor, userId: string) {
  return actsAsPlatformAdmin(actor) || actor.userId === userId;
}

function requireUserAccess(actor: ResolvedActor, userId: string) {
  if (!canManageUser(actor, userId)) throw new Error("The authenticated actor cannot manage this user.");
}

function mutationResult(userId: string, result: Awaited<ReturnType<UserServices["commandHandler"]>>) {
  return { id: userId, version: result.version, status: result.state.status };
}

export function createUserMcpHandlers(services: UserServices): UserMcpHandlers {
  const listUsers: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor, "security.manage");
    if (!actsAsPlatformAdmin(scopedActor)) {
      const user = await services.getUser(scopedActor.userId);
      const items = user ? [user] : [];
      return { items, total: items.length, count: items.length };
    }

    const result = await services.listUsers({
      search: optionalString(args, "search"),
      status: optionalString(args, "status"),
      limit: args.limit,
      offset: args.offset,
    });
    return { items: result.items, total: result.total, count: result.items.length };
  };

  const updateUserProfile: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor, "security.manage");
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    requireUserAccess(scopedActor, userId);
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "UpdateUserProfile",
        displayName: requiredString(args, "displayName"),
        givenName: requiredString(args, "givenName"),
        familyName: requiredString(args, "familyName"),
      },
      context: createActorEventStoreContext(scopedActor),
    });
    return mutationResult(userId, result);
  };

  const addUserContactMethod: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requirePlatformAdmin(requireOperator(actor, "security.manage"));
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    const contactMethodType = enumString(args, "contactMethodType", CONTACT_METHOD_TYPES);
    const value = requiredString(args, "value");
    if (await isHeldByAnotherUser(services, userId, contactMethodType, value)) {
      throw new Error(contactMethodInUseMessage());
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "AddContactMethod",
        contactMethodId: createId("ctm"),
        contactMethodType,
        value,
      },
      context: createActorEventStoreContext(scopedActor),
    });
    return mutationResult(userId, result);
  };

  const verifyUserContactMethod: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requirePlatformAdmin(requireOperator(actor, "security.manage"));
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "VerifyContactMethod",
        contactMethodId: parseContactMethodId(readMcpStringArgument(args, "contactMethodId"), userId),
        verifiedAt: new Date().toISOString(),
      },
      context: createActorEventStoreContext(scopedActor),
    });
    return mutationResult(userId, result);
  };

  const enableUserAuthMethod: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor, "security.manage");
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    requireUserAccess(scopedActor, userId);
    const authMethod = enumString(args, "authMethod", AUTH_METHODS);
    const context = createActorEventStoreContext(scopedActor);
    const result = actsAsPlatformAdmin(scopedActor)
      ? await services.commandHandler({
          streamId: `identity.user-${userId}`,
          command: { type: "EnableAuthMethod", authMethod },
          context,
        })
      : await services.enableOwnAuthMethod({ userId, authMethod, context });
    if (!result) throw new Error("Only a platform admin can turn this sign-in method on again.");
    return mutationResult(userId, result);
  };

  const disableUserAuthMethod: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor, "security.manage");
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    requireUserAccess(scopedActor, userId);
    const result = await services.switchOffAuthMethod({
      userId,
      authMethod: enumString(args, "authMethod", AUTH_METHODS),
      context: createActorEventStoreContext(scopedActor),
    });
    if (result === "last-method") {
      throw new Error("Nothing was changed: this is the only way left to sign in to this account.");
    }
    return mutationResult(userId, result);
  };

  const suspendUser: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requirePlatformAdmin(requireOperator(actor, "security.manage"));
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: { type: "SuspendUser" },
      context: createActorEventStoreContext(scopedActor),
    });
    return mutationResult(userId, result);
  };

  const reactivateUser: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requirePlatformAdmin(requireOperator(actor, "security.manage"));
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: { type: "ReactivateUser" },
      context: createActorEventStoreContext(scopedActor),
    });
    return mutationResult(userId, result);
  };

  return {
    toolHandlers: {
      "identity.add-user-contact-method": addUserContactMethod,
      "identity.disable-user-auth-method": disableUserAuthMethod,
      "identity.enable-user-auth-method": enableUserAuthMethod,
      "identity.list-users": listUsers,
      "identity.reactivate-user": reactivateUser,
      "identity.suspend-user": suspendUser,
      "identity.update-user-profile": updateUserProfile,
      "identity.verify-user-contact-method": verifyUserContactMethod,
    },
    resourceHandlers: {},
  };
}
