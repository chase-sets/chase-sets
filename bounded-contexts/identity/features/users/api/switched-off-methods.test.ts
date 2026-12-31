import { describe, expect, it } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "../../../tests/in-memory-event-store";
import { createIdentityBootstrapContext } from "../../../support/runtime-support/bootstrap-context";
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
  const users = createUserRuntime({ eventStore, db: {} } as never);
  const send = (command: UserCommand, context = system) =>
    users.commandHandler({ streamId: `identity.user-${USER}`, command, context });
  await send({ type: "CreateUser", userId: USER as never, displayName: "Person", primaryEmail: "person@example.test" });
  const off = async () => [...(await readSwitchedOffAuthMethods(eventStore, USER)).keys()];
  const enabled = async () => (await users.getUserState(USER))!.authMethods;
  return { eventStore, users, send, off, enabled };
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

  it.each([
    ["the system", "usr_identity_system", []],
    ["the person", USER, []],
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
