import { createHash } from "node:crypto";
import { Hono } from "hono";
import { t } from "@chase-sets/localization";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { ConsentId, UserId, AccountId } from "@chase-sets/primitives/typed-ids";
import type { IdentityApiEnv } from "../../../api";
import { IdentityDomainError } from "../../../support/runtime-support/common";
import {
  CONSENT_BUNDLE_KEYS,
  consentBundleDeclarationFor,
  identityConsentPolicyPublications,
  resolveConsentBundle,
} from "../domain/consent-bundle";
import {
  authorizeConsentForActor,
  ConsentRecordingAuthorizationError,
} from "../domain/consent-recording-authorization";
import { isIdentityConsentPolicyKey } from "../domain/terms-of-service-policy";
import { agreementsElsewhere, listSubjectExactCurrentConsents } from "../read-model/queries";
import { evaluateConsentBundleAcceptance } from "../read-model/consent-bundle-acceptance";
import { mayAgree, nextConsentTime, type ConsentServices, type AgreementProof } from "./runtime";
import type { TermsRouteDeps } from "./terms-route";

type Deps = Pick<TermsRouteDeps, "db" | "policies"> & { consents: Pick<ConsentServices, "recordAgreement"> };
type Agreement = AgreementProof & {
  accepted: boolean;
  canAccept: boolean;
  otherAccount: boolean;
  revision: ConsentId;
  href: string;
  previous: string | null;
};

async function agreements(deps: Deps, actor: ResolvedActor) {
  const active: Agreement[] = [];
  for (const key of CONSENT_BUNDLE_KEYS) {
    const bundle = await resolveConsentBundle(deps.policies.consentActivation, key);
    if (!bundle.resolved) return null;
    if (!bundle.requirements.length) continue;
    const subjectType = bundle.subjectScope;
    const subjectId = subjectType === "user" ? actor.userId : actor.accountId;
    const rows = await listSubjectExactCurrentConsents(deps.db, {
      subjectType,
      subjectId,
      accountId: actor.accountId,
      policyKeys: consentBundleDeclarationFor(key).members,
    });
    const evaluated = evaluateConsentBundleAcceptance(bundle, subjectId, rows);
    if (!evaluated.resolved) return null;
    const elsewhere =
      subjectType === "user" && rows.length < bundle.requirements.length
        ? await agreementsElsewhere(deps.db, actor.userId, actor.accountId)
        : [];
    for (const requirement of bundle.requirements) {
      const { policyKey, version } = requirement;
      const { contentFingerprint } = identityConsentPolicyPublications[policyKey];
      const current = rows.find((row) => row.policy_key === policyKey);
      const satisfied = evaluated.members.some((member) => member.policyKey === policyKey && member.satisfied);
      const otherAccount =
        !current && elsewhere.some((row) => row.policy_key === policyKey && row.policy_version === version);
      // A repeat, even before projection, targets the same stream. Withdrawal,
      // account switch or a new document must instead produce a fresh form.
      const seed = [
        subjectType,
        subjectId,
        actor.accountId,
        policyKey,
        version,
        contentFingerprint,
        current?.consent_id ?? null,
        current?.status ?? null,
      ];
      const revision: ConsentId = `cns_0${createHash("sha256").update(JSON.stringify(seed)).digest("hex").slice(0, 25).toUpperCase()}`;
      active.push({
        ...requirement,
        contentFingerprint,
        revision,
        previous: current?.recorded_at ?? null,
        accepted: satisfied,
        otherAccount,
        canAccept: mayAgree(actor, policyKey),
      });
    }
  }
  return active;
}

const changed = () => ({
  error: {
    code: "agreement_changed",
    message: t("identity.features.consents.api.agreementsRoute.changed"),
  },
});
const forbidden = () => ({
  error: {
    code: "agreement_forbidden",
    message: t("identity.features.consents.api.agreementsRoute.forbidden"),
  },
});
const unavailable = () => ({
  error: { code: "agreements_unavailable", message: t("identity.features.consents.api.agreementsRoute.unavailable") },
});

export function agreementRoutes(deps: Deps) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/", async (c) => {
    if (!c.var.actor) return c.json({ error: { code: "authentication_required" } }, 401);
    const list = await agreements(deps, c.var.actor);
    if (!list) return c.json(unavailable(), 503);
    return c.json({ agreements: list.map(({ previous: _previous, ...item }) => item) });
  });
  app.post("/accept", async (c) => {
    const { actor, context } = c.var;
    if (!actor || !context) return c.json({ error: { code: "authentication_required" } }, 401);
    if (actor.agentGrant)
      return c.json(
        {
          error: {
            code: "agreement_agent",
            message: t("identity.features.consents.api.agreementsRoute.agent"),
          },
        },
        403,
      );
    if (actor.roleKey === "guest-buyer")
      return c.json(
        { error: { code: "agreement_guest", message: t("identity.features.consents.api.agreementsRoute.guest") } },
        403,
      );
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    const policyKey = body?.policyKey;
    if (!body || body.accepted !== true || typeof policyKey !== "string" || !isIdentityConsentPolicyKey(policyKey)) {
      return c.json(
        {
          error: { code: "agreement_required", message: t("identity.features.consents.api.agreementsRoute.required") },
        },
        400,
      );
    }
    if (!mayAgree(actor, policyKey)) return c.json(forbidden(), 403);
    try {
      const authorization = authorizeConsentForActor(context);
      if (authorization.subject.userId !== actor.userId || authorization.subject.accountId !== actor.accountId)
        return c.json(forbidden(), 403);
      for (let attempt = 0; attempt < 2; attempt++) {
        const list = await agreements(deps, actor);
        if (!list) return c.json(unavailable(), 503);
        const item = list.find((row) => row.policyKey === policyKey);
        if (!item || item.version !== body.version || item.contentFingerprint !== body.contentFingerprint)
          return c.json(changed(), 409);
        if (item.accepted) return c.json({ accepted: true }, 200);
        if (item.revision !== body.revision) return c.json(changed(), 409);
        try {
          const result = await deps.consents.recordAgreement({
            actor,
            context,
            authorization,
            activationAuthority: deps.policies.consentActivation,
            streamId: `identity.consent-${item.revision}`,
            consentId: item.revision,
            userId: actor.userId as UserId,
            accountId: actor.accountId as AccountId,
            recordedAt: nextConsentTime(item.previous),
            policyKey,
            version: item.version,
            contentFingerprint: item.contentFingerprint,
          });
          return c.json({ accepted: true }, result.newEvents.length ? 201 : 200);
        } catch (error) {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict")
            continue;
          if (error instanceof IdentityDomainError) return c.json(changed(), 409);
          throw error;
        }
      }
      return c.json(changed(), 409);
    } catch (error) {
      if (error instanceof ConsentRecordingAuthorizationError) return c.json(forbidden(), 403);
      throw error;
    }
  });
  return app;
}
