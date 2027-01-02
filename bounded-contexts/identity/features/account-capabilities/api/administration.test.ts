import { expect, it } from "vitest";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { createInMemoryEventStore } from "../../../tests/in-memory-event-store";
import { assignmentRuntime, defineAssignmentContract, grantAssignment } from "./assignment-contract.test-support";

defineAssignmentContract(async () => createInMemoryEventStore());

it("records no refusal for an assignment that may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore());
  const services = assignmentRuntime(store.eventStore);
  await services.initializeAdministrationAuthority();
  store.loseNextAnswer("under way");
  await expect(grantAssignment(services)).rejects.toMatchObject({ code: "assignment_unavailable" });
  await store.arrive();
  const attempts = (await store.eventStore.readAll()).filter(
    (event) => event.eventType === "identity.account-capability.assignment-attempted",
  );
  expect(attempts.map((event) => event.payload.reason)).toEqual(["accepted"]);
});
