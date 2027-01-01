import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createActorEventStoreContext, type ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { IdentityApiEnv } from "../../../api";
import {
  activeSnapshot,
  deactivatedSnapshot,
  recordingAuthorityReader,
} from "../../../tests/consent-activation-authority-fixtures";
import { identityConsentPolicyPublications } from "../domain/consent-bundle";
import { authorizeConsentForActor } from "../domain/consent-recording-authorization";
import { IDENTITY_CONSENT_POLICY_KEYS, identityConsentActiveVersionPolicyFor } from "../domain/terms-of-service-policy";
import { resolveConsentBundleAcceptance } from "../read-model/consent-bundle-acceptance";
import { resolvePaymentsTermsAcceptanceStatus, resolveTermsAcceptanceStatus } from "../read-model/terms-acceptance";
import { agreementRoutes } from "./agreements-route";
import { createConsentRuntime, type AgreementProof } from "./runtime";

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

const owner: ResolvedActor = {
  sessionId: "ses_1",
  tenantId: "tnt_app",
  userId: "usr_1",
  accountId: "acc_a",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: ["accounts.manage"],
};
type Item = AgreementProof & { revision: string; accepted: boolean; otherAccount: boolean; canAccept: boolean };
async function fixture(enabled = true) {
  const memory = createInMemoryEventStore();
  const context = createActorEventStoreContext(owner);
  const snapshots = IDENTITY_CONSENT_POLICY_KEYS.map((key) => {
    const policy = identityConsentActiveVersionPolicyFor(key).policyKey;
    return enabled
      ? activeSnapshot(policy, identityConsentPolicyPublications[key].version)
      : deactivatedSnapshot(policy);
  });
  const authority = recordingAuthorityReader(Object.fromEntries(snapshots.map((s) => [s.policyKey, () => s])));
  for (const snapshot of snapshots) {
    await memory.eventStore.appendToStream({
      streamId: snapshot.streamId,
      expectedVersion: "no_stream",
      context,
      events: [
        { eventType: "test.register", payload: {} },
        { eventType: "test.activate", payload: {} },
      ],
    });
  }
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    query: vi.fn(async (_sql: string, values?: readonly unknown[]) => {
      const [first, second, keys, account] = values ?? [];
      const matches = [...rows.values()].filter((r) =>
        _sql.includes("account_id <>")
          ? r.user_id === first && r.account_id !== second && r.status === "recorded"
          : Array.isArray(keys)
            ? (!account || r.account_id === account) &&
              r.subject_type === first &&
              r.subject_id === second &&
              keys.includes(r.policy_key)
            : r.policy_key === first &&
              (keys
                ? r.user_id === second && r.account_id === keys
                : r.subject_type === "account" && r.account_id === second),
      );
      return { rows: matches, rowCount: matches.length };
    }),
  };
  const consents = createConsentRuntime({
    db,
    eventStore: memory.eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
  });
  async function project(item: Item) {
    const state = await consents.getConsentState(item.revision);
    if (!state) throw new Error("No Consent was written");
    const subject = state.subjectType === "account" ? state.accountId : state.userId;
    rows.set(`${subject}:${state.accountId}:${state.policyKey}`, {
      subject_type: state.subjectType,
      subject_id: subject,
      user_id: state.userId,
      account_id: state.accountId,
      policy_key: state.policyKey,
      policy_version: state.policyVersion,
      status: state.status,
      consent_id: state.id,
      recorded_at: state.recordedAt,
      withdrawn_at: state.withdrawnAt,
    });
    return state;
  }
  function as(actor: ResolvedActor) {
    const app = new Hono<IdentityApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", createActorEventStoreContext(actor));
      await next();
    });
    app.route("/agreements", agreementRoutes({ db, consents, policies: { consentActivation: authority } }));
    return {
      read: async () => ((await (await app.request("/agreements")).json()) as { agreements: Item[] }).agreements,
      accept: async (item: Item, accepted = true) =>
        (
          await app.request("/agreements/accept", {
            method: "POST",
            body: JSON.stringify({ ...item, accepted }),
            headers: { "content-type": "application/json" },
          })
        ).status,
    };
  }
  return { as, db, context, authority, consents, project, ...as(owner) };
}

describe("agreements for the signed-in person and account", () => {
  it("does not offer any agreement until it takes effect", async () => {
    expect(await (await fixture(false)).read()).toEqual([]);
  });
  it("records the four exact subjects, versions and account context used by the gates", async () => {
    const h = await fixture();
    const list = await h.read();
    expect(list.map((a) => a.policyKey)).toEqual(IDENTITY_CONSENT_POLICY_KEYS);
    for (const item of list) {
      expect(item).toMatchObject({
        accepted: false,
        canAccept: true,
        contentFingerprint: identityConsentPolicyPublications[item.policyKey].contentFingerprint,
      });
      expect(await h.accept(item)).toBe(201);
      expect(await h.accept(item)).toBe(200);
      expect(await h.project(item)).toMatchObject({
        policyKey: item.policyKey,
        policyVersion: item.version,
        accountId: owner.accountId,
        userId: owner.userId,
        subjectType: ["seller-agreement", "payments-terms"].includes(item.policyKey) ? "account" : "user",
      });
      expect(await h.accept(item)).toBe(200);
    }
    expect((await h.read()).every((i) => i.accepted)).toBe(true);
    expect(
      await resolveTermsAcceptanceStatus(h.db, h.authority, { userId: owner.userId, accountId: owner.accountId }),
    ).toMatchObject({
      accepted: true,
    });
    expect(await resolvePaymentsTermsAcceptanceStatus(h.db, h.authority, { accountId: owner.accountId })).toMatchObject(
      { acceptance: { accepted: true } },
    );
    for (const bundleKey of ["registration", "seller-onboarding"] as const) {
      expect(
        await resolveConsentBundleAcceptance(h.db, h.authority, {
          bundleKey,
          accountId: owner.accountId,
          subjectId: bundleKey === "registration" ? owner.userId : owner.accountId,
        }),
      ).toMatchObject({ satisfied: true });
    }
  });
  it("keeps both personal agreements for each account after switching back", async () => {
    const h = await fixture();
    for (const item of (await h.read()).slice(0, 2)) {
      await h.accept(item);
      await h.project(item);
    }
    const other = h.as({ ...owner, accountId: "acc_b" });
    const list = await other.read();
    const terms = list[0]!;
    expect(terms).toMatchObject({ accepted: false, otherAccount: true });
    expect(list[1]).toMatchObject({ policyKey: "privacy-policy", accepted: false, otherAccount: true });
    expect(
      await resolveTermsAcceptanceStatus(h.db, h.authority, { userId: owner.userId, accountId: "acc_b" }),
    ).toMatchObject({
      accepted: false,
    });
    expect(await other.accept(terms)).toBe(201);
    await h.project(terms);
    expect(await other.accept(list[1]!)).toBe(201);
    await h.project(list[1]!);
    expect((await h.read()).slice(0, 2).map((item) => item.accepted)).toEqual([true, true]);
    expect(await resolveTermsAcceptanceStatus(h.db, h.authority, owner)).toMatchObject({ accepted: true });
    expect(
      await resolveTermsAcceptanceStatus(h.db, h.authority, { userId: owner.userId, accountId: "acc_b" }),
    ).toMatchObject({
      accepted: true,
    });
  });
  it("two simultaneous posts make just one agreement", async () => {
    const h = await fixture();
    const item = (await h.read())[0]!;
    expect((await Promise.all([h.accept(item), h.accept(item)])).sort()).toEqual([200, 201]);
    await h.project(item);
    expect((await h.read())[0]?.accepted).toBe(true);
  });
  it("withdrawal needs a new decision, not a replay of an old form", async () => {
    const h = await fixture();
    const first = (await h.read())[0]!;
    await h.accept(first);
    await h.consents.commandHandler({
      streamId: `identity.consent-${first.revision}`,
      context: h.context,
      authorization: authorizeConsentForActor(h.context),
      command: { type: "WithdrawConsent", withdrawnAt: new Date().toISOString() },
    });
    expect(await h.accept(first)).toBe(409);
    await h.project(first);
    const again = (await h.read())[0]!;
    expect(again.accepted).toBe(false);
    expect(await h.accept(first)).toBe(409);
    expect(await h.accept(again)).toBe(201);
    await h.project(again);
    expect((await h.read())[0]?.accepted).toBe(true);
  });
  it("refuses an unchecked box, a changed version or text, an agent and an unauthorized member", async () => {
    const h = await fixture();
    const item = (await h.read())[3]!;
    expect(await h.accept(item, false)).toBe(400);
    expect(await h.accept({ ...item, version: "v999" })).toBe(409);
    expect(await h.accept({ ...item, contentFingerprint: "sha256:old" })).toBe(409);
    for (const actor of [
      { ...owner, permissions: [], roleKey: "viewer" as const },
      { ...owner, agentGrant: {} as NonNullable<ResolvedActor["agentGrant"]> },
    ]) {
      const user = h.as(actor);
      expect((await user.read())[3]?.canAccept).toBe(false);
      expect(await user.accept(item)).toBe(403);
    }
    expect(await h.consents.getConsentState(item.revision)).toBeNull();
  });
});
