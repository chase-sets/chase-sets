import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyCache } from "@chase-sets/platform-policy/cache";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { module as marketplaceModule } from "../../../index";
import { createListingEvidencePolicyRuntime, type ListingEvidencePolicyRuntime } from "../api/runtime";
import { LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, marketplaceListingEvidencePolicy } from "../domain/policy";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
};
const nowIso = "2026-12-15T00:00:00.000Z";
const startsAt = "2026-12-20T00:00:00.000Z";
const rules = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules.map((rule) => ({
  ...rule,
  selector: { ...rule.selector, options: [] },
  outcome: { ...rule.outcome, certificateNumber: undefined },
})) as never;

type Row = Readonly<{
  document_id: string;
  name: string;
  status: string;
  lifecycle: string;
  effective_from: Date;
  effective_until: Date | null;
}>;

describeDb("Listing Evidence Policy drafts on a real database", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  let policies: PolicyRuntime;
  let runtime: ListingEvidencePolicyRuntime;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["marketplace"], "listing_evidence_activation");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    ({ policies, runtime } = staffMember());
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const db = () => pools.marketplace;
  const store = () => createPostgresEventStore({ pool: db() });
  const events = () => store().readAll({ limit: 100 });

  /** One API process: its own policy cache, which here never outlives a read. */
  function staffMember() {
    const now = () => new Date(nowIso);
    let tick = 0;
    const own = createPolicyRuntime({
      eventStore: store(),
      db: db(),
      now,
      cache: createPolicyCache({ now: () => (tick += 10_000) }),
      commitSourceContextName: "marketplace",
    });
    return { policies: own, runtime: createListingEvidencePolicyRuntime({ db: db(), policies: own, now }) };
  }

  async function project() {
    for (const event of await events())
      await policies.projectors[0]!.handlers[event.eventType]?.(toTransportEvent(event));
  }
  async function rows() {
    const result = await db().query<Row>(
      `SELECT document_id, value->>'policyName' AS name, status, value->>'lifecycle' AS lifecycle,
              effective_from, effective_until
         FROM platform_policy_documents ORDER BY created_at, document_id`,
    );
    return new Map(result.rows.map((row) => [row.document_id, row]));
  }
  async function policyInForce(effectiveUntil: string | null = null) {
    const { documentId } = await policies.createPolicyDocument(
      marketplaceListingEvidencePolicy,
      {
        value: { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, policyName: "In force", lifecycle: "active" },
        status: "active",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();
    return documentId;
  }
  async function validatedDraft(policyName: string) {
    const { documentId } = await runtime.createDraft({ policyName, rules, actorUserId: "usr_admin" }, context);
    await project();
    const validation = await runtime.validateDraft(documentId, "usr_admin", context);
    expect(validation.valid).toBe(true);
    await project();
    return { documentId, hash: validation.impactPreview.previewHash };
  }
  const activate = (
    draft: Readonly<{ documentId: string; hash: string }>,
    effectiveFrom = startsAt,
    by: ListingEvidencePolicyRuntime = runtime,
  ) =>
    by.activateDraft(
      draft.documentId,
      { effectiveFrom, effectiveUntil: null, impactAcknowledgmentHash: draft.hash, actorUserId: "usr_admin" },
      context,
    );

  it("validates and rejects a draft", async () => {
    const draft = await validatedDraft("Checked");
    expect((await rows()).get(draft.documentId)).toMatchObject({ status: "inactive", lifecycle: "validated" });

    await runtime.rejectDraft(draft.documentId, "usr_admin", context);
    await project();
    expect((await rows()).get(draft.documentId)).toMatchObject({ status: "inactive", lifecycle: "rejected" });
  });

  it("replaces the policy in force in one write", async () => {
    const old = await policyInForce();
    const draft = await validatedDraft("New");
    const before = (await events()).length;

    const activated = await activate(draft);

    expect(activated).toMatchObject({ version: 1, scheduled: true });
    expect(await events()).toHaveLength(before + 3);
    await project();
    const stored = await rows();
    expect(stored.get(old)).toMatchObject({ status: "active", effective_until: new Date(startsAt) });
    expect(stored.get(activated.policyId)).toMatchObject({
      name: "New",
      status: "active",
      lifecycle: "active",
      effective_from: new Date(startsAt),
      effective_until: null,
    });
    expect(stored.get(draft.documentId)).toMatchObject({ status: "inactive", lifecycle: "superseded" });
    await expect(
      policies.resolvePolicy(marketplaceListingEvidencePolicy, { at: "2026-12-19T23:59:59.999Z" }),
    ).resolves.toMatchObject({ documentId: old });
    await expect(policies.resolvePolicy(marketplaceListingEvidencePolicy, { at: startsAt })).resolves.toMatchObject({
      documentId: activated.policyId,
    });
  });

  it.each([
    ["has no end", null, startsAt],
    ["ends after the new one starts", "2027-01-01T00:00:00.000Z", startsAt],
    ["ends where the new one starts", startsAt, startsAt],
    ["ends before the new one starts", "2026-12-18T00:00:00.000Z", "2026-12-18T00:00:00.000Z"],
  ])("ends the policy in force at the new start or at its own end: it %s", async (_label, end, expected) => {
    const old = await policyInForce(end);
    const [draft, repeat] = [await validatedDraft("New"), await validatedDraft("Again")];

    const activated = await activate(draft);
    await project();

    const stored = await rows();
    expect(stored.get(old)).toMatchObject({ status: "active", effective_until: new Date(expected) });
    expect(stored.get(activated.policyId)).toMatchObject({ status: "active", effective_from: new Date(startsAt) });
    const before = await events();
    await expect(activate(draft)).rejects.toThrow("already been activated");
    await expect(activate(repeat)).rejects.toThrow("already covers policy");
    expect(await events()).toEqual(before);
  });

  it("leaves the time of a scheduled policy between the one in force and the new one alone", async () => {
    const between = "2026-12-18T00:00:00.000Z";
    const old = await policyInForce(between);
    const draft = await validatedDraft("New");
    const { documentId: scheduled } = await policies.createPolicyDocument(
      marketplaceListingEvidencePolicy,
      {
        value: { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, policyName: "Between", lifecycle: "active" },
        status: "active",
        effectiveFrom: between,
        effectiveUntil: startsAt,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();
    const before = await events();

    await expect(activate(draft, "2026-12-19T00:00:00.000Z")).rejects.toThrow("already covers policy");
    expect(await events()).toEqual(before);

    const activated = await activate(draft);
    await project();

    const stored = await rows();
    expect(stored.get(old)).toMatchObject({ status: "active", effective_until: new Date(between) });
    expect(stored.get(scheduled)).toMatchObject({
      status: "active",
      effective_from: new Date(between),
      effective_until: new Date(startsAt),
    });
    const inForce = async (at: string) =>
      (await policies.resolvePolicy(marketplaceListingEvidencePolicy, { at })).documentId;
    expect(await inForce("2026-12-17T23:59:59.999Z")).toBe(old);
    expect(await inForce(between)).toBe(scheduled);
    expect(await inForce(startsAt)).toBe(activated.policyId);
    const overlapping = await db().query(
      `SELECT 1 FROM platform_policy_documents a JOIN platform_policy_documents b
           ON a.policy_key = b.policy_key AND a.document_id < b.document_id
          AND a.status = 'active' AND b.status = 'active'
          AND tstzrange(a.effective_from, a.effective_until) && tstzrange(b.effective_from, b.effective_until)`,
    );
    expect(overlapping.rows).toEqual([]);
  });

  it("puts a first policy in force when none is", async () => {
    const draft = await validatedDraft("First");
    const activated = await activate(draft, nowIso);
    await project();
    await expect(policies.resolvePolicy(marketplaceListingEvidencePolicy)).resolves.toMatchObject({
      documentId: activated.policyId,
    });
  });

  it("stores nothing when another policy covers the time, or the start is not after the policy in force's", async () => {
    await policyInForce("2027-01-01T00:00:00.000Z");
    const later = await validatedDraft("Later");
    await policies.createPolicyDocument(
      marketplaceListingEvidencePolicy,
      {
        value: { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, lifecycle: "active" },
        status: "active",
        effectiveFrom: "2027-01-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();
    const before = await events();

    await expect(activate(later)).rejects.toThrow("already covers policy");
    await expect(activate(later, "2025-12-31T00:00:00.000Z")).rejects.toThrow("must start after");
    expect(await events()).toEqual(before);
  });

  it.each(["before", "after"])(
    "refuses a repeated activation %s the first one is shown, and stores nothing",
    async (when) => {
      await policyInForce();
      const draft = await validatedDraft("Once");
      await activate(draft);
      if (when === "after") await project();
      const before = await events();

      await expect(activate(draft)).rejects.toThrow("already been activated");
      expect(await events()).toEqual(before);
    },
  );

  it.each([
    ["with a policy in force", true],
    ["with none in force", false],
  ])("lets one of two people activating at once through, %s", async (_label, inForce) => {
    if (inForce) await policyInForce();
    const drafts = [await validatedDraft("One"), await validatedDraft("Two")];
    const before = (await events()).length;

    const outcomes = await Promise.allSettled(drafts.map((draft) => activate(draft, startsAt, staffMember().runtime)));

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason.message).toContain("changed a moment ago");
    expect(await events()).toHaveLength(before + (inForce ? 3 : 2));

    // The read model has not moved yet: the other person's second try must not get past what it cannot see.
    const other = drafts[outcomes.indexOf(refused)]!;
    await expect(activate(other)).rejects.toThrow("changed a moment ago");
    await project();
    await expect(activate(other)).rejects.toThrow("already covers policy");
    expect(await events()).toHaveLength(before + (inForce ? 3 : 2));
  });

  it("lets one of two people creating a policy at once through", async () => {
    const create = (by: PolicyRuntime, effectiveFrom = startsAt, status: "active" | "inactive" = "active") =>
      by.createPolicyDocument(
        marketplaceListingEvidencePolicy,
        {
          value: { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, lifecycle: "active" },
          status,
          effectiveFrom,
          effectiveUntil: null,
          actorUserId: "usr_admin",
        },
        context,
      );

    const outcomes = await Promise.allSettled([create(staffMember().policies), create(staffMember().policies)]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason.message).toContain("changed a moment ago");
    // The read model does not show the first one yet, and a second try still cannot get past it.
    await expect(create(policies)).rejects.toThrow("changed a moment ago");
    expect(await events()).toHaveLength(1);
    await project();
    await expect(create(policies)).rejects.toThrow("already covers policy");
    // Policies that are not in force may be stored side by side.
    await Promise.all([create(policies, startsAt, "inactive"), create(policies, startsAt, "inactive")]);
    expect(await events()).toHaveLength(3);
  });

  it.each(["a revision and a create", "two revisions"])("lets one of %s at once through", async (pair) => {
    const value = { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, lifecycle: "active" as const };
    const params = { value, effectiveFrom: startsAt, effectiveUntil: null, actorUserId: "usr_admin" };
    const create = (by: PolicyRuntime, status: "active" | "inactive") =>
      by.createPolicyDocument(marketplaceListingEvidencePolicy, { ...params, status }, context);
    const revise = (by: PolicyRuntime, documentId: string) =>
      by.revisePolicyDocument(marketplaceListingEvidencePolicy, documentId, { ...params, status: "active" }, context);
    const first = await create(policies, "inactive");
    const second = await create(policies, "inactive");
    await project();
    const rival = (by: PolicyRuntime) =>
      pair === "two revisions" ? revise(by, second.documentId) : create(by, "active");
    const attempts = [(by: PolicyRuntime) => revise(by, first.documentId), rival];

    const outcomes = await Promise.allSettled(attempts.map((attempt) => attempt(staffMember().policies)));

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.findIndex((outcome) => outcome.status === "rejected");
    expect((outcomes[refused] as PromiseRejectedResult).reason.message).toContain("changed a moment ago");
    await expect(attempts[refused]!(policies)).rejects.toThrow("changed a moment ago");
    await project();
    await expect(attempts[refused]!(policies)).rejects.toThrow("already covers policy");
    expect(await events()).toHaveLength(3);
    expect([...(await rows()).values()].filter((row) => row.status === "active")).toHaveLength(1);
  });

  it("refuses a create that read the policy before another one was stored, shown and put in force", async () => {
    const value = { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, lifecycle: "active" as const };
    const params = { value, effectiveFrom: startsAt, effectiveUntil: null, actorUserId: "usr_admin" };
    const create = (by: PolicyRuntime, status: "active" | "inactive") =>
      by.createPolicyDocument(marketplaceListingEvidencePolicy, { ...params, status }, context);
    let resume: () => void = () => {};
    const stored = new Promise<void>((resolve) => (resume = resolve));
    let hasRead: () => void = () => {};
    const read = new Promise<void>((resolve) => (hasRead = resolve));
    const slow = createPolicyRuntime({
      eventStore: store(),
      db: {
        query: async (sql: string, values: readonly unknown[]) => {
          const result = await db().query(sql, values as never);
          hasRead();
          await stored;
          return result;
        },
      } as never,
      commitSourceContextName: "marketplace",
    });

    const late = expect(create(slow, "active")).rejects.toThrow("changed a moment ago");
    await read;
    const { documentId } = await create(policies, "inactive");
    await project();
    const active = { ...params, status: "active" as const };
    await policies.revisePolicyDocument(marketplaceListingEvidencePolicy, documentId, active, context);
    resume();
    await late;

    expect(await events()).toHaveLength(2);
  });

  it("replaces a policy an earlier release ended without a successor", async () => {
    const old = await policyInForce(startsAt);
    const draft = await validatedDraft("Successor");

    const activated = await activate(draft);
    await project();

    const stored = await rows();
    expect(stored.get(old)).toMatchObject({ effective_until: new Date(startsAt) });
    expect(stored.get(activated.policyId)).toMatchObject({ status: "active", effective_from: new Date(startsAt) });
    expect(stored.get(draft.documentId)).toMatchObject({ lifecycle: "superseded" });
  });

  it("rejects a draft an earlier release activated without marking it", async () => {
    await policyInForce(startsAt);
    const draft = await validatedDraft("Unmarked");
    await policies.createPolicyDocument(
      marketplaceListingEvidencePolicy,
      {
        value: { ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, rules, lifecycle: "active" },
        status: "active",
        effectiveFrom: startsAt,
        effectiveUntil: null,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();

    await expect(activate(draft)).rejects.toThrow("already covers policy");
    await runtime.rejectDraft(draft.documentId, "usr_admin", context);
    await project();
    expect((await rows()).get(draft.documentId)).toMatchObject({ lifecycle: "rejected" });
  });
});
