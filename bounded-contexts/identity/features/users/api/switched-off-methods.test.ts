import { describe, expect, it } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "../../../tests/in-memory-event-store";
import { createIdentityBootstrapContext } from "../../../support/runtime-support/bootstrap-context";
import type { AuthMethodKey } from "../../../support/runtime-support/common";
import type { UserCommand } from "../domain/domain";
import { createUserRuntime } from "./runtime";
import { enableAuthMethodUnlessSwitchedOff, readSwitchedOffAuthMethods } from "./switched-off-methods";

const USER = "usr_person";
const by = (userId: string): EventStoreContext => {
  const system = createIdentityBootstrapContext();
  return { ...system, audit: { ...system.audit, performedByUserId: userId as never } };
};
const system = createIdentityBootstrapContext();

async function setUp() {
  const eventStore = createInMemoryEventStore();
  let platformAdmins = ["usr_operator", "usr_colleague"];
  const db = { query: async () => ({ rows: platformAdmins.map((user_id) => ({ user_id })) }) };
  const users = createUserRuntime({ eventStore, db } as never);
  const switchOff = (authMethod: AuthMethodKey, performer: string) =>
    users.switchOffAuthMethod({ userId: USER, authMethod, context: by(performer) });
  const onlyAdmin = (userId: string) => (platformAdmins = [userId]);
  const send = (command: UserCommand, context = system) =>
    users.commandHandler({ streamId: `identity.user-${USER}`, command, context });
  await send({ type: "CreateUser", userId: USER as never, displayName: "Person", primaryEmail: "person@example.test" });
  const off = async () => [...(await readSwitchedOffAuthMethods(eventStore, USER)).keys()];
  const enabled = async () => (await users.getUserState(USER))!.authMethods;
  return { eventStore, users, send, off, enabled, switchOff, onlyAdmin };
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

  it("keeps the last way to sign in for the person themselves and for the only platform admin", async () => {
    const { send, off, switchOff, onlyAdmin } = await setUp();
    await send({ type: "EnableAuthMethod", authMethod: "password" });
    await send({ type: "AttachPasswordCredential", credentialId: "crd_password" });
    // Enabled in admin, but the person never added one.
    await send({ type: "EnableAuthMethod", authMethod: "passkey" });
    expect(await switchOff("password", USER)).toBe("last-method");
    onlyAdmin(USER);
    expect(await switchOff("password", "usr_operator")).toBe("last-method");
    expect(await off()).toEqual([]);

    await send({ type: "RegisterPasskeyCredential", credentialId: "crd_passkey" });
    expect(await switchOff("password", USER)).not.toBe("last-method");
    expect(await switchOff("passkey", USER)).toBe("last-method");
    onlyAdmin("usr_operator");
    expect(await switchOff("passkey", "usr_operator")).not.toBe("last-method");
    expect(await off()).toEqual(["password", "passkey"]);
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
