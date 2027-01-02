import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createGuestCheckoutActor } from "../../../../auth/support/runtime-support/runtime";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { IdentityApiEnv } from "../../../api";
import {
  activeSnapshot,
  inactiveAuthorityReader,
  recordingAuthorityReader,
} from "../../../tests/consent-activation-authority-fixtures";
import { identityConsentPolicyPublications } from "../domain/consent-bundle";
import { initialConsentState } from "../domain/domain";
import type { ConsentActivationAuthorityReader } from "../domain/consent-bundle";
import { termsOfServiceConsentRoutes, type TermsRouteDeps } from "./terms-route";
import { createConsentRuntime, type ConsentServices } from "./runtime";

const actor: ResolvedActor = {
  sessionId: "ses_1",
  tenantId: "tnt_identity",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: [],
};

function buildContext(currentActor: ResolvedActor): EventStoreContext {
  return {
    tenantId: "tnt_identity" as never,
    audit: {
      performedByUserId: currentActor.userId as never,
      forAccountId: currentActor.accountId as never,
    },
    trace: {},
  };
}

function buildApp(deps: TermsRouteDeps, currentActor: ResolvedActor | null = actor, context?: EventStoreContext) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", currentActor);
    if (currentActor) {
      c.set("context", context ?? buildContext(currentActor));
    }
    await next();
  });
  app.route("/consents/terms-of-service", termsOfServiceConsentRoutes(deps));
  app.onError(errorHandler);
  return app;
}

/**
 * The route resolves the required version from one Consent Activation Authority
 * read. `TermsRouteDeps.policies` has no `resolvePolicy` member at all, so the
 * `resolvePolicy` spy below is unreachable by construction; it is present so a
 * future re-introduction of the cached seam fails a test rather than passing
 * silently.
 */
function buildDeps(
  consentRows: readonly Record<string, unknown>[],
  authority: ConsentActivationAuthorityReader = inactiveAuthorityReader(),
) {
  const commandHandler = vi.fn<ConsentServices["recordTermsConsent"]>(async () => ({
    version: 1,
    state: initialConsentState,
    newEvents: [],
    storedEvents: [],
  }));
  const db = { query: vi.fn(async () => ({ rows: [...consentRows], rowCount: consentRows.length })) };
  const resolvePolicy = vi.fn(async () => {
    throw new Error("resolvePolicy must never be reached by the terms acceptance route.");
  });
  const policies = { consentActivation: authority, resolvePolicy };
  const deps = {
    consents: { recordTermsConsent: commandHandler },
    db,
    policies,
  } satisfies TermsRouteDeps;
  return { ...deps, commandHandler, resolvePolicy };
}

describe("terms of service consent route", () => {
  it("requires authentication for status and accept", async () => {
    const deps = buildDeps([]);
    const app = buildApp(deps, null);

    const status = await app.request("/consents/terms-of-service");
    expect(status.status).toBe(401);

    const accept = await app.request("/consents/terms-of-service/accept", { method: "POST" });
    expect(accept.status).toBe(401);
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it("reports the fail-closed status while no authority activates the Terms key", async () => {
    const deps = buildDeps([]);
    const app = buildApp(deps);

    const response = await app.request("/consents/terms-of-service");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      policyKey: "terms-of-service",
      requiredVersion: "",
      accepted: false,
      acceptedVersion: null,
      acceptedAt: null,
    });
    expect(deps.resolvePolicy).not.toHaveBeenCalled();
  });

  it("reports readable consent history that cannot satisfy an inactive key", async () => {
    const deps = buildDeps([
      {
        consent_id: "cns_existing",
        subject_type: "user",
        user_id: actor.userId,
        account_id: actor.accountId,
        policy_key: "terms-of-service",
        policy_version: "v1",
        status: "recorded",
        recorded_at: "2026-06-01T00:00:00.000Z",
        withdrawn_at: null,
        updated_at: "2026-06-01T00:00:00.000Z",
      },
    ]);
    const app = buildApp(deps);

    const response = await app.request("/consents/terms-of-service");

    await expect(response.json()).resolves.toEqual({
      policyKey: "terms-of-service",
      requiredVersion: "",
      accepted: false,
      acceptedVersion: "v1",
      acceptedAt: "2026-06-01T00:00:00.000Z",
    });
  });

  it("refuses to record an unversioned acceptance and writes nothing", async () => {
    const deps = buildDeps([]);
    const app = buildApp(deps);

    const response = await app.request("/consents/terms-of-service/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ policyVersion: "v999-attacker-supplied" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "terms_of_service_not_active" },
    });
    // No Consent is recorded against an empty version, and the client-supplied
    // version is still never consulted.
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it("refuses repeated acceptance of inactive Terms even with a previous consent on file", async () => {
    const deps = buildDeps([
      {
        consent_id: "cns_existing",
        subject_type: "user",
        user_id: actor.userId,
        account_id: actor.accountId,
        policy_key: "terms-of-service",
        policy_version: "v2",
        status: "recorded",
        recorded_at: "2026-06-01T00:00:00.000Z",
        withdrawn_at: null,
        updated_at: "2026-06-01T00:00:00.000Z",
      },
    ]);
    const app = buildApp(deps);

    const first = await app.request("/consents/terms-of-service/accept", { method: "POST" });
    const second = await app.request("/consents/terms-of-service/accept", { method: "POST" });

    expect(first.status).toBe(409);
    expect(second.status).toBe(409);
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it("rejects guest-checkout terms acceptance with its named authorization code and writes nothing", async () => {
    const memory = createInMemoryEventStore();
    const appendToStream = vi.fn(memory.eventStore.appendToStream);
    const deps = buildDeps([]);
    const runtime = createConsentRuntime({
      eventStore: { ...memory.eventStore, appendToStream },
      checkpointStore: {
        loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
        saveCheckpoint: async () => undefined,
      },
      db: deps.db as never,
    });
    const guestActor = createGuestCheckoutActor(
      { identity: { bootstrapTenantId: "tnt_identity" } } as Parameters<typeof createGuestCheckoutActor>[0],
      { token_id: "gst_terms_acceptance", account_id: "acc_guest" },
    );
    const app = new Hono<IdentityApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", guestActor);
      c.set("context", createActorEventStoreContext(guestActor));
      await next();
    });
    app.route(
      "/consents/terms-of-service",
      termsOfServiceConsentRoutes({
        db: deps.db as never,
        policies: deps.policies,
        consents: runtime,
      }),
    );
    app.onError(errorHandler);

    const response = await app.request("/consents/terms-of-service/accept", { method: "POST" });

    // Authorization precedence is unchanged: the shared-principal rejection
    // still wins over the inactive-version refusal.
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "consent_shared_principal_forbidden" },
    });
    expect(appendToStream).not.toHaveBeenCalled();
    expect(deps.db.query).not.toHaveBeenCalled();
    expect(memory.readAllEvents()).toHaveLength(0);
  });

  it("rejects actor/context mismatch before authority and read-model I/O", async () => {
    const authority = recordingAuthorityReader({});
    const deps = buildDeps([], authority);
    const response = await buildApp(deps, actor, buildContext({ ...actor, userId: "usr_foreign" })).request(
      "/consents/terms-of-service/accept",
      { method: "POST" },
    );
    expect(response.status).toBe(403);
    expect(authority.reads).toEqual([]);
    expect(deps.db.query).not.toHaveBeenCalled();
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it.each([false, true])("re-resolves conflict attempts with a two-attempt ceiling (exhaust=%s)", async (exhaust) => {
    const key = "identity.terms-of-service-active-version";
    const authority = recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v1") });
    const deps = {
      ...buildDeps([], authority),
      publication: {
        ...identityConsentPolicyPublications["terms-of-service"],
        consentActivatable: true,
        version: "v1" as const,
      },
    };
    const conflict = createEventStoreError("concurrency_conflict", "authority moved");
    deps.commandHandler.mockRejectedValueOnce(conflict);
    if (exhaust) deps.commandHandler.mockRejectedValueOnce(conflict);
    const response = await buildApp(deps).request("/consents/terms-of-service/accept", {
      method: "POST",
      body: JSON.stringify({ version: "v1", contentFingerprint: deps.publication.contentFingerprint }),
    });
    expect(response.status).toBe(exhaust ? 409 : 201);
    if (exhaust) await expect(response.json()).resolves.toMatchObject({ error: { code: "conflict" } });
    expect(deps.commandHandler).toHaveBeenCalledTimes(2);
    expect(authority.reads).toHaveLength(exhaust ? 2 : 3);
    for (const [input] of deps.commandHandler.mock.calls) {
      expect(input.activationAuthority).toBe(authority);
      expect(input).not.toHaveProperty("command");
      expect(input).not.toHaveProperty("guards");
      expect(input).not.toHaveProperty("policyVersion");
    }
  });

  it("never signs a different document from an older payment form or an agent", async () => {
    const key = "identity.terms-of-service-active-version";
    const deps = {
      ...buildDeps([], recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v1") })),
      publication: {
        ...identityConsentPolicyPublications["terms-of-service"],
        consentActivatable: true,
        version: "v1" as const,
      },
    };
    const endpoint = "/consents/terms-of-service/accept";
    expect((await buildApp(deps).request(endpoint, { method: "POST" })).status).toBe(409);
    expect(
      (
        await buildApp(deps, { ...actor, agentGrant: {} as NonNullable<ResolvedActor["agentGrant"]> }).request(
          endpoint,
          { method: "POST" },
        )
      ).status,
    ).toBe(403);
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it("returns 200 without recording an already-current active acceptance", async () => {
    const key = "identity.terms-of-service-active-version";
    const deps = {
      ...buildDeps(
        [
          {
            consent_id: "cns_existing",
            subject_type: "user",
            user_id: actor.userId,
            account_id: actor.accountId,
            policy_key: "terms-of-service",
            policy_version: "v1",
            status: "recorded",
            recorded_at: "2026-06-01T00:00:00.000Z",
          },
        ],
        recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v1") }),
      ),
      publication: {
        ...identityConsentPolicyPublications["terms-of-service"],
        consentActivatable: true,
        version: "v1" as const,
      },
    };
    const response = await buildApp(deps).request("/consents/terms-of-service/accept", { method: "POST" });
    expect(response.status).toBe(200);
    expect(deps.commandHandler).not.toHaveBeenCalled();
  });

  it("does not record an acceptance again that may be stored", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const key = "identity.terms-of-service-active-version";
      const deps = {
        ...buildDeps([], recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v1") })),
        publication: {
          ...identityConsentPolicyPublications["terms-of-service"],
          consentActivatable: true,
          version: "v1" as const,
        },
      };
      deps.commandHandler.mockRejectedValue(await lostCommitAnswer());
      const response = await buildApp(deps).request("/consents/terms-of-service/accept", {
        method: "POST",
        body: JSON.stringify({ version: "v1", contentFingerprint: deps.publication.contentFingerprint }),
      });
      expect(response.status).toBe(500);
      expect(deps.commandHandler).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });
});
