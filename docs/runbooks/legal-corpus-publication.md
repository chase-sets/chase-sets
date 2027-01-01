# Legal Corpus Publication

This is an operator procedure, not approval to publish or activate. The owner approved four publications effective **January 3, 2027, 06:00 UTC** (midnight in Wichita, Kansas): Terms of Service `v3`, [Privacy Policy `v3`](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-8285142938), Payments Terms `v3` and Seller Agreement `v2`. Each still requires a separate activation in each environment. Agent Connector Terms `v2` are owner-approved without a date. The Authenticity Service Terms and the Founders Offer Terms remain drafts pending review. A syntactically valid approval reference is necessary but never sufficient evidence of an approval. No environment variable, seed, payout attestation, or synthetic test supplies approval.

## Two Kinds Of Approval

- `owner-approved` with `ownerApprovalReference`: the business owner decided to go ahead. [Todd's interim decision](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-6115402920) allows this before general availability only. It is not a lawyer's review. Never describe it as one, in the artifact, on a page or in evidence, and never put its reference in `counselApprovalReference`.
- `counsel-approved` with `counselApprovalReference`: qualified counsel reviewed the exact text. General availability and the launch-mode copy audit still need it. A text counsel changes ships as a new version.

An automatic charge text (Offer payments, automatic fills) is not part of this corpus and still needs counsel's approval of its exact version.

## Approved Publication

1. Before marking an artifact approved, record who approved the exact text: the owner before general availability, or counsel through the existing offline legal packet. Approval must cover metadata and every rendered operative section, not just required subjects, including canonical unresolved disclosures, assumptions and additional copy. Keep privileged advice outside the repository. Use the existing Public Presence legal packet/corpus tooling; do not create a second packet owner.
2. Confirm approved final wording matches actual shipped product behavior. Resolve material product changes through their behavior owner before making the legal promise effective. For Terms, retain explicit disposition of notice email, governing law, and the unratified injunctive-relief carveout. Adjacent rulings are not approval of those claims.
3. Edit only the approved artifact: exact version, `approved-not-in-effect`, the matching approval reference, reviewed rollout/product limits, and `owner-approved` or `counsel-approved` operative sections. Leave `effectiveAt` as `null`: the page then shows the approved text and says it is not in effect, and `consentActivatable` stays `false`, so nobody can be asked to accept it. Run `pnpm --filter @chase-sets/public-presence run compile:public-policies` and its `check:public-policies`. The content fingerprint covers operative copy. The per-artifact registry pin still constrains all pending siblings; do not relax it globally.
4. Merge and deploy through the normal authorized process. Approval without a date activates nothing.

## Putting A Published Text Into Effect

Set `published` and a valid UTC `effectiveAt` in its own release, just before the activation window. The page shows the date in Wichita time and changes from “Takes effect on” to “In effect since” at the exact instant, independently of consent activation. Do this only when all of these hold:

1. Verify sign-up shows the server's registration bundle and sends the person's own agreement. Verify that existing accounts can also review and accept the displayed versions before turning on a requirement that would otherwise block them.
2. Deploy the native Identity and Payments changes first wherever those hosts serve traffic. Verify activation, acceptance, funding eligibility and balance quotes agree with TypeScript. Otherwise activation can be refused or a buyer who agreed can still be denied balance credit. Native Auth must enforce the registration requirements before serving sign-ups.
3. The version is one nobody has a recorded consent for that they gave to another text. Acceptance matches the exact version, so an earlier version's consents never count for a later one. `v1` of the Terms, and of any other document that has recorded consents, must not be activated.
4. Verify the published Privacy Policy includes the approved “Signing up” row disclosing the sign-up agreement cookie (`chase_sets_registration_consent`) and its 30-minute lifetime before activating Terms or Privacy.
5. Before the first dated release in each environment, complete the read-only registration check below. Once eligible, both policies are read and guarded on sign-up even before activation.

Before activation, capture the exact source/compiled fingerprint, deployed commit/image, canonical rendered metadata and effective posture at the public route. Confirm serving builds converge; do not activate against pending, stale, mixed or withdrawn content. Structural readiness is not approval or an activation decision. If activation slips past the date, promptly release `approved-not-in-effect` without a date or publish a new approved effective date. Deactivation alone does not change the public wording.

## Read-Only Registration Check

On the Identity database, with authorized read-only access and the application's visibility, run this before deployment. The old sign-up response can be empty without reading either stream.

```sql
WITH keys(policy_key) AS (
  VALUES ('identity.terms-of-service-active-version'),
         ('identity.privacy-policy-active-version')
), wanted AS (
  SELECT policy_key, 'platform-policy.consent-activation-authority-' || policy_key AS stream_id
  FROM keys
)
SELECT w.policy_key, s.current_version, e.stream_version, e.event_type,
       e.payload->>'policyKey' AS recorded_key
FROM wanted w
LEFT JOIN event_store_streams s ON s.stream_id = w.stream_id
LEFT JOIN event_store_events e ON e.stream_id = w.stream_id
ORDER BY w.policy_key, e.stream_version;
```

For a fresh installation expect two rows, one per key, no events and absent or zero current versions. Those are readable, never-activated authorities. A query error is a stop, not an empty result. If there are events, do not infer inactivity from the last row alone. Require a successful read with Identity's `readConsentActivationAuthority` for each mapped key against this store: the full history must decode, `isActive` must be false and `activeVersion` and `activeDocumentId` null. Stop on an active, unreadable or inconsistent history. Do not write to either table.

## Document And Activation

Use the existing policy console to create/revise the mapped document, with value `{ "version": "<approved-vN>" }`. The closed mappings are Terms of Service, Privacy Policy, Seller Agreement and Payments Terms to `identity.<policy-key>-active-version`. Legacy `terms` and non-consent keys are rejected. Capture the document id from the console; editing it is not activation.

Sign in with `platform-policy.manage` and authenticate within the preceding 15 minutes. The exact boundary is inclusive; missing, invalid, future and older authentication fail closed. Actor, account, tenant and audit attribution come from the authenticated request, never the JSON body. Use the existing authenticated HTTP session and protected Identity mount, not a GET link, seed or SQL write. Do not record session cookies/tokens in evidence.

For Terms the mounted URLs are:

```text
POST /api/identity/admin/consents/terms-of-service/activate
POST /api/identity/admin/consents/terms-of-service/deactivate
```

Activation JSON contains exactly these three fields, populated from the approved deployed record and matching document:

```json
{"version":"<approved-vN>","documentId":"<document-id>","contentFingerprint":"sha256:<compiled-64-lowercase-hex>"}
```

These placeholders are not executable approval data. For the other consent keys, replace only `terms-of-service` in the URL. No additional activation editor or async workflow is provided by the console's runbook link.

Activation checks the compiled publication's effective time against the server clock. It can proceed at the exact instant or later. This clock check does not apply to reads, acceptance or deactivation. The API checks compiled activatability and exact key/version/fingerprint, then folds the authoritative document stream and guards its version in the same transaction as the activation append. It never uses the console projection as authority. Idempotent registration happens after validation; interruption may leave registered/never-activated, not active. An exact active version/document repeat appends nothing; changed version or document replaces activation. Both streams are bounded to fewer than 10,000 replayed events. Missing atomic append fails closed.

Capture request key/version/document/fingerprint, redacted actor permission and recent-auth fact, request/response time, response authority stream/revision and exact deployment. Read back the canonical activation response and authenticated `GET /api/identity/consents/terms-of-service` required version. This proves authority resolution, not account affirmation or checkout.

## Refusals And Retry

`authentication_required`, `actor_context_mismatch`, `permission_required` and `recent_authentication_required` distinguish authorization failures. `invalid_policy_key`, `invalid_activation_input` and `invalid_deactivation_input` reject malformed requests without writing. A missing or invalid effective date gives `publication_not_activatable`. Before a valid date the API returns HTTP 409 `publication_not_yet_effective` and writes nothing. Wait until the effective instant and authenticate again if needed. Other publication failures are `publication_key_mismatch`, `publication_version_mismatch` and `publication_fingerprint_mismatch`.

Document failures are `document_not_found`, `document_policy_mismatch`, `document_invalid` and `document_version_mismatch`. `activation_concurrency_conflict` requires rereading the document, publication and authority before retry, never blindly retrying stale data. `atomic_append_unavailable`, `history_too_long` and `activation_unavailable` require investigation, not a bypass. When the stored history of a consent key cannot be read, activation and deactivation store nothing and answer `activation_unavailable` with status 503; the API log line `consent_activation_history_unreadable` names what is wrong with it. Authority lifecycle errors such as `invalid_transition` remain explicit. Do not weaken tests or timeouts to obtain an activation.

## Re-Prompt And Version Change

Verify the signed-in agreements flow is deployed before activation. After activation, a person reviews the active agreements at `/account/consents`. Terms and Privacy are personal. Payments Terms and Seller Agreement require `accounts.manage` for the account. An agent cannot agree. The submission carries the displayed version, content fingerprint and form revision; after a change, reload and review the new text. Never substitute an operator's agreement for somebody else's.

Capture the missing-acceptance refusal, the person's affirmation, the matching consent readback and the resulting checkout balance-credit evidence. API-only acceptance does not prove a person saw and affirmed the text.

A material change requires a new approved monotonically increasing `vN`, compilation/deployment/readback and explicit reactivation. A newer eligible publication against the old authority remains `publication-activation-version-mismatch`; document revision or old acceptance is not activation. Capture the mismatch interval. No silent downgrade is rollback.

## Rollback

Send exactly `{}` to the authenticated deactivation URL. The same permission and recent-auth gates apply, but publication validity and document matching do not: rollback remains available when publication is withdrawn or the document has changed. Active becomes inactive; a non-active key returns `invalid_transition`. Terms resolution fails closed even with retained acceptance facts. Do not delete authority events or Consents. Reactivation requires the current approved publication and matching guarded document again.

Record real rollback/version-bump evidence on the existing operator outcome when exercised. Real counsel, staging publication/activation, first re-prompt and wallet proof remain on their existing owners; synthetic mechanics substitute for none of them. Production activation needs its own authorized operator window.
