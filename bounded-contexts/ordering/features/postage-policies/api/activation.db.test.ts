import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isCommitOutcomeUnknown } from "@chase-sets/platform-runtime/commit-outcome";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { module as orderingModule } from "../../../index";
import { createPostagePolicyRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
};
const activation = { activatedByUserId: "usr_admin", activationReason: "New rates." };

describeDb("activating a postage policy", () => {
  let pools: Readonly<Record<"ordering", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["ordering"], "ordering_postage_activation");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const store = () => createPostgresEventStore({ pool: pools.ordering });
  const runtime = (eventStore: EventStore = store()) =>
    createPostagePolicyRuntime({ eventStore, checkpointStore: {} as never, db: pools.ordering });
  let shown = 0;
  beforeEach(() => {
    shown = 0;
  });
  async function project() {
    const events = await store().readAll({ limit: 100 });
    for (const event of events.slice(shown))
      await runtime().projectors[0]!.handlers[event.eventType]?.(toTransportEvent(event));
    shown = events.length;
  }
  async function draft(label: string) {
    const { policyId } = await runtime().createPolicy(
      {
        label,
        payload: { policyVersion: label },
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: null,
        createdByUserId: "usr_admin",
      },
      context,
    );
    await project();
    return policyId;
  }
  async function statuses() {
    await project();
    const { rows } = await pools.ordering.query<{ label: string; status: string }>(
      "SELECT label, status FROM ordering_postage_policy_pages ORDER BY label",
    );
    return Object.fromEntries(rows.map((row) => [row.label, row.status]));
  }

  it("activates the new policy and retires the old one in one write", async () => {
    const [old, next] = [await draft("old"), await draft("next")];
    await runtime().activatePolicy(old, activation, context);
    await project();
    const writes: (readonly AppendToStreamInput[])[] = [];
    const real = store();
    const watched: EventStore = {
      ...real,
      appendToStream: async (input) => (writes.push([input]), real.appendToStream(input)),
      appendToStreams: async (inputs) => (writes.push(inputs), real.appendToStreams!(inputs)),
    };

    await expect(runtime(watched).activatePolicy(next, activation, context)).resolves.toEqual({
      policyId: next,
      version: 2,
    });

    expect(
      writes.map((inputs) => inputs.flatMap((input) => input.events.map((event) => event.eventType)).sort()),
    ).toEqual([["ordering.postage-policy.activated", "ordering.postage-policy.retired"]]);
    expect(await statuses()).toEqual({ old: "retired", next: "active" });
  });

  it("retires the policy in force even when it is not shown as active yet", async () => {
    const [first, second] = [await draft("first"), await draft("second")];
    await runtime().activatePolicy(first, activation, context);
    await runtime().activatePolicy(second, activation, context);
    expect(await statuses()).toEqual({ first: "retired", second: "active" });
  });

  it("leaves one policy active when two people activate at once", async () => {
    const [one, two] = [await draft("one"), await draft("two")];
    await Promise.all([one, two].map((policyId) => runtime().activatePolicy(policyId, activation, context)));
    expect(Object.values(await statuses()).sort()).toEqual(["active", "retired"]);
  });

  it("does not store an activation twice when nobody knows if the first was stored", async () => {
    const policyId = await draft("one");
    const losing = storeThatLosesAnswers(store());
    losing.loseNextAnswer("stored");
    const outcome = await runtime(losing.eventStore)
      .activatePolicy(policyId, activation, context)
      .catch((error: unknown) => error);
    expect(isCommitOutcomeUnknown(outcome)).toBe(true);
    const events = await store().readAll({ limit: 100 });
    expect(events.filter((event) => event.eventType === "ordering.postage-policy.activated")).toHaveLength(1);
  });

  it("retires both policies an interrupted activation left active", async () => {
    const [one, two, three] = [await draft("one"), await draft("two"), await draft("three")];
    for (const policyId of [one, two])
      await runtime().commandHandler({
        streamId: `ordering.postage-policy-${policyId}`,
        command: { type: "ActivatePostagePolicy", ...activation },
        context,
      });
    await project();
    await runtime().activatePolicy(three, activation, context);
    expect(await statuses()).toEqual({ one: "retired", two: "retired", three: "active" });
  });

  it("changes nothing when the policy cannot be activated", async () => {
    const [old, gone] = [await draft("old"), await draft("gone")];
    await runtime().activatePolicy(old, activation, context);
    await runtime().retirePolicy(gone, { retiredByUserId: "usr_admin", retirementReason: "Unused." }, context);
    await project();
    await expect(runtime().activatePolicy(gone, activation, context)).rejects.toThrow("cannot be activated");
    expect(await statuses()).toEqual({ gone: "retired", old: "active" });
  });
});
