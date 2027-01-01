import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composeModuleSchemaSql, syncLocalProjectionGroups } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createActorEventStoreContext, type ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { module as identityModule } from "../../../index";
import type { IdentityApiEnv } from "../../../api";
import { createIdentityServices, type IdentityServices } from "../../../support/runtime-support/services";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";
import { identityConsentPolicyPublications } from "../domain/consent-bundle";
import { IDENTITY_CONSENT_POLICY_KEYS, identityConsentActiveVersionPolicyFor } from "../domain/terms-of-service-policy";
import { resolveTermsAcceptanceStatus, resolvePaymentsTermsAcceptanceStatus } from "../read-model/terms-acceptance";
import { agreementRoutes } from "./agreements-route";
import { consentRoutes } from "./route";
import type { AgreementProof } from "./runtime";

vi.mock("@chase-sets/public-docs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@chase-sets/public-docs")>();
  return {
    ...real,
    publicPolicyPublicationRecords: Object.fromEntries(
      Object.entries(real.publicPolicyPublicationRecords).map(([key, record]) => [
        key,
        { ...record, consentActivatable: true },
      ]),
    ),
  };
});

const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for agreement tests.");
const owner: ResolvedActor = {
  sessionId: "ses_owner",
  tenantId: "tnt_identity",
  membershipId: "mbr_owner",
  userId: "usr_owner",
  accountId: "acc_shop",
  roleKey: "owner",
  permissions: ["accounts.manage"],
};
type Item = AgreementProof & { accepted: boolean; revision: string; canAccept: boolean; otherAccount: boolean };

describe.runIf(base)("agreements through Identity and its PostgreSQL projections", () => {
  let pools: Readonly<Record<"identity", PgTransactionalPool>>;
  let services: IdentityServices;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["identity"], "review_agreements");
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
    await resetMultiContextTestSchemas(pools);
    await pools.identity.query(composeModuleSchemaSql(identityModule));
    services = createIdentityServices(pools.identity, {
      capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
    });
    const context = createActorEventStoreContext(owner);
    for (const key of IDENTITY_CONSENT_POLICY_KEYS) {
      const definition = identityConsentActiveVersionPolicyFor(key);
      await services.policies.consentActivation.register(definition, context);
      await services.policies.consentActivation.activate(
        definition,
        {
          version: identityConsentPolicyPublications[key].version,
          documentId: `pol_${definition.policyKey}`,
          actorUserId: owner.userId,
        },
        context,
      );
    }
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });
  async function sync() {
    await syncLocalProjectionGroups(
      {
        contextName: "identity",
        module: identityModule,
        services,
        pool: pools.identity,
        projectionHandlerSets: services.projectors.filter((set) => set.projectionName.startsWith("identity-consent-")),
      },
      { settleIdleCheckpoints: true },
    );
  }
  function as(actor: ResolvedActor) {
    const app = new Hono<IdentityApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", createActorEventStoreContext(actor));
      await next();
    });
    app.route("/agreements", agreementRoutes(services));
    app.route("/history", consentRoutes(services.consents));
    const read = async () => {
      const response = await app.request("/agreements");
      expect(response.status).toBe(200);
      return ((await response.json()) as { agreements: Item[] }).agreements;
    };
    const accept = async (item: Item) => {
      const response = await app.request("/agreements/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...item, accepted: true }),
      });
      expect(response.status).toBe(201);
      await sync();
    };
    const withdraw = async (item: Item, expected = 200) => {
      const response = await app.request(`/history/${item.revision}/withdraw`, { method: "POST" });
      expect(response.status).toBe(expected);
      await sync();
    };
    const check = async (accepted: boolean) => {
      expect((await read())[0]!.accepted).toBe(accepted);
      expect(
        await resolveTermsAcceptanceStatus(pools.identity, services.policies.consentActivation, actor),
      ).toMatchObject({ accepted });
    };
    return { read, accept, withdraw, check };
  }
  it("keeps another member's withdrawal and a switch of accounts separate from the payer", async () => {
    const x = as(owner);
    const y = as({ ...owner, userId: "usr_other", membershipId: "mbr_other" });
    const b = as({ ...owner, accountId: "acc_elsewhere", membershipId: "mbr_elsewhere" });
    const first = await x.read();
    expect(first).toHaveLength(4);
    for (const item of first) await x.accept(item);
    expect((await x.read()).map((item) => item.accepted)).toEqual([true, true, true, true]);
    expect((await y.read()).map((item) => item.accepted)).toEqual([false, false, true, true]);
    expect(
      await resolvePaymentsTermsAcceptanceStatus(pools.identity, services.policies.consentActivation, {
        accountId: owner.accountId,
      }),
    ).toMatchObject({ acceptance: { accepted: true } });
    await y.check(false);
    const theirs = (await y.read())[0]!;
    await y.accept(theirs);
    await y.check(true);
    await y.withdraw(theirs);
    await x.check(true);
    await y.check(false);
    const switched = await b.read();
    expect(switched.slice(0, 2).map((item) => [item.accepted, item.otherAccount])).toEqual([
      [false, true],
      [false, true],
    ]);
    for (const item of switched.slice(0, 2)) await b.accept(item);
    await b.check(true);
    await x.check(true);
    await b.withdraw(first[0]!, 403);
    await x.withdraw(first[0]!);
    await x.check(false);
    await b.check(true);
    await x.accept((await x.read())[0]!);
    await x.check(true);
    await b.check(true);
    const agent = as({ ...owner, agentGrant: {} as NonNullable<ResolvedActor["agentGrant"]> });
    await agent.check(true);
    expect((await agent.read()).every((item) => !item.canAccept)).toBe(true);
    await as({ ...owner, userId: "usr_guest_checkout", roleKey: "guest-buyer" }).check(false);
  });
});
