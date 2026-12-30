import {
  getEventCommitMetadata,
  recordCommittedEvents,
  runWithEventCommitMetadata,
} from "@chase-sets/event-core/consistency";
import type { StoredEvent } from "@chase-sets/event-core/storage";
import { expect, it } from "vitest";
import { recordEventsOnceKept } from "./kept-events";

const record = (id: string) =>
  recordCommittedEvents([{ eventId: id, streamId: "catalog.synthetic", globalPosition: "1" } as StoredEvent]);
const named = (work: () => Promise<unknown>) =>
  runWithEventCommitMetadata(async () => {
    await work();
    return getEventCommitMetadata().eventIds;
  });

it("names the events of work once it is kept, and none before", async () => {
  let beforeKept: readonly string[] | undefined;
  const events = await named(async () => {
    const result = await recordEventsOnceKept(
      async (work) => {
        const kept = await work("scope");
        beforeKept = getEventCommitMetadata().eventIds;
        return kept;
      },
      async (scope: string) => {
        record("kept");
        return scope;
      },
    );
    expect(result).toBe("scope");
  });
  expect(beforeKept).toEqual([]);
  expect(events).toEqual(["kept"]);
});

it("names none of the events of work that failed or could not be kept", async () => {
  const refused = async () => {
    throw new Error("Synthetic refusal");
  };
  const events = await named(async () => {
    record("before");
    await expect(
      recordEventsOnceKept(
        (work) => work(),
        async () => {
          record("failed");
          return refused();
        },
      ),
    ).rejects.toThrow("Synthetic refusal");
    await expect(
      recordEventsOnceKept(
        async (work) => {
          await work();
          return refused();
        },
        async () => record("not kept"),
      ),
    ).rejects.toThrow("Synthetic refusal");
  });
  expect(events).toEqual(["before"]);
});
