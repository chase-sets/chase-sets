import { describe, expect, it, vi } from "vitest";
import {
  ConsentActivationAuthorityError,
  decodeConsentActivationAuthoritySnapshot,
  type ValidatedConsentActivationAuthoritySnapshot,
} from "@chase-sets/platform-policy/consent-activation-authority";
import { publicPolicyHrefsByKey, type PublicPolicyPublicationRecord } from "@chase-sets/public-docs";
import type { AccountId, UserId } from "@chase-sets/primitives/typed-ids";
import { IDENTITY_BOOTSTRAP_ACCOUNT_ID, IDENTITY_BOOTSTRAP_USER_ID } from "../../../support/runtime-support/common";
import {
  activeSnapshot,
  deactivatedSnapshot,
  inactiveAuthorityReader,
  neverActivatedUnregisteredSnapshot,
  recordingAuthorityReader,
  registeredNeverActivatedSnapshot,
} from "../../../tests/consent-activation-authority-fixtures";
import {
  CONSENT_BUNDLE_KEYS,
  assertResolvedMemberProvenance,
  assertRegistrationConsentDeclaration,
  assertBoundRegistrationConsentDeclaration,
  bindRegistrationConsentSubject,
  RegistrationConsentBundleUnresolvedError,
  consentBundleDeclarationFor,
  consentBundleDeclarations,
  deriveActivatedConsentMemberOutcome,
  identityConsentPolicyPublications,
  isConsentActivatablePublication,
  resolveConsentBundle,
  resolveConsentBundleAgainstCorpus,
  resolveConsentPolicyMember,
  resolveConsentPolicyMemberWithProvenanceAgainstPublication,
  type ConsentActivationAuthorityReader,
  type ConsentBundleKey,
  type ConsentPolicyPublicationCorpus,
} from "./consent-bundle";
import {
  IDENTITY_CONSENT_POLICY_KEYS,
  identityConsentActiveVersionPolicies,
  type IdentityConsentPolicyKey,
} from "./terms-of-service-policy";

function publication(
  policyKey: IdentityConsentPolicyKey,
  overrides: Partial<PublicPolicyPublicationRecord> = {},
): PublicPolicyPublicationRecord {
  return {
    ...identityConsentPolicyPublications[policyKey],
    consentActivatable: false,
    ...overrides,
  } as PublicPolicyPublicationRecord;
}

function corpus(
  overrides: Partial<Record<IdentityConsentPolicyKey, PublicPolicyPublicationRecord>>,
): ConsentPolicyPublicationCorpus {
  return {
    "terms-of-service": overrides["terms-of-service"] ?? publication("terms-of-service"),
    "privacy-policy": overrides["privacy-policy"] ?? publication("privacy-policy"),
    "seller-agreement": overrides["seller-agreement"] ?? publication("seller-agreement"),
    "payments-terms": overrides["payments-terms"] ?? publication("payments-terms"),
  };
}

function activatable(policyKey: IdentityConsentPolicyKey, version: `v${number}`): PublicPolicyPublicationRecord {
  return publication(policyKey, { consentActivatable: true, publicationStatus: "published", version });
}

function activeVersionKeyFor(policyKey: IdentityConsentPolicyKey): string {
  return identityConsentActiveVersionPolicies[policyKey].policyKey;
}

describe("registration declaration provenance", () => {
  const subject = { userId: "usr_registering" as UserId, accountId: "acc_registering" as AccountId };

  async function resolve(bundleKey: ConsentBundleKey = "registration") {
    return resolveConsentBundleAgainstCorpus(
      recordingAuthorityReader({
        [activeVersionKeyFor("terms-of-service")]: () => activeSnapshot(activeVersionKeyFor("terms-of-service"), "v1"),
        [activeVersionKeyFor("privacy-policy")]: () =>
          registeredNeverActivatedSnapshot(activeVersionKeyFor("privacy-policy")),
        [activeVersionKeyFor("seller-agreement")]: () => activeSnapshot(activeVersionKeyFor("seller-agreement"), "v2"),
      }),
      bundleKey,
      corpus({
        "terms-of-service": activatable("terms-of-service", "v1"),
        "privacy-policy": activatable("privacy-policy", "v3"),
        "seller-agreement": activatable("seller-agreement", "v2"),
      }),
    );
  }

  it("issues only the canonical registration declaration and retains inactive guards", async () => {
    const declaration = await resolve();
    assertRegistrationConsentDeclaration(declaration);
    expect(declaration.requirements.map(({ policyKey }) => policyKey)).toEqual(["terms-of-service"]);
    expect(declaration.guards.map(({ policyKey }) => policyKey)).toEqual(["terms-of-service", "privacy-policy"]);
    expect(declaration.outcomes.map(({ policyKey }) => policyKey)).toEqual(["terms-of-service", "privacy-policy"]);
    for (const value of [
      declaration,
      declaration.requirements,
      declaration.guards,
      declaration.outcomes,
      ...declaration.requirements,
      ...declaration.guards,
      ...declaration.outcomes,
      ...declaration.guards.map(({ guard }) => guard),
    ])
      expect(Object.isFrozen(value)).toBe(true);
    expect(() => Object.assign(declaration, { subjectScope: "account" })).toThrow(TypeError);
  });

  it("rejects genuine seller agreement v2 issuance and structural registration copies", async () => {
    const seller = await resolve("seller-onboarding");
    expect(seller.resolved && seller.requirements[0]).toMatchObject({ policyKey: "seller-agreement", version: "v2" });
    const declaration = await resolve();
    for (const value of [
      seller,
      { ...declaration },
      { ...seller, bundleKey: "registration", subjectScope: "user" },
      { resolved: true },
      null,
      true,
    ]) {
      expect(() => assertRegistrationConsentDeclaration(value)).toThrow(RegistrationConsentBundleUnresolvedError);
    }
  });

  it("binds the original issued declaration to immutable registering IDs, not the bootstrap actor", async () => {
    const declaration = await resolve();
    assertRegistrationConsentDeclaration(declaration);
    const supplied = { ...subject };
    const bound = bindRegistrationConsentSubject(declaration, supplied);
    supplied.userId = "usr_changed" as UserId;
    assertBoundRegistrationConsentDeclaration(bound, subject);
    expect(bound.declaration).toBe(declaration);
    expect(bound.subject).toEqual(subject);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(Object.isFrozen(bound.subject)).toBe(true);
    expect(() => assertBoundRegistrationConsentDeclaration({ ...bound }, subject)).toThrow(
      RegistrationConsentBundleUnresolvedError,
    );
    expect(() => assertRegistrationConsentDeclaration(bound)).toThrow(RegistrationConsentBundleUnresolvedError);
    expect(() => bindRegistrationConsentSubject({ ...declaration }, subject)).toThrow(
      RegistrationConsentBundleUnresolvedError,
    );
  });

  it.each([
    { userId: "usr_other" as UserId, accountId: subject.accountId },
    { userId: subject.userId, accountId: "acc_other" as AccountId },
  ])("rejects genuine issuance bound to different expected IDs: %j", async (other) => {
    const declaration = await resolve();
    assertRegistrationConsentDeclaration(declaration);
    const bound = bindRegistrationConsentSubject(declaration, other);
    expect(() => assertBoundRegistrationConsentDeclaration(bound, subject)).toThrow(
      RegistrationConsentBundleUnresolvedError,
    );
  });

  it.each([
    { userId: "usr_guest_checkout", accountId: "acc_registering" },
    { userId: IDENTITY_BOOTSTRAP_USER_ID, accountId: "acc_registering" },
    { userId: "usr_registering", accountId: IDENTITY_BOOTSTRAP_ACCOUNT_ID },
    { userId: "not-a-user", accountId: "acc_registering" },
    { userId: "usr_registering", accountId: "not-an-account" },
  ])("rejects invalid or shared subjects: %j", async (invalid) => {
    const declaration = await resolve();
    assertRegistrationConsentDeclaration(declaration);
    expect(() => bindRegistrationConsentSubject(declaration, invalid as typeof subject)).toThrow(
      RegistrationConsentBundleUnresolvedError,
    );
  });

  it("does not issue an unresolved registration declaration", async () => {
    const key = activeVersionKeyFor("terms-of-service");
    const unresolved = await resolveConsentBundleAgainstCorpus(
      recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v2") }),
      "registration",
      corpus({ "terms-of-service": activatable("terms-of-service", "v1") }),
    );
    expect(unresolved.resolved).toBe(false);
    expect(() => assertRegistrationConsentDeclaration(unresolved)).toThrow(RegistrationConsentBundleUnresolvedError);
  });
});

describe("resolved member provenance", () => {
  it("narrows only an issued member for the exact expected policy and freezes its complete binding", async () => {
    const authority = recordingAuthorityReader({
      [activeVersionKeyFor("terms-of-service")]: () => activeSnapshot(activeVersionKeyFor("terms-of-service"), "v4"),
    });
    const member: unknown = await resolveConsentPolicyMemberWithProvenanceAgainstPublication(
      authority,
      "terms-of-service",
      activatable("terms-of-service", "v4"),
    );
    assertResolvedMemberProvenance(member, "terms-of-service");
    expect(member.outcome.requirement.version).toBe("v4");
    expect(member.guard.guard.expectedVersion).toBe(2);
    for (const value of [member, member.outcome, member.outcome.requirement, member.guard, member.guard.guard])
      expect(Object.isFrozen(value)).toBe(true);
    expect(() => Object.assign(member.outcome.requirement, { version: "v999" })).toThrow(TypeError);
    expect(() => Object.assign(member.guard, { guard: { expectedVersion: 999 } })).toThrow(TypeError);
    expect(() => assertResolvedMemberProvenance({ ...member }, "terms-of-service")).toThrow();
    expect(authority.reads).toEqual([activeVersionKeyFor("terms-of-service")]);
  });

  it("rejects a genuinely issued unrelated member, not only a forged lookalike", async () => {
    const key = activeVersionKeyFor("privacy-policy");
    const member = await resolveConsentPolicyMemberWithProvenanceAgainstPublication(
      recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v4") }),
      "privacy-policy",
      activatable("privacy-policy", "v4"),
    );
    expect(() => assertResolvedMemberProvenance(member, "privacy-policy")).not.toThrow();
    expect(() => assertResolvedMemberProvenance(member, "terms-of-service")).toThrow();
  });

  it("publication-ineligible member never reads authority and cannot narrow", async () => {
    const key = activeVersionKeyFor("terms-of-service");
    const authority = recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v4") });
    const member = await resolveConsentPolicyMemberWithProvenanceAgainstPublication(
      authority,
      "terms-of-service",
      publication("terms-of-service", { consentActivatable: false, version: "v4" }),
    );
    expect(() => assertResolvedMemberProvenance(member, "terms-of-service")).toThrow();
    expect(authority.reads).toEqual([]);
  });

  it("publication version mismatch cannot narrow an issued member", async () => {
    const key = activeVersionKeyFor("terms-of-service");
    const authority = recordingAuthorityReader({ [key]: () => activeSnapshot(key, "v5") });
    const member = await resolveConsentPolicyMemberWithProvenanceAgainstPublication(
      authority,
      "terms-of-service",
      activatable("terms-of-service", "v4"),
    );
    expect(() => assertResolvedMemberProvenance(member, "terms-of-service")).toThrow();
    expect(authority.reads).toEqual([key]);
  });
});

describe("consent bundle declarations", () => {
  it("declares exactly the two bundles, closed", () => {
    expect(CONSENT_BUNDLE_KEYS).toEqual(["registration", "seller-onboarding"]);
    expect(Object.keys(consentBundleDeclarations).sort()).toEqual(["registration", "seller-onboarding"]);
  });

  it.each([
    {
      bundleKey: "registration" as const,
      subjectScope: "user" as const,
      members: ["terms-of-service", "privacy-policy"],
    },
    {
      bundleKey: "seller-onboarding" as const,
      subjectScope: "account" as const,
      members: ["seller-agreement", "payments-terms"],
    },
  ])("declares $bundleKey with its exact scope and ordered members", ({ bundleKey, subjectScope, members }) => {
    const declaration = consentBundleDeclarationFor(bundleKey);

    expect(declaration.bundleKey).toBe(bundleKey);
    expect(declaration.subjectScope).toBe(subjectScope);
    // Ordered equality, not set equality: member order is contract.
    expect(declaration.members).toEqual(members);
  });

  it("rejects an unknown bundle key rather than resolving a default bundle", () => {
    expect(() => consentBundleDeclarationFor("seller_onboarding")).toThrow(/not a recognized Consent Bundle/);
    expect(() => consentBundleDeclarationFor("")).toThrow(/not a recognized Consent Bundle/);
  });

  it("declares only recognized consent policy keys as members", () => {
    for (const bundleKey of CONSENT_BUNDLE_KEYS) {
      for (const member of consentBundleDeclarations[bundleKey].members) {
        expect(IDENTITY_CONSENT_POLICY_KEYS).toContain(member);
      }
    }
  });
});

describe("consent bundle member derivation", () => {
  const publishedVersion = "v4" as const;

  it.each([
    {
      name: "never-activated and unregistered",
      snapshot: () => neverActivatedUnregisteredSnapshot(activeVersionKeyFor("terms-of-service")),
      authorityStatus: "never-activated",
    },
    {
      name: "registered but never activated",
      snapshot: () => registeredNeverActivatedSnapshot(activeVersionKeyFor("terms-of-service")),
      authorityStatus: "never-activated",
    },
    {
      name: "activated then deactivated",
      snapshot: () => deactivatedSnapshot(activeVersionKeyFor("terms-of-service")),
      authorityStatus: "inactive",
    },
  ])("omits a publication-ready member whose authority is $name", ({ snapshot, authorityStatus }) => {
    const outcome = deriveActivatedConsentMemberOutcome(
      "terms-of-service",
      activatable("terms-of-service", publishedVersion),
      snapshot(),
    );

    expect(outcome).toEqual({ kind: "omitted-inactive", policyKey: "terms-of-service", authorityStatus });
  });

  it("derives a requirement when the authority is active at exactly the published version", () => {
    const outcome = deriveActivatedConsentMemberOutcome(
      "terms-of-service",
      activatable("terms-of-service", publishedVersion),
      activeSnapshot(activeVersionKeyFor("terms-of-service"), publishedVersion),
    );

    expect(outcome).toEqual({
      kind: "required",
      policyKey: "terms-of-service",
      requirement: {
        policyKey: "terms-of-service",
        version: publishedVersion,
        href: publicPolicyHrefsByKey["terms-of-service"],
      },
    });
  });

  it.each([
    { activeVersion: "v3", publishedVersion: "v4" as const, name: "authority behind publication" },
    { activeVersion: "v5", publishedVersion: "v4" as const, name: "authority ahead of publication" },
  ])("leaves a $name member unresolved rather than requiring either version", ({ activeVersion, publishedVersion }) => {
    const outcome = deriveActivatedConsentMemberOutcome(
      "terms-of-service",
      activatable("terms-of-service", publishedVersion),
      activeSnapshot(activeVersionKeyFor("terms-of-service"), activeVersion),
    );

    expect(outcome).toEqual({
      kind: "unresolved",
      policyKey: "terms-of-service",
      reason: "publication-activation-version-mismatch",
    });
  });

  it("consumes the compiled activatable flag instead of re-deriving it from publication status", () => {
    // A published artifact whose operative copy is blank or unreviewed compiles
    // to consentActivatable false. Identity must honour that flag and never
    // infer eligibility from publicationStatus alone.
    const blankOperativeCopy = publication("terms-of-service", {
      publicationStatus: "published",
      consentActivatable: false,
    });

    expect(isConsentActivatablePublication(blankOperativeCopy)).toBe(false);
    expect(isConsentActivatablePublication(activatable("terms-of-service", publishedVersion))).toBe(true);
  });
});

describe("consent bundle resolution", () => {
  it("performs no authority read for a publication-ineligible member", async () => {
    const authority = recordingAuthorityReader({});

    const resolution = await resolveConsentBundleAgainstCorpus(authority, "registration", corpus({}));

    expect(authority.reads).toEqual([]);
    expect(resolution).toEqual({
      bundleKey: "registration",
      subjectScope: "user",
      resolved: true,
      requirements: [],
      guards: [],
      outcomes: [
        { kind: "publication-ineligible", policyKey: "terms-of-service" },
        { kind: "publication-ineligible", policyKey: "privacy-policy" },
      ],
    });
  });

  it("retains a guard for a publication-ready member observed inactive", async () => {
    const termsKey = activeVersionKeyFor("terms-of-service");
    const authority = recordingAuthorityReader({
      [termsKey]: () => registeredNeverActivatedSnapshot(termsKey),
    });

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "registration",
      corpus({ "terms-of-service": activatable("terms-of-service", "v1") }),
    );

    expect(authority.reads).toEqual([termsKey]);
    expect(resolution.resolved).toBe(true);
    if (!resolution.resolved) {
      throw new Error("resolution must be resolved");
    }
    expect(resolution.requirements).toEqual([]);
    expect(resolution.guards).toHaveLength(1);
    expect(resolution.guards[0]).toMatchObject({
      policyKey: "terms-of-service",
      activeVersionPolicyKey: termsKey,
    });
    expect(resolution.guards[0].guard.expectedVersion).toBe(1);
  });

  it("preserves declared order in a partially activated bundle", async () => {
    const privacyKey = activeVersionKeyFor("privacy-policy");
    const termsKey = activeVersionKeyFor("terms-of-service");
    const authority = recordingAuthorityReader({
      [termsKey]: () => registeredNeverActivatedSnapshot(termsKey),
      [privacyKey]: () => activeSnapshot(privacyKey, "v2"),
    });

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "registration",
      corpus({
        "terms-of-service": activatable("terms-of-service", "v1"),
        "privacy-policy": activatable("privacy-policy", "v2"),
      }),
    );

    // Both authorities were read, in declared order.
    expect(authority.reads).toEqual([termsKey, privacyKey]);
    if (!resolution.resolved) {
      throw new Error("resolution must be resolved");
    }
    expect(resolution.requirements).toEqual([
      { policyKey: "privacy-policy", version: "v2", href: publicPolicyHrefsByKey["privacy-policy"] },
    ]);
    expect(resolution.guards.map((binding) => binding.policyKey)).toEqual(["terms-of-service", "privacy-policy"]);
  });

  it("derives a one-member requirement set with exact key, version, and href", async () => {
    const termsKey = activeVersionKeyFor("terms-of-service");
    const privacyKey = activeVersionKeyFor("privacy-policy");
    const authority = recordingAuthorityReader({
      [termsKey]: () => activeSnapshot(termsKey, "v7"),
      [privacyKey]: () => deactivatedSnapshot(privacyKey),
    });

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "registration",
      corpus({
        "terms-of-service": activatable("terms-of-service", "v7"),
        "privacy-policy": activatable("privacy-policy", "v1"),
      }),
    );

    if (!resolution.resolved) {
      throw new Error("resolution must be resolved");
    }
    expect(resolution.requirements).toEqual([{ policyKey: "terms-of-service", version: "v7", href: "/terms" }]);
  });

  it("derives both members in declared order when both are active", async () => {
    const sellerKey = activeVersionKeyFor("seller-agreement");
    const paymentsKey = activeVersionKeyFor("payments-terms");
    const authority = recordingAuthorityReader({
      [sellerKey]: () => activeSnapshot(sellerKey, "v2"),
      [paymentsKey]: () => activeSnapshot(paymentsKey, "v3"),
    });

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "seller-onboarding",
      corpus({
        "seller-agreement": activatable("seller-agreement", "v2"),
        "payments-terms": activatable("payments-terms", "v3"),
      }),
    );

    if (!resolution.resolved) {
      throw new Error("resolution must be resolved");
    }
    expect(resolution.subjectScope).toBe("account");
    expect(resolution.requirements).toEqual([
      { policyKey: "seller-agreement", version: "v2", href: "/seller-agreement" },
      { policyKey: "payments-terms", version: "v3", href: "/payments-terms" },
    ]);
  });

  it("leaves the whole bundle unresolved when one member's activation contradicts its publication", async () => {
    const termsKey = activeVersionKeyFor("terms-of-service");
    const privacyKey = activeVersionKeyFor("privacy-policy");
    const authority = recordingAuthorityReader({
      [termsKey]: () => activeSnapshot(termsKey, "v1"),
      [privacyKey]: () => activeSnapshot(privacyKey, "v9"),
    });

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "registration",
      corpus({
        "terms-of-service": activatable("terms-of-service", "v1"),
        "privacy-policy": activatable("privacy-policy", "v2"),
      }),
    );

    expect(resolution).toEqual({
      bundleKey: "registration",
      subjectScope: "user",
      resolved: false,
      unresolvedPolicyKey: "privacy-policy",
      unresolvedReason: "publication-activation-version-mismatch",
      guards: expect.any(Array),
    });
    // The terms guard read before the failure is still retained.
    expect(resolution.guards.map((binding) => binding.policyKey)).toEqual(["terms-of-service", "privacy-policy"]);
  });

  it("leaves the bundle unresolved when the authority cannot be read", async () => {
    const termsKey = activeVersionKeyFor("terms-of-service");
    const authority: ConsentActivationAuthorityReader = {
      read: async () => {
        throw new ConsentActivationAuthorityError("invalid_snapshot_shape", "poisoned authority history");
      },
    };

    const resolution = await resolveConsentBundleAgainstCorpus(
      authority,
      "registration",
      corpus({ "terms-of-service": activatable("terms-of-service", "v1") }),
    );

    expect(resolution).toEqual({
      bundleKey: "registration",
      subjectScope: "user",
      resolved: false,
      unresolvedPolicyKey: "terms-of-service",
      unresolvedReason: "authority-unreadable",
      guards: [],
    });
    expect(termsKey).toContain("terms-of-service");
  });

  it("propagates a non-authority failure instead of reporting it as an activation answer", async () => {
    const authority: ConsentActivationAuthorityReader = {
      read: async () => {
        throw new TypeError("connection destroyed");
      },
    };

    await expect(
      resolveConsentBundleAgainstCorpus(
        authority,
        "registration",
        corpus({ "terms-of-service": activatable("terms-of-service", "v1") }),
      ),
    ).rejects.toThrow(TypeError);
  });

  it("rejects a publication record whose key does not match the member being resolved", async () => {
    const authority = recordingAuthorityReader({});

    await expect(
      resolveConsentBundleAgainstCorpus(authority, "registration", {
        ...corpus({}),
        "terms-of-service": publication("privacy-policy"),
      }),
    ).rejects.toThrow(/cannot satisfy a read for 'terms-of-service'/);
  });
});

describe("consent bundle resolution against the real compiled corpus", () => {
  it.each(CONSENT_BUNDLE_KEYS)(
    "resolves %s with an authority guard per member even before activation",
    async (bundleKey: ConsentBundleKey) => {
      const authority = inactiveAuthorityReader();

      const resolution = await resolveConsentBundle(authority, bundleKey);

      if (!resolution.resolved) {
        throw new Error("the shipped corpus must resolve");
      }
      // Resolution ran and produced a value: emptiness is a value, not a
      // disabled mode.
      expect(resolution.resolved).toBe(true);
      expect(resolution.requirements).toEqual([]);
      const members = consentBundleDeclarationFor(bundleKey).members;
      expect(resolution.guards.map(({ policyKey }) => policyKey)).toEqual(members);
      expect(resolution.outcomes.map(({ kind }) => kind)).toEqual(members.map(() => "omitted-inactive"));
      expect(authority.reads).toEqual(members.map(activeVersionKeyFor));
    },
  );

  it("publishes all four consent texts without activating them", () => {
    for (const policyKey of IDENTITY_CONSENT_POLICY_KEYS) {
      expect(isConsentActivatablePublication(identityConsentPolicyPublications[policyKey])).toBe(true);
    }
  });

  it.each(IDENTITY_CONSENT_POLICY_KEYS)(
    "requires the exact published version of %s once activated",
    async (policyKey: IdentityConsentPolicyKey) => {
      const key = activeVersionKeyFor(policyKey);
      const { version } = identityConsentPolicyPublications[policyKey];
      const authority = recordingAuthorityReader({ [key]: () => activeSnapshot(key, version) });

      const outcome = await resolveConsentPolicyMember(authority, policyKey);

      expect(outcome).toMatchObject({ kind: "required", policyKey, requirement: { policyKey, version } });
      expect(authority.reads).toEqual([key]);
    },
  );

  it("rejects an unrecognized policy key at the real per-policy entry point", async () => {
    const authority = recordingAuthorityReader({});

    await expect(resolveConsentPolicyMember(authority, "terms" as IdentityConsentPolicyKey)).rejects.toThrow(
      /not a recognized Identity consent policy/,
    );
    expect(authority.reads).toEqual([]);
  });
});

describe("activation snapshots cannot bypass the owning context's decoder", () => {
  it("rejects the hand-assembled snapshot shapes a bypass would inject", () => {
    const policyKey = activeVersionKeyFor("terms-of-service");
    const streamId = `platform-policy.consent-activation-authority-${policyKey}`;
    const base = {
      policyKey,
      streamId,
      registered: true,
      status: "active" as const,
      isActive: true,
      activeVersion: "v1",
      activeDocumentId: "pol_active",
      activationCount: 1,
      lastTransitionAt: "2026-07-01T00:00:00.000Z",
      authorityVersion: 2,
      guard: { policyKey, streamId, expectedVersion: 2 },
    };

    // An active claim with no activation behind it.
    expect(() =>
      decodeConsentActivationAuthoritySnapshot(policyKey, { ...base, activationCount: 0, authorityVersion: 1 }),
    ).toThrow(ConsentActivationAuthorityError);
    // A guard bound to a revision other than the one the state came from.
    expect(() =>
      decodeConsentActivationAuthoritySnapshot(policyKey, {
        ...base,
        guard: { policyKey, streamId, expectedVersion: 1 },
      }),
    ).toThrow(ConsentActivationAuthorityError);
    // A snapshot for a different key answering this key's read.
    expect(() => decodeConsentActivationAuthoritySnapshot("identity.privacy-policy-active-version", base)).toThrow(
      ConsentActivationAuthorityError,
    );
  });

  it("cannot be handed an unvalidated snapshot through the reader type", async () => {
    const unvalidated = {
      policyKey: activeVersionKeyFor("terms-of-service"),
      streamId: "platform-policy.consent-activation-authority-identity.terms-of-service-active-version",
      registered: true,
      status: "active",
      isActive: true,
      activeVersion: "v1",
      activeDocumentId: "pol_active",
      activationCount: 1,
      lastTransitionAt: "2026-07-01T00:00:00.000Z",
      authorityVersion: 2,
      guard: {},
    };

    const bypass: ConsentActivationAuthorityReader = {
      // @ts-expect-error the reader must return a decoder-minted snapshot, so a structurally similar object cannot compile.
      read: async () => unvalidated,
    };

    expect(typeof bypass.read).toBe("function");
  });

  it("keeps the derivation input typed as the validated snapshot", () => {
    const snapshot: ValidatedConsentActivationAuthoritySnapshot = activeSnapshot(
      activeVersionKeyFor("terms-of-service"),
      "v1",
    );
    const derive = vi.fn(deriveActivatedConsentMemberOutcome);

    derive("terms-of-service", activatable("terms-of-service", "v1"), snapshot);

    expect(derive).toHaveReturnedWith(expect.objectContaining({ kind: "required" }));
  });
});
