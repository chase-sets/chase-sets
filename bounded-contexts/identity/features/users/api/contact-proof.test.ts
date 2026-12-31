import { describe, expect, it } from "vitest";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createIdentityBootstrapContext } from "../../../support/runtime-support/bootstrap-context";
import { createInMemoryEventStore } from "../../../tests/in-memory-event-store";
import type { UserCommand } from "../domain/domain";
import { contactProofOf } from "./contact-proof";
import { createUserRuntime } from "./runtime";

const USER = "usr_person";
const EMAIL = `${USER}-primary-email`;
const system = createIdentityBootstrapContext();
const by = (userId: string): EventStoreContext => ({
  ...system,
  audit: { ...system.audit, performedByUserId: userId as never },
});
const verify = (contactMethodId: string): UserCommand =>
  ({ type: "VerifyContactMethod", contactMethodId, verifiedAt: "2026-05-01T00:00:00.000Z" }) as UserCommand;
const create = (verifiedAt?: string): UserCommand =>
  ({
    type: "CreateUser",
    userId: USER,
    displayName: "Person",
    primaryEmail: "person@example.test",
    ...(verifiedAt
      ? { primaryContactMethod: { contactMethodId: EMAIL, type: "email", value: "person@example.test", verifiedAt } }
      : {}),
  }) as UserCommand;

async function proofAfter(...steps: readonly (readonly [UserCommand, EventStoreContext])[]) {
  const eventStore = createInMemoryEventStore();
  const users = createUserRuntime({ eventStore, db: { query: async () => ({ rows: [] }) } } as never);
  const streamId = `identity.user-${USER}`;
  for (const [command, context] of steps) await users.commandHandler({ streamId, command, context });
  const history = await readCompleteStream(eventStore, { streamId });
  return { history, proof: contactProofOf(history) };
}

describe("what a User's history says of their contact methods", () => {
  it.each([
    ["nobody", [], { proven: false, provenByPerson: false }],
    ["an operator", [[verify(EMAIL), by("usr_operator")]], { proven: true, provenByPerson: false }],
    ["an operator for their own User", [[verify(EMAIL), by(USER)]], { proven: true, provenByPerson: false }],
    ["the person", [[verify(EMAIL), system]], { proven: true, provenByPerson: true }],
    [
      "the person and then an operator",
      [
        [verify(EMAIL), system],
        [verify(EMAIL), by("usr_operator")],
      ],
      { proven: true, provenByPerson: true },
    ],
  ] as const)("counts a confirmation by %s", async (_label, confirmations, expected) => {
    expect((await proofAfter([create(), system], ...confirmations)).proof).toMatchObject(expected);
  });

  it("counts a contact method that was proven when the User was created", async () => {
    const { proof } = await proofAfter([create("2026-05-01T00:00:00.000Z"), system]);
    expect(proof).toMatchObject({ proven: true, provenByPerson: true });
  });

  it("says when each contact method was last confirmed", async () => {
    const { history, proof } = await proofAfter(
      [create(), system],
      [
        {
          type: "AddContactMethod",
          contactMethodId: "ctm_phone",
          contactMethodType: "phone",
          value: "+15555550100",
        } as UserCommand,
        by("usr_operator"),
      ],
      [verify(EMAIL), system],
      [verify(EMAIL), by("usr_operator")],
    );
    expect(proof.contactMethods).toMatchObject([
      { contactMethodId: EMAIL, verified: true, confirmedAt: history[3]!.recordedAt },
      { contactMethodId: "ctm_phone", verified: false, confirmedAt: null },
    ]);
  });

  it("knows nothing of a User without a history", () => {
    expect(contactProofOf([])).toEqual({ proven: false, provenByPerson: false, contactMethods: [] });
  });
});
