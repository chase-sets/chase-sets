import { describe, expect, it } from "vitest";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "../../../tests/in-memory-event-store";
import { createIdentityBootstrapContext } from "../../../support/runtime-support/bootstrap-context";
import type { AuthMethodKey } from "../../../support/runtime-support/common";
import type { UserCommand } from "../domain/domain";
import { createUserRuntime } from "./runtime";
import { enableAuthMethodUnlessSwitchedOff, switchedOffAuthMethods } from "./switched-off-methods";

const USER = "usr_person";
const by = (userId: string): EventStoreContext => {
  const system = createIdentityBootstrapContext();
  return { ...system, audit: { ...system.audit, performedByUserId: userId as never } };
};
const system = createIdentityBootstrapContext();

async function setUp() {
  const eventStore = createInMemoryEventStore();
  const platformAdmins = new Set(["usr_operator", "usr_colleague"]);
  const db = {
    query: async (_text: string, [userId]: readonly string[]) => ({ rows: platformAdmins.has(userId!) ? [{}] : [] }),
  };
  const users = createUserRuntime({ eventStore, db } as never);
  const switchOff = (authMethod: AuthMethodKey, performer: string) =>
    users.switchOffAuthMethod({ userId: USER, authMethod, context: by(performer) });
  const sendTo = (userId: string, command: UserCommand, context = system) =>
    users.commandHandler({ streamId: `identity.user-${userId}`, command, context });
  const create = (userId: string) =>
    sendTo(userId, {
      type: "CreateUser",
      userId: userId as never,
      displayName: "Person",
      primaryEmail: `${userId}@example.test`,
    });
  const send = (command: UserCommand, context = system) => sendTo(USER, command, context);
  await create(USER);
  const off = async () => [
    ...switchedOffAuthMethods(await readCompleteStream(eventStore, { streamId: `identity.user-${USER}` })).keys(),
  ];
  const enabled = async () => (await users.getUserState(USER))!.authMethods;
  return { eventStore, users, create, sendTo, send, off, enabled, switchOff, platformAdmins };
}

describe("sign-in methods that somebody switched off", () => {
  it("tells one that was switched off from one that was never recorded or is on again", async () => {
    const { send, off } = await setUp();
    expect(await off()).toEqual([]);
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "DisableAuthMethod", authMethod: "password" }, by("usr_operator"));
    expect(await off()).toEqual(["password"]);
    await send({ type: "EnableAuthMethod", authMethod: "password" }, by("usr_operator"));
    expect(await off()).toEqual([]);
  });

  it("switches off one that was never recorded as enabled, once", async () => {
    const { eventStore, off, switchOff } = await setUp();
    await switchOff("magic-link", "usr_operator");
    await switchOff("magic-link", "usr_colleague");
    expect(await off()).toEqual(["magic-link"]);
    const history = await eventStore.readStream({ streamId: `identity.user-${USER}` });
    // A disabled method always follows an enabled one, which those who check a User's history insist on.
    expect(history.slice(1).map((event) => event.eventType)).toEqual([
      "identity.user.auth-method-enabled",
      "identity.user.auth-method-disabled",
    ]);
  });

  it("keeps the last way to sign in for the person themselves and for a platform admin", async () => {
    const { send, off, switchOff, platformAdmins } = await setUp();
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "AttachPasswordCredential", credentialId: "crd_password" });
    // Enabled in admin, but the person never added one.
    await send({ type: "EnableAuthMethod", authMethod: "passkey" });
    expect(await switchOff("password", USER)).toBe("last-method");
    platformAdmins.add(USER);
    expect(await switchOff("password", "usr_operator")).toBe("last-method");
    expect(await off()).toEqual([]);

    await send({ type: "RegisterPasskeyCredential", credentialId: "crd_passkey" });
    expect(await switchOff("password", USER)).not.toBe("last-method");
    expect(await switchOff("passkey", USER)).toBe("last-method");
    platformAdmins.delete(USER);
    expect(await switchOff("passkey", "usr_operator")).not.toBe("last-method");
    expect(await off()).toEqual(["password", "passkey"]);
  });

  it("does not let two platform admins switch each other off one after the other", async () => {
    const { users, create, sendTo, platformAdmins } = await setUp();
    const [a, b] = ["usr_admin_a", "usr_admin_b"] as const;
    for (const userId of [a, b]) {
      platformAdmins.add(userId);
      await create(userId);
      await sendTo(userId, { type: "EnableAuthMethod", authMethod: "password" });
      await sendTo(userId, { type: "AttachPasswordCredential", credentialId: `crd_${userId}` });
    }
    const switchOff = (userId: string, performer: string) =>
      users.switchOffAuthMethod({ userId, authMethod: "password", context: by(performer) });
    expect(await switchOff(b, a)).toBe("last-method");
    expect(await switchOff(a, b)).toBe("last-method");
    for (const userId of [a, b]) expect((await users.getUserState(userId))!.authMethods).toEqual(["password"]);
  });

  it("does not count a passkey that was removed before passkeys were enabled again", async () => {
    const { send, switchOff } = await setUp();
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "AttachPasswordCredential", credentialId: "crd_password" });
    await send({ type: "EnableAuthMethod", authMethod: "passkey" });
    await send({ type: "RegisterPasskeyCredential", credentialId: "crd_removed" });
    await send({ type: "DisableAuthMethod", authMethod: "passkey" });
    await send({ type: "EnableAuthMethod", authMethod: "passkey" }, by("usr_operator"));
    expect(await switchOff("password", USER)).toBe("last-method");
    await send({ type: "RegisterPasskeyCredential", credentialId: "crd_new" });
    expect(await switchOff("password", USER)).not.toBe("last-method");
  });

  it("counts an email link only for a confirmed address, and only while it is on", async () => {
    const { users, send, switchOff } = await setUp();
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "AttachPasswordCredential", credentialId: "crd_password" });
    const [email] = (await users.getUserState(USER))!.contactMethods;
    await send({
      type: "VerifyContactMethod",
      contactMethodId: email!.contactMethodId,
      verifiedAt: "2026-12-30T00:00:00.000Z",
    });
    await switchOff("magic-link", "usr_operator");
    expect(await switchOff("password", USER)).toBe("last-method");
    await send({ type: "EnableAuthMethod", authMethod: "magic-link" }, by("usr_operator"));
    expect(await switchOff("password", USER)).not.toBe("last-method");
  });

  it("lets an operator take over what the person switched off, but not the other way round", async () => {
    const { users, send, switchOff } = await setUp();
    const own = { userId: USER, authMethod: "sms-code", context: by(USER) } as const;
    await send({ type: "SwitchOffAuthMethod", authMethod: "sms-code" }, by(USER));
    await switchOff("sms-code", "usr_operator");
    await switchOff("sms-code", USER);
    expect(await users.enableOwnAuthMethod(own)).toBeNull();
  });

  it.each([
    ["the system", "usr_identity_system", []],
    ["the person", USER, ["passkey"]],
    ["an operator", "usr_operator", ["passkey"]],
  ])("counts passkeys turned off by %s", async (_label, performer, expected) => {
    const { send, off } = await setUp();
    await send({ type: "EnableAuthMethod", authMethod: "passkey" });
    await send({ type: "DisableAuthMethod", authMethod: "passkey" }, by(performer));
    expect(await off()).toEqual(expected);
  });

  it("lets a person undo only what they switched off themselves", async () => {
    const { send, users, enabled } = await setUp();
    const own = { userId: USER, authMethod: "password", context: by(USER) } as const;
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "DisableAuthMethod", authMethod: "password" }, by("usr_operator"));
    expect(await users.enableOwnAuthMethod(own)).toBeNull();
    expect(await enabled()).toEqual([]);

    await send({ type: "EnableAuthMethod", authMethod: "password" }, by("usr_operator"));
    await send({ type: "DisableAuthMethod", authMethod: "password" }, by(USER));
    expect(await users.enableOwnAuthMethod(own)).not.toBeNull();
    expect(await enabled()).toEqual(["password"]);
  });

  it("decides again when an operator switches the method off in between", async () => {
    const { eventStore, users, send, enabled } = await setUp();
    let overtake = true;
    const result = await enableAuthMethodUnlessSwitchedOff(
      eventStore,
      {
        commandHandler: async (input) => {
          if (overtake) {
            overtake = false;
            await send({ type: "EnableAuthMethod", authMethod: "sms-code" });
            await send({ type: "DisableAuthMethod", authMethod: "sms-code" }, by("usr_operator"));
          }
          return users.commandHandler(input);
        },
      },
      { userId: USER, authMethod: "sms-code", mayUndo: () => false, context: system },
    );
    expect(result).toBeNull();
    expect(await enabled()).toEqual([]);
  });
});
