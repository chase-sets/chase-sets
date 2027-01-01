# Terms of Service Publication

Public Presence owns the durable Terms of Service artifact and publishes it at `/terms`. Settlement remains the semantic source for Wallet and Wallet Adjustment behavior. Identity remains the acceptance owner and consumes only generated policy key/version metadata through `@chase-sets/public-docs`.

The Terms of Service is one tenant of the public policy registry (`features/policies/domain/policy-registry.ts`), which enumerates every launch legal document as a Public Policy Artifact. The corpus compiler (`pnpm --filter @chase-sets/public-presence run compile:public-policies`, staleness-checked with `check:public-policies`) emits one generated metadata module per document into `contracts/public-docs/generated/` plus a content-insensitive index.

## Current posture

The checked-in `v3` artifact is approved by the owner under [Todd's interim decision](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-6115402920), for use before general availability only, and is on `/terms` to read. No lawyer's review is recorded, so its sections are `owner-approved`, `ownerApprovalReference` names the decision and `counselApprovalReference` stays `null`. Its status is `published` with an effective date of `2027-01-03T06:00:00.000Z`. This makes it eligible for activation at or after that instant, not active automatically. Each environment needs its own explicit activation. Neither `v1`, a draft, nor `v2` ever took effect. Old recorded consents to `v1` do not count for `v3`, because acceptance matches the exact version.

`v3` is the owner's own text and is published word for word. Its sections and clauses are numbered from their order, because the documents refer to each other that way, so adding or moving a section changes the numbers other documents use. Four positions are the owner's decisions (`owner-decided` in `canonical-claims.ts`): no interest on the wallet, no bank deposit or FDIC insurance, what an agent does for its account, and when an account answers for its agent. The text states them, and each one keeps its question for counsel in `reviewManifest.openQuestions`, which only the review packet shows.

Before general availability, qualified counsel must review the actual launch jurisdictions and wallet purchase/payout capabilities, including prepaid access, money transmission, stored value, unclaimed property, consumer notice and error resolution, and state-specific cash-refund implications. Store the resulting non-privileged approval reference in the artifact metadata; do not commit privileged advice. The liability cap follows [Todd's decision](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-6125484645).

## Publishing a future revision

Use the shared [Legal Corpus Publication runbook](../../../docs/runbooks/legal-corpus-publication.md) for the document revision, authenticated activation, readback and rollback path. Saving a policy document is not activation. These mechanics do not supply counsel approval or an authenticated display-and-affirmation journey.

1. Resolve every subject placeholder in the exact approved version without changing Settlement product truth silently. An approved text with a placeholder is refused.
2. Record who approved it on every rendered operative section, including additional sections: `owner-approved` with `ownerApprovalReference`, before general availability only, or `counsel-approved` with `counselApprovalReference`.
3. Record the reviewed rollout jurisdictions or product limits. Leave `effectiveAt` as `null`.
4. Change the artifact publication status to `approved-not-in-effect`, regenerate the `@chase-sets/public-docs` metadata contract with the corpus compile script, and run the Public Presence and Identity suites, the public-copy launch audit, script tests, and static checks before production promotion.
5. Verify the deployed page. Putting the text into effect is a separate release and activation, with its own conditions in the shared runbook. Activation uses the same version through Identity's `identity.terms-of-service-active-version` policy.

If counsel requires a product behavior change, keep the artifact non-effective and create a fixed-scope issue in the behavior-owning bounded context. Do not reshape Settlement behavior inside Public Presence policy copy.

## Launch and change guard

`evaluateTermsOfServicePublicationReadiness` rejects missing subjects, unreviewed copy, a non-published status, a missing or invalid effective timestamp, a missing or placeholder reference for the kind of approval recorded, and an empty rollout-scope record. The deployed public-copy audit independently reads `/terms` machine metadata and rejects launch mode unless the canonical key, canonical version, published status, and effective timestamp are present.

A material revision receives a new monotonically increasing `vN` artifact. Historical versions remain immutable in git history; publication and Identity activation use the same generated metadata so the consent gate cannot drift from the linked public artifact.
