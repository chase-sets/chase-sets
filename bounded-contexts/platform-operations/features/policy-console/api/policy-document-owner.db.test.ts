import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import type { PlatformOperationsApiEnv } from "../../../api";
import { rateLimitPolicy } from "../../rate-limit-policy/domain/rate-limit-policy";
import { createRateLimitPolicyRoutes } from "../../rate-limit-policy/api/rate-limit-policy-route";
import { createSupportDeadlinePolicyRoutes } from "../../support-requests/api/deadline-policy-route";
import { supportDeadlinePolicy } from "../../support-requests/domain/support-deadline-policy";
import type { PolicyConsoleEntry } from "./contracts";
import { createPolicyConsoleRoutes } from "./policy-console-route";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for policy document DB tests.");
const describeDb = baseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
};
const window = { status: "active" as const, effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: null };

describeDb("a policy document belongs to one policy", () => {
  let pools: ReturnType<typeof createMultiContextTestPools<"platform-operations">>;
  let policies: ReturnType<typeof createPolicyRuntime>;
  let app: Hono<PlatformOperationsApiEnv>;
  let deadlines: string;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(baseUrl!, ["platform-operations"], "policy_document_owner");
    await ensureMultiContextTestDatabases(baseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql({ schemaSql: platformPolicySchemaSql }));
    policies = createPolicyRuntime({ eventStore: store(), db: db() });
    app = new Hono<PlatformOperationsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_test",
        tenantId: "tnt_test",
        userId: "usr_admin",
        accountId: "acc_admin",
        membershipId: "mem_test",
        roleKey: "platform-admin",
        permissions: [
          "security.platform.manage",
          "support.platform.view",
          "support.platform.manage",
          "platform-policy.view",
          "platform-policy.manage",
        ],
      });
      c.set("context", context);
      await next();
    });
    const entry = {
      policyKey: supportDeadlinePolicy.policyKey,
      contextName: supportDeadlinePolicy.contextName,
      db: db(),
      definition: supportDeadlinePolicy,
      write: policies,
    } as unknown as PolicyConsoleEntry;
    app.route("/limits", createRateLimitPolicyRoutes(policies));
    app.route("/deadlines", createSupportDeadlinePolicyRoutes(policies));
    app.route("/console", createPolicyConsoleRoutes([entry]));

    deadlines = (
      await policies.createPolicyDocument(
        supportDeadlinePolicy,
        { ...window, value: supportDeadlinePolicy.defaultValue, actorUserId: "usr_admin" },
        context,
      )
    ).documentId;
    await project();
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const db = () => pools["platform-operations"];
  const store = () => createPostgresEventStore({ pool: db() });
  const events = () => store().readAll({ afterGlobalPosition: "0" as never, limit: 100 });
  async function project() {
    for (const event of await events())
      await policies.projectors[0]!.handlers[event.eventType]?.(toTransportEvent(event));
  }
  const send = (method: string, path: string, body: unknown) =>
    app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  /** What an earlier release stored when another policy's route was given this document. */
  async function storeAnotherPolicysValue() {
    await store().appendToStream({
      streamId: `platform-policy.document-${deadlines}`,
      expectedVersion: 1,
      context,
      events: [
        {
          eventType: "platform-policy.document.revised",
          payload: {
            ...window,
            documentId: deadlines,
            policyKey: supportDeadlinePolicy.policyKey,
            value: rateLimitPolicy.defaultValue as never,
            actorUserId: "usr_admin",
          },
        },
      ],
    });
    await project();
  }

  it("refuses a change through another policy's route and stores nothing", async () => {
    const response = await send("PUT", `/limits/${deadlines}`, { ...window, incidentMultiplier: 2, surfaces: {} });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "validation_failed",
        message: "Policy document must be created before it can be revised.",
      },
    });
    expect(await events()).toHaveLength(1);
    await expect(policies.resolvePolicy(supportDeadlinePolicy)).resolves.toMatchObject({ documentId: deadlines });
  });

  it.each([
    ["max", { surfaces: { "checkout.anonymous-rail-capture": { max: "many" } } }],
    ["windowMs", { surfaces: { "checkout.anonymous-rail-capture": { windowMs: "long" } } }],
    ["incidentMultiplier", { incidentMultiplier: "double" }],
  ])("refuses a limit whose %s is not a number and stores nothing", async (name, value) => {
    const response = await send("POST", "/limits", { ...window, ...value });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "validation_failed", message: `Policy value '${name}' must be a number.` },
    });
    expect(await events()).toHaveLength(1);
  });

  it("reads again once the policy's own route has stored a value over a wrong one", async () => {
    await storeAnotherPolicysValue();
    await expect(policies.resolvePolicy(supportDeadlinePolicy)).rejects.toThrow();

    const response = await send("PUT", `/deadlines/${deadlines}`, {
      ...window,
      flows: supportDeadlinePolicy.defaultValue,
    });
    expect(response.status).toBe(200);
    await project();
    expect((await app.request("/deadlines")).status).toBe(200);
  });

  it("lets the policy console replace a value its policy cannot read", async () => {
    await storeAnotherPolicysValue();

    const later = await send("POST", `/console/${supportDeadlinePolicy.policyKey}/revisions`, {
      ...window,
      effectiveFrom: new Date(Date.now() + 86_400_000).toISOString(),
      value: supportDeadlinePolicy.defaultValue,
    });
    expect(later.status).toBe(400);
    expect(await events()).toHaveLength(2);

    const now = await send("POST", `/console/${supportDeadlinePolicy.policyKey}/revisions`, {
      ...window,
      value: supportDeadlinePolicy.defaultValue,
    });
    expect(now.status).toBe(201);
    await expect(now.json()).resolves.toMatchObject({ id: deadlines, version: 3, scheduled: false });
    await project();
    await expect(policies.resolvePolicy(supportDeadlinePolicy)).resolves.toMatchObject({ documentId: deadlines });
  });

  it.each([
    ["ends the policy in force and stores the scheduled one in one write", "active"],
    ["ends the policy in force and stores a switched-off one in one write", "inactive"],
  ])("%s", async (_label, status) => {
    const effectiveFrom = new Date(Date.now() + 86_400_000).toISOString();
    const response = await send("POST", `/console/${supportDeadlinePolicy.policyKey}/revisions`, {
      ...window,
      status,
      effectiveFrom,
      value: supportDeadlinePolicy.defaultValue,
    });
    const body = (await response.json()) as { id: string };
    expect([response.status, body]).toEqual([201, { id: body.id, version: 1, scheduled: true }]);
    expect(await events()).toHaveLength(3);

    // Not shown yet, so a second one would be scheduled over a policy nobody has seen.
    const again = await send("POST", `/console/${supportDeadlinePolicy.policyKey}/revisions`, {
      ...window,
      effectiveFrom,
      value: supportDeadlinePolicy.defaultValue,
    });
    expect(again.status).toBe(400);
    expect(await events()).toHaveLength(3);

    await project();
    const { rows } = await db().query(
      "SELECT document_id, status, effective_from, effective_until FROM platform_policy_documents ORDER BY effective_from",
    );
    expect(rows).toEqual([
      {
        document_id: deadlines,
        status: "active",
        effective_from: new Date(window.effectiveFrom),
        effective_until: new Date(effectiveFrom),
      },
      { document_id: body.id, status, effective_from: new Date(effectiveFrom), effective_until: null },
    ]);
  });

  it.each([
    ["a value outside the policy's bounds", { value: { nonsense: true } }],
    ["a time another active document covers", { effectiveFrom: "2099-06-01T00:00:00.000Z" }],
  ])("leaves the policy in force as it was when it refuses %s", async (_label, refused) => {
    await policies.revisePolicyDocument(
      supportDeadlinePolicy,
      deadlines,
      {
        ...window,
        effectiveUntil: "2099-01-01T00:00:00.000Z",
        value: supportDeadlinePolicy.defaultValue,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();
    await policies.createPolicyDocument(
      supportDeadlinePolicy,
      {
        ...window,
        effectiveFrom: "2099-01-01T00:00:00.000Z",
        value: supportDeadlinePolicy.defaultValue,
        actorUserId: "usr_admin",
      },
      context,
    );
    await project();
    const before = await events();
    const response = await send("POST", `/console/${supportDeadlinePolicy.policyKey}/revisions`, {
      ...window,
      effectiveFrom: "2098-01-01T00:00:00.000Z",
      effectiveUntil: "2098-02-01T00:00:00.000Z",
      value: supportDeadlinePolicy.defaultValue,
      ...refused,
      ...("effectiveFrom" in refused ? { effectiveUntil: null } : {}),
    });
    expect(response.status).toBe(400);
    expect(await events()).toEqual(before);
  });

  it("answers a document's times as text", async () => {
    const response = await app.request(`/console/${supportDeadlinePolicy.policyKey}/documents/${deadlines}`);
    await expect(response.json()).resolves.toMatchObject({ effective_from: window.effectiveFrom });
    const document = await policies.getPolicyDocument(deadlines);
    expect(document).toMatchObject({
      effective_from: window.effectiveFrom,
      effective_until: null,
      created_at: expect.any(String),
      updated_at: expect.any(String),
      history: [{ effective_from: window.effectiveFrom, effective_until: null, recorded_at: expect.any(String) }],
    });
    await expect(policies.listPolicyRegistry()).resolves.toMatchObject([
      { effective_from: window.effectiveFrom, effective_until: null, updated_at: expect.any(String) },
    ]);
  });
});
