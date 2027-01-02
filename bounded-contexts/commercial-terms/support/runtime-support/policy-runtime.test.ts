import { describe, expect, it } from "vitest";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { initialPolicyDocumentState } from "@chase-sets/platform-policy/domain";
import { isCommitOutcomeUnknown } from "@chase-sets/platform-runtime/commit-outcome";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import {
  buildCommercialTermsPolicyProjectionHandlers,
  createCommercialTermsPolicyRuntime,
  evolveCommercialTermsPolicyDocument,
} from "./policy-runtime";
import type {
  LegacyAgreementCreatedEvent,
  LegacyAgreementRevisedEvent,
  LegacyScheduleCreatedEvent,
  LegacyScheduleRevisedEvent,
} from "./legacy-policy-events";
import {
  CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
  checkoutProcessingFeePolicy,
} from "../../features/checkout-processing-fee/domain/policy";
import { commercialTermsSchedulePolicy } from "./terms-policy";
import { DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS } from "./common";

/**
 * Direct coverage of the upcast/dual-handler path: replays pre-convergence
 * event shapes (as they exist, immutably, on real event streams recorded
 * before schedules/agreements moved onto the shared platform-policy
 * machinery) through both the aggregate evolver (used for command-side
 * rehydration) and the projection handlers (used for read-model rebuilds).
 */

const legacyScheduleCreated: LegacyScheduleCreatedEvent = {
  type: "commercial-terms.schedule.created",
  data: {
    scheduleId: "cts_business",
    label: "Business",
    accountType: "business",
    marketplaceSalesFeePercentageBps: 850,
    marketplaceSalesFeeFixedAmount: "0.10",
    shippingAllowancePercentageBps: 500,
    status: "active",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    createdByUserId: "usr_admin",
  },
};

const legacyScheduleRevised: LegacyScheduleRevisedEvent = {
  type: "commercial-terms.schedule.revised",
  data: {
    scheduleId: "cts_business",
    label: "Business revised",
    marketplaceSalesFeePercentageBps: 650,
    marketplaceSalesFeeFixedAmount: "0.05",
    shippingAllowancePercentageBps: 750,
    status: "active",
    effectiveFrom: "2026-05-01T00:00:00.000Z",
    effectiveUntil: null,
    revisedByUserId: "usr_admin",
  },
};

const legacyAgreementCreated: LegacyAgreementCreatedEvent = {
  type: "commercial-terms.agreement.created",
  data: {
    agreementId: "cag_1",
    accountId: "acc_seller",
    label: "Preferred Seller",
    marketplaceSalesFeePercentageBps: 700,
    marketplaceSalesFeeFixedAmount: "0.05",
    shippingAllowancePercentageBps: 500,
    status: "active",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    createdByUserId: "usr_admin",
  },
};

const legacyAgreementRevised: LegacyAgreementRevisedEvent = {
  type: "commercial-terms.agreement.revised",
  data: {
    agreementId: "cag_1",
    label: "Preferred Seller Renewal",
    marketplaceSalesFeePercentageBps: 600,
    marketplaceSalesFeeFixedAmount: "0.00",
    shippingAllowancePercentageBps: 800,
    status: "active",
    effectiveFrom: "2026-06-01T00:00:00.000Z",
    effectiveUntil: null,
    revisedByUserId: "usr_admin",
  },
};

describe("commercial terms policy command consistency", () => {
  it("stores a schedule and its revision once when nobody knows if the first try was stored", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const losing = storeThatLosesAnswers(eventStore);
    const runtime = createCommercialTermsPolicyRuntime({
      eventStore: losing.eventStore,
      db: { query: async () => ({ rows: [] }) } as never,
    });
    const policy = commercialTermsSchedulePolicy("business");
    const params = {
      value: {
        label: "Business",
        accountType: "business" as const,
        marketplaceSalesFeePercentageBps: 850,
        marketplaceSalesFeeFixedAmount: "0.10",
        shippingAllowancePercentageBps: 500,
      },
      status: "active" as const,
      effectiveFrom: "2027-01-01T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: "usr_admin",
    };
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
    };
    const stored = (eventType: string) => allEvents.filter((event) => event.eventType === eventType).length;

    // The new schedule has an id of its own, so the second try finds it.
    losing.loseNextAnswer("stored");
    const { scheduleId } = await runtime.createScheduleDocument(policy, params, context);
    expect(stored("platform-policy.document.created")).toBe(1);

    losing.loseNextAnswer("stored");
    const outcome = await runtime
      .reviseScheduleDocument(policy, scheduleId, params, context)
      .catch((error: unknown) => error);
    expect(isCommitOutcomeUnknown(outcome)).toBe(true);
    expect(stored("platform-policy.document.revised")).toBe(1);
  });

  it("records atomic policy-window and document commits for post-write freshness", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const runtime = createCommercialTermsPolicyRuntime({
      eventStore,
      db: { query: async () => ({ rows: [] }) } as never,
    });

    const metadata = await runWithEventCommitMetadata(async () => {
      await runtime.createScheduleDocument(
        commercialTermsSchedulePolicy("business"),
        {
          value: {
            label: legacyScheduleCreated.data.label,
            accountType: legacyScheduleCreated.data.accountType,
            marketplaceSalesFeePercentageBps: legacyScheduleCreated.data.marketplaceSalesFeePercentageBps,
            marketplaceSalesFeeFixedAmount: legacyScheduleCreated.data.marketplaceSalesFeeFixedAmount,
            shippingAllowancePercentageBps:
              legacyScheduleCreated.data.shippingAllowancePercentageBps ?? DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS,
          },
          status: "inactive",
          effectiveFrom: "2027-01-01T00:00:00.000Z",
          effectiveUntil: "2027-12-31T00:00:00.000Z",
          actorUserId: "usr_admin",
        },
        {
          tenantId: "tnt_test" as never,
          audit: {
            performedByUserId: "usr_admin" as never,
            forAccountId: "acc_admin" as never,
          },
        },
      );

      return getEventCommitMetadata();
    });

    expect(allEvents.map((event) => event.eventType)).toEqual([
      "commercial-terms.policy-window.recorded",
      "platform-policy.document.created",
    ]);
    expect(metadata).toEqual({
      eventIds: allEvents.map((event) => event.eventId),
      maxGlobalPosition: allEvents.at(-1)?.globalPosition,
      committedEvents: allEvents,
      sources: [
        {
          sourceContextName: "commercial-terms",
          eventIds: allEvents.map((event) => event.eventId),
          maxGlobalPosition: allEvents.at(-1)?.globalPosition,
        },
      ],
    });
  });

  it("puts one of two policies created at the same moment in force", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const runtime = createCommercialTermsPolicyRuntime({
      eventStore,
      db: { query: async () => ({ rows: [] }) } as never,
    });
    const create = (effectiveFrom: string) =>
      runtime.createPolicyDocument(
        checkoutProcessingFeePolicy,
        {
          value: CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
          status: "active",
          effectiveFrom,
          effectiveUntil: null,
          actorUserId: "usr_admin",
        },
        {
          tenantId: "tnt_test" as never,
          audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
        },
      );

    const outcomes = await Promise.allSettled([create("2027-01-01T00:00:00.000Z"), create("2027-02-01T00:00:00.000Z")]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(allEvents).toHaveLength(1);
  });

  it.each(["a create", "another revision"])("puts one policy in force when a revision meets %s", async (rival) => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const shown: string[] = [];
    const runtime = createCommercialTermsPolicyRuntime({
      eventStore,
      db: {
        query: async () => ({
          rows: shown.map((document_id) => ({
            active_revisions: "0",
            document_id,
            status: "inactive",
            value: CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
            effective_from: "2027-01-01T00:00:00.000Z",
            effective_until: null,
            stream_version: "1",
          })),
        }),
      } as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
    };
    const params = {
      value: CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
      effectiveFrom: "2027-01-01T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: "usr_admin",
    };
    const create = (status: "active" | "inactive") =>
      runtime.createPolicyDocument(checkoutProcessingFeePolicy, { ...params, status }, context);
    const revise = (documentId: string) =>
      runtime.revisePolicyDocument(checkoutProcessingFeePolicy, documentId, { ...params, status: "active" }, context);
    const first = await create("inactive");
    const second = await create("inactive");
    shown.push(first.documentId, second.documentId);

    await revise(first.documentId);
    await expect(rival === "a create" ? create("active") : revise(second.documentId)).rejects.toThrow(
      "changed a moment ago",
    );
    expect(allEvents).toHaveLength(3);
  });
});

describe("evolveCommercialTermsPolicyDocument (aggregate replay of legacy events)", () => {
  it("upcasts a legacy schedule created event into the shared policy-document state", () => {
    const state = evolveCommercialTermsPolicyDocument(initialPolicyDocumentState, legacyScheduleCreated);

    expect(state).toMatchObject({
      documentId: "cts_business",
      policyKey: "commercial-terms.schedule.business",
      status: "active",
      value: {
        label: "Business",
        accountType: "business",
        marketplaceSalesFeePercentageBps: 850,
        marketplaceSalesFeeFixedAmount: "0.10",
        shippingAllowancePercentageBps: 500,
      },
    });
  });

  it("carries the account type forward across a legacy schedule revision, which never restates it", () => {
    const created = evolveCommercialTermsPolicyDocument(initialPolicyDocumentState, legacyScheduleCreated);
    const revised = evolveCommercialTermsPolicyDocument(created, legacyScheduleRevised);

    expect(revised).toMatchObject({
      documentId: "cts_business",
      policyKey: "commercial-terms.schedule.business",
      value: {
        label: "Business revised",
        accountType: "business",
        marketplaceSalesFeePercentageBps: 650,
        marketplaceSalesFeeFixedAmount: "0.05",
        shippingAllowancePercentageBps: 750,
      },
    });
  });

  it("carries the account id forward across a legacy agreement revision", () => {
    const created = evolveCommercialTermsPolicyDocument(initialPolicyDocumentState, legacyAgreementCreated);
    const revised = evolveCommercialTermsPolicyDocument(created, legacyAgreementRevised);

    expect(revised).toMatchObject({
      documentId: "cag_1",
      policyKey: "commercial-terms.agreement.acc-seller",
      value: {
        label: "Preferred Seller Renewal",
        accountId: "acc_seller",
        marketplaceSalesFeePercentageBps: 600,
        marketplaceSalesFeeFixedAmount: "0.00",
        shippingAllowancePercentageBps: 800,
      },
    });
  });

  it("accepts a post-convergence platform-policy revision applied on top of legacy history", () => {
    const created = evolveCommercialTermsPolicyDocument(initialPolicyDocumentState, legacyScheduleCreated);
    const converged = evolveCommercialTermsPolicyDocument(created, {
      type: "platform-policy.document.revised",
      data: {
        documentId: "cts_business",
        policyKey: "commercial-terms.schedule.business",
        status: "active",
        value: {
          label: "Business converged",
          accountType: "business",
          marketplaceSalesFeePercentageBps: 600,
          marketplaceSalesFeeFixedAmount: "0.00",
          shippingAllowancePercentageBps: 500,
        },
        effectiveFrom: "2026-07-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_admin",
      },
    });

    expect(converged).toMatchObject({
      documentId: "cts_business",
      policyKey: "commercial-terms.schedule.business",
      value: { label: "Business converged" },
    });
  });
});

describe("buildCommercialTermsPolicyProjectionHandlers (read-model rebuild of legacy events)", () => {
  function createDbSpy(existingRow?: Readonly<{ value: unknown; policy_key: string }>) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        if (sql.includes("SELECT value, policy_key FROM platform_policy_documents")) {
          return { rows: existingRow ? [existingRow] : [] };
        }
        return { rows: [] };
      },
    };
    return { db: db as never, calls };
  }

  function transportEvent<TData>(id: string, data: TData, streamVersion = 1) {
    return {
      id,
      streamVersion,
      data,
      timing: { recordedAt: "2026-05-01T00:00:01.000Z" },
      audit: { performedByUserId: "usr_replay", forAccountId: "acc_admin" },
    };
  }

  it("upserts a platform_policy_documents row for a legacy schedule created event", async () => {
    const { db, calls } = createDbSpy();
    const handlers = buildCommercialTermsPolicyProjectionHandlers(db);

    await handlers["commercial-terms.schedule.created"]?.(transportEvent("evt_1", legacyScheduleCreated.data) as never);

    const insert = calls.find((call) => call.sql.includes("INSERT INTO platform_policy_documents"));
    expect(insert).toBeDefined();
    expect(insert?.params).toContain("commercial-terms.schedule.business");
    expect(insert?.params).toContain("cts_business");
  });

  it("passes a legacy event's stream version through to the shared handlers as the last parameter", async () => {
    const schedule = createDbSpy({
      policy_key: "commercial-terms.schedule.business",
      value: { accountType: "business" },
    });
    const scheduleHandlers = buildCommercialTermsPolicyProjectionHandlers(schedule.db);
    await scheduleHandlers["commercial-terms.schedule.created"]?.(
      transportEvent("evt_schedule_created", legacyScheduleCreated.data, 1) as never,
    );
    await scheduleHandlers["commercial-terms.schedule.revised"]?.(
      transportEvent("evt_schedule_revised", legacyScheduleRevised.data, 6) as never,
    );
    const agreement = createDbSpy({
      policy_key: "commercial-terms.agreement.acc-seller",
      value: { accountId: "acc_seller" },
    });
    const agreementHandlers = buildCommercialTermsPolicyProjectionHandlers(agreement.db);
    await agreementHandlers["commercial-terms.agreement.created"]?.(
      transportEvent("evt_agreement_created", legacyAgreementCreated.data, 1) as never,
    );
    await agreementHandlers["commercial-terms.agreement.revised"]?.(
      transportEvent("evt_agreement_revised", legacyAgreementRevised.data, 4) as never,
    );

    for (const [calls, revisedVersion] of [
      [schedule.calls, 6],
      [agreement.calls, 4],
    ] as const) {
      const insert = calls.find((call) => call.sql.includes("INSERT INTO platform_policy_documents"));
      const update = calls.find((call) => call.sql.includes("UPDATE platform_policy_documents"));
      expect(insert?.sql).toContain("WHERE platform_policy_documents.stream_version < EXCLUDED.stream_version");
      expect(insert?.params).toHaveLength(10);
      expect(insert?.params.at(-1)).toBe(1);
      expect(update?.sql).toContain("AND stream_version < $7");
      expect(update?.params).toHaveLength(7);
      expect(update?.params.at(-1)).toBe(revisedVersion);
    }
  });

  it("merges the prior account type forward when projecting a legacy schedule revised event", async () => {
    const { db, calls } = createDbSpy({
      policy_key: "commercial-terms.schedule.business",
      value: {
        label: "Business",
        accountType: "business",
        marketplaceSalesFeePercentageBps: 850,
        marketplaceSalesFeeFixedAmount: "0.10",
        shippingAllowancePercentageBps: 500,
      },
    });
    const handlers = buildCommercialTermsPolicyProjectionHandlers(db);

    await handlers["commercial-terms.schedule.revised"]?.(transportEvent("evt_2", legacyScheduleRevised.data) as never);

    const update = calls.find((call) => call.sql.includes("UPDATE platform_policy_documents"));
    expect(update).toBeDefined();
    const updatedValue = JSON.parse(String(update?.params[2]));
    expect(updatedValue).toMatchObject({ accountType: "business", label: "Business revised" });
  });

  it("throws when a legacy schedule revised event arrives before its creation has been projected", async () => {
    const { db } = createDbSpy();
    const handlers = buildCommercialTermsPolicyProjectionHandlers(db);

    await expect(
      handlers["commercial-terms.schedule.revised"]?.(transportEvent("evt_3", legacyScheduleRevised.data) as never),
    ).rejects.toThrow("before its creation has been projected");
  });

  it("upserts a platform_policy_documents row for a legacy agreement created event", async () => {
    const { db, calls } = createDbSpy();
    const handlers = buildCommercialTermsPolicyProjectionHandlers(db);

    await handlers["commercial-terms.agreement.created"]?.(
      transportEvent("evt_4", legacyAgreementCreated.data) as never,
    );

    const insert = calls.find((call) => call.sql.includes("INSERT INTO platform_policy_documents"));
    expect(insert?.params).toContain("commercial-terms.agreement.acc-seller");
  });

  it("merges the prior account id forward when projecting a legacy agreement revised event", async () => {
    const { db, calls } = createDbSpy({
      policy_key: "commercial-terms.agreement.acc-seller",
      value: {
        label: "Preferred Seller",
        accountId: "acc_seller",
        marketplaceSalesFeePercentageBps: 700,
        marketplaceSalesFeeFixedAmount: "0.05",
        shippingAllowancePercentageBps: 500,
      },
    });
    const handlers = buildCommercialTermsPolicyProjectionHandlers(db);

    await handlers["commercial-terms.agreement.revised"]?.(
      transportEvent("evt_5", legacyAgreementRevised.data) as never,
    );

    const update = calls.find((call) => call.sql.includes("UPDATE platform_policy_documents"));
    const updatedValue = JSON.parse(String(update?.params[2]));
    expect(updatedValue).toMatchObject({ accountId: "acc_seller", label: "Preferred Seller Renewal" });
  });
});
