# Public Presence Glossary

## Public Presence

Public Presence is the product-facing surface that explains Chase Sets before marketplace launch.

## Help Article

A **Help Article** is a locale-specific, public explanation authored as Markdown in Public Presence and compiled into typed content before public-web builds.

Notes:

- Help Articles explain landed marketplace behavior; they do not own policy, transaction, or catalog truth.
- Frontmatter records the article's audience, Help Category, review date, cited policy keys, related flows, and evidence for behavioral promises.
- Article prose is content, not localization chrome. Each locale has its own Markdown file.

## Help Category

A **Help Category** is the stable, URL-safe topic grouping used to browse Help Articles.

Notes:

- Public Presence owns the category taxonomy and its localized navigation labels.
- Audience identifies who an article helps; Help Category identifies what the article explains.

## Developer Article

A **Developer Article** is a locale-specific guide for integrating with Chase Sets agent-facing protocols. Developer Articles compile from a corpus separate from consumer Help Articles and publish only through the readiness-gated Developer Portal.

Notes:

- Developer Articles may accurately describe UCP, agent-commerce, and planned MCP capabilities before certification because every Developer Portal route remains gated and noindex.
- Generated MCP tool descriptors come from the platform runtime registry rather than article prose.
- Developer Articles never enter the consumer `publicHelpArticles` manifest or consumer launch-copy guards.

## Developer Portal

The **Developer Portal** is the `/developers` route family plus its agent-readable manifest and `llms.txt` index.

Notes:

- The m86 certification readiness flag defaults off.
- Enabled routes still emit `noindex,nofollow` and remain absent from sitemaps until a separate public-indexing change.

## Public Policy Artifact

A **Public Policy Artifact** is a locale-specific, versioned policy document published by Public Presence at a stable public route with machine-readable policy key, version, publication status, and effective-date metadata.

Notes:

- Public Presence owns publication and the policy text; the bounded context whose behavior the policy describes remains the semantic source.
- A Public Policy Artifact awaiting required counsel review is linkable for review but is explicitly marked non-effective and cannot satisfy the production launch-copy gate.
- Identity consumes generated publication metadata through `@chase-sets/public-docs` while remaining the sole owner of acceptance facts and active required consent versions.
- Every artifact in the launch legal corpus is enumerated by the public policy registry (`features/policies/domain/policy-registry.ts`); the corpus compiler emits one generated metadata module per document plus a content-insensitive index, so parallel document drafting cannot collide.
- Each artifact section carries a review manifest (scope note, decision refs, product truth refs, open questions, assumptions) that feeds the counsel review packet; every manifest field is packet-only and never rendered on the public page.
- A document can be required by a consent bundle only when published and readiness-valid; the compiled `consentActivatable` flag carries that invariant to Identity, so a placeholder stub can never produce represented acceptance.

## Waitlist Signup

A **Waitlist Signup** is a request for Chase Sets early access, qualified by account intent and product interests. Joining implies consent to early-access emails; consent to additional product updates beyond early-access notifications is a separate, optional opt-in.

Notes:

- Waitlist Signup is owned by Public Presence.
- One normalized email address has one signup. Submitting it again changes no answers; leaving product updates unticked turns them off, and ticking them does not turn them on.
- Waitlist Signup is not an Account, User, Buyer, or Seller.

## Waitlist Address

A **Waitlist Address** is the event-language noun for the normalized email address of a Waitlist Signup. Its first event reserves the address, by its SHA-256 digest, for one signup and records the digest of the key that saves the signup's optional answers.

## Waitlist Emails

**Waitlist Emails** are the news, reminders and invitations Chase Sets sends to a Waitlist Address. They are commercial email: each carries an unsubscribe link and our postal address. The choice to stop or resume them is the event-language noun's only fact.

Notes:

- The link names a random key, never the address, and does not expire. Opening it changes nothing; only its button, or a mail program's one-click POST, does.
- Stopping them ends every one that is waiting and keeps later ones from being queued. It keeps the signup and its place, and does not stop emails about an account, an order or a payment.
- Signing up again does not resume them. Only the same link does, and emails that were ended or withheld do not come back.
- The postal address is the platform policy `public-presence.waitlist-emails`. Without one none of these emails is queued or sent, and no wave is admitted. An email shows the address as it is when it is sent.

## Synthetic Waitlist Signup

A **Synthetic Waitlist Signup** is a Waitlist Signup a Chase Sets release check made to prove that joining works, recognized by its tagged address of the `ops` mailbox.

Notes:

- The rule is `features/waitlist/domain/synthetic-signup.ts`; it reads the address, so it also covers signups recorded before the rule existed.
- It counts toward no total, ranking, referral, or admission bar, and a Beta Admission refuses it.
- The admin waitlist leaves it out of its list and export, and shows it only to a search for its whole address, which is how the release check confirms its own signup arrived.

## Public Referral Code

A **Public Referral Code** is the immutable opaque `wlr_` capability issued to one Waitlist Signup from at least 24 cryptographically secure random bytes.

Notes:

- It is never derived from or used as the private Waitlist Signup identity.
- Its raw value appears only on the signup's issuance event and protected provisioning receipt; uniqueness is reserved by its SHA-256 digest.
- Projection presence never proves complete issuance coverage; the fixed-horizon Event Store reconciliation owns that proof.

## Waitlist Referral Code

**Waitlist Referral Code** is the event-language noun for a Public Referral Code. It exists to keep reservation and issuance facts inside the Waitlist bounded-context language without creating a second kind of code.

## Waitlist Referral Link

A **Waitlist Referral Link** is the complete `https://chasesets.com/` URL produced by the protected provisioner from one issued Public Referral Code and one validated creator UTM tuple.

## Referral Link Provisioning ID

A **Referral Link Provisioning ID** is the opaque `wlp_` identifier for one idempotent protected referral-link provisioning audit fact.

Notes:

- It is generated from at least 16 cryptographically secure random bytes.
- The audit fact stores tuple and link digests, actor, and time, but never the Public Referral Code or complete link.

## Promo Bar Message

A **Promo Bar Message** is public marketplace copy shown in the site promo bar to communicate temporary or evergreen marketplace-wide information.

Notes:

- Promo Bar Messages are owned by Public Presence.
- Promo Bar Messages may link to public policy or explanation pages, but they do not own fee, listing, order, payment, or fulfillment policy truth.
- Multiple active Promo Bar Messages can cycle in display order on public marketplace pages.

## Cohort Quality Signal

A **Cohort Quality Signal** is a wave-1 campaign field captured only from sell/both-intent Waitlist Signups: the games the signer-upper sells, whether they already have an existing online store link, and a bucketed self-reported inventory size.

Notes:

- Cohort Quality Signals are owned by Public Presence, stored on the Waitlist Signup read model.
- Never a condition of joining the waitlist; every field is optional and defaults to "unset" rather than blocking signup.
- Collected progressively: optionally at signup, and field-by-field from the post-signup welcome page's wave-placement step, where each answer saves individually (no submit wall).
- Saved after signup only with the answers key that the first answer to the signup carried. An address that joins again gets no key.
- Feeds the Wave-1 Admission Bar and the Campaign Analytics dashboard; not a Seller, Listing, or Inventory record in the Marketplace/Inventory bounded-context sense.

## Qualified Seller Signup

A **Qualified Seller Signup** is a sell/both-intent Waitlist Signup whose Cohort Quality Signal names at least one game and a real (non-empty) inventory-size bucket.

Notes:

- Sell/both intent alone does not make a signup "qualified" -- it must also carry real cohort quality data.
- The unit the Wave-1 Admission Bar counts against `WAVE_ONE_ADMISSION_BAR.minQualifiedSellers` and per-game coverage thresholds.

## Wave-1 Admission Bar

The **Wave-1 Admission Bar** is the pre-declared, campaign-day-one pass/fail threshold (issue #4071 / m104 #4061) that turns "did the campaign work" into a measurement: a minimum count of Qualified Seller Signups, per-game coverage across all five supported games, and an overall Waitlist Signup floor.

Notes:

- Defined in `bounded-contexts/public-presence/features/waitlist/read-model/campaign-admission-bar-policy.ts`; business-literal thresholds live there, not scattered across call sites.
- Surfaced live on the Campaign Analytics admin page and recorded in m104 #4061.

## Campaign Channel Attribution

**Campaign Channel Attribution** is the durable per-channel breakdown of Waitlist Signups, grouped by the UTM source/medium/campaign captured at signup time.

Notes:

- Read from the durable Waitlist Signup read model (transactional truth), distinct from the directional funnel-event telemetry Grafana/Loki visualizes (see `bounded-contexts/public-presence/docs/landing-page-analytics.md`).
- Surfaced on the Campaign Analytics admin page alongside the Wave-1 Admission Bar.

## Referral Queue Position

A **Referral Queue Position** is a Waitlist Signup's 1-based place in the beta invite line: base signup order improved by attributed referrals under the referral queue policy (each counted referral is worth a fixed number of places, with a hard cap on counted referrals).

Notes:

- Defined in `bounded-contexts/public-presence/features/waitlist/read-model/referral-queue-policy.ts`; the per-referral worth and the counted-referral cap live there, not scattered across call sites.
- Deterministic: a pure function of signup order and attributed referral counts, both replayable from recorded waitlist events. No randomness, no wall-clock reads.
- Anti-gaming: self-referrals never record, duplicate emails collapse into one signup, and the cap keeps a late signup from leapfrogging genuine early signups entirely.
- An invite-prioritization input, not guaranteed admission and not founder status -- wave placement still weighs Cohort Quality Signals and the Wave-1 Admission Bar.
- Surfaced truthfully on the welcome page: the real position from the read model, or "updating" while the projection catches up, never a fake number. An id no Waitlist Signup was recorded for is not found.

## Waitlist Nurture Sequence

A **Waitlist Nurture Sequence** is the suppressible early-access email series anchored to a Waitlist Signup's recorded time and completed by an Identity-owned founders-window grant.

Notes:

- Signup age schedules the welcome, fee-lock, open-offers, and wave-approaching touches; no wall-clock polling re-derives eligibility.
- The founders-window-opened fact triggers the wave-admission touch and starts the stated 60-day window.
- Every touch carries the signup's tracked referral link. Stable per-touch idempotency keys and the durable notification outbox make projection replay safe.

## Beta Wave Policy

The **Beta Wave Policy** is the revisable `public-presence.beta-waves` policy document that owns wave dates, per-wave invite counts, admission/operations gates, and the proportional Argo exposure paired with each wave.

## Founders Circle

The **Founders Circle** is the Discord community surface for the beta-signup campaign: an open warm-holding server joinable via the invite everywhere it renders (home page, welcome page, welcome email), with a role-gated `#founders-lounge` channel visible only to accounts holding the Founder role.

Notes:

- Access model ruled by #5893 option A: public channels are open to every member on join; `#founders-lounge` access is granted manually at each admission wave, never automatically.
- No Discord↔account linkage exists or is planned; "Founder #N" flair is applied manually, post-activation, and only after it matches the account's public profile badge (#4887).
- Operating blueprint: [Discord Founders Circle](../../docs/campaigns/discord-founders-circle.md).

## Beta Admission

A **Beta Admission** is the one-time, event-sourced placement of a Waitlist Signup into a numbered beta wave. It grants registration admission for that email and issues one idempotent beta invitation; it is not a Founder Number or an Identity team membership.

## Creator Seeding

**Creator Seeding** is the weeks-3–4 outreach channel that invites mid-size creators (~10,000–250,000 followers/subscribers on their primary platform) to join the beta waitlist and share a personal tracked link with their audience.

Notes:

- Reuses shipped mechanics only — the `?ref=` referral code, the durable UTM tuple, and Qualified Seller Signup wave ranking; it adds no new referral, queue, or admission machinery.
- Each creator's personal link carries `utm_source=creator`, so per-creator attribution surfaces on the Campaign Channel Attribution table and rolls up into the Grafana channel funnel under one aggregate `creator` channel.
- The populated target list, creator identities, and contact details are never committed to this public repository; only counts-only coverage templates and per-game outreach counts are.
- Operating blueprint: [Creator Seeding](../../docs/campaigns/creator-seeding.md).
