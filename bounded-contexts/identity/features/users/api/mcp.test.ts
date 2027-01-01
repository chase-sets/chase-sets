import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { createUserMcpHandlers } from "./mcp";
import type { UserServices } from "./runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mem_1",
  roleKey: "platform-admin",
  permissions: ["security.manage", "accounts.view"],
} satisfies ResolvedActor;

const legacyProtocol = {
  protocolVersion: "2025-06-18",
  stateless: false,
  clientInfo: null,
  clientCapabilities: null,
} satisfies McpRequestProtocolContext;

function request(arguments_: Record<string, unknown>, requestActor: ResolvedActor = actor) {
  return {
    actor: requestActor,
    tool: null as never,
    arguments: arguments_,
    request: new Request("https://api.test/mcp"),
    protocol: legacyProtocol,
  };
}

function userServices() {
  const commandHandler = vi.fn(async ({ streamId }: { streamId: string }) => ({
    version: 2,
    state: { status: "active" },
    streamId,
  }));
  return {
    commandHandler,
    switchOffAuthMethod: vi.fn(async () => ({ version: 2, state: { status: "active" } })),
    listUsers: vi.fn(async () => ({ items: [{ user_id: "usr_1" }], total: 1 })),
    getUser: vi.fn(async () => ({ user_id: "usr_1" })),
    getUserByEmail: vi.fn(async () => null),
    getUserByPhone: vi.fn(async () => null),
  } as unknown as UserServices & { commandHandler: typeof commandHandler };
}

describe("identity users MCP handlers", () => {
  it("MCP source-call contract coverage exercises every mapped tool", async () => {
    const users = userServices();
    const handlers = createUserMcpHandlers(users).toolHandlers;
    const writeEnvelope = { idempotencyKey: "key-1", confirmed: true, confirmationText: "confirmed" };

    await handlers["identity.list-users"]?.(request({}));
    await handlers["identity.update-user-profile"]?.(
      request({ userId: "usr_1", displayName: "Updated", givenName: "Updated", familyName: "User", ...writeEnvelope }),
    );
    await handlers["identity.add-user-contact-method"]?.(
      request({ userId: "usr_1", contactMethodType: "email", value: "new@example.test", ...writeEnvelope }),
    );
    await handlers["identity.verify-user-contact-method"]?.(
      request({ userId: "usr_1", contactMethodId: "ctm_01ARZ3NDEKTSV4RRFFQ69G5FAV", ...writeEnvelope }),
    );
    await handlers["identity.enable-user-auth-method"]?.(
      request({ userId: "usr_1", authMethod: "passkey", ...writeEnvelope }),
    );
    await handlers["identity.disable-user-auth-method"]?.(
      request({ userId: "usr_1", authMethod: "passkey", ...writeEnvelope }),
    );
    await handlers["identity.suspend-user"]?.(request({ userId: "usr_1", ...writeEnvelope }));
    await handlers["identity.reactivate-user"]?.(request({ userId: "usr_1", ...writeEnvelope }));

    expect(users.commandHandler).toHaveBeenCalledTimes(6);
    expect(users.switchOffAuthMethod).toHaveBeenCalledTimes(1);
    expect(users.commandHandler).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        streamId: "identity.user-usr_1",
        command: { type: "UpdateUserProfile", displayName: "Updated", givenName: "Updated", familyName: "User" },
      }),
    );
  });

  it("rejects a target outside the operator's user policy before effects", async () => {
    const users = userServices();
    const handlers = createUserMcpHandlers(users).toolHandlers;
    const selfOnly = { ...actor, roleKey: "manager" as const, permissions: ["security.manage", "accounts.view"] };

    await expect(
      handlers["identity.suspend-user"]?.(
        request(
          { userId: "usr_other", idempotencyKey: "key-1", confirmed: true, confirmationText: "confirmed" },
          selfOnly,
        ),
      ),
    ).rejects.toThrow("Platform-admin authority is required.");
    expect(users.commandHandler).not.toHaveBeenCalled();
  });

  it("refuses a contact method another user has before effects", async () => {
    const users = userServices();
    vi.mocked(users.getUserByPhone).mockResolvedValue({ user_id: "usr_other" } as never);
    const add = createUserMcpHandlers(users).toolHandlers["identity.add-user-contact-method"]!;

    await expect(add(request({ userId: "usr_1", contactMethodType: "phone", value: "+15555550100" }))).rejects.toThrow(
      "Another user already has this contact method.",
    );
    expect(users.commandHandler).not.toHaveBeenCalled();
  });

  it("confirms the email a user was created with, and no other user's", async () => {
    const users = userServices();
    const verify = createUserMcpHandlers(users).toolHandlers["identity.verify-user-contact-method"]!;

    await expect(verify(request({ userId: "usr_1", contactMethodId: "usr_other-primary-email" }))).rejects.toThrow(
      "contactMethodId must start with ctm_.",
    );
    expect(users.commandHandler).not.toHaveBeenCalled();
    await verify(request({ userId: "usr_1", contactMethodId: "usr_1-primary-email" }));
    expect(users.commandHandler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        streamId: "identity.user-usr_1",
        command: expect.objectContaining({ type: "VerifyContactMethod", contactMethodId: "usr_1-primary-email" }),
      }),
    );
  });

  it("preserves source validation and server-generated contact ids", async () => {
    const users = userServices();
    const handlers = createUserMcpHandlers(users).toolHandlers;

    await expect(
      handlers["identity.enable-user-auth-method"]?.(
        request({
          userId: "usr_1",
          authMethod: "invalid",
          idempotencyKey: "key-1",
          confirmed: true,
          confirmationText: "confirmed",
        }),
      ),
    ).rejects.toThrow("authMethod must be one of");
    await handlers["identity.add-user-contact-method"]?.(
      request({
        userId: "usr_1",
        contactMethodType: "email",
        value: "user@example.test",
        idempotencyKey: "key-2",
        confirmed: true,
        confirmationText: "confirmed",
      }),
    );
    expect(users.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({ type: "AddContactMethod", contactMethodId: expect.stringMatching(/^ctm_/) }),
      }),
    );
  });
});
