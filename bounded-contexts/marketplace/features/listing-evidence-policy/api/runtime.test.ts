import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, marketplaceListingEvidencePolicy } from "../domain/policy";
import { createListingEvidencePolicyRuntime } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
};

function createDb() {
  return {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      if (sql.includes("FROM marketplace_listing_pages")) return { rows: [], rowCount: 0 };
      if (sql.includes(" = ANY($1::text[])")) {
        const ids = (values[0] as readonly string[]) ?? [];
        return { rows: ids.map((id) => ({ id })) as Row[], rowCount: ids.length };
      }
      if (sql.includes("FROM platform_policy_documents")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  } as PgQueryable;
}

function createPolicies() {
  const documents = new Map<string, Record<string, unknown>>();
  let nextId = 1;
  const policies = {
    async createPolicyDocument(_definition: unknown, params: Record<string, unknown>) {
      const documentId = `pol_${nextId++}`;
      documents.set(documentId, {
        document_id: documentId,
        policy_key: marketplaceListingEvidencePolicy.policyKey,
        context_name: "marketplace",
        schema_summary: "Listing Evidence Policy",
        ...params,
        value: params.value,
        status: params.status,
        effective_from: params.effectiveFrom,
        effective_until: params.effectiveUntil,
        created_at: "2026-07-13T00:00:00.000Z",
        updated_at: "2026-07-13T00:00:00.000Z",
        history: [{ history_id: "1" }],
      });
      return { documentId, version: 1 };
    },
    async revisePolicyDocument(_definition: unknown, documentId: string, params: Record<string, unknown>) {
      const current = documents.get(documentId)!;
      const history = [...(current.history as readonly unknown[]), { history_id: "next" }];
      documents.set(documentId, {
        ...current,
        value: params.value,
        status: params.status,
        effective_from: params.effectiveFrom,
        effective_until: params.effectiveUntil,
        history,
      });
      return { documentId, version: history.length };
    },
    async getPolicyDocument(documentId: string) {
      return documents.get(documentId) ?? null;
    },
    async readPolicyDocumentState(documentId: string) {
      const document = documents.get(documentId);
      return {
        state: {
          documentId: document ? documentId : null,
          policyKey: document?.policy_key ?? null,
          status: document?.status ?? null,
          value: document?.value ?? null,
          effectiveFrom: document?.effective_from ?? null,
          effectiveUntil: document?.effective_until ?? null,
        },
        version: (document?.history as readonly unknown[] | undefined)?.length ?? 0,
      };
    },
    async replacePolicyDocument(
      definition: unknown,
      params: Readonly<{ alsoRevises: { documentId: string; params: Record<string, unknown> } }>,
    ) {
      await policies.revisePolicyDocument(definition, params.alsoRevises.documentId, params.alsoRevises.params);
      return policies.createPolicyDocument(definition, params);
    },
    async resolvePolicy() {
      const active = [...documents.values()].find((document) => document.status === "active");
      if (!active) {
        return {
          policyKey: marketplaceListingEvidencePolicy.policyKey,
          value: LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
          source: "fallback" as const,
          documentId: null,
          effectiveFrom: null,
          effectiveUntil: null,
          resolvedAt: "2026-07-13T00:00:00.000Z",
        };
      }
      return {
        policyKey: marketplaceListingEvidencePolicy.policyKey,
        value: active.value,
        source: "policy" as const,
        documentId: active.document_id,
        effectiveFrom: active.effective_from,
        effectiveUntil: active.effective_until,
        resolvedAt: "2026-07-13T00:00:00.000Z",
      };
    },
  };
  return { policies: policies as unknown as PolicyRuntime, documents };
}

describe("Listing Evidence Policy runtime", () => {
  it("persists an auditable draft, validates impact, activates a new version, and creates rollback drafts", async () => {
    const { policies, documents } = createPolicies();
    const runtime = createListingEvidencePolicyRuntime({
      db: createDb(),
      policies,
      now: () => new Date("2026-07-13T00:00:00.000Z"),
    });

    const draft = await runtime.createDraft(
      { policyName: "August evidence", rules: LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules, actorUserId: "usr_admin" },
      context,
    );
    const validation = await runtime.validateDraft(draft.documentId, "usr_reviewer", context);

    expect(validation).toMatchObject({ valid: true, version: 2, semanticDiff: { addedRuleIds: [] } });
    await expect(
      runtime.activateDraft(
        draft.documentId,
        {
          effectiveFrom: "2026-08-01T00:00:00.000Z",
          effectiveUntil: null,
          impactAcknowledgmentHash: "stale-preview",
          actorUserId: "usr_activator",
        },
        context,
      ),
    ).rejects.toThrow("acknowledgment");

    const activation = await runtime.activateDraft(
      draft.documentId,
      {
        effectiveFrom: "2026-08-01T00:00:00.000Z",
        effectiveUntil: null,
        impactAcknowledgmentHash: validation.impactPreview.previewHash,
        actorUserId: "usr_activator",
      },
      context,
    );
    expect(activation).toMatchObject({ version: 1, scheduled: true, policyHash: validation.policyHash });
    expect(documents.get(draft.documentId)?.value).toMatchObject({ lifecycle: "superseded" });

    const rollback = await runtime.createRollbackDraft(activation.policyId, "usr_admin", context);
    const rollbackValue = documents.get(rollback.documentId)?.value as Record<string, unknown>;
    expect(rollbackValue).toMatchObject({
      lifecycle: "draft",
      sourcePolicyDocumentId: activation.policyId,
    });
    expect(rollbackValue.rules).toEqual(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules);
  });

  it.each([
    ["effectiveFrom", { effectiveFrom: "next week", effectiveUntil: null }],
    ["effectiveFrom", { effectiveFrom: "2026-02-30T00:00:00Z", effectiveUntil: null }],
    ["effectiveFrom", { effectiveFrom: "2026", effectiveUntil: null }],
    ["effectiveUntil", { effectiveFrom: "2026-08-01T00:00:00Z", effectiveUntil: "not-a-date" }],
    ["effectiveUntil", { effectiveFrom: "2026-08-01T00:00:00Z", effectiveUntil: "2027-02-29T00:00:00Z" }],
    ["effectiveUntil", { effectiveFrom: "2026-08-01T00:00:00Z", effectiveUntil: "2027-01-01T00:00:00+16:00" }],
    ["effectiveUntil", { effectiveFrom: "2026-08-01T00:00:00Z", effectiveUntil: "2026-08-01T00:00:00Z" }],
  ])("refuses an unusable %s in %j before it reads or changes a policy", async (key, times) => {
    const { policies, documents } = createPolicies();
    const db = createDb();
    const runtime = createListingEvidencePolicyRuntime({ db, policies });
    const draft = await runtime.createDraft(
      { policyName: "August evidence", rules: LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules, actorUserId: "usr_admin" },
      context,
    );
    const validation = await runtime.validateDraft(draft.documentId, "usr_reviewer", context);
    const before = structuredClone([...documents]);
    const query = vi.spyOn(db, "query");

    await expect(
      runtime.activateDraft(
        draft.documentId,
        { ...times, impactAcknowledgmentHash: validation.impactPreview.previewHash, actorUserId: "usr_activator" },
        context,
      ),
    ).rejects.toThrow(key === "effectiveFrom" ? "An explicit effective time is required" : `${key} must be`);
    expect(query).not.toHaveBeenCalled();
    expect([...documents]).toEqual(before);
  });

  it.each(["2026-08-01", "2026-08-01T00:00Z", "2026-08-01T00:00:00.123456-05:00"])(
    "activates from the ISO-8601 time %s",
    async (effectiveFrom) => {
      const { policies } = createPolicies();
      const runtime = createListingEvidencePolicyRuntime({ db: createDb(), policies });
      const draft = await runtime.createDraft(
        { policyName: "August evidence", rules: LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules, actorUserId: "usr_admin" },
        context,
      );
      const validation = await runtime.validateDraft(draft.documentId, "usr_reviewer", context);

      await expect(
        runtime.activateDraft(
          draft.documentId,
          {
            effectiveFrom,
            effectiveUntil: "2026-10-01T00:00:00Z",
            impactAcknowledgmentHash: validation.impactPreview.previewHash,
            actorUserId: "usr_activator",
          },
          context,
        ),
      ).resolves.toMatchObject({ version: 1 });
    },
  );

  it("reports stale stable-identity references without validating the draft", async () => {
    const { policies } = createPolicies();
    const db = createDb();
    const query = vi.spyOn(db, "query").mockImplementation(async (sql: string) => {
      if (sql.includes("FROM marketplace_listing_pages")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
    const runtime = createListingEvidencePolicyRuntime({ db, policies });
    const rule = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules[2]!;
    const draft = await runtime.createDraft(
      {
        policyName: "Bad reference",
        actorUserId: "usr_admin",
        rules: [{ ...rule, selector: { ...rule.selector, categoryIds: ["category_missing"] } }],
      },
      context,
    );

    const validation = await runtime.validateDraft(draft.documentId, "usr_reviewer", context);

    expect(validation.valid).toBe(false);
    expect(validation.diagnostics).toContainEqual(
      expect.objectContaining({ code: "invalid_reference", path: "categoryIds" }),
    );
    expect(query).toHaveBeenCalled();
  });

  it("creates, validates and activates a draft carrying a Certificate Number Format, then evaluates with it", async () => {
    const { policies, documents } = createPolicies();
    const runtime = createListingEvidencePolicyRuntime({
      db: createDb(),
      policies,
      now: () => new Date("2026-07-13T00:00:00.000Z"),
    });
    const launchPsaRule = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules.find(
      (rule) => rule.ruleId === "certificate-format-psa",
    )!;
    const aceOption = {
      dimensionId: launchPsaRule.selector.options[0]!.dimensionId,
      optionId: "chc_seed_grading_company_ace",
    };
    const aceFormat = { minimumDigits: 5, maximumDigits: 5 };
    const aceRule = {
      ...launchPsaRule,
      ruleId: "certificate-format-ace",
      selector: { ...launchPsaRule.selector, options: [aceOption] },
      outcome: { ...launchPsaRule.outcome, certificateNumber: aceFormat },
    };
    const facts = {
      catalogItemId: "cat_1",
      productId: "prd_1",
      blueprintId: null,
      categoryIds: [],
      selectedOptions: [aceOption],
      gradedItem: true,
      priceAmount: "10.00",
      seller: { reviewCount: 0, badgeKeys: [], riskLevel: null },
    };
    expect((await runtime.evaluate(facts)).certificateNumberFormats).toEqual([]);

    await expect(
      runtime.createDraft(
        {
          policyName: "Unkeyed format",
          rules: [{ ...aceRule, selector: { ...aceRule.selector, options: [] } }],
          actorUserId: "usr_admin",
        },
        context,
      ),
    ).rejects.toThrow("sets a Certificate Number Format and must select at least one Option.");
    expect(documents.size).toBe(0);

    const draft = await runtime.createDraft(
      {
        policyName: "Certificate formats",
        rules: [...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules, aceRule],
        actorUserId: "usr_admin",
      },
      context,
    );
    expect(documents.get(draft.documentId)?.value).toMatchObject({
      lifecycle: "draft",
      rules: expect.arrayContaining([
        expect.objectContaining({
          ruleId: "certificate-format-ace",
          outcome: expect.objectContaining({ certificateNumber: aceFormat }),
        }),
      ]),
    });

    const validation = await runtime.validateDraft(draft.documentId, "usr_reviewer", context);
    expect(validation).toMatchObject({
      valid: true,
      semanticDiff: { addedRuleIds: ["certificate-format-ace"], changedRuleIds: [], removedRuleIds: [] },
    });

    const activation = await runtime.activateDraft(
      draft.documentId,
      {
        effectiveFrom: "2026-07-13T00:00:00.000Z",
        effectiveUntil: null,
        impactAcknowledgmentHash: validation.impactPreview.previewHash,
        actorUserId: "usr_activator",
      },
      context,
    );
    expect(activation).toMatchObject({ scheduled: false, policyHash: validation.policyHash });

    const evaluation = await runtime.evaluate(facts);
    expect(evaluation).toMatchObject({
      policyId: activation.policyId,
      policyHash: activation.policyHash,
      matchedRuleIds: ["graded-item-views", "certificate-format-ace"],
      certificateNumberFormats: [aceFormat],
    });
    expect(JSON.stringify(evaluation.requirements)).not.toMatch(/certificateNumber|Digits/);
  });
});
