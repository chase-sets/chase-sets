import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { describe, expect, it } from "vitest";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { CatalogDomainError, type CatalogValue } from "../../../support/runtime-support/common";
import { context } from "../../source-observations/api/seeding/runtime-test-harness";
import type { ReferenceRecordCommand } from "../domain/domain";
import { createReferenceDataRuntime } from "./runtime";

const ID = "ref_test_release_date";
const name = { defaultLocale: "en" as const, values: { en: "Test Set" } };

function harness() {
  const { eventStore } = createInMemoryEventStore();
  const deps = { db: {}, eventStore, checkpointStore: {} } as unknown as CatalogRuntimeDeps;
  const { referenceRecordCommandHandler } = createReferenceDataRuntime(deps);
  const streamId = `catalog.reference-record-${ID}`;
  const send = (command: ReferenceRecordCommand) => referenceRecordCommandHandler({ streamId, command, context });
  return {
    send,
    create: (attributes: Record<string, CatalogValue>) =>
      send({ type: "CreateReferenceRecord", referenceRecordId: ID, typeKey: "set", key: "test", name, attributes }),
    revise: (attributes: Record<string, CatalogValue>) =>
      send({ type: "ReviseReferenceRecord", typeKey: "set", key: "test", name, attributes }),
    events: async () => (await eventStore.readStream({ streamId })).length,
  };
}

describe("the release date of a reference record", () => {
  it.each(["2024-02-30", "2023/02/29", "2024", "2024-01", "TBA", "0"])("refuses %s", async (date) => {
    const { create, revise, events } = harness();
    await expect(create({ "release-date": date })).rejects.toThrow(CatalogDomainError);
    expect(await events()).toBe(0);

    await create({ "release-date": "2024-01-26" });
    await expect(revise({ " Release-Date ": date })).rejects.toThrow("must be a date that exists");
    expect(await events()).toBe(1);
  });

  it.each(["2024-01-26", " 2024-01-26 ", "2023/08/18", "2024-02-29T00:00:00.000Z", "", null, 20240126])(
    "keeps %j as it was sent",
    async (date) => {
      const { create } = harness();
      expect((await create({ "release-date": date })).state.attributes).toEqual({ "release-date": date });
    },
  );

  it("leaves other attributes and later commands alone", async () => {
    const { create, send } = harness();
    await create({ "official-set-code": "2024-02-30" });
    expect((await send({ type: "PublishReferenceRecord" })).state.status).toBe("active");
  });
});
